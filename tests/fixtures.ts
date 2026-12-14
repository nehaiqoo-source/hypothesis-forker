import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localFactory } from "../src/local-box.ts";
import { REPO_DIR, type Box } from "../src/box.ts";
import type { LlmRequest, Reply } from "../src/llm.ts";
import { routedLlm, textReply, toolReply } from "./fake-llm.ts";

/** A repo with a git baseline whose "test" passes iff value.txt says "good". */
export async function fixtureBox(): Promise<Box> {
  const box = await localFactory(await mkdtemp(join(tmpdir(), "hf-"))).create("b");
  await box.writeFile(`${REPO_DIR}/value.txt`, "bad");
  await box.writeFile(`${REPO_DIR}/test/check.sh`, "grep -q good value.txt");
  const r = await box.exec("git init -q && git add -A && git -c user.email=a@b -c user.name=hf commit -qm base && git tag hf-baseline");
  assert.equal(r.exitCode, 0, r.stderr);
  return box;
}

/** A local repo whose test (bash test/check.sh) passes iff value.txt says "good". */
export async function fixtureRepo(value = "bad"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hf-repo-"));
  await mkdir(join(dir, "test"));
  await writeFile(join(dir, "value.txt"), value);
  await writeFile(join(dir, "test", "check.sh"), "grep -q good value.txt");
  return dir;
}

const HYPS = [
  { title: "Wrong value", location: "value.txt", reasoning: "says bad" },
  { title: "Red herring", location: "test/check.sh", reasoning: "maybe grep" },
];

/** Hypothesizer gets HYPS; the "Wrong value" fixer fixes it unless fixable=false; the other gives up. */
export function llm(fixable = true) {
  return routedLlm((req: LlmRequest): Reply => {
    if (!req.tools) return textReply(JSON.stringify(HYPS));
    const step = req.messages.length; // 1, 3, 5...
    if (req.system.includes("Wrong value") && fixable) {
      if (step === 1) return toolReply({ name: "write_file", input: { path: "value.txt", content: "good" } });
      return toolReply({ name: "finish", input: { summary: "set value to good" } });
    }
    return toolReply({ name: "finish", input: { summary: "hypothesis is wrong" } });
  });
}
