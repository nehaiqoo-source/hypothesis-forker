// A scripted stand-in for Claude, used by HF_REHEARSAL=1 to try the web app for free.
// It plays out the buggy-cart demo: one hypothesis fixes the bug, the others rule themselves out.
import { readFileSync } from "node:fs";
import type { Llm, LlmRequest, Reply } from "../src/llm.ts";

const HYPS = [
  { title: "Percentage discount is computed before the coupon", location: "src/cart.js: cartTotal", reasoning: "Rule 3 says the coupon comes off first." },
  { title: "Discount cap applied to the wrong amount", location: "src/cart.js: MAX_DISCOUNT clamp", reasoning: "The clamp may cover the coupon too." },
  { title: "Rounding error in money.js", location: "src/money.js: round2", reasoning: "Float drift could shift cents." },
  { title: "The test expectation is wrong", location: "test/cart.test.js", reasoning: "Maybe 162 is not what the policy says." },
];

/** The demo's cart.js with the coupon applied first. */
function fixedCart(): string {
  const src = readFileSync(new URL("../demo/buggy-cart/src/cart.js", import.meta.url), "utf8");
  return src.replace(
    /  const discount = [^\n]+\n  let total = subtotal - discount;\n  if \(coupon\) total -= coupon\.amount;\n/,
    "  const afterCoupon = coupon ? subtotal - coupon.amount : subtotal;\n  const discount = Math.min((afterCoupon * discountPercent) / 100, MAX_DISCOUNT);\n  const total = afterCoupon - discount;\n",
  );
}
let id = 0;
const reply = (content: Reply["content"], stop: Reply["stop_reason"]): Reply =>
  ({ id: `msg_${++id}`, type: "message", role: "assistant", model: "rehearsal", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }) as unknown as Reply;
const tool = (name: string, input: Record<string, unknown>) => reply([{ type: "tool_use", id: `tu_${++id}`, name, input } as never], "tool_use");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function rehearsalLlm(): Llm {
  return {
    async send(req: LlmRequest): Promise<Reply> {
      await sleep(600 + Math.random() * 900);
      if (!req.tools) return reply([{ type: "text", text: JSON.stringify(HYPS) } as never], "end_turn");
      const step = (req.messages.length + 1) / 2;
      const h = HYPS.findIndex((x) => req.system.includes(x.title));
      if (h === 0) {
        if (step === 1) return tool("read_file", { path: "src/cart.js" });
        if (step === 2) return tool("run", { command: "npm test 2>&1 | tail -12" });
        if (step === 3) return tool("write_file", { path: "src/cart.js", content: fixedCart() });
        if (step === 4) return tool("run", { command: "npm test 2>&1 | tail -6" });
        return tool("finish", { summary: "Confirmed: cartTotal took the percentage off the full subtotal and only then subtracted the coupon. It now subtracts the coupon first and applies the capped percentage to what is left. All 6 tests pass." });
      }
      const reads = ["src/cart.js", "src/money.js", "test/cart.test.js"];
      if (step === 1) return tool("read_file", { path: reads[(h + 2) % 3] });
      if (step === 2) return tool("run", { command: "npm test 2>&1 | tail -20" });
      return tool("finish", { summary: `Ruled out: ${HYPS[h].title.toLowerCase()} is not the cause. The failing case uses round numbers, and the gap (160 vs 162) comes from applying the percentage before the coupon. No change made.` });
    },
  };
}
