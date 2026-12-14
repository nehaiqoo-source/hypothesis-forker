import type { Box } from "./box.ts";

export interface Verdict {
  passed: boolean;
  testExit: number;
  testOutput: string;
  changedFiles: string[];
  touchedTests: string[];
  diff: string;
}

const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\//;
const TEST_NAME = /(^|\/)([^/]+\.(test|spec)\.[^/]+|[^/]+_test\.[^/]+|test_[^/]+\.py)$/;

export function isTestFile(path: string): boolean {
  return TEST_DIR.test(path) || TEST_NAME.test(path);
}

export const TEST_TIMEOUT_SECONDS = 600;

/** Keep the head and tail of long output. */
export function clip(s: string, max = 8000): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n… [${s.length - max} chars cut] …\n${s.slice(-half)}`;
}

/** Run the real test command ourselves; a pass also requires that no test file was touched. */
export async function judge(box: Box, testCmd: string): Promise<Verdict> {
  const t = await box.exec(testCmd, { timeoutSeconds: TEST_TIMEOUT_SECONDS });
  const names = await box.exec("git add -A && git diff --cached --name-only");
  const changedFiles = names.stdout.split("\n").filter(Boolean);
  const diff = (await box.exec("git diff --cached")).stdout;
  const touchedTests = changedFiles.filter(isTestFile);
  return {
    passed: t.exitCode === 0 && touchedTests.length === 0 && changedFiles.length > 0,
    testExit: t.exitCode,
    testOutput: clip(t.stdout + t.stderr),
    changedFiles,
    touchedTests,
    diff,
  };
}
