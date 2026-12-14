# Hypothesis Forker — design

## Intent

A CLI agent that debugs by racing hypotheses in parallel. Give it a repo, a
bug description and a test command. It forms several competing hypotheses
about the cause, forks one Archil sandbox per hypothesis from a single
prepared base, lets a small agent try a fix in each fork, and keeps the first
fix that makes the tests pass. Output: a patch file plus a report of why each
hypothesis won or lost.

Why: an entry for the Archil Holiday Hackathon ("build an agent that does real
work"), judged on useful / creative / well made, with a short demo video. The
Dec 14 deadline has passed; it is also a portfolio piece. The demo must show
Archil's distinctive feature (copy-on-write forking) doing visible work.

## Goals

- `hypothesis-forker --repo <dir> --bug "<text>" --test "<cmd>"` works on any
  local repo whose tests run with one shell command.
- One base sandbox does the expensive setup once (upload repo, install deps);
  every hypothesis gets a fork of that ready state.
- Hypotheses run concurrently; live progress per hypothesis in the terminal.
- Winner's `git diff` saved as `fix.patch`; `report.md` covers every hypothesis.
- All sandboxes the run created are deleted at the end, also on error/Ctrl-C.
- A `--local` mode that runs the same flow in local temp directories, so it can
  be developed and demoed without an Archil account.
- A demo repo with a seeded bug where the obvious guess is wrong.

## Non-goals

- Web UI, GitHub integration, auto-merging or committing the fix.
- Multi-language magic: the user supplies the setup and test commands.

## Anti-goals

- Never touch the user's repo; the patch is only written to the output folder.
- Never claim a win the tests didn't show: a winner must exit 0 on the test
  command *and* the agent must not have edited test files.

## Constraints (from Archil docs and SDK `disk@1.20.0`)

- Disk branches are CLI-only and can't be deleted, so they are not used.
  `Sandbox.fork()` (SDK) creates a copy-on-write branch of the sandbox's root
  disk; a fork of a stopped sandbox leaves the source stopped.
- A sandbox with forks can't be deleted until its forks are deleted.
- Free plan: 5 concurrent sandboxes, 30-minute sessions, egress allowlist.
  Default 4 hypotheses; base is stopped before forking.
- Default image `node:24-bookworm` (node, python, git). Configurable.

## Approaches considered

1. **Disk branches** (CLI `archil branches create`, mount per sandbox):
   closest to "git for disks", but CLI-only, needs root mounts, and branches
   can't be deleted. Rejected.
2. **Sandbox fork** (SDK): base sandbox prepared once, `fork()` per hypothesis,
   commands via `sandbox.exec`. Matches Archil's own parallel-agents guide.
   **Chosen** (user approved).
3. **Serverless `disk.exec`, one disk per hypothesis**: would need a full copy
   of the repo and a fresh `npm install` per hypothesis, and a 5-minute
   per-command cap. Rejected.

## Design

Stack (builder's call): TypeScript on Node 22+, `disk` SDK for Archil,
`@anthropic-ai/sdk` with a hand-written tool loop, Claude Sonnet.

Components:

- **Runtime interface** `Box` with `exec(cmd, {cwd, timeoutSeconds})`,
  `readFile`, `writeFile`, `fork(name)`, `stop()`, `delete()`. Two
  implementations: `ArchilBox` (SDK sandbox) and `LocalBox` (temp dir +
  child_process; fork = directory copy).
- **Prepare**: tar the repo (excluding `node_modules`, `.git`), upload,
  extract to `/work/repo`, `git init` + baseline commit, run `--setup`
  (default: `npm ci || npm install` if `package.json` exists), run the test
  command once to capture the failing output.
- **Hypothesizer**: one LLM call with bug text, file tree, key file contents
  and the failing test output → N distinct hypotheses (title, suspected
  location, reasoning) as JSON.
- **Fixer agent** (per fork): tool loop with `read_file`, `write_file`,
  `run` (shell) and `finish`. Told to fix only along its hypothesis, not to
  edit tests, and to run the tests. Max ~15 steps.
- **Judge**: after the agent finishes, the orchestrator itself runs the test
  command and checks `git diff --name-only` for test-file edits. Pass = exit 0
  and no test edits.
- **Orchestrator**: base prepare → stop base → fork N → run fixers in parallel
  → first passing one is the winner; the others are allowed to finish (so the
  report is complete) unless `--first-wins` is set → write outputs → delete
  forks, then base.
- **Output** in `./forker-out/<timestamp>/`: `fix.patch`, `report.md`,
  `hypotheses.json`, one log per hypothesis.

## Left to the builder

Prompt wording, terminal rendering, file-selection heuristics for context,
exact defaults (model id, step cap, timeouts).
