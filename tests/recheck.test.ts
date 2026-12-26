import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "../src/db.ts";
import { GmailError } from "../src/gmail.ts";
import { NeedsSignIn } from "../src/google_auth.ts";
import { JevConfigError } from "../src/jev.ts";
import type { Mark, TriageAnswers } from "../src/models.ts";
import { createLock, type Deps } from "../src/poller.ts";
import { QuestionsError } from "../src/questions.ts";
import { agreement, Rechecker, truthFor, view } from "../src/recheck.ts";
import { answers, FakeGmail, FakeJev, HOUR, jevResult, NOW, opener, qs, ref, RIGHT, settings, WRONG } from "./helpers.ts";

const A = (overrides: Partial<TriageAnswers> = {}) =>
  answers({ worth_acting_on: 0.9, category: "bulk", category_fits: 0.9, action: "file", ...overrides });

/** Classified messages with these marks, received in this order. JEV's original answers are A(). */
function setup(
  gmails: Record<string, FakeGmail>, overrides: Partial<Deps> = {},
  marks: [string, Mark, string][] = [["m1", RIGHT, "personal"], ["m2", WRONG, "personal"]],
) {
  const db = new Db(":memory:");
  marks.forEach(([id, mark, account], i) => {
    db.saveMessage(account, ref(id, { date: new Date(NOW.getTime() + i * HOUR) }));
    db.recordTriage(id, jevResult(A()), "old", 10, false);
    db.addMark(id, mark, NOW);
  });
  const jev = new FakeJev(A());
  const stop = new AbortController();
  const rechecker = new Rechecker({
    settings: settings(), db, jev, openGmail: opener(gmails), loadQs: () => qs, now: () => NOW, lock: createLock(),
    ...overrides,
  }, stop.signal);
  const results = () => db.conn.prepare("SELECT message_id, error FROM recheck_results ORDER BY rowid").all()
    .map((r) => [r.message_id, r.error]);
  return { db, jev, stop, rechecker, results };
}

test("view, truth and agreement", () => {
  assert.equal(view(A({ category_fits: 0.49 }), 0.5).category, "none fits");
  assert.equal(view(A({ category_fits: 0.5 }), 0.5).category, "bulk");
  assert.deepEqual(truthFor(RIGHT, A({ worth_acting_on: 0.2 }), 0.5), { worth: false, category: "bulk", action: "file" });
  assert.deepEqual(truthFor(WRONG, A(), 0.5), { worth: true, category: "request", action: "draft_reply" });
  assert.deepEqual(agreement(A(), { worth: true, category: "request", action: "file" }, 0.5),
    { worth: true, category: false, action: true });
});

test("a run stores scores and results, and keeps the marks it compared with", async () => {
  const { db, jev, rechecker, results } = setup({ personal: new FakeGmail() });
  const before = db.listRows();
  const id = await rechecker.run();
  // m1 (marked right) agrees on all three; m2 (marked wrong) agrees only on worth.
  assert.deepEqual(db.latestRechecks(), [{
    id, questionVersion: qs.version, model: "jev-1.16.0", started: NOW, finished: NOW,
    scores: { compared: 2, worth: 2, category: 1, action: 1 }, skipped: 0, error: null,
  }]);
  assert.deepEqual(results(), [["m1", null], ["m2", null]]);
  assert.match(jev.texts[0]!, /Subject: Subject m1\n[^]*body of m1/);
  assert.deepEqual(db.openEvents(), []);
  assert.deepEqual(db.listRows(), before);

  db.addMark("m2", RIGHT, NOW);
  assert.deepEqual(db.recheckDisagreements(id).map((d) => [d.messageId, d.new, d.agreement, d.mark]),
    [["m2", A(), { worth: true, category: false, action: false }, WRONG]]);
});

test("a message that can't be fetched is skipped", async () => {
  const { db, rechecker, results } = setup({ personal: new FakeGmail([], { failIds: ["m2"] }) });
  const run = db.getRecheck(await rechecker.run())!;
  assert.deepEqual([run.scores!.compared, run.skipped, run.error], [1, 1, null]);
  assert.deepEqual(results(), [["m1", null], ["m2", "GmailError: cannot fetch m2"]]);
});

test("a config error ends the run", async () => {
  const { db, jev, rechecker } = setup({ personal: new FakeGmail() });
  jev.raises = new JevConfigError("invalid API key");
  const run = db.getRecheck(await rechecker.run())!;
  assert.deepEqual([run.finished, run.scores!.compared, run.skipped, run.error], [NOW, 0, 2, "invalid API key"]);
  assert.equal(jev.texts.length, 1);
});

test("an unexpected error is recorded and passed on", async () => {
  const { db, jev, rechecker } = setup({ personal: new FakeGmail() });
  jev.raises = new RangeError("boom");
  await assert.rejects(rechecker.run(), jev.raises);
  assert.deepEqual([db.latestRechecks()[0]!.finished, db.latestRechecks()[0]!.error], [NOW, "RangeError: boom"]);
  assert.equal(rechecker.running, false);
});

test("a shutdown records the run as cancelled, with its scores so far", async () => {
  const g = new FakeGmail();
  const { db, stop, rechecker, results } = setup({ personal: g });
  const fetch = g.getMessage.bind(g);
  let answer = () => {};
  g.getMessage = (id) => {
    if (id === "m1") return fetch(id);
    stop.abort();
    return new Promise((done) => { answer = () => done(fetch(id)); });
  };
  await assert.rejects(rechecker.run());
  const [run] = db.latestRechecks();
  assert.deepEqual([run!.scores!.compared, run!.skipped, run!.error], [1, 1, "cancelled"]);
  answer(); // too late: nothing more is written
  await new Promise(setImmediate);
  assert.deepEqual(results(), [["m1", null]]);
});

test("an account that can't be opened skips its rows", async () => {
  for (const [openError, saved, needsSignin] of [
    [new NeedsSignIn("personal"), "needs sign-in", true], [new GmailError("server down"), "Gmail: server down", false],
  ] as const) {
    const { db, rechecker, results } = setup(
      { personal: new FakeGmail([], { openError }), work: new FakeGmail() }, {},
      [["m1", RIGHT, "personal"], ["m2", RIGHT, "work"], ["m3", WRONG, "personal"]]);
    const run = db.getRecheck(await rechecker.run())!;
    assert.deepEqual([run.scores!.compared, run.skipped], [1, 2]);
    assert.deepEqual(results().sort(), [["m1", saved], ["m2", null], ["m3", saved]]);
    assert.deepEqual([db.accountState("personal").lastError, db.accountState("personal").needsSignin], [saved, needsSignin]);
    assert.equal(db.accountState("work").lastError, null);
  }
});

test("a bad questions file makes no run", async () => {
  const { db, rechecker } = setup({}, { loadQs: () => { throw new QuestionsError("TOML syntax error"); } });
  await assert.rejects(rechecker.run(), QuestionsError);
  assert.equal(db.getRecheck(1), null);
  assert.equal(rechecker.running, false);
});

test("counts as running while it waits for a check", async () => {
  const lock = createLock();
  const { rechecker } = setup({ personal: new FakeGmail() }, { lock });
  let finish = () => {};
  const check = lock(() => new Promise<void>((done) => { finish = done; }));
  const run = rechecker.run();
  assert.equal(rechecker.running, true);
  await Promise.resolve();
  finish();
  await Promise.all([check, run]);
  assert.equal(rechecker.running, false);
});
