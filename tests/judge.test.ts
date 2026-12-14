import { test } from "node:test";
import assert from "node:assert/strict";
import { isTestFile, judge } from "../src/judge.ts";
import { REPO_DIR } from "../src/box.ts";
import { fixtureBox } from "./fixtures.ts";

test("isTestFile table", () => {
  for (const p of ["test/a.js", "tests/x.py", "src/__tests__/a.ts", "src/a.test.ts", "x.spec.js", "pkg/foo_test.go", "test_thing.py"])
    assert.equal(isTestFile(p), true, p);
  for (const p of ["src/latest.js", "src/contest.ts", "testing.md", "src/attestation.js"])
    assert.equal(isTestFile(p), false, p);
});

test("judge passes when tests exit 0 and no test files changed", async () => {
  const box = await fixtureBox();
  await box.writeFile(`${REPO_DIR}/value.txt`, "good");
  const v = await judge(box, "bash test/check.sh");
  assert.equal(v.passed, true);
  assert.equal(v.testExit, 0);
  assert.deepEqual(v.changedFiles, ["value.txt"]);
  assert.match(v.diff, /\+good/);
});

test("judge fails when tests fail", async () => {
  const box = await fixtureBox();
  const v = await judge(box, "bash test/check.sh");
  assert.equal(v.passed, false);
  assert.notEqual(v.testExit, 0);
});

test("judge fails when a test file was edited even if tests pass", async () => {
  const box = await fixtureBox();
  await box.writeFile(`${REPO_DIR}/test/check.sh`, "true");
  const v = await judge(box, "bash test/check.sh");
  assert.equal(v.testExit, 0);
  assert.equal(v.passed, false);
  assert.deepEqual(v.touchedTests, ["test/check.sh"]);
});
