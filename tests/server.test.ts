import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type ServerOptions } from "../src/server.ts";
import { localFactory } from "../src/local-box.ts";
import type { Reply } from "../src/llm.ts";
import { routedLlm } from "./fake-llm.ts";
import { fixtureRepo, llm } from "./fixtures.ts";

async function server(extra: Partial<ServerOptions> = {}) {
  const uiDir = await mkdtemp(join(tmpdir(), "hf-ui-"));
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>HF page</title>");
  const boxes = await mkdtemp(join(tmpdir(), "hf-boxes-"));
  return startServer({
    port: 0,
    outDir: await mkdtemp(join(tmpdir(), "hf-out-")),
    uiDir,
    makeFactory: () => localFactory(boxes),
    makeLlm: () => llm(),
    keys: { archil: true, anthropic: false },
    demo: { repo: "/demo/repo", bug: "demo bug", test: "npm test" },
    ...extra,
  });
}

const post = (url: string, body: unknown, contentType = "application/json") =>
  fetch(url, { method: "POST", headers: { "content-type": contentType }, body: JSON.stringify(body) });

/** Reads a server-sent event stream until the server closes it. */
async function readEvents(url: string): Promise<any[]> {
  const text = await (await fetch(url)).text();
  return text.split("\n\n").filter((c) => c.startsWith("data: ")).map((c) => JSON.parse(c.slice(6)));
}

const runBody = (repo: string) => ({ repo, bug: "check fails", test: "bash test/check.sh", n: 2, model: "claude-haiku-5-5" });

test("serves the page and the config", async () => {
  const s = await server();
  try {
    const page = await fetch(s.url + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await page.text(), /HF page/);
    const cfg = await (await fetch(s.url + "/api/config")).json();
    assert.deepEqual(cfg.keys, { archil: true, anthropic: false });
    assert.equal(cfg.demo.bug, "demo bug");
  } finally {
    await s.close();
  }
});

test("runs a repo, streams events to the end, and keeps it in history", async () => {
  const s = await server();
  try {
    const repo = await fixtureRepo();
    const res = await post(s.url + "/api/runs", runBody(repo));
    assert.equal(res.status, 201);
    const { id } = await res.json();
    const events = await readEvents(`${s.url}/api/runs/${id}/events`);
    assert.ok(events.some((e) => e.type === "hypotheses"));
    assert.ok(events.every((e) => typeof e.t === "number" && e.t >= 0), "every event carries ms since start");
    const done = events.at(-1);
    assert.equal(done.type, "done");
    assert.equal(done.status, "fixed");
    assert.equal(done.winner, "h1");
    assert.match(done.patch, /\+good/);

    const list = await (await fetch(s.url + "/api/runs")).json();
    assert.equal(list[0].id, id);
    assert.equal(list[0].status, "fixed");
    assert.equal(list[0].bug, "check fails");

    const replay = await readEvents(`${s.url}/api/runs/${id}/events`);
    assert.equal(replay.length, events.length);
  } finally {
    await s.close();
  }
});

test("rejects posts that are not JSON, so other websites cannot start runs", async () => {
  const s = await server();
  try {
    const res = await post(s.url + "/api/runs", runBody("/x"), "text/plain");
    assert.equal(res.status, 415);
  } finally {
    await s.close();
  }
});

test("explains bad input", async () => {
  const s = await server();
  try {
    const noBug = await post(s.url + "/api/runs", { ...runBody(await fixtureRepo()), bug: " " });
    assert.equal(noBug.status, 400);
    assert.match((await noBug.json()).error, /bug/i);
    const badRepo = await post(s.url + "/api/runs", runBody("/definitely/not/here"));
    assert.equal(badRepo.status, 400);
    assert.match((await badRepo.json()).error, /not a folder/);
    const badN = await post(s.url + "/api/runs", { ...runBody(await fixtureRepo()), n: 9 });
    assert.equal(badN.status, 400);
  } finally {
    await s.close();
  }
});

test("allows one run at a time", async () => {
  const base = llm();
  const slow = routedLlm((req) => new Promise((ok) => setTimeout(() => ok(base.send(req)), 150)) as unknown as Reply);
  const s = await server({ makeLlm: () => slow });
  try {
    const first = await post(s.url + "/api/runs", runBody(await fixtureRepo()));
    assert.equal(first.status, 201);
    const second = await post(s.url + "/api/runs", runBody(await fixtureRepo()));
    assert.equal(second.status, 409);
    const { id } = await first.json();
    await readEvents(`${s.url}/api/runs/${id}/events`);
  } finally {
    await s.close();
  }
});

test("stop ends a running run and the stream reports it", async () => {
  const base = llm();
  const slow = routedLlm((req) => new Promise((ok) => setTimeout(() => ok(base.send(req)), 200)) as unknown as Reply);
  const s = await server({ makeLlm: () => slow });
  try {
    const { id } = await (await post(s.url + "/api/runs", runBody(await fixtureRepo()))).json();
    const stream = readEvents(`${s.url}/api/runs/${id}/events`);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await post(`${s.url}/api/runs/${id}/stop`, {})).status, 202);
    const done = (await stream).at(-1);
    assert.equal(done.type, "done");
    assert.notEqual(done.status, "fixed");
    assert.equal((await post(`${s.url}/api/runs/nope/stop`, {})).status, 404);
  } finally {
    await s.close();
  }
});

test("refuses requests for another host name, so a rebinding website cannot drive it", async () => {
  const s = await server();
  try {
    const port = new URL(s.url).port;
    const { request } = await import("node:http");
    const status = (headers: Record<string, string>, method = "GET", path = "/api/runs") =>
      new Promise<number>((ok, fail) => {
        const r = request({ host: "127.0.0.1", port, path, method, headers }, (res) => { res.resume(); ok(res.statusCode!); });
        r.on("error", fail);
        r.end(method === "POST" ? "{}" : undefined);
      });
    assert.equal(await status({ host: `evil.example:${port}` }), 403);
    assert.equal(await status({ host: `localhost:${port}` }), 200);
    assert.equal(await status({ host: `127.0.0.1:${port}`, origin: "http://evil.example", "content-type": "application/json" }, "POST"), 403);
  } finally {
    await s.close();
  }
});
