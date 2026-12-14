import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/orchestrate.ts";
import { localFactory, runLocal } from "../src/local-box.ts";
import { routedLlm, textReply, toolReply } from "./fake-llm.ts";

const demo = fileURLToPath(new URL("../demo/buggy-cart", import.meta.url));

const HYPS = [
  { title: "Rounding error in round2", location: "src/money.js", reasoning: "float drift" },
  { title: "Coupon applied after discount", location: "src/cart.js:20", reasoning: "policy says coupon first" },
];

test("end to end on the demo repo: right hypothesis wins, wrong one loses, patch applies", async () => {
  const fixedCart = (await readFile(join(demo, "src/cart.js"), "utf8")).replace(
    /  const discount = [^\n]+\n  let total = subtotal - discount;\n  if \(coupon\) total -= coupon\.amount;\n/,
    "  const afterCoupon = coupon ? subtotal - coupon.amount : subtotal;\n  const discount = Math.min((afterCoupon * discountPercent) / 100, MAX_DISCOUNT);\n  const total = afterCoupon - discount;\n",
  );
  assert.ok(fixedCart.includes("afterCoupon"), "fixture regex must match the demo source");

  const llm = routedLlm((req) => {
    if (!req.tools) return textReply(JSON.stringify(HYPS));
    const first = req.messages.length === 1;
    if (req.system.includes("Coupon applied after discount"))
      return first ? toolReply({ name: "write_file", input: { path: "src/cart.js", content: fixedCart } }) : toolReply({ name: "finish", input: { summary: "coupon first" } });
    // the rounding agent "fixes" money.js in a way that changes nothing about the failure
    return first
      ? toolReply({ name: "write_file", input: { path: "src/money.js", content: "export const round2 = (x) => Number(x.toFixed(2));\nexport const sum = (v) => round2(v.reduce((a, b) => a + b, 0));\n" } })
      : toolReply({ name: "finish", input: { summary: "used toFixed" } });
  });

  const out = await mkdtemp(join(tmpdir(), "hf-out-"));
  const res = await run(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))), llm, {
    repoDir: demo, bug: "total off with coupon + discount", testCmd: "npm test", n: 2, outDir: out, firstWins: false,
  }, () => {});

  assert.equal(res.status, "fixed");
  assert.equal(res.winner, "h2");
  const h1 = res.outcomes.find((o) => o.hypothesis.id === "h1")!;
  assert.equal(h1.verdict?.passed, false);
  assert.match(res.failingOutput, /coupon comes off before the percentage discount/);

  // the patch applies cleanly to a fresh copy of the user's repo and makes its tests pass
  const copy = await mkdtemp(join(tmpdir(), "hf-apply-"));
  await cp(demo, copy, { recursive: true });
  const git = (args: string[]) => runLocal("git", args, { cwd: copy });
  assert.equal((await git(["init", "-q"])).exitCode, 0);
  const applied = await git(["apply", join(res.outPath, "fix.patch")]);
  assert.equal(applied.exitCode, 0, applied.stderr);
  const t = await runLocal("npm", ["test"], { cwd: copy });
  assert.equal(t.exitCode, 0, t.stdout);

  // demo repo itself untouched
  assert.ok(!(await readFile(join(demo, "src/cart.js"), "utf8")).includes("afterCoupon"));
});
