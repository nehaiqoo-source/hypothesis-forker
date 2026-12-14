import Anthropic from "@anthropic-ai/sdk";

export type Msg = Anthropic.Beta.BetaMessageParam;
export type Tool = Anthropic.Beta.BetaTool;
export type Reply = Anthropic.Beta.BetaMessage;

export const DEFAULT_MODEL = "claude-opus-5-5";

const FALLBACK_MODELS = ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"];

/** Server-side refusal fallback, for the models that have it (not Haiku 5.5). */
export function fallbackParams(model: string): { betas?: string[]; fallbacks?: "default" } {
  return FALLBACK_MODELS.includes(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {};
}

export interface LlmRequest {
  system: string;
  messages: Msg[];
  tools?: Tool[];
  maxTokens?: number;
  /** Cancels the in-flight request (Ctrl-C, or another hypothesis won). */
  signal?: AbortSignal;
}

/** The one call the agent code needs; tests swap in a scripted fake. */
export interface Llm {
  send(req: LlmRequest): Promise<Reply>;
}

/**
 * Claude over the Messages API. The agent loop lives in this process and its tools run
 * in Archil sandboxes, so the loop is hand-written rather than a hosted agent.
 */
export function anthropicLlm(model: string = DEFAULT_MODEL, apiKey?: string): Llm {
  const client = new Anthropic(apiKey ? { apiKey } : {});
  return {
    async send(req) {
      const reply = await client.beta.messages.create({
        model,
        max_tokens: req.maxTokens ?? 16000,
        system: req.system,
        messages: req.messages,
        tools: req.tools,
        output_config: { effort: "high" },
        // On a policy decline, the API retries the same request on a fallback model.
        ...fallbackParams(model),
      }, { signal: req.signal });
      if (reply.stop_reason === "refusal") {
        throw new Error(`model declined the request (${reply.stop_details?.category ?? "no category"})`);
      }
      return reply;
    },
  };
}

/** Concatenated text blocks of a reply. */
export function replyText(reply: Reply): string {
  return reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
}
