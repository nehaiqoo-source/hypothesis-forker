import { test } from "node:test";
import assert from "node:assert/strict";
import { fallbackParams } from "../src/llm.ts";

test("server-side fallbacks are sent for models that support them", () => {
  for (const m of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"])
    assert.deepEqual(fallbackParams(m), { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }, m);
});

test("no fallback params for Haiku 5.5 (no server-side fallback there)", () => {
  assert.deepEqual(fallbackParams("claude-haiku-5-5"), {});
});
