import { test } from "node:test";
import assert from "node:assert/strict";
import { runFixer } from "../src/fixer.ts";
import { REPO_DIR } from "../src/box.ts";
import type { Hypothesis } from "../src/hypothesize.ts";
import { scriptedLlm, textReply, toolReply } from "./fake-llm.ts";
import { fixtureBox } from "./fixtures.ts";

const hyp: Hypothesis = { id: "h1", title: "Wrong value", location: "value.txt", reasoning: "says bad" };
const base = { bug: "check fails", hypothesis: hyp, testCmd: "bash test/check.sh" };

test("fixer applies write_file and stops on finish", async () => {
  const box = await fixtureBox();
  const llm = scriptedLlm([
    toolReply({ name: "read_file", input: { path: "value.txt" } }),
    toolReply({ name: "write_file", input: { path: "value.txt", content: "good" } }),
    toolReply({ name: "run", input: { command: "bash test/check.sh" } }),
    toolReply({ name: "finish", input: { summary: "value fixed" } }),
  ]);
  const lines: string[] = [];
  const r = await runFixer(llm, box, { ...base, log: (l) => lines.push(l) });
  assert.equal(r.finished, true);
  assert.equal(r.summary, "value fixed");
  assert.equal(r.steps, 4);
  assert.equal(await box.readFile(`${REPO_DIR}/value.txt`), "good");
  // read_file result went back to the model as a tool_result
  const second = JSON.stringify(llm.calls[1].messages);
  assert.ok(second.includes("tool_result") && second.includes("bad"));
  // run result carries the exit code
  assert.ok(JSON.stringify(llm.calls[3].messages).includes("exit code: 0"));
  // the prompt names the hypothesis and forbids test edits
  const first = JSON.stringify(llm.calls[0]);
  assert.ok(first.includes("Wrong value"));
  assert.ok(/do not (edit|modify|change) test/i.test(first));
  assert.ok(lines.length > 0);
});

test("fixer stops at maxSteps without finish", async () => {
  const box = await fixtureBox();
  const llm = scriptedLlm(Array.from({ length: 10 }, () => toolReply({ name: "run", input: { command: "true" } })));
  const r = await runFixer(llm, box, { ...base, maxSteps: 3, log: () => {} });
  assert.equal(r.finished, false);
  assert.equal(r.steps, 3);
  assert.equal(llm.calls.length, 3);
});

test("fixer ends when the model replies with text only", async () => {
  const box = await fixtureBox();
  const llm = scriptedLlm([textReply("I think it is fine.")]);
  const r = await runFixer(llm, box, { ...base, log: () => {} });
  assert.equal(r.finished, false);
  assert.equal(r.summary, "I think it is fine.");
});

test("fixer rejects paths that escape the repo", async () => {
  const box = await fixtureBox();
  const llm = scriptedLlm([
    toolReply({ name: "read_file", input: { path: "../../etc/passwd" } }),
    toolReply({ name: "finish", input: { summary: "x" } }),
  ]);
  await runFixer(llm, box, { ...base, log: () => {} });
  const res = JSON.stringify(llm.calls[1].messages);
  assert.ok(res.includes("is_error") && res.includes("outside the repo"));
});

test("fixer stops early when aborted", async () => {
  const box = await fixtureBox();
  const ac = new AbortController();
  ac.abort();
  const llm = scriptedLlm([toolReply({ name: "run", input: { command: "true" } })]);
  const r = await runFixer(llm, box, { ...base, log: () => {}, signal: ac.signal });
  assert.equal(r.steps, 0);
  assert.equal(llm.calls.length, 0);
});
