import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadQuestions, QuestionsError } from "../src/questions.ts";
import { QUESTIONS, tempDir } from "./helpers.ts";

const TEXT = readFileSync(QUESTIONS, "utf8");

function load(t: TestContext, text: string | Buffer) {
  const path = join(tempDir(t), "q.toml");
  writeFileSync(path, text);
  return loadQuestions(path);
}

test("the repo file loads, with the version the Python app gave it", () => {
  const qs = loadQuestions(QUESTIONS);
  assert.deepEqual(Object.keys(qs.questions).sort(), ["action", "category", "category_fits", "urgency", "worth_acting_on"]);
  assert.deepEqual({ ...qs.questions.urgency }, {
    type: "score", instructions: "How soon does this need attention?",
    criteria: ["can wait", "this week", "today", "right now"],
  });
  assert.equal(qs.version, "bcd295");
});

test("the version changes with the content", (t) => {
  assert.notEqual(load(t, TEXT.replace("How soon", "How quickly")).version, loadQuestions(QUESTIONS).version);
});

test("a noul question can describe its outcomes", (t) => {
  const criteria = '[worth_acting_on.criteria]\ntrue = "It needs a reply."\n';
  assert.ok(load(t, TEXT.replace("[category]\n", `${criteria}[category]\n`)));
  assert.throws(() => load(t, TEXT.replace("[category]\n", `${criteria.replace("true", "maybe")}[category]\n`)), /worth_acting_on/);
});

test("invalid files", (t) => {
  for (const [text, needle] of [
    [TEXT.replace("[category_fits]", "[category_fit]"), /missing question: category_fits/],
    [`${TEXT}\n[extra]\ntype = "noul"\n`, /unexpected question: extra/],
    [TEXT.replace(', "right now"]', "]"), /urgency options differ/],
    [TEXT.replace("bulk =", "spam ="), /category options differ/],
    [TEXT.replace('type = "score"', 'type = "rating"'), /bad question urgency/],
    [TEXT.replace('instructions = "How', 'instruction = "How'), /bad question urgency: unexpected field/],
    [TEXT.replace(/event = .*/, "event = 1"), /bad question category/],
    [TEXT.replace("[category]\n", "criteria = 2026-01-01\n[category]\n"), /bad question worth_acting_on/],
    [`${TEXT}\n[[[`, /TOML/],
    [Buffer.from([0x23, 0xff]), /TOML/],
  ] as [string | Buffer, RegExp][]) {
    assert.throws(() => load(t, text), (e) => e instanceof QuestionsError && needle.test(e.message), String(needle));
  }
  assert.throws(() => loadQuestions("/nonexistent/q.toml"), /cannot read/);
});
