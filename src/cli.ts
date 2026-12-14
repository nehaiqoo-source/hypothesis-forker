#!/usr/bin/env node
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { archilFactory } from "./archil-box.ts";
import { DEFAULT_MODEL, anthropicLlm } from "./llm.ts";
import { localFactory } from "./local-box.ts";
import { run, type Event } from "./orchestrate.ts";
import { outcomeLabel } from "./report.ts";
import { shellQuote } from "./cli-util.ts";

const USAGE = `hypothesis-forker: race bug-fix hypotheses in parallel forked Archil sandboxes

Usage:
  hypothesis-forker --repo <dir> --bug "<what is wrong>" --test "<test command>" [options]

Required:
  --repo <dir>          Local repo to debug (never modified; the fix is written as a patch)
  --bug <text>          Bug description
  --test <cmd>          Command that runs the tests (exit 0 = pass), e.g. "npm test"

Options:
  --setup <cmd>         Install command run once in the base sandbox
                        (default: npm ci || npm install when package.json exists)
  -n, --hypotheses <n>  How many hypotheses to race, 1-8 (default 4)
  --out <dir>           Output folder (default ./forker-out)
  --first-wins          Stop the other agents as soon as one fix passes
  --max-steps <n>       Agent steps per hypothesis (default 15)
  --local               Use local temp folders instead of Archil sandboxes
  --image <ref>         Sandbox image (default node:24-bookworm)
  --model <id>          Claude model (default ${DEFAULT_MODEL})
  -h, --help            Show this help

Environment:
  ARCHIL_API_KEY, ARCHIL_REGION (default aws-us-east-1)   needed unless --local
  ANTHROPIC_API_KEY (or an \`ant auth login\` profile)     for Claude

Exit codes: 0 fixed, 1 not fixed, 2 nothing to fix or bad input, 3 error`;

function fail(msg: string): never {
  console.error(`error: ${msg}\n\nRun with --help for usage.`);
  process.exit(2);
}

const COLORS = [36, 35, 33, 32, 34, 31, 96, 95];
const tty = process.stdout.isTTY;
const color = (c: number, s: string) => (tty ? `\x1b[${c}m${s}\x1b[0m` : s);
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);

async function main(): Promise<number> {
  let a;
  try {
    a = parseArgs({
      options: {
        repo: { type: "string" },
        bug: { type: "string" },
        test: { type: "string" },
        setup: { type: "string" },
        hypotheses: { type: "string", short: "n", default: "4" },
        out: { type: "string", default: "./forker-out" },
        "first-wins": { type: "boolean", default: false },
        "max-steps": { type: "string", default: "15" },
        local: { type: "boolean", default: false },
        image: { type: "string", default: "node:24-bookworm" },
        model: { type: "string", default: DEFAULT_MODEL },
        help: { type: "boolean", short: "h", default: false },
      },
    }).values;
  } catch (e) {
    fail((e as Error).message);
  }
  if (a.help) {
    console.log(USAGE);
    return 0;
  }
  for (const k of ["repo", "bug", "test"] as const) if (!a[k]) fail(`--${k} is required`);
  const repoDir = resolve(a.repo!);
  const st = await stat(repoDir).catch(() => null);
  if (!st?.isDirectory()) fail(`--repo ${repoDir} is not a directory or does not exist`);
  const n = Number(a.hypotheses);
  if (!Number.isInteger(n) || n < 1 || n > 8) fail("--hypotheses must be a whole number from 1 to 8");
  const maxSteps = Number(a["max-steps"]);
  if (!Number.isInteger(maxSteps) || maxSteps < 1) fail("--max-steps must be a positive whole number");

  let factory;
  if (a.local) {
    factory = localFactory(join(tmpdir(), `hypothesis-forker-${process.pid}`));
  } else {
    const apiKey = process.env.ARCHIL_API_KEY;
    if (!apiKey) fail("ARCHIL_API_KEY is not set (create one at console.archil.com, or use --local)");
    factory = archilFactory({ apiKey, region: process.env.ARCHIL_REGION ?? "aws-us-east-1", image: a.image! });
  }

  const ac = new AbortController();
  process.on("SIGINT", () => {
    if (ac.signal.aborted) process.exit(130);
    console.error("\nStopping: cleaning up sandboxes (Ctrl-C again to quit now)…");
    ac.abort();
  });

  const ids: string[] = [];
  const onEvent = (e: Event) => {
    const tag = (id: string) => {
      if (!ids.includes(id)) ids.push(id);
      return color(COLORS[ids.indexOf(id) % COLORS.length], `[${id}]`);
    };
    if (e.type === "phase") return console.log(`${color(1, "▸")} ${e.text}`);
    if (e.type === "hypotheses") {
      for (const h of e.list) console.log(`  ${tag(h.id)} ${h.title}  (${h.location})`);
      return;
    }
    if (e.type === "h") console.log(`  ${tag(e.id)} ${e.text}`);
  };

  console.log(dim(`hypothesis-forker · ${a.local ? "local folders" : "Archil sandboxes"} · ${a.model}`));
  const res = await run(
    factory,
    anthropicLlm(a.model),
    { repoDir, bug: a.bug!, testCmd: a.test!, setupCmd: a.setup, n, outDir: a.out!, firstWins: a["first-wins"]!, maxSteps, signal: ac.signal },
    onEvent,
  );

  console.log("");
  for (const o of res.outcomes) console.log(`  ${outcomeLabel(o, res.winner).padEnd(16)} ${o.hypothesis.id}  ${o.hypothesis.title}`);
  if (res.status === "fixed") {
    console.log(`\n🏆 Fixed by ${res.winner}. Patch: ${join(res.outPath, "fix.patch")}`);
    console.log(dim(`   Apply with: git -C ${shellQuote(repoDir)} apply ${shellQuote(join(res.outPath, "fix.patch"))}`));
  } else if (res.status === "not_fixed") {
    console.log("\nNo hypothesis produced a passing fix.");
  } else {
    console.log("\nThe tests already pass: nothing to fix.");
  }
  console.log(`Report: ${join(res.outPath, "report.md")}`);
  return { fixed: 0, not_fixed: 1, nothing_to_fix: 2 }[res.status];
}

main().then(
  (code) => process.exit(code),
  (e) => {
    const msg = String((e as Error).message ?? e);
    console.error(`error: ${msg}`);
    if (/authentication|api[-_ ]?key|x-api-key/i.test(msg))
      console.error("hint: set ANTHROPIC_API_KEY, or run `ant auth login`, so the agent can reach Claude.");
    process.exit(3);
  },
);
