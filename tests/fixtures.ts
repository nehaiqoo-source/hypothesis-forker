import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localFactory } from "../src/local-box.ts";
import { REPO_DIR, type Box } from "../src/box.ts";

/** A repo with a git baseline whose "test" passes iff value.txt says "good". */
export async function fixtureBox(): Promise<Box> {
  const box = await localFactory(await mkdtemp(join(tmpdir(), "hf-"))).create("b");
  await box.writeFile(`${REPO_DIR}/value.txt`, "bad");
  await box.writeFile(`${REPO_DIR}/test/check.sh`, "grep -q good value.txt");
  const r = await box.exec("git init -q && git add -A && git -c user.email=a@b -c user.name=hf commit -qm base && git tag hf-baseline");
  assert.equal(r.exitCode, 0, r.stderr);
  return box;
}
