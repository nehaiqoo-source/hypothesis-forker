import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherContext, hypothesize, parseHypotheses } from "../src/hypothesize.ts";
import { localFactory } from "../src/local-box.ts";
import { REPO_DIR } from "../src/box.ts";
import { scriptedLlm, textReply } from "./fake-llm.ts";

const two = [
  { title: "Rounding", location: "src/cart.js:10", reasoning: "toFixed too early" },
  { title: "Coupon order", location: "src/cart.js:20", reasoning: "coupon after cap" },
];

test("parses plain JSON array", () => {
  const hs = parseHypotheses(JSON.stringify(two), 4);
  assert.equal(hs.length, 2);
  assert.equal(hs[1].title, "Coupon order");
});

test("parses JSON inside code fence with prose around it", () => {
  const text = "Here are my ideas:\n```json\n" + JSON.stringify(two) + "\n```\nGood luck!";
  assert.equal(parseHypotheses(text, 4).length, 2);
});

test("truncates to n and assigns ids h1..hn", () => {
  const hs = parseHypotheses(JSON.stringify([...two, ...two, ...two]), 3);
  assert.deepEqual(hs.map((h) => h.id), ["h1", "h2", "h3"]);
});

test("throws on zero hypotheses", () => {
  assert.throws(() => parseHypotheses("[]", 4), /no hypotheses/);
  assert.throws(() => parseHypotheses("I am not sure.", 4), /no hypotheses/);
});

test("hypothesize sends bug, context and failing output, returns parsed list", async () => {
  const llm = scriptedLlm([textReply(JSON.stringify(two))]);
  const hs = await hypothesize(llm, { bug: "total wrong", context: "CTX", failingOutput: "FAIL x", n: 2 });
  assert.equal(hs.length, 2);
  const sent = JSON.stringify(llm.calls[0].messages);
  for (const s of ["total wrong", "CTX", "FAIL x"]) assert.ok(sent.includes(s), s);
});

test("gatherContext skips node_modules and .git", async () => {
  const box = await localFactory(await mkdtemp(join(tmpdir(), "hf-"))).create("b");
  await box.writeFile(`${REPO_DIR}/src/cart.js`, "export const total = 1;");
  await box.writeFile(`${REPO_DIR}/node_modules/dep/index.js`, "SECRET_DEP");
  await box.writeFile(`${REPO_DIR}/.git/config`, "SECRET_GIT");
  const ctx = await gatherContext(box);
  assert.ok(ctx.includes("src/cart.js"));
  assert.ok(ctx.includes("export const total = 1;"));
  assert.ok(!ctx.includes("SECRET_DEP"));
  assert.ok(!ctx.includes("SECRET_GIT"));
});

test("gatherContext respects maxBytes", async () => {
  const box = await localFactory(await mkdtemp(join(tmpdir(), "hf-"))).create("b");
  for (let i = 0; i < 20; i++) await box.writeFile(`${REPO_DIR}/f${i}.js`, "x".repeat(1000));
  const ctx = await gatherContext(box, 5000);
  assert.ok(ctx.length <= 6000, `length ${ctx.length}`);
});
