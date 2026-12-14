// Live check of ArchilBox against a real Archil account. Needs ARCHIL_API_KEY.
import assert from "node:assert/strict";
import { archilFactory } from "../src/archil-box.ts";

const apiKey = process.env.ARCHIL_API_KEY;
if (!apiKey) {
  console.log("skipped: ARCHIL_API_KEY not set");
  process.exit(0);
}

const factory = archilFactory({
  apiKey,
  region: process.env.ARCHIL_REGION ?? "aws-us-east-1",
  image: "node:24-bookworm",
});

const base = await factory.create("hf-smoke-base");
let children: Awaited<ReturnType<typeof base.fork>>[] = [];
try {
  await base.writeFile("/work/repo/a.txt", "1");
  assert.equal(await base.readFile("/work/repo/a.txt"), "1");
  const r = await base.exec("cat a.txt && node --version && git --version");
  console.log(r.stdout.trim());
  assert.equal(r.exitCode, 0);
  await base.stop();
  // the orchestrator forks one stopped base several times at once
  children = await Promise.all([base.fork("hf-smoke-child-1"), base.fork("hf-smoke-child-2")]);
  await children[0].writeFile("/work/repo/a.txt", "2");
  assert.equal(await children[0].readFile("/work/repo/a.txt"), "2");
  assert.equal(await children[1].readFile("/work/repo/a.txt"), "1");
  console.log("smoke ok: create, write, read, exec, stop, 2 concurrent forks isolated");
} finally {
  for (const c of children) await c.delete();
  await base.delete();
  console.log("cleaned up");
}
