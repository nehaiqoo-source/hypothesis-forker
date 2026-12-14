import { normalize } from "node:path/posix";
import { REPO_DIR, type Box } from "./box.ts";
import type { Hypothesis } from "./hypothesize.ts";
import { clip, TEST_TIMEOUT_SECONDS } from "./judge.ts";
import { replyText, type Llm, type Msg, type Tool } from "./llm.ts";
import type Anthropic from "@anthropic-ai/sdk";

export interface FixerResult {
  steps: number;
  summary: string;
  finished: boolean;
}

export interface FixerInput {
  bug: string;
  hypothesis: Hypothesis;
  testCmd: string;
  maxSteps?: number;
  log: (line: string) => void;
  signal?: AbortSignal;
}

const obj = (props: Record<string, unknown>, required: string[]) =>
  ({ type: "object", properties: props, required, additionalProperties: false }) as const;
const str = (description: string) => ({ type: "string", description });

const TOOLS: Tool[] = [
  { name: "read_file", description: "Read a file. Path is relative to the repo root.", input_schema: obj({ path: str("repo-relative path") }, ["path"]), strict: true },
  { name: "write_file", description: "Overwrite a file with new full contents. Path is relative to the repo root.", input_schema: obj({ path: str("repo-relative path"), content: str("complete new file contents") }, ["path", "content"]), strict: true },
  { name: "run", description: "Run a bash command in the repo root (e.g. the test command, grep, ls). Returns exit code and output.", input_schema: obj({ command: str("bash command") }, ["command"]), strict: true },
  { name: "finish", description: "Call when done: tests pass with your fix, or this hypothesis turned out wrong.", input_schema: obj({ summary: str("what you changed and why, or why the hypothesis is wrong") }, ["summary"]), strict: true },
];

function system(input: FixerInput): string {
  const h = input.hypothesis;
  return `You are one of several engineers fixing the same bug in parallel. Each engineer tests a different hypothesis; yours is:

${h.title}
Suspected location: ${h.location}
Reasoning: ${h.reasoning}

Work only along this hypothesis. Make the smallest change to source code that fixes the bug.
Do not edit test files, test configuration, or the test script in package.json: a fix that changes them is rejected.\nIf you want a scratch reproduction script, put it under /tmp, not in the repo.
Run the test command \`${input.testCmd}\` to check your fix. If the evidence shows your hypothesis is
wrong, say so and finish without forcing a fix. Call finish when done.`;
}

/** Resolve a model-supplied path inside the repo, or throw. */
function repoPath(p: string): string {
  const rel = normalize(String(p)).replace(/^\/+/, "");
  if (rel === ".." || rel.startsWith("../")) throw new Error(`path ${p} is outside the repo`);
  return `${REPO_DIR}/${rel}`;
}

type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

async function runTool(box: Box, call: ToolUse, input: FixerInput): Promise<{ result: ToolResult; finish?: string }> {
  const args = call.input as Record<string, string>;
  const ok = (content: string): ToolResult => ({ type: "tool_result", tool_use_id: call.id, content });
  try {
    switch (call.name) {
      case "read_file":
        return { result: ok(clip(await box.readFile(repoPath(args.path)), 40_000)) };
      case "write_file":
        await box.writeFile(repoPath(args.path), args.content);
        return { result: ok(`wrote ${args.path}`) };
      case "run": {
        const r = await box.exec(args.command, { timeoutSeconds: TEST_TIMEOUT_SECONDS });
        return { result: ok(`exit code: ${r.exitCode}\n${clip(r.stdout + r.stderr)}`) };
      }
      case "finish":
        return { result: ok("done"), finish: args.summary ?? "" };
      default:
        throw new Error(`unknown tool ${call.name}`);
    }
  } catch (e) {
    return { result: { type: "tool_result", tool_use_id: call.id, content: String((e as Error).message ?? e), is_error: true } };
  }
}

function describe(call: ToolUse): string {
  const a = call.input as Record<string, string>;
  if (call.name === "run") return `$ ${a.command}`;
  if (call.name === "finish") return `finish: ${a.summary}`;
  return `${call.name} ${a.path}`;
}

/** Tool loop: the model reads, edits and runs tests inside this hypothesis's box. */
export async function runFixer(llm: Llm, box: Box, input: FixerInput): Promise<FixerResult> {
  const maxSteps = input.maxSteps ?? 15;
  const messages: Msg[] = [{ role: "user", content: `Bug report:\n${input.bug}\n\nTest command: ${input.testCmd}\nStart by looking at ${input.hypothesis.location}.` }];
  let summary = "";
  let steps = 0;
  while (steps < maxSteps && !input.signal?.aborted) {
    const reply = await llm.send({ system: system(input), messages, tools: TOOLS, signal: input.signal });
    steps++;
    messages.push({ role: "assistant", content: reply.content });
    const text = replyText(reply);
    if (text) summary = text;
    const calls = reply.content.filter((b): b is ToolUse => b.type === "tool_use");
    if (calls.length === 0) return { steps, summary, finished: false };

    const results: ToolResult[] = [];
    let finish: string | undefined;
    for (const call of calls) {
      input.log(describe(call));
      const r = await runTool(box, call, input);
      results.push(r.result);
      if (r.finish !== undefined) finish = r.finish;
    }
    messages.push({ role: "user", content: results });
    if (finish !== undefined) return { steps, summary: finish, finished: true };
  }
  return { steps, summary: summary || "stopped before finishing", finished: false };
}
