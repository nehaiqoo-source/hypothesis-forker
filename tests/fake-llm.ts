import type { Llm, LlmRequest, Reply } from "../src/llm.ts";

let n = 0;

function reply(content: unknown[], stop: string): Reply {
  return {
    id: `msg_${++n}`,
    type: "message",
    role: "assistant",
    model: "fake",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  } as unknown as Reply;
}

export function textReply(text: string): Reply {
  return reply([{ type: "text", text }], "end_turn");
}

export function toolReply(...calls: Array<{ name: string; input: Record<string, unknown> }>): Reply {
  return reply(
    calls.map((c) => ({ type: "tool_use", id: `tu_${++n}`, name: c.name, input: c.input })),
    "tool_use",
  );
}

/**
 * Replies come from a per-request router so parallel callers (one fixer per hypothesis)
 * each get their own script. The router sees the request and returns the next reply.
 */
export function routedLlm(route: (req: LlmRequest) => Reply): Llm & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    calls,
    async send(req) {
      const { signal: _signal, ...rest } = req;
      calls.push(structuredClone(rest));
      return route(req);
    },
  };
}

/** Replies in order, one per call. */
export function scriptedLlm(replies: Reply[]): Llm & { calls: LlmRequest[] } {
  let i = 0;
  return routedLlm(() => {
    const r = replies[i++];
    if (!r) throw new Error("scriptedLlm: out of replies");
    return r;
  });
}
