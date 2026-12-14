import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { localFactory } from "../src/local-box.ts";
import { REPO_DIR } from "../src/box.ts";

async function newFactory() {
  return localFactory(await mkdtemp(join(tmpdir(), "hf-test-")));
}

test("exec returns stdout and exit code", async () => {
  const box = await (await newFactory()).create("b");
  const r = await box.exec("echo hi; exit 3");
  assert.equal(r.exitCode, 3);
  assert.equal(r.stdout, "hi\n");
});

test("exec runs in REPO_DIR by default", async () => {
  const box = await (await newFactory()).create("b");
  await box.writeFile(`${REPO_DIR}/marker.txt`, "x");
  const r = await box.exec("cat marker.txt");
  assert.equal(r.stdout, "x");
});

test("write then read round-trips", async () => {
  const box = await (await newFactory()).create("b");
  await box.writeFile("/work/repo/deep/a.txt", "hello");
  assert.equal(await box.readFile("/work/repo/deep/a.txt"), "hello");
});

test("fork is isolated", async () => {
  const base = await (await newFactory()).create("b");
  await base.writeFile("/work/repo/a.txt", "1");
  const child = await base.fork("c");
  await child.writeFile("/work/repo/a.txt", "2");
  assert.equal(await base.readFile("/work/repo/a.txt"), "1");
  assert.equal(await child.readFile("/work/repo/a.txt"), "2");
  assert.notEqual(child.id, base.id);
});

test("uploadTar extracts into destDir", async () => {
  const src = await mkdtemp(join(tmpdir(), "hf-src-"));
  await mkdir(join(src, "lib"));
  await writeFile(join(src, "lib", "x.js"), "42");
  const tgz = execFileSync("tar", ["czf", "-", "-C", src, "."]);
  const box = await (await newFactory()).create("b");
  await box.uploadTar(new Uint8Array(tgz), REPO_DIR);
  assert.equal(await box.readFile(`${REPO_DIR}/lib/x.js`), "42");
});

test("delete removes the box", async () => {
  const box = await (await newFactory()).create("b");
  await box.writeFile("/work/repo/a.txt", "1");
  await box.delete();
  await assert.rejects(box.readFile("/work/repo/a.txt"));
});

test("exec does not leak the outer test runner's NODE_TEST_CONTEXT", async () => {
  const box = await (await newFactory()).create("b");
  const r = await box.exec('echo "ctx=${NODE_TEST_CONTEXT:-none}"');
  assert.equal(r.stdout, "ctx=none\n");
});

test("runLocal does not pass Claude or Archil keys to commands", async () => {
  const { runLocal: rl } = await import("../src/local-box.ts");
  process.env.ARCHIL_API_KEY = "secret-a";
  process.env.ANTHROPIC_API_KEY = "secret-b";
  try {
    const r = await rl("bash", ["-c", "echo \"[$ARCHIL_API_KEY][$ANTHROPIC_API_KEY]\""]);
    assert.equal(r.stdout.trim(), "[][]");
  } finally {
    delete process.env.ARCHIL_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
  }
});
