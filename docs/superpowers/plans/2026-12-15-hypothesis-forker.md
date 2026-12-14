# Hypothesis Forker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A CLI that races N bug-fix hypotheses in forked Archil sandboxes and keeps the fix that makes the tests pass.

**Architecture:** A `Box` interface (exec/read/write/fork/stop/delete) with an Archil implementation and a local temp-dir implementation. An orchestrator prepares one base box, asks the LLM for hypotheses, forks a box per hypothesis, runs a tool-loop fixer agent in each, judges each with the real test command, writes outputs, and always cleans up.

**Tech Stack:** Node ≥ 22.19 running `.ts` directly (native type stripping, erasable syntax only: no enums, no parameter properties, `.ts` import extensions); `node:test` + `node:assert`; `disk@^1.20.0`; `@anthropic-ai/sdk`.

**Spec:** `docs/superpowers/specs/2026-12-15-hypothesis-forker-design.md`

## Global Constraints

- Never write to the user's `--repo` directory.
- Default hypotheses: 4. Default image: `node:24-bookworm`. Repo path inside a box: `/work/repo`.
- Winner = test command exits 0 **and** no changed file matches the test-file rule (path contains `test/`, `tests/`, `__tests__/`, or name matches `*.test.*` / `*.spec.*`).
- Every box created in a run is deleted before exit, forks before base, including on error and SIGINT.
- Outputs go to `<out>/<ISO-timestamp>/`: `fix.patch` (only if a winner), `report.md`, `hypotheses.json`, `logs/h<i>.log`.
- Env: `ANTHROPIC_API_KEY` required; `ARCHIL_API_KEY`, `ARCHIL_REGION` (default `aws-us-east-1`) required unless `--local`.

## Review Focus

1. Tests already pass before any fix → abort early with "nothing to fix", exit 2, no forks created. (Task 6)
2. LLM returns hypotheses wrapped in prose or code fences, or more/fewer than N → extract the JSON array, truncate to N, error if zero. (Task 4)
3. No hypothesis wins → report still written, `fix.patch` absent, exit 1. (Task 6)
4. Fixer agent never calls `finish` → loop stops at the step cap and is still judged. (Task 5)
5. A failure mid-run (fork throws) → all boxes created so far are deleted. (Task 6)

---

### Task 1: Scaffold + `Box` interface + `LocalBox`

**Files:**
- Create: `package.json`, `tsconfig.json` (editor only, `noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`), `.gitignore`
- Create: `src/box.ts`, `src/local-box.ts`
- Test: `tests/local-box.test.ts`

**Interfaces — Produces:**
```ts
// src/box.ts
export interface ExecResult { exitCode: number; stdout: string; stderr: string }
export interface Box {
  readonly id: string;
  exec(cmd: string, opts?: { cwd?: string; timeoutSeconds?: number }): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  uploadTar(tarGz: Uint8Array, destDir: string): Promise<void>;
  fork(name: string): Promise<Box>;
  stop(): Promise<void>;
  delete(): Promise<void>;
}
export interface BoxFactory { create(name: string): Promise<Box> }
export const REPO_DIR = "/work/repo";
// src/local-box.ts
export function localFactory(rootDir: string): BoxFactory
```
`LocalBox` maps absolute box paths under a per-box temp root (`/work/repo` → `<root>/<id>/work/repo`), runs `exec` with `bash -lc` and the mapped cwd (default `REPO_DIR`), timeout via `child_process` `timeout`. `fork` = recursive copy of the box root. `delete` = `rm -rf` the box root. `stop` = no-op.

- [ ] **Step 1: Write failing tests** — `exec returns stdout and exit code` (`echo hi; exit 3` → `{exitCode:3, stdout:"hi\n"}`); `write then read round-trips`; `fork is isolated` (write `a.txt`="1", fork, write "2" in fork, base still "1"); `uploadTar extracts into destDir`; `delete removes the box`.
- [ ] **Step 2:** `npm test` → FAIL (module missing).
- [ ] **Step 3:** Implement as above.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat: Box interface and local implementation`.

### Task 2: `ArchilBox`

**Files:** Create `src/archil-box.ts`, `scripts/smoke-archil.ts`

**Interfaces — Produces:** `export function archilFactory(opts: { apiKey: string; region: string; image: string }): BoxFactory`

Uses `new Archil({ apiKey, region })` from `disk`; `create` → `client.sandboxes.create({ name, baseImage: image, vcpuCount: 2, memSizeMiB: 4096, maxTtlSeconds: 1800, onTimeout: "delete", labels: { app: "hypothesis-forker" } })`. `exec` → `sandbox.exec(cmd, { cwd, timeoutSeconds })`, `exitCode ?? 1`. `readFile`/`writeFile` → `files.downloadFile` / `files.uploadFile` (writeFile does `mkdir -p` of the parent first). `uploadTar` → upload to `/tmp/upload.tgz` then `mkdir -p dest && tar xzf`. `fork` → `sandbox.fork({ name })`. `stop`/`delete` → SDK.

- [ ] **Step 1:** Implement (no unit test: needs a live account).
- [ ] **Step 2:** `scripts/smoke-archil.ts` creates a box, writes/reads a file, forks, checks isolation, deletes both. Run only when `ARCHIL_API_KEY` is set; otherwise prints "skipped".
- [ ] **Step 3:** Commit `feat: Archil sandbox box`.

### Task 3: LLM wrapper

**Files:** Create `src/llm.ts`; Test `tests/fake-llm.ts` (helper, not a test file)

**Interfaces — Produces:**
```ts
export type Msg = Anthropic.MessageParam; export type Tool = Anthropic.Tool;
export interface Llm { send(req: { system: string; messages: Msg[]; tools?: Tool[]; maxTokens?: number }): Promise<Anthropic.Message> }
export function anthropicLlm(apiKey: string, model: string): Llm
export function scriptedLlm(replies: Anthropic.Message[]): Llm & { calls: unknown[] }   // in tests/fake-llm.ts
```
Default model id from the claude-api skill (latest Sonnet).

- [ ] Implement; commit `feat: llm wrapper`.

### Task 4: Hypothesizer

**Files:** Create `src/hypothesize.ts`; Test `tests/hypothesize.test.ts`

**Interfaces — Produces:**
```ts
export interface Hypothesis { id: string /* "h1".. */; title: string; location: string; reasoning: string }
export async function gatherContext(box: Box, maxBytes?: number): Promise<string>   // file tree + contents of small source files, ≤ 60_000 bytes default
export async function hypothesize(llm: Llm, input: { bug: string; context: string; failingOutput: string; n: number }): Promise<Hypothesis[]>
export function parseHypotheses(text: string, n: number): Hypothesis[]
```
- [ ] Tests: `parses plain JSON array`; `parses JSON inside code fence with prose around it`; `truncates to n and assigns ids h1..hn`; `throws on zero hypotheses`; `gatherContext skips node_modules and .git`.
- [ ] Implement; tests pass; commit `feat: hypothesizer`.

### Task 5: Fixer agent + judge

**Files:** Create `src/fixer.ts`, `src/judge.ts`; Tests `tests/fixer.test.ts`, `tests/judge.test.ts`

**Interfaces — Produces:**
```ts
export interface FixerResult { steps: number; summary: string; finished: boolean }
export async function runFixer(llm: Llm, box: Box, input: { bug: string; hypothesis: Hypothesis; testCmd: string; maxSteps?: number /*15*/; log: (line: string) => void }): Promise<FixerResult>
export interface Verdict { passed: boolean; testExit: number; testOutput: string; changedFiles: string[]; touchedTests: string[]; diff: string }
export function isTestFile(path: string): boolean
export async function judge(box: Box, testCmd: string): Promise<Verdict>
```
Tools: `read_file{path}`, `write_file{path, content}`, `run{command}` (cwd `REPO_DIR`, output truncated to 8,000 chars), `finish{summary}`. Paths are relative to `REPO_DIR`. Judge: runs `testCmd`, `git add -A && git diff --cached --name-only`, `git diff --cached`.

- [ ] Tests (LocalBox + scriptedLlm): `fixer applies write_file and stops on finish`; `fixer stops at maxSteps without finish` (finished=false, steps=maxSteps); `judge passes when tests exit 0 and no test files changed`; `judge fails when a test file was edited even if tests pass`; `isTestFile` table (`test/a.js`, `src/a.test.ts`, `x.spec.js` true; `src/latest.js` false).
- [ ] Implement; pass; commit `feat: fixer agent and judge`.

### Task 6: Orchestrator + report

**Files:** Create `src/orchestrate.ts`, `src/report.ts`; Test `tests/orchestrate.test.ts`

**Interfaces — Produces:**
```ts
export interface RunOptions { repoDir: string; bug: string; testCmd: string; setupCmd?: string; n: number; outDir: string; firstWins: boolean }
export interface HypothesisOutcome { hypothesis: Hypothesis; fixer?: FixerResult; verdict?: Verdict; error?: string; ms: number }
export interface RunResult { status: "fixed" | "not_fixed" | "nothing_to_fix"; winner?: string; outcomes: HypothesisOutcome[]; outPath: string }
export type Event = { type: "phase"; text: string } | { type: "h"; id: string; text: string }
export async function run(factory: BoxFactory, llm: Llm, opts: RunOptions, onEvent: (e: Event) => void): Promise<RunResult>
export function renderReport(opts: RunOptions, res: RunResult, hyps: Hypothesis[]): string
```
Flow: tar repo (`COPYFILE_DISABLE=1 tar czf - --exclude node_modules --exclude .git -C repoDir .`) → base box, `uploadTar` → `git init` + commit → setup (default `[ -f package.json ] && (npm ci || npm install) || true`) → run tests; exit 0 → `nothing_to_fix` → gather context → hypothesize → `base.stop()` → fork N (`Promise.all`) → fixer+judge each in parallel → winner = earliest passing by finish time → write outputs → cleanup in `finally` (forks then base). With `firstWins`, remaining fixers get an abort flag checked between steps.

- [ ] Tests (localFactory + scriptedLlm per call routing by system prompt, using a tiny fixture repo with a failing `node --test`): `fixes bug and writes fix.patch + report.md`; `nothing_to_fix when tests already pass` (no forks: factory sees 1 create); `not_fixed writes report without fix.patch`; `deletes all boxes when a fork throws`.
- [ ] Implement; pass; commit `feat: orchestrator and report`.

### Task 7: CLI + demo repo + README

**Files:** Create `src/cli.ts` (`node:util` `parseArgs`), `bin` entry in `package.json`, `demo/buggy-cart/` (`package.json`, `src/cart.js`, `test/cart.test.js` with `node --test`), `README.md`, `.env.example`.

Flags: `--repo` (req), `--bug` (req), `--test` (req), `--setup`, `-n/--hypotheses` (4), `--out` (`./forker-out`), `--local`, `--first-wins`, `--image`, `--model`. Exit codes: 0 fixed, 1 not fixed, 2 nothing to fix / bad input. SIGINT → abort and let cleanup run.

Demo bug: cart total with percentage discount + per-item coupon; bug looks like rounding but is actually the coupon applied after the discount cap. Tests: 4 passing, 1 failing.

- [ ] `node src/cli.ts --help` prints usage; missing `--repo` exits 2.
- [ ] `cd demo/buggy-cart && npm test` → exactly 1 failing test.
- [ ] README: what it does, how Archil is used (sandbox create, fork, exec, delete), setup, run, demo.
- [ ] Commit `feat: cli, demo repo, readme`.

### Task 8: End-to-end check

- [ ] `npm test` all green.
- [ ] If `ANTHROPIC_API_KEY` present: `node src/cli.ts --local --repo demo/buggy-cart --bug "..." --test "npm test"` → status fixed. If `ARCHIL_API_KEY` present: same without `--local`, then `node scripts/smoke-archil.ts`. Report which of these ran.
