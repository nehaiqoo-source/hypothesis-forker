import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGithubUrl, resolveRepo } from "../src/repo-source.ts";

test("parseGithubUrl accepts repo URLs with or without https, .git or a trailing slash", () => {
  for (const u of ["https://github.com/acme/shop", "https://github.com/acme/shop.git", "github.com/acme/shop/", "https://www.github.com/acme/shop"])
    assert.deepEqual(parseGithubUrl(u), { owner: "acme", repo: "shop" }, u);
});

test("parseGithubUrl rejects other hosts and odd paths", () => {
  for (const u of ["https://gitlab.com/acme/shop", "https://github.com/acme", "https://github.com/acme/shop/tree/main", "/home/me/shop", "https://github.com/acme/sh op"])
    assert.equal(parseGithubUrl(u), null, u);
});

test("resolveRepo uses a local folder as is", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hf-src-"));
  const r = await resolveRepo(dir, { workDir: tmpdir() });
  assert.equal(r.dir, dir);
  assert.equal(r.cleanup, undefined);
});

test("resolveRepo explains a missing folder", async () => {
  await assert.rejects(resolveRepo("/definitely/not/here", { workDir: tmpdir() }), /not a folder/);
});

test("resolveRepo clones a GitHub URL into the work folder", async () => {
  const work = await mkdtemp(join(tmpdir(), "hf-work-"));
  const calls: string[][] = [];
  const r = await resolveRepo("github.com/acme/shop", {
    workDir: work,
    clone: async (url, dest) => {
      calls.push([url, dest]);
    },
  });
  assert.deepEqual(calls, [["https://github.com/acme/shop.git", r.dir]]);
  assert.ok(r.dir.startsWith(work));
  assert.ok(r.cleanup);
});
