import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { BoxFactory } from "./box.ts";
import type { Llm } from "./llm.ts";
import { run, type Event } from "./orchestrate.ts";
import { parseGithubUrl, resolveRepo } from "./repo-source.ts";

export interface ServerOptions {
  port: number;
  host?: string;
  outDir: string;
  uiDir: string;
  makeFactory: () => BoxFactory;
  makeLlm: (model: string) => Llm;
  keys: { archil: boolean; anthropic: boolean };
  demo: { repo: string; bug: string; test: string };
  models?: { id: string; label: string }[];
  /** Where GitHub repos are cloned (default: the OS temp folder). */
  workDir?: string;
  /**
   * Set when the app is on the internet (behind an HTTPS proxy): runs need the access code,
   * only GitHub repos and the demo are accepted, and at most dailyRuns start per UTC day.
   */
  publicSite?: {
    host: string;
    accessCode: string;
    dailyRuns: number;
    /** Sites (https://…) whose pages may call this API from the browser, e.g. the page on Vercel. */
    corsOrigins?: string[];
  };
}

export type DoneEvent = {
  type: "done";
  status: "fixed" | "not_fixed" | "nothing_to_fix" | "stopped" | "error";
  winner?: string;
  patch?: string;
  failingOutput?: string;
  error?: string;
};
export type ServerEvent = (Event | DoneEvent | { type: "start"; repo: string; bug: string; test: string; model: string; n: number }) & { t?: number };

interface RunMeta {
  id: string;
  repo: string;
  bug: string;
  test: string;
  model: string;
  n: number;
  status: DoneEvent["status"] | "running";
  winner?: string;
  events: ServerEvent[];
}

interface LiveRun {
  meta: RunMeta;
  started: number;
  listeners: Set<ServerResponse>;
  abort: AbortController;
}

const DEFAULT_MODELS = [
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (cheapest)" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 (strongest)" },
];
/** The models to offer: all of them, or only the comma-separated ids given (e.g. from HF_MODELS). */
export function pickModels(list: string | undefined): { id: string; label: string }[] {
  const ids = (list ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!ids.length) return DEFAULT_MODELS;
  const picked = DEFAULT_MODELS.filter((m) => ids.includes(m.id));
  if (!picked.length) throw new Error(`no known model in "${list}"; use one of ${DEFAULT_MODELS.map((m) => m.id).join(", ")}`);
  return picked;
}
const ID = /^[0-9TZ-]+$/;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "send JSON (content-type: application/json)");
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new HttpError(413, "request too large");
  }
  try {
    const v = JSON.parse(raw || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {}
  throw new HttpError(400, "body is not a JSON object");
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const digest = (v: string) => createHash("sha256").update(v).digest();
const today = () => new Date().toISOString().slice(0, 10);

export async function startServer(opts: ServerOptions): Promise<{ url: string; close: () => Promise<void> }> {
  await mkdir(opts.outDir, { recursive: true });
  const runs = new Map<string, LiveRun>();
  let active: string | undefined;
  const models = opts.models ?? DEFAULT_MODELS;
  const pub = opts.publicSite;
  if (pub && pub.accessCode.length < 8) throw new Error("the access code must be at least 8 characters");
  const codeDigest = pub ? digest(pub.accessCode) : undefined;
  const checkCode = async (body: Record<string, unknown>) => {
    if (!codeDigest) return;
    if (timingSafeEqual(digest(str(body.accessCode)), codeDigest)) return;
    await new Promise((r) => setTimeout(r, 500)); // slows down guessing
    throw new HttpError(401, "wrong or missing access code");
  };
  let day = today();
  let usedToday = 0;
  if (pub) usedToday = (await readdir(opts.outDir).catch(() => [])).filter((d) => ID.test(d) && d.startsWith(day)).length;
  const countToday = () => {
    if (today() !== day) {
      day = today();
      usedToday = 0;
    }
    return usedToday;
  };

  const metaPath = (id: string) => join(opts.outDir, id, "run.json");
  const saveMeta = async (m: RunMeta) => {
    await mkdir(join(opts.outDir, m.id), { recursive: true });
    await writeFile(metaPath(m.id), JSON.stringify(m));
  };
  const loadMeta = async (id: string): Promise<RunMeta | undefined> => {
    if (!ID.test(id)) return undefined;
    if (runs.has(id)) return runs.get(id)!.meta;
    try {
      return JSON.parse(await readFile(metaPath(id), "utf8"));
    } catch {
      return undefined;
    }
  };

  function emit(live: LiveRun, ev: ServerEvent): void {
    const e = { ...ev, t: Date.now() - live.started };
    live.meta.events.push(e);
    for (const res of live.listeners) {
      res.write(`data: ${JSON.stringify(e)}\n\n`);
      if (e.type === "done") res.end();
    }
    if (e.type === "done") live.listeners.clear();
  }

  async function startRun(body: Record<string, unknown>): Promise<string> {
    const repo = str(body.repo);
    const bug = str(body.bug);
    const test = str(body.test);
    const setup = str(body.setup) || undefined;
    const model = str(body.model) || models[0].id;
    const n = body.n === undefined ? 4 : Number(body.n);
    if (!repo) throw new HttpError(400, "repo is required: a local folder or a github.com URL");
    if (!bug) throw new HttpError(400, "describe the bug");
    if (!test) throw new HttpError(400, "the test command is required, e.g. npm test");
    if (!Number.isInteger(n) || n < 1 || n > 4) throw new HttpError(400, "hypotheses must be 1 to 4 (the Archil free plan runs 5 sandboxes at once)");
    if (!models.some((m) => m.id === model)) throw new HttpError(400, `unknown model ${model}`);
    if (pub) {
      if (repo !== opts.demo.repo && !parseGithubUrl(repo)) throw new HttpError(400, "this server only takes public GitHub repos (github.com/owner/repo) or the demo bug");
      if (countToday() >= pub.dailyRuns) throw new HttpError(429, `today's limit of ${pub.dailyRuns} runs is used up; try again tomorrow (UTC)`);
    }
    if (active) throw new HttpError(409, "a run is already going; stop it or wait for it to finish");

    const source = await resolveRepo(repo, { workDir: opts.workDir ?? tmpdir() }).catch((e) => {
      throw new HttpError(400, (e as Error).message);
    });
    if (active) {
      await source.cleanup?.();
      throw new HttpError(409, "a run is already going; stop it or wait for it to finish");
    }

    const id = new Date().toISOString().replace(/[:.]/g, "-");
    const live: LiveRun = {
      meta: { id, repo, bug, test, model, n, status: "running", events: [] },
      started: Date.now(),
      listeners: new Set(),
      abort: new AbortController(),
    };
    runs.set(id, live);
    active = id;
    if (pub) {
      countToday();
      usedToday++;
    }
    emit(live, { type: "start", repo, bug, test, model, n });

    void (async () => {
      let done: DoneEvent;
      try {
        const res = await run(
          opts.makeFactory(),
          opts.makeLlm(model),
          { repoDir: source.dir, bug, testCmd: test, setupCmd: setup, n, outDir: opts.outDir, firstWins: false, signal: live.abort.signal, stamp: id },
          (e) => emit(live, e),
        );
        const patch = res.winner ? await readFile(join(res.outPath, "fix.patch"), "utf8").catch(() => undefined) : undefined;
        done = { type: "done", status: live.abort.signal.aborted && !res.winner ? "stopped" : res.status, winner: res.winner, patch, failingOutput: res.failingOutput };
      } catch (e) {
        done = live.abort.signal.aborted ? { type: "done", status: "stopped" } : { type: "done", status: "error", error: String((e as Error).message ?? e) };
      }
      live.meta.status = done.status;
      live.meta.winner = done.winner;
      emit(live, done);
      await saveMeta(live.meta).catch(() => {});
      await source.cleanup?.().catch(() => {});
      runs.delete(id);
      if (active === id) active = undefined;
    })();
    return id;
  }

  async function listRuns() {
    const dirs = (await readdir(opts.outDir).catch(() => [])).filter((d) => ID.test(d)).sort().reverse();
    const out = [];
    for (const id of dirs) {
      const m = await loadMeta(id);
      if (m) out.push({ id: m.id, repo: m.repo, bug: m.bug, model: m.model, status: m.status, winner: m.winner });
    }
    if (active && !dirs.includes(active)) {
      const m = runs.get(active)!.meta;
      out.unshift({ id: m.id, repo: m.repo, bug: m.bug, model: m.model, status: m.status, winner: m.winner });
    }
    return out;
  }

  let allowedHosts: string[] = [];
  let allowedOrigins: string[] = [];
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Only answer to our own address: a website that rebinds its domain to 127.0.0.1 gets nothing.
    if (!allowedHosts.includes(req.headers.host ?? "")) return sendJson(res, 403, { error: "unexpected Host header" });
    const origin = req.headers.origin;
    const crossSite = origin !== undefined && (pub?.corsOrigins ?? []).includes(origin);
    if (crossSite) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      if (!crossSite) return sendJson(res, 403, { error: "cross-origin request refused" });
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
      });
      return void res.end();
    }
    if (req.method !== "GET" && origin !== undefined && !crossSite && !allowedOrigins.includes(origin))
      return sendJson(res, 403, { error: "cross-origin request refused" });
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(await readFile(join(opts.uiDir, "index.html")));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/config")
      return sendJson(res, 200, {
        keys: opts.keys,
        demo: opts.demo,
        models,
        active: active ?? null,
        ...(pub && { access: { codeRequired: true, dailyRuns: pub.dailyRuns, usedToday: countToday() } }),
      });
    if (url.pathname === "/api/runs") {
      if (req.method === "GET") return sendJson(res, 200, await listRuns());
      if (req.method === "POST") {
        const body = await readJson(req);
        await checkCode(body);
        return sendJson(res, 201, { id: await startRun(body) });
      }
    }
    if (parts[0] === "api" && parts[1] === "runs" && parts[2]) {
      const id = parts[2];
      if (req.method === "GET" && parts[3] === "events") {
        const live = runs.get(id);
        const meta = live?.meta ?? (await loadMeta(id));
        if (!meta) return sendJson(res, 404, { error: "no such run" });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        for (const e of meta.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
        if (live && meta.status === "running") {
          live.listeners.add(res);
          req.on("close", () => live.listeners.delete(res));
        } else res.end();
        return;
      }
      if (req.method === "POST" && parts[3] === "stop") {
        await checkCode(await readJson(req));
        const live = runs.get(id);
        if (!live) return sendJson(res, 404, { error: "no running run with that id" });
        live.abort.abort();
        return sendJson(res, 202, { stopping: true });
      }
    }
    sendJson(res, 404, { error: "not found" });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: String((e as Error).message ?? e) });
      else res.end();
    });
  });
  await new Promise<void>((ok) => server.listen(opts.port, opts.host ?? "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  allowedOrigins = allowedHosts.map((h) => `http://${h}`);
  if (pub) {
    allowedHosts.push(pub.host);
    allowedOrigins.push(`https://${pub.host}`);
  }
  return {
    url: `http://${opts.host ?? "127.0.0.1"}:${port}`,
    close: async () => {
      for (const live of runs.values()) live.abort.abort();
      while (active) await new Promise((r) => setTimeout(r, 20));
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
