#!/usr/bin/env node
// Starts the Hypothesis Forker web app on http://127.0.0.1:4173 (PORT to change).
// HF_REHEARSAL=1 runs everything on local folders with a scripted model: free, for trying the UI.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archilFactory } from "./archil-box.ts";
import { anthropicLlm } from "./llm.ts";
import { localFactory } from "./local-box.ts";
import { pickModels, startServer } from "./server.ts";

const rehearsal = process.env.HF_REHEARSAL === "1";
const archilKey = process.env.ARCHIL_API_KEY;
const port = Number(process.env.PORT ?? 4173);

/** HF_PUBLIC_HOST turns on public mode (for a server behind HTTPS): HF_ACCESS_CODE is then required. */
function publicSite() {
  const host = process.env.HF_PUBLIC_HOST;
  if (!host) return undefined;
  const accessCode = process.env.HF_ACCESS_CODE ?? "";
  if (accessCode.length < 8) throw new Error("HF_PUBLIC_HOST is set, so HF_ACCESS_CODE (8+ characters) is required");
  const corsOrigins = (process.env.HF_CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter((o) => /^https?:\/\/[^/]+$/.test(o));
  return { host, accessCode, dailyRuns: Number(process.env.HF_DAILY_RUNS ?? 20), corsOrigins };
}

const makeLlm = rehearsal ? (await import("../scripts/rehearsal-llm.ts")).rehearsalLlm : (model: string) => anthropicLlm(model);

const s = await startServer({
  port,
  outDir: resolve("forker-out"),
  uiDir: fileURLToPath(new URL("../ui/", import.meta.url)),
  makeFactory: () => {
    if (rehearsal) return localFactory(join(tmpdir(), `hypothesis-forker-rehearsal-${process.pid}`));
    if (!archilKey) throw new Error("ARCHIL_API_KEY is not set: add it to the .env file and restart");
    return archilFactory({ apiKey: archilKey, region: process.env.ARCHIL_REGION ?? "aws-us-east-1", image: "node:24-bookworm" });
  },
  makeLlm,
  keys: { archil: rehearsal || !!archilKey, anthropic: rehearsal || !!process.env.ANTHROPIC_API_KEY },
  demo: { repo: "demo/buggy-cart", bug: "Order total is off when a coupon and a percentage discount are used together", test: "npm test" },
  publicSite: publicSite(),
  models: pickModels(process.env.HF_MODELS),
});

console.log(`Hypothesis Forker is running at ${s.url}${rehearsal ? "  (rehearsal: local folders, scripted model, no cost)" : ""}`);
console.log("Press Ctrl-C to stop.");
if (process.platform === "darwin" && !process.env.HF_NO_OPEN) spawn("open", [s.url], { stdio: "ignore", detached: true }).unref();

let stopping = false;
process.on("SIGINT", async () => {
  if (stopping) process.exit(130);
  stopping = true;
  console.log("\nStopping: cleaning up sandboxes (Ctrl-C again to quit now)…");
  await s.close();
  process.exit(0);
});
