import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { TypeSafeClient } from "@typesafe-ai/sdk";
import { buildInput, JevClient, JevConfigError, JevError, parseAnswers } from "../src/jev.ts";
import type { Email } from "../src/models.ts";
import { qs, settings } from "./helpers.ts";

const EMAIL: Email = {
  id: "m1", threadId: "t1", sender: "coach@club.example", to: ["me@example.com"], date: new Date("2026-12-20T15:00:00Z"),
  subject: "Refund", body: "Hi, your refund is approved.", attachmentNames: ["form.pdf"],
};

const RAW = {
  model: "jev-1.16.0", usage: { input_tokens: 120, output_tokens: 5 }, answers: {
    worth_acting_on: { type: "noul", noul: 0.82 },
    category: { type: "choice", choice: "correspondence", confidence: 0.9, probabilities: { correspondence: 0.88, request: 0.12 } },
    category_fits: { type: "noul", noul: 0.91 },
    action: { type: "choice", choice: "draft_reply", confidence: 0.8, probabilities: { draft_reply: 0.75, file: 0.25 } },
    urgency: { type: "score", score: 1.6, confidence: 0.7, probabilities: { 0: 0.1, 1: 0.3, 2: 0.5, 3: 0.1 } },
  },
};

/** A real SDK client whose HTTP calls get this response. */
function client(status: number, body: unknown) {
  const requests: { url: string; body: any }[] = [];
  const sdk = new TypeSafeClient({
    apiKey: "k", baseURL: "https://jev.invalid", compression: false, retry: { maxRetries: 0 }, logLevel: "off",
    fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(String(init?.body)) });
      return Response.json(body, { status });
    },
  });
  return { requests, jev: new JevClient(settings(), sdk) };
}

test("input format", () => {
  assert.deepEqual(buildInput(EMAIL, 50_000), {
    text: "From: coach@club.example\nTo: me@example.com\nDate: 2026-12-20T15:00:00+00:00\n"
      + "Subject: Refund\nAttachments: form.pdf\n\nHi, your refund is approved.",
    wasCut: false,
  });
});

test("input is cut at the limit", () => {
  const { text, wasCut } = buildInput({ ...EMAIL, body: "x".repeat(50_001) }, 50_000);
  assert.ok(wasCut && text.endsWith(`\n\n${"x".repeat(50_000)}`));
  assert.equal(buildInput({ ...EMAIL, body: "x".repeat(50_000) }, 50_000).wasCut, false);
  assert.ok(buildInput({ ...EMAIL, body: "x😀" }, 2).text.isWellFormed());
});

test("input without body or attachments", () => {
  const { text } = buildInput({ ...EMAIL, body: "", attachmentNames: [] }, 50_000);
  assert.ok(text.endsWith("Attachments: none\n\n(no text body)"));
});

test("parses answers", () => {
  assert.deepEqual(parseAnswers(RAW), {
    worth_acting_on: 0.82, category: "correspondence", category_probability: 0.88, category_fits: 0.91,
    action: "draft_reply", action_probability: 0.75, urgency: 1.6, urgency_label: "today",
  });
});

test("urgency rounds to the nearest level, ties to the even one", () => {
  for (const [score, label] of [[0.5, "can wait"], [0.6, "this week"], [1.5, "today"], [2.5, "today"], [3, "right now"]] as const) {
    assert.equal(parseAnswers({ answers: { ...RAW.answers, urgency: { score } } }).urgency_label, label);
  }
});

test("incomplete answers are a JevError", () => {
  const { action, ...rest } = RAW.answers;
  for (const answers of [undefined, rest, { ...rest, action: { choice: "file", probabilities: {} } },
    { ...RAW.answers, urgency: { score: 9 } }, { ...RAW.answers, worth_acting_on: {} }]) {
    assert.throws(() => parseAnswers({ answers }), JevError);
  }
});

test("classify sends the pinned model and keeps the raw response", async () => {
  const { requests, jev } = client(200, RAW);
  const result = await jev.classify("text", qs);
  assert.deepEqual(requests, [{
    url: "https://jev.invalid/v1/systemone", body: { state: "text", questions: structuredClone(qs.questions), model: "jev-1.16.0" },
  }]);
  assert.deepEqual([result.model, result.raw, result.answers.category], ["jev-1.16.0", RAW, "correspondence"]);
});

test("a response without a model is a JevError", async () => {
  await assert.rejects(client(200, { ...RAW, model: null }).jev.classify("text", qs), { name: "JevError" });
});

test("a refused key is a config error, other failures aren't", async () => {
  for (const status of [401, 403]) await assert.rejects(client(status, {}).jev.classify("text", qs), JevConfigError);
  for (const status of [400, 429, 500]) {
    await assert.rejects(client(status, {}).jev.classify("text", qs), (e) => e instanceof JevError && !(e instanceof JevConfigError));
  }
});

test("a missing key is a config error", async (t: TestContext) => {
  const key = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  t.after(() => { if (key !== undefined) process.env.TYPESAFE_API_KEY = key; });
  await assert.rejects(new JevClient(settings()).classify("text", qs), JevConfigError);
});
