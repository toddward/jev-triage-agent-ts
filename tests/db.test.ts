import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Db } from "../src/db.ts";
import { iso, type Mark } from "../src/models.ts";
import { answers, captureLog, event, HOUR, jevResult, NOW, ref, RIGHT, tempDir } from "./helpers.ts";

const LATER = new Date(NOW.getTime() + HOUR);
const WRONG: Mark = { kind: "wrong", worth: false, category: "bulk", action: "file", note: "newsletter" };
const memory = () => new Db(":memory:");

test("saves messages once and lists them newest first", () => {
  const db = memory();
  db.saveMessage("personal", ref("m1", { date: NOW }));
  db.saveMessage("personal", ref("m2", { date: LATER, labelIds: ["INBOX", "IMPORTANT", "CATEGORY_PROMOTIONS"] }));
  db.saveMessage("personal", ref("m1", { date: new Date(LATER.getTime() + HOUR) })); // insert-or-ignore
  const [first, second] = db.listRows();
  assert.deepEqual(first, {
    messageId: "m2", account: "personal", received: LATER, sender: "m2@example.com", subject: "Subject m2",
    gmailTab: "Promotions", important: true, status: "error", attempts: 0, lastError: null, answers: null, model: null,
    questionVersion: null, wasCut: false, mark: null, viewUrl: "",
  });
  assert.deepEqual([second!.messageId, second!.received, second!.gmailTab, second!.important], ["m1", NOW, "Primary", false]);
  assert.deepEqual(db.listRows(null, null, 1).map((r) => r.messageId), ["m2"]);
});

test("fills in a Gmail link only when it is empty", () => {
  const db = memory();
  db.saveMessage("personal", ref("m1"));
  db.saveMessage("personal", ref("m2", { viewUrl: "https://old/m2" }));
  db.fillViewUrls([ref("m1", { viewUrl: "https://new/m1" }), ref("m2", { viewUrl: "https://new/m2" })]);
  assert.deepEqual(db.listRows().map((r) => r.viewUrl).sort(), ["https://new/m1", "https://old/m2"]);
});

test("opens a database from before the newest columns", (t) => {
  const path = join(tempDir(t), "triage.db");
  const old = new DatabaseSync(path);
  // times and JSON as the Python version wrote them
  old.exec(`
    CREATE TABLE messages (id TEXT PRIMARY KEY, account TEXT NOT NULL, thread_id TEXT NOT NULL,
      received TEXT NOT NULL, sender TEXT NOT NULL, subject TEXT NOT NULL, snippet TEXT NOT NULL,
      labels TEXT NOT NULL, gmail_tab TEXT NOT NULL, important INTEGER NOT NULL, body_chars INTEGER,
      was_cut INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'error',
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT);
    INSERT INTO messages (id, account, thread_id, received, sender, subject, snippet, labels, gmail_tab, important)
      VALUES ('m1', 'personal', 't1', '2026-12-20T10:00:00.123456+00:00', 'a@example.com', 'Hello', 'snip', '[]', 'Primary', 0);
    CREATE TABLE recheck_results (run_id INTEGER, message_id TEXT, answers TEXT, raw TEXT, agreement TEXT, error TEXT);
    INSERT INTO recheck_results (run_id, message_id, answers, agreement)
      VALUES (1, 'm1', '{"category": "event"}', '{"worth": false, "category": false, "action": false}');
  `);
  old.close();
  new Db(path);
  const db = new Db(path); // the second open finds the columns and leaves them
  const [row] = db.listRows();
  assert.deepEqual([row!.messageId, row!.viewUrl, row!.received], ["m1", "", new Date("2026-12-20T10:00:00.123Z")]);
  assert.deepEqual(db.openEvents(), []);
  db.recordTriage("m1", jevResult(), "v1", 10, false);
  db.addMark("m1", RIGHT, NOW);
  db.addMark("m1", WRONG, LATER);
  assert.deepEqual(db.recheckDisagreements(1).map((d) => [d.messageId, d.mark]), [["m1", WRONG]]);
});

test("filters rows by account and category", () => {
  const db = memory();
  for (const [id, account, category] of [["m1", "personal", "request"], ["m2", "family", "request"], ["m3", "personal", "bulk"]] as const) {
    db.saveMessage(account, ref(id));
    db.recordTriage(id, jevResult(answers({ category })), "v1", 100, false);
  }
  const ids = (account: string | null, category: string | null) => db.listRows(account, category).map((r) => r.messageId).sort();
  assert.deepEqual(ids("personal", null), ["m1", "m3"]);
  assert.deepEqual(ids(null, "request"), ["m1", "m2"]);
  assert.deepEqual(ids("personal", "request"), ["m1"]);
});

test("known IDs and retries", () => {
  const db = memory();
  db.saveMessage("personal", ref("m1"));
  assert.deepEqual([db.knownIds("personal"), db.knownIds("family")], [new Set(["m1"]), new Set()]);
  assert.deepEqual([db.messageExists("m1"), db.messageExists("x")], [true, false]);
  db.recordFailure("m1", "boom");
  db.recordFailure("m1", "boom");
  assert.deepEqual(db.retryable("personal", 3), ["m1"]);
  db.recordFailure("m1", "boom");
  assert.deepEqual(db.retryable("personal", 3), []);
});

test("a classification clears the error", () => {
  const db = memory();
  db.saveMessage("personal", ref("m1"));
  db.recordFailure("m1", "boom");
  assert.equal(db.listRows()[0]!.lastError, "boom");
  db.recordTriage("m1", jevResult(), "abc123", 60_000, true);
  const r = db.listRows()[0]!;
  assert.deepEqual([r.status, r.lastError, r.questionVersion, r.model, r.answers, r.wasCut],
    ["ok", null, "abc123", "jev-1.16.0", answers(), true]);
  assert.deepEqual(db.retryable("personal", 3), []);
  const { raw } = db.conn.prepare("SELECT raw FROM triage").get()!;
  assert.deepEqual(JSON.parse(raw as string), jevResult().raw);
});

test("a failed write changes nothing", () => {
  const db = memory();
  db.saveMessage("personal", ref("m1"));
  db.conn.exec("CREATE TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => db.recordTriage("m1", jevResult(), "v1", 10, false), /disk full/);
  assert.equal(db.listRows()[0]!.answers, null);
});

test("test messages", () => {
  const db = memory();
  const id = db.saveTestMessage("me@example.com", "Sample", NOW);
  assert.match(id, /^test-[0-9a-f]{32}$/);
  const [r] = db.listRows("test");
  assert.deepEqual([r!.messageId, r!.sender, r!.subject, r!.received], [id, "me@example.com", "Sample", NOW]);
});

test("marked rows: the latest mark counts; test and unclassified messages are left out", () => {
  const db = memory();
  for (const id of ["m1", "m2", "m3"]) db.saveMessage("personal", ref(id));
  const sample = db.saveTestMessage("me@example.com", "Sample", NOW);
  for (const id of ["m1", "m3", sample]) db.recordTriage(id, jevResult(), "v1", 10, false);
  for (const id of ["m1", "m2", sample]) db.addMark(id, RIGHT, NOW);
  db.addMark("m1", WRONG, NOW);
  assert.deepEqual(db.markedRows(), [{ account: "personal", messageId: "m1", mark: WRONG, original: answers() }]);
  assert.deepEqual(db.listRows().find((r) => r.messageId === "m1")!.mark, WRONG);
});

test("account state", () => {
  const db = memory();
  const empty = { lastSuccess: null, lastError: null, needsSignin: false, warning: null };
  assert.deepEqual(db.accountState("personal"), empty);
  db.setAccountError("personal", "needs sign-in", true);
  db.setAccountError("personal", "questions.toml: bad"); // another error doesn't clear the sign-in flag
  assert.deepEqual(db.accountState("personal"), { ...empty, lastError: "questions.toml: bad", needsSignin: true });
  db.clearAccountSignin("personal");
  assert.deepEqual(db.accountState("personal"), empty);
  db.setAccountError("personal", "needs sign-in", true);
  db.setAccountOk("personal", NOW, "w");
  assert.deepEqual(db.accountState("personal"), { ...empty, lastSuccess: NOW, warning: "w" });
  db.setAccountError("personal", "Gmail: down");
  assert.deepEqual(db.accountState("personal"), { ...empty, lastSuccess: NOW, lastError: "Gmail: down", warning: "w" });
});

test("latest re-checks leave out unfinished runs", () => {
  const db = memory();
  const scores = { compared: 2, worth: 2, category: 1, action: 0 };
  const first = db.startRecheck("v1", "jev-1.16.0", NOW);
  const second = db.startRecheck("v2", "jev-1.16.0", NOW);
  db.finishRecheck(first, scores, 1, "oops", LATER);
  assert.deepEqual(db.latestRechecks(), [{
    id: first, questionVersion: "v1", model: "jev-1.16.0", started: NOW, finished: LATER, scores, skipped: 1, error: "oops",
  }]);
  assert.deepEqual([db.getRecheck(second)!.finished, db.getRecheck(second)!.scores], [null, null]);
  assert.equal(db.getRecheck(999), null);
  db.finishRecheck(second, scores, 0, null, LATER);
  assert.deepEqual(db.latestRechecks().map((r) => r.id), [second, first]);
});

test("re-check disagreements", () => {
  const db = memory();
  for (const id of ["m1", "m2", "m3"]) {
    db.saveMessage("personal", ref(id));
    db.recordTriage(id, jevResult(), "v1", 10, false);
    db.addMark(id, WRONG, NOW);
  }
  const changed = answers({ category: "event" });
  const run = db.startRecheck("v2", "jev-1.16.0", NOW);
  db.saveRecheckResult(run, "m1", jevResult(changed), { worth: true, category: false, action: true }, WRONG);
  db.saveRecheckResult(run, "m2", jevResult(), { worth: true, category: true, action: true }, WRONG);
  db.saveRecheckError(run, "m3", "couldn't fetch");
  assert.deepEqual(db.recheckDisagreements(run), [{
    messageId: "m1", sender: "m1@example.com", subject: "Subject m1", new: changed, mark: WRONG, original: answers(),
    agreement: { worth: true, category: false, action: true },
  }]);
});

test("creates the folder and keeps data across opens", (t) => {
  const path = join(tempDir(t), "a", "b", "triage.db");
  new Db(path).saveMessage("personal", ref("m1"));
  assert.ok(existsSync(path));
  assert.deepEqual(new Db(path).knownIds("personal"), new Set(["m1"]));
});

test("events are saved once per source and listed newest first", () => {
  const db = memory();
  assert.equal(db.saveEvent(event("m1")), true);
  assert.equal(db.saveEvent(event("m1", { title: "again" })), false);
  assert.equal(db.saveEvent(event("m1", { source: "House alerts", occurredAt: LATER, link: null, sure: false })), true);
  assert.throws(() => db.saveEvent(event("m2", { urgency: "soon" })), { name: "EventError" });
  const open = { state: "open", clearedBy: null, clearedAt: null };
  assert.deepEqual(db.openEvents(), [
    { id: 2, ...event("m1", { source: "House alerts", occurredAt: LATER, link: null, sure: false }), ...open },
    { id: 1, ...event("m1"), ...open },
  ]);
});

test("the first clearing of a card counts, and a repeat doesn't bring it back", () => {
  const db = memory();
  db.saveEvent(event("m1"));
  assert.equal(db.clearEvent(1, "done", "Alex", NOW), true);
  assert.equal(db.clearEvent(1, "dismissed", "Sam", LATER), false);
  const { state, clearedBy, clearedAt } = db.getEvent(1)!;
  assert.deepEqual([state, clearedBy, clearedAt], ["done", "Alex", NOW]);
  assert.equal(db.saveEvent(event("m1")), false);
  assert.deepEqual(db.openEvents(), []);
  assert.equal(db.getEvent(2), null);
});

test("undo only reverses the clearing it was shown for", () => {
  const db = memory();
  db.saveEvent(event("m1"));
  db.clearEvent(1, "done", "Alex", NOW);
  assert.equal(db.undoClear(1, iso(LATER)), false);
  assert.equal(db.undoClear(1, iso(NOW)), true);
  const { state, clearedBy, clearedAt } = db.getEvent(1)!;
  assert.deepEqual([state, clearedBy, clearedAt], ["open", null, null]);
  assert.equal(db.undoClear(1, iso(NOW)), false);
  db.clearEvent(1, "dismissed", "Sam", LATER);
  assert.equal(db.undoClear(1, iso(NOW)), false);
  assert.equal(db.getEvent(1)!.state, "dismissed");
});

test("a dashboard event that can't be saved doesn't lose the classification", (t) => {
  const { lines, errors } = captureLog(t);
  const db = memory();
  db.saveMessage("personal", ref("m1"));
  db.recordTriage("m1", jevResult(), "v1", 10, false, event("m1", { action: "dance" }));
  assert.equal(db.listRows()[0]!.status, "ok");
  assert.deepEqual(db.openEvents(), []);
  assert.deepEqual(lines, ["dashboard event for m1 not saved"]);
  assert.match(String(errors[0]), /EventError: .*action/);
});
