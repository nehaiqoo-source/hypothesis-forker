import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type Event, type RunOptions } from "../src/orchestrate.ts";
import { localFactory } from "../src/local-box.ts";
import type { Box, BoxFactory } from "../src/box.ts";
import { fixtureRepo, llm } from "./fixtures.ts";
import { routedLlm } from "./fake-llm.ts";
import type { Reply } from "../src/llm.ts";

/** Wraps a factory so the test can see every box created and deleted, and make fork fail. */
function tracked(inner: BoxFactory, opts: { failForkAfter?: number } = {}) {
  const created: string[] = [];
  const deleted: string[] = [];
  let forks = 0;
  const wrap = (box: Box): Box => ({
    id: box.id,
    exec: (c, o) => box.exec(c, o),
    readFile: (p) => box.readFile(p),
    writeFile: (p, c) => box.writeFile(p, c),
    uploadTar: (t, d) => box.uploadTar(t, d),
    stop: () => box.stop(),
    async fork(name) {
      if (opts.failForkAfter !== undefined && forks++ >= opts.failForkAfter) throw new Error("fork exploded");
      const child = wrap(await box.fork(name));
      created.push(child.id);
      return child;
    },
    async delete() {
      deleted.push(box.id);
      await box.delete();
    },
  });
  return {
    created,
    deleted,
    factory: {
      async create(name: string) {
        const b = wrap(await inner.create(name));
        created.push(b.id);
        return b;
      },
    } satisfies BoxFactory,
  };
}

async function opts(repoDir: string, extra: Partial<RunOptions> = {}): Promise<RunOptions> {
  return { repoDir, bug: "check fails", testCmd: "bash test/check.sh", n: 2, outDir: await mkdtemp(join(tmpdir(), "hf-out-")), firstWins: false, ...extra };
}

const exists = (p: string) => access(p).then(() => true, () => false);

test("fixes bug and writes fix.patch + report.md", async () => {
  const repo = await fixtureRepo();
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))));
  const events: string[] = [];
  const res = await run(t.factory, llm(), await opts(repo), (e) => "text" in e && events.push(e.text));
  assert.equal(res.status, "fixed");
  assert.equal(res.winner, "h1");
  assert.equal(res.outcomes.length, 2);
  assert.match(await readFile(join(res.outPath, "fix.patch"), "utf8"), /\+good/);
  const report = await readFile(join(res.outPath, "report.md"), "utf8");
  assert.ok(report.includes("Wrong value") && report.includes("Red herring"));
  assert.ok(await exists(join(res.outPath, "hypotheses.json")));
  assert.deepEqual((await readdir(join(res.outPath, "logs"))).sort(), ["h1.log", "h2.log"]);
  // user's repo untouched
  assert.equal(await readFile(join(repo, "value.txt"), "utf8"), "bad");
  // 1 base + 2 forks created, all deleted, forks before base
  assert.equal(t.created.length, 3);
  assert.deepEqual([...t.deleted].sort(), [...t.created].sort());
  assert.equal(t.deleted.at(-1), t.created[0]);
});

test("nothing_to_fix when tests already pass", async () => {
  const repo = await fixtureRepo("good");
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))));
  const l = llm();
  const res = await run(t.factory, l, await opts(repo), () => {});
  assert.equal(res.status, "nothing_to_fix");
  assert.equal(t.created.length, 1);
  assert.equal(l.calls.length, 0);
  assert.deepEqual(t.deleted, t.created);
});

test("not_fixed writes report without fix.patch", async () => {
  const repo = await fixtureRepo();
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))));
  const res = await run(t.factory, llm(false), await opts(repo), () => {});
  assert.equal(res.status, "not_fixed");
  assert.equal(res.winner, undefined);
  assert.ok(await exists(join(res.outPath, "report.md")));
  assert.equal(await exists(join(res.outPath, "fix.patch")), false);
});

test("deletes all boxes when a fork throws", async () => {
  const repo = await fixtureRepo();
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))), { failForkAfter: 1 });
  await assert.rejects(run(t.factory, llm(), await opts(repo), () => {}), /fork exploded/);
  assert.equal(t.created.length, 2); // base + the one fork that succeeded
  assert.deepEqual([...t.deleted].sort(), [...t.created].sort());
});

test("a fixer that throws is recorded as an error, others still run", async () => {
  const repo = await fixtureRepo();
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))));
  const base = llm();
  const l = routedLlm((req) => {
    if (req.tools && req.system.includes("Red herring")) throw new Error("rate limited");
    return base.send(req) as unknown as Reply; // async send flattens the promise
  });
  const res = await run(t.factory, l, await opts(repo), () => {});
  assert.equal(res.status, "fixed");
  const h2 = res.outcomes.find((o) => o.hypothesis.id === "h2");
  assert.match(h2?.error ?? "", /rate limited/);
});

test("with firstWins, agents stopped by the winner are not judged", async () => {
  const repo = await fixtureRepo();
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))));
  const base = llm();
  const l = routedLlm((req) => {
    const r = base.send(req);
    // slow down the loser so the winner finishes first
    if (req.tools && req.system.includes("Red herring")) return new Promise((ok) => setTimeout(() => ok(r), 300)) as unknown as Reply;
    return r as unknown as Reply;
  });
  const res = await run(t.factory, l, await opts(repo, { firstWins: true }), () => {});
  assert.equal(res.winner, "h1");
  const h2 = res.outcomes.find((o) => o.hypothesis.id === "h2")!;
  assert.equal(h2.verdict, undefined);
  assert.match(h2.error ?? "", /stopped/);
});

test("live log says 'no change' for an agent that changed nothing", async () => {
  const repo = await fixtureRepo();
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))));
  const lines: string[] = [];
  await run(t.factory, llm(), await opts(repo), (e) => e.type === "h" && e.id === "h2" && lines.push(e.text));
  assert.ok(lines.some((l) => /no change/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /tests fail/.test(l)), lines.join("\n"));
});

test("emits structured hypotheses and verdict events, and uses the given stamp", async () => {
  const repo = await fixtureRepo();
  const t = tracked(localFactory(await mkdtemp(join(tmpdir(), "hf-boxes-"))));
  const events: Event[] = [];
  const o = await opts(repo, { stamp: "2026-12-15T10-00-00-000Z" });
  const res = await run(t.factory, llm(), o, (e) => events.push(e));
  assert.equal(res.outPath, join(o.outDir, "2026-12-15T10-00-00-000Z"));
  const hy = events.find((e) => e.type === "hypotheses");
  assert.ok(hy && hy.type === "hypotheses");
  assert.deepEqual(hy.list.map((h) => h.title), ["Wrong value", "Red herring"]);
  const verdicts = events.filter((e) => e.type === "verdict").map((e) => e.type === "verdict" && `${e.id}:${e.kind}`).sort();
  assert.deepEqual(verdicts, ["h1:winner", "h2:no_change"]);
  const keys = events.filter((e) => e.type === "phase").map((e) => e.type === "phase" && e.key);
  for (const k of ["create", "install", "test", "hypothesize", "fork", "race", "cleanup"]) assert.ok(keys.includes(k as never), `phase ${k}`);
  // hypothesis titles are no longer sent as per-agent log lines
  assert.ok(!events.some((e) => e.type === "h" && e.text.startsWith("Wrong value")));
});
