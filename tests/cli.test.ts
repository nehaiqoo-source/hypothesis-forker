import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runLocal } from "../src/local-box.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const node = (...args: string[]) => runLocal(process.execPath, [cli, ...args]);

test("--help prints usage and exits 0", async () => {
  const r = await node("--help");
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /--repo/);
  assert.match(r.stdout, /--local/);
});

test("missing --repo exits 2 with a message", async () => {
  const r = await node("--bug", "x", "--test", "npm test", "--local");
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /--repo/);
});

test("repo that does not exist exits 2", async () => {
  const r = await node("--repo", "/nope/nowhere", "--bug", "x", "--test", "npm test", "--local");
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /not a directory|does not exist/);
});

test("Archil mode without ARCHIL_API_KEY exits 2", async () => {
  const r = await runLocal("env", ["-u", "ARCHIL_API_KEY", process.execPath, cli, "--repo", ".", "--bug", "x", "--test", "true"]);
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /ARCHIL_API_KEY/);
});

test("--hypotheses must be between 1 and 8", async () => {
  const r = await node("--repo", ".", "--bug", "x", "--test", "true", "--local", "-n", "0");
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /hypotheses/);
});

test("missing Claude credentials: exit 3 with a hint naming ANTHROPIC_API_KEY", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const repo = await mkdtemp(join(tmpdir(), "hf-cli-"));
  await writeFile(join(repo, "v.txt"), "bad");
  const out = await mkdtemp(join(tmpdir(), "hf-cli-out-"));
  const r = await runLocal("env", ["-u", "ANTHROPIC_API_KEY", "-u", "ANTHROPIC_AUTH_TOKEN", "HOME=" + repo, process.execPath, cli,
    "--local", "--repo", repo, "--bug", "x", "--test", "grep -q good v.txt", "--out", out]);
  assert.equal(r.exitCode, 3, r.stderr);
  assert.match(r.stderr, /ANTHROPIC_API_KEY/);
});

test("shellQuote keeps paths with spaces as one argument", async () => {
  const { shellQuote } = await import("../src/cli-util.ts");
  assert.equal(shellQuote("/a b/c"), "'/a b/c'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  const r = await runLocal("bash", ["-c", `printf '%s|' ${shellQuote("/x y/z")} ${shellQuote("it's")}`]);
  assert.equal(r.stdout, "/x y/z|it's|");
});
