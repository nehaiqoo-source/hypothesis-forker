// Turns the output folder of a CLI run (hypotheses.json, logs/, report.md, fix.patch) into a
// recording for the hosted replay. The CLI does not time its events, so step times are spread
// evenly inside each agent's measured time, and the setup phases use the times given below.
// Usage: node scripts/import-cli-run.ts <forker-out/run-folder> <recordings/name.json>
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const [dir, outFile] = process.argv.slice(2);
if (!dir || !outFile) throw new Error("usage: import-cli-run.ts <run folder> <output json>");

const report = await readFile(join(dir, "report.md"), "utf8");
const hyps: { id: string; title: string; location: string; reasoning: string }[] = JSON.parse(await readFile(join(dir, "hypotheses.json"), "utf8"));
const patch = await readFile(join(dir, "fix.patch"), "utf8").catch(() => undefined);
const bug = report.match(/^\*\*Bug:\*\* (.*)$/m)?.[1] ?? "";
const test = report.match(/^\*\*Test command:\*\* `(.*)`$/m)?.[1] ?? "";
const winner = report.match(/^\*\*Result:\*\* Fixed by \*\*(h\d+)\*\*/m)?.[1];
const failing = report.split("## Original failing test output")[1]?.match(/```\n([\s\S]*?)\n```/)?.[1];

// Setup phase start times in ms (approximate, from watching the live run).
const PHASES: [string, string, number][] = [
  ["create", "Creating base sandbox", 0],
  ["install", "Uploading repo, installing dependencies", 9_000],
  ["test", `Running tests: ${test}`, 41_000],
  ["hypothesize", "Reading the repo and forming hypotheses", 47_000],
  ["fork", `Forking ${hyps.length} sandboxes from the prepared base`, 66_000],
  ["race", "Racing hypotheses", 84_000],
];
const RACE = 84_000;
const KIND: Record<string, string> = { "🏆 winner": "winner", "✅ also passes": "pass", "❌ tests fail": "fail", "➖ no change": "no_change", "⚠️ edited tests": "edited_tests", "💥 error": "error" };
const START = /^(read_file |write_file |\$ |finish:|✔|✖|➖|■|💥)/;

const events: Record<string, unknown>[] = [{ type: "start", repo: "demo/buggy-cart", bug, test, model: "claude-haiku-5-5", n: hyps.length, t: 0 }];
for (const [key, text, t] of PHASES) {
  events.push({ type: "phase", key, text, t });
  if (key === "fork") events.push({ type: "hypotheses", list: hyps, t: t - 1_000 });
}
let end = RACE;
for (const h of hyps) {
  const row = report.match(new RegExp(`^\\| ${h.id} \\| .* \\| (.+?) \\| (\\d+) \\| ([\\d.]+)s \\|$`, "m"));
  if (!row) throw new Error(`no report row for ${h.id}`);
  const ms = Math.round(Number(row[3]) * 1000);
  const lines: string[] = [];
  for (const raw of (await readFile(join(dir, "logs", `${h.id}.log`), "utf8")).split("\n").slice(1)) {
    if (START.test(raw) || !lines.length) lines.push(raw);
    else lines[lines.length - 1] += "\n" + raw;
  }
  const steps = lines.map((l) => l.trimEnd()).filter(Boolean);
  steps.forEach((text, i) => events.push({ type: "h", id: h.id, text, t: RACE + Math.round(((i + 1) / (steps.length + 1)) * ms) }));
  events.push({ type: "verdict", id: h.id, kind: KIND[row[1]] ?? "fail", steps: Number(row[2]), ms, t: RACE + ms });
  end = Math.max(end, RACE + ms);
}
events.push({ type: "phase", key: "cleanup", text: "Cleaning up sandboxes", t: end + 500 });
events.push({ type: "done", status: winner ? "fixed" : "not_fixed", winner, patch, failingOutput: failing, t: end + 6_000 });
events.sort((a, b) => (a.t as number) - (b.t as number));

const id = basename(dir);
await writeFile(outFile, JSON.stringify({ id, repo: "demo/buggy-cart", bug, test, model: "claude-haiku-5-5", n: hyps.length, status: winner ? "fixed" : "not_fixed", winner, events }, null, 1));
console.log(`${outFile}: ${events.length} events, winner ${winner}`);
