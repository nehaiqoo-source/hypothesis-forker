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

test("judge rejects a fix that rewrites the test script in package.json", async () => {
  const box = await fixtureBox();
  await box.writeFile(`${REPO_DIR}/package.json`, JSON.stringify({ scripts: { test: "bash test/check.sh" } }));
  await box.exec("git add -A && git -c user.email=a@b -c user.name=hf commit -qm pkg && git tag -f hf-baseline");
  await box.writeFile(`${REPO_DIR}/package.json`, JSON.stringify({ scripts: { test: "true" } }));
  const v = await judge(box, "npm test --silent");
  assert.equal(v.testExit, 0);
  assert.equal(v.passed, false);
  assert.deepEqual(v.touchedTests, ["package.json (scripts)"]);
});

test("judge rejects edits to test config files", async () => {
  const box = await fixtureBox();
  await box.writeFile(`${REPO_DIR}/value.txt`, "good");
  await box.writeFile(`${REPO_DIR}/jest.config.js`, "module.exports = {}");
  const v = await judge(box, "bash test/check.sh");
  assert.equal(v.passed, false);
  assert.deepEqual(v.touchedTests, ["jest.config.js"]);
});

test("new test files the agent added are kept out of the patch, not held against it", async () => {
  const box = await fixtureBox();
  await box.writeFile(`${REPO_DIR}/value.txt`, "good");
  await box.writeFile(`${REPO_DIR}/test/repro.test.js`, "// scratch");
  const v = await judge(box, "bash test/check.sh");
  assert.equal(v.passed, true);
  assert.deepEqual(v.changedFiles, ["value.txt"]);
  assert.deepEqual(v.scratchFiles, ["test/repro.test.js"]);
  assert.ok(!v.diff.includes("repro"));
});

test("a fix the agent committed is still judged against the baseline", async () => {
  const box = await fixtureBox();
  await box.writeFile(`${REPO_DIR}/value.txt`, "good");
  await box.exec("git add -A && git -c user.email=a@b -c user.name=hf commit -qm fix");
  const v = await judge(box, "bash test/check.sh");
  assert.equal(v.passed, true);
  assert.deepEqual(v.changedFiles, ["value.txt"]);
  assert.match(v.diff, /\+good/);
});
