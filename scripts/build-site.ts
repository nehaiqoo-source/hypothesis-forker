// Builds site/: the web page in replay mode with the recorded runs in recordings/ baked in.
// The hosted site runs nothing and needs no keys; it only replays what was recorded.
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const repoUrl = process.env.HF_REPO_URL ?? "https://github.com/nehaiqoo-source/hypothesis-forker";
const liveUrl = process.env.HF_LIVE_URL ?? "https://207-180-232-37.sslip.io";

const files = (await readdir(new URL("recordings/", root))).filter((f) => f.endsWith(".json")).sort().reverse();
const runs = [];
for (const f of files) {
  const r = JSON.parse(await readFile(new URL(`recordings/${f}`, root), "utf8"));
  runs.push({ id: r.id, repo: r.repo, bug: r.bug, model: r.model, status: r.status, winner: r.winner, events: r.events });
}
if (!runs.length) throw new Error("no recordings/*.json to bake into the site");

const page = await readFile(new URL("ui/index.html", root), "utf8");
const data = JSON.stringify({ repoUrl, liveUrl, runs }).replace(/</g, "\\u003c");
const marker = "<script>\nconst $ =";
if (!page.includes(marker)) throw new Error("could not find the page script to inject before");
const out = page.replace(marker, `<script>window.HF_STATIC = ${data};</script>\n${marker}`);

const site = fileURLToPath(new URL("site/", root));
await rm(site, { recursive: true, force: true });
await mkdir(site, { recursive: true });
await writeFile(new URL("site/index.html", root), out);
await cp(new URL("ui/assets/", root), new URL("site/assets/", root), { recursive: true });
console.log(`site/index.html: ${runs.length} recorded run(s), ${(out.length / 1024).toFixed(0)} KiB`);
