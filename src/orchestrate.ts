import { spawn } from "node:child_process";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { REPO_DIR, type Box, type BoxFactory } from "./box.ts";
import { runFixer, type FixerResult } from "./fixer.ts";
import { gatherContext, hypothesize, type Hypothesis } from "./hypothesize.ts";
import { BASELINE_TAG, clip, judge, TEST_TIMEOUT_SECONDS, type Verdict } from "./judge.ts";
import type { Llm } from "./llm.ts";
import { renderReport } from "./report.ts";

export interface RunOptions {
  repoDir: string;
  bug: string;
  testCmd: string;
  setupCmd?: string;
  n: number;
  outDir: string;
  firstWins: boolean;
  maxSteps?: number;
  signal?: AbortSignal;
  /** Output folder name for this run (default: the current time). */
  stamp?: string;
}

export interface HypothesisOutcome {
  hypothesis: Hypothesis;
  fixer?: FixerResult;
  verdict?: Verdict;
  error?: string;
  ms: number;
}

export interface RunResult {
  status: "fixed" | "not_fixed" | "nothing_to_fix";
  winner?: string;
  outcomes: HypothesisOutcome[];
  outPath: string;
  failingOutput: string;
}

export type PhaseKey = "create" | "install" | "test" | "hypothesize" | "fork" | "race" | "cleanup" | "warning";
export type VerdictKind = "winner" | "pass" | "fail" | "no_change" | "edited_tests" | "stopped" | "error";

export type Event =
  | { type: "phase"; key: PhaseKey; text: string }
  | { type: "hypotheses"; list: Hypothesis[] }
  | { type: "h"; id: string; text: string }
  | { type: "verdict"; id: string; kind: VerdictKind; steps?: number; ms: number };

const GIT = "git -c user.email=forker@local -c user.name=hypothesis-forker";
const DEFAULT_SETUP = "if [ -f package.json ]; then (npm ci --no-audit --no-fund || npm install --no-audit --no-fund); fi";
const IGNORE = ["node_modules/", ".venv/", "venv/", "__pycache__/", "dist/", "build/", "coverage/", ".next/"];

async function mustExec(box: Box, cmd: string, what: string, timeoutSeconds?: number): Promise<void> {
  const r = await box.exec(cmd, { timeoutSeconds });
  if (r.exitCode !== 0) throw new Error(`${what} failed (exit ${r.exitCode}):\n${clip(r.stdout + r.stderr, 4000)}`);
}

function tarRepo(repoDir: string): Promise<Uint8Array> {
  const excludes = ["node_modules", ".git", "forker-out", ".venv", "venv", ".env", ".env.*", "*.pem", ".DS_Store"].flatMap((e) => ["--exclude", e]);
  return new Promise((res, rej) => {
    const p = spawn("tar", ["czf", "-", ...excludes, "-C", repoDir, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", rej);
    p.on("close", (code) => (code === 0 ? res(new Uint8Array(Buffer.concat(out))) : rej(new Error(`tar of ${repoDir} failed: ${err}`))));
  });
}

/** Base box: repo uploaded, git baseline, dependencies installed, everything committed. */
async function prepareBase(base: Box, opts: RunOptions): Promise<void> {
  await base.uploadTar(await tarRepo(opts.repoDir), REPO_DIR);
  await mustExec(base, `git init -q && printf '%s\\n' ${IGNORE.map((i) => `'${i}'`).join(" ")} >> .git/info/exclude && git add -A && ${GIT} commit -qm baseline`, "git baseline");
  await mustExec(base, opts.setupCmd ?? DEFAULT_SETUP, "setup", 900);
  await mustExec(base, `git add -A && ${GIT} commit -qm setup --allow-empty && git tag -f ${BASELINE_TAG}`, "git commit after setup");
}

function abortError(): Error {
  return new Error("aborted");
}

export async function run(factory: BoxFactory, llm: Llm, opts: RunOptions, onEvent: (e: Event) => void): Promise<RunResult> {
  const stamp = opts.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = resolve(opts.outDir, stamp);
  await mkdir(join(outPath, "logs"), { recursive: true });
  const phase = (key: PhaseKey, text: string) => onEvent({ type: "phase", key, text });
  const check = () => {
    if (opts.signal?.aborted) throw abortError();
  };

  const forks: Box[] = [];
  let base: Box | undefined;
  try {
    phase("create", "Creating base sandbox");
    base = await factory.create(`hf-base-${stamp.slice(11, 19)}`);
    check();
    phase("install", "Uploading repo, installing dependencies");
    await prepareBase(base, opts);
    check();

    phase("test", `Running tests: ${opts.testCmd}`);
    const first = await base.exec(opts.testCmd, { timeoutSeconds: TEST_TIMEOUT_SECONDS });
    const failingOutput = clip(first.stdout + first.stderr);
    if (first.exitCode === 0) {
      const res: RunResult = { status: "nothing_to_fix", outcomes: [], outPath, failingOutput };
      await writeFile(join(outPath, "report.md"), renderReport(opts, res, []));
      return res;
    }

    phase("hypothesize", "Reading the repo and forming hypotheses");
    const context = await gatherContext(base);
    const hyps = await hypothesize(llm, { bug: opts.bug, context, failingOutput, n: opts.n });
    await writeFile(join(outPath, "hypotheses.json"), JSON.stringify(hyps, null, 2));
    onEvent({ type: "hypotheses", list: hyps });
    check();

    phase("fork", `Forking ${hyps.length} sandboxes from the prepared base`);
    await base.stop();
    const settled = await Promise.allSettled(hyps.map((h) => base!.fork(`hf-${h.id}-${stamp.slice(11, 19)}`)));
    for (const s of settled) if (s.status === "fulfilled") forks.push(s.value);
    const failed = settled.find((s) => s.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
    check();

    phase("race", "Racing hypotheses");
    const race = new AbortController();
    const onAbort = () => race.abort();
    opts.signal?.addEventListener("abort", onAbort);
    let winner: string | undefined;

    const outcomes = await Promise.all(
      hyps.map(async (h, i): Promise<HypothesisOutcome> => {
        const box = forks[i];
        const logFile = join(outPath, "logs", `${h.id}.log`);
        const log = (line: string) => {
          onEvent({ type: "h", id: h.id, text: line });
          void appendFile(logFile, line + "\n");
        };
        await writeFile(logFile, `# ${h.id}: ${h.title}\n`);
        const t0 = Date.now();
        try {
          const fixer = await runFixer(llm, box, { bug: opts.bug, hypothesis: h, testCmd: opts.testCmd, maxSteps: opts.maxSteps, log, signal: race.signal });
          if (race.signal.aborted) {
            const why = opts.signal?.aborted ? "stopped by user" : "stopped: another hypothesis already won";
            log(`■ ${why}`);
            onEvent({ type: "verdict", id: h.id, kind: "stopped", steps: fixer.steps, ms: Date.now() - t0 });
            return { hypothesis: h, fixer, error: why, ms: Date.now() - t0 };
          }
          const verdict = await judge(box, opts.testCmd);
          if (verdict.passed && !winner) {
            winner = h.id;
            if (opts.firstWins) race.abort();
          }
          log(
            verdict.passed ? "✔ tests pass"
            : verdict.touchedTests.length ? `✖ edited tests: ${verdict.touchedTests.join(", ")}`
            : verdict.changedFiles.length === 0 ? "➖ no change: hypothesis ruled out"
            : `✖ tests fail (exit ${verdict.testExit})`,
          );
          const kind: VerdictKind =
            verdict.passed ? (winner === h.id ? "winner" : "pass")
            : verdict.touchedTests.length ? "edited_tests"
            : verdict.changedFiles.length === 0 ? "no_change"
            : "fail";
          onEvent({ type: "verdict", id: h.id, kind, steps: fixer.steps, ms: Date.now() - t0 });
          return { hypothesis: h, fixer, verdict, ms: Date.now() - t0 };
        } catch (e) {
          log(`💥 ${(e as Error).message}`);
          onEvent({ type: "verdict", id: h.id, kind: "error", ms: Date.now() - t0 });
          return { hypothesis: h, error: String((e as Error).message ?? e), ms: Date.now() - t0 };
        }
      }),
    );
    opts.signal?.removeEventListener("abort", onAbort);

    const res: RunResult = { status: winner ? "fixed" : "not_fixed", winner, outcomes, outPath, failingOutput };
    const win = outcomes.find((o) => o.hypothesis.id === winner);
    if (win?.verdict) await writeFile(join(outPath, "fix.patch"), win.verdict.diff);
    await writeFile(join(outPath, "report.md"), renderReport(opts, res, hyps));
    return res;
  } finally {
    phase("cleanup", "Cleaning up sandboxes");
    const errs = (await Promise.allSettled(forks.map((f) => f.delete()))).filter((s) => s.status === "rejected");
    if (base) await base.delete().catch((e) => errs.push({ status: "rejected", reason: e }));
    for (const e of errs) phase("warning", `cleanup warning: ${(e as PromiseRejectedResult).reason}`);
  }
}

