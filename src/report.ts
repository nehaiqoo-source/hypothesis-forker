import type { Hypothesis } from "./hypothesize.ts";
import type { HypothesisOutcome, RunOptions, RunResult } from "./orchestrate.ts";

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function outcomeLabel(o: HypothesisOutcome, winner?: string): string {
  if (o.error) return "💥 error";
  if (o.hypothesis.id === winner) return "🏆 winner";
  const v = o.verdict;
  if (!v) return "—";
  if (v.passed) return "✅ also passes";
  if (v.touchedTests.length) return "⚠️ edited tests";
  if (v.changedFiles.length === 0) return "➖ no change";
  return "❌ tests fail";
}

export function renderReport(opts: RunOptions, res: RunResult, hyps: Hypothesis[]): string {
  const lines: string[] = [];
  const headline = {
    fixed: `Fixed by **${res.winner}**`,
    not_fixed: "No hypothesis produced a passing fix",
    nothing_to_fix: "Tests already pass before any change: nothing to fix",
  }[res.status];
  lines.push(`# Hypothesis Forker report`, "", `**Bug:** ${opts.bug}`, `**Test command:** \`${opts.testCmd}\``, `**Result:** ${headline}`, "");

  if (hyps.length) {
    lines.push("| # | Hypothesis | Result | Agent steps | Time |", "|---|---|---|---|---|");
    for (const h of hyps) {
      const o = res.outcomes.find((x) => x.hypothesis.id === h.id);
      lines.push(`| ${h.id} | ${h.title} | ${o ? outcomeLabel(o, res.winner) : "—"} | ${o?.fixer?.steps ?? "—"} | ${o ? secs(o.ms) : "—"} |`);
    }
    lines.push("");
  }

  for (const h of hyps) {
    const o = res.outcomes.find((x) => x.hypothesis.id === h.id);
    lines.push(`## ${h.id}: ${h.title}`, "", `**Suspected location:** ${h.location}`, "", h.reasoning, "");
    if (!o) continue;
    lines.push(`**Result:** ${outcomeLabel(o, res.winner)}`, "");
    if (o.error) lines.push("```", o.error, "```", "");
    if (o.fixer) lines.push(`**Agent's summary:** ${o.fixer.summary}`, "");
    if (o.verdict?.changedFiles.length) lines.push(`**Changed:** ${o.verdict.changedFiles.map((f) => `\`${f}\``).join(", ")}`, "");
    if (o.verdict?.scratchFiles.length) lines.push(`**Scratch tests the agent added (left out of the patch):** ${o.verdict.scratchFiles.map((f) => `\`${f}\``).join(", ")}`, "");
    if (o.verdict && !o.verdict.passed && o.verdict.testExit !== 0) lines.push("<details><summary>Test output</summary>", "", "```", o.verdict.testOutput, "```", "</details>", "");
  }

  const win = res.outcomes.find((o) => o.hypothesis.id === res.winner);
  if (win?.verdict) lines.push("## Winning patch", "", "```diff", win.verdict.diff.trimEnd(), "```", "");
  if (res.status !== "nothing_to_fix") lines.push("## Original failing test output", "", "```", res.failingOutput.trimEnd(), "```", "");
  return lines.join("\n");
}
