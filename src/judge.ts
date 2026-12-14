import type { Box } from "./box.ts";

export interface Verdict {
  passed: boolean;
  testExit: number;
  testOutput: string;
  /** Files in the patch (relative to the repo). */
  changedFiles: string[];
  /** Existing tests or test configuration the agent changed: any entry rejects the fix. */
  touchedTests: string[];
  /** New test files the agent added (repro scripts); kept out of the patch. */
  scratchFiles: string[];
  diff: string;
}

/** Tag the orchestrator puts on the prepared baseline; diffs are taken against it. */
export const BASELINE_TAG = "hf-baseline";

const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\//;
const TEST_NAME = /(^|\/)([^/]+\.(test|spec)\.[^/]+|[^/]+_test\.[^/]+|test_[^/]+\.py)$/;
const TEST_CONFIG = /(^|\/)(conftest\.py|pytest\.ini|tox\.ini|noxfile\.py|(jest|vitest|playwright|cypress|karma|ava)\.config\.[^/]+|karma\.conf\.[^/]+|\.mocharc(\.[^/]+)?|\.nycrc(\.[^/]+)?)$/;

export function isTestFile(path: string): boolean {
  return TEST_DIR.test(path) || TEST_NAME.test(path);
}

export function isTestConfig(path: string): boolean {
  return TEST_CONFIG.test(path);
}

export const TEST_TIMEOUT_SECONDS = 600;

/** Keep the head and tail of long output. */
export function clip(s: string, max = 8000): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n… [${s.length - max} chars cut] …\n${s.slice(-half)}`;
}

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

async function scriptsChanged(box: Box, path: string, base: string): Promise<boolean> {
  const parse = (s: string) => {
    try {
      return JSON.stringify(JSON.parse(s)?.scripts ?? {});
    } catch {
      return "unparseable";
    }
  };
  const before = (await box.exec(`git show ${q(`${base}:${path}`)}`)).stdout;
  const after = (await box.exec(`cat ${q(path)}`)).stdout;
  return parse(before) !== parse(after);
}

/**
 * Run the real test command ourselves, then diff the fork against the baseline.
 * A pass needs: tests exit 0, a real change, and no edits to existing tests, test config,
 * or package.json scripts. New test files are treated as the agent's scratch work.
 */
export async function judge(box: Box, testCmd: string, base: string = BASELINE_TAG): Promise<Verdict> {
  const t = await box.exec(testCmd, { timeoutSeconds: TEST_TIMEOUT_SECONDS });
  const status = (await box.exec(`git add -A && git diff --cached --name-status ${base}`)).stdout;
  const entries = status
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [code, ...paths] = l.split("\t");
      return { code: code[0], path: paths.at(-1)! };
    });

  const scratchFiles = entries.filter((e) => e.code === "A" && isTestFile(e.path) && !isTestConfig(e.path)).map((e) => e.path);
  if (scratchFiles.length) await box.exec(`git reset -q -- ${scratchFiles.map(q).join(" ")}`);

  const kept = entries.filter((e) => !scratchFiles.includes(e.path));
  const touchedTests: string[] = [];
  for (const e of kept) {
    if (isTestFile(e.path) || isTestConfig(e.path)) touchedTests.push(e.path);
    else if (/(^|\/)package\.json$/.test(e.path) && e.code !== "A" && (await scriptsChanged(box, e.path, base))) touchedTests.push(`${e.path} (scripts)`);
  }
  const changedFiles = kept.map((e) => e.path);
  const diff = (await box.exec(`git diff --cached --binary ${base}`)).stdout;
  return {
    passed: t.exitCode === 0 && touchedTests.length === 0 && changedFiles.length > 0,
    testExit: t.exitCode,
    testOutput: clip(t.stdout + t.stderr),
    changedFiles,
    touchedTests,
    scratchFiles,
    diff,
  };
}
