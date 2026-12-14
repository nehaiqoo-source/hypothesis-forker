import { REPO_DIR, type Box } from "./box.ts";
import { replyText, type Llm } from "./llm.ts";

export interface Hypothesis {
  id: string;
  title: string;
  location: string;
  reasoning: string;
}

const SKIP_DIRS = ["node_modules", ".git", "dist", "build", "coverage", ".next", "__pycache__", ".venv", "venv"];
const SKIP_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|poetry\.lock|Cargo\.lock)$|\.(png|jpe?g|gif|ico|svg|woff2?|ttf|zip|gz|tgz|pdf|lock|map|min\.js)$/i;
const MAX_FILE_BYTES = 20_000;

/** File tree plus the contents of small source files, capped at maxBytes. */
export async function gatherContext(box: Box, maxBytes = 60_000): Promise<string> {
  const prune = SKIP_DIRS.map((d) => `-name ${d}`).join(" -o ");
  const r = await box.exec(`find . \\( ${prune} \\) -prune -o -type f -size -${MAX_FILE_BYTES}c -print | sed 's|^\\./||' | sort`);
  const files = r.stdout.split("\n").filter(Boolean);

  let out = `## Files\n${files.join("\n")}\n`;
  if (out.length > maxBytes) return out.slice(0, maxBytes);
  for (const f of files) {
    if (SKIP_FILES.test(f)) continue;
    const body = await box.readFile(`${REPO_DIR}/${f}`).catch(() => "");
    const chunk = `\n## ${f}\n\`\`\`\n${body}\n\`\`\`\n`;
    if (out.length + chunk.length > maxBytes) continue;
    out += chunk;
  }
  return out;
}

/** Pull a JSON array of hypotheses out of model text (bare, fenced, or surrounded by prose). */
export function parseHypotheses(text: string, n: number): Hypothesis[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  let raw: unknown = [];
  if (start !== -1 && end > start) {
    try {
      raw = JSON.parse(text.slice(start, end + 1));
    } catch {
      raw = [];
    }
  }
  const list = (Array.isArray(raw) ? raw : [])
    .filter((h): h is Record<string, unknown> => typeof h === "object" && h !== null && typeof h.title === "string")
    .slice(0, n)
    .map((h, i) => ({
      id: `h${i + 1}`,
      title: String(h.title),
      location: String(h.location ?? ""),
      reasoning: String(h.reasoning ?? ""),
    }));
  if (list.length === 0) throw new Error("model returned no hypotheses");
  return list;
}

const SYSTEM = `You are a senior engineer debugging a failing test suite.
Propose competing hypotheses about the root cause. Each must name a different suspected cause,
not variations of one idea, so that trying them in parallel covers the space. Order them from
most to least likely. Point each at a concrete location (file and line or function).

Reply with only a JSON array, no prose:
[{"title": "...", "location": "path:line or function", "reasoning": "why this could cause the observed failure"}]`;

export async function hypothesize(
  llm: Llm,
  input: { bug: string; context: string; failingOutput: string; n: number },
): Promise<Hypothesis[]> {
  const prompt = `Bug report:\n${input.bug}\n\nFailing test output:\n\`\`\`\n${input.failingOutput}\n\`\`\`\n\nRepository:\n${input.context}\n\nGive exactly ${input.n} hypotheses.`;
  const reply = await llm.send({ system: SYSTEM, messages: [{ role: "user", content: prompt }] });
  return parseHypotheses(replyText(reply), input.n);
}
