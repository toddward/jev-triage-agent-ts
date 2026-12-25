import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Db } from "../src/db.ts";
import { GmailError } from "../src/gmail.ts";
import { NeedsSignIn } from "../src/google_auth.ts";
import { JevConfigError, JevError } from "../src/jev.ts";
import { DAY_MS } from "../src/picking.ts";
import { Checker, createLock, type Deps } from "../src/poller.ts";
import { QuestionsError } from "../src/questions.ts";
import { answers, captureLog, FakeGmail, FakeJev, HOUR, NOW, opener, page, qs, ref, settings } from "./helpers.ts";

const TWO = settings({ accounts: ["personal", "family"] });
const lost = () => new NeedsSignIn("personal");

function setup(gmails: Record<string, FakeGmail>, overrides: Partial<Deps> = {}) {
  const db = new Db(":memory:");
  const jev = new FakeJev();
  const checker = new Checker({
    settings: settings(), db, jev, openGmail: opener(gmails), loadQs: () => qs, now: () => NOW, lock: createLock(),
    ...overrides,
  });
  return { db, jev, checker, rows: () => new Map(db.listRows().map((r) => [r.messageId, r])) };
}

test("classifies new messages", async (t) => {
  captureLog(t);
  const g = new FakeGmail([page([ref("m1"), ref("m2")])]);
  const { db, checker } = setup({ personal: g });
  await checker.checkAll();
  assert.deepEqual(db.listRows().map((r) => [r.messageId, r.status, r.questionVersion, r.answers]).sort(),
    ["m1", "m2"].map((id) => [id, "ok", qs.version, answers()]));
  assert.deepEqual(g.calls[0], ["searchThreads", "in:inbox newer_than:1d", null]);
  assert.deepEqual(db.accountState("personal"), { lastSuccess: NOW, lastError: null, needsSignin: false, warning: null });
});

test("logs one line with counts, and stores missing Gmail links", async (t) => {
  const { lines } = captureLog(t);
  const old = ref("old", { viewUrl: "https://mail.google.com/old" });
  const { db, checker, rows } = setup({ personal: new FakeGmail([page([old, ref("m1"), ref("m2")])], { failIds: ["m2"] }) });
  db.saveMessage("personal", ref("old")); // saved before links existed
  db.recordFailure("old", "JevError: JEV timed out");
  await checker.checkAll();
  assert.deepEqual(lines, ["checked personal: 2 new, 1 retried, 1 failed"]);
  assert.equal(rows().get("old")!.viewUrl, "https://mail.google.com/old");
});

test("follows page tokens", async (t) => {
  captureLog(t);
  const g = new FakeGmail([page([ref("m1")], "next"), page([ref("m2")])]);
  const { db, checker } = setup({ personal: g });
  await checker.checkAll();
  assert.deepEqual(g.calls.filter(([name]) => name === "searchThreads").map((c) => c[2]), [null, "next"]);
  assert.deepEqual(db.knownIds("personal"), new Set(["m1", "m2"]));
});

test("fetches the full list of a long thread", async (t) => {
  captureLog(t);
  const full = [1, 2, 3, 4, 5, 6, 7].map((i) => ref(`m${i}`));
  const search = page(full.slice(0, 5));
  search.threads[0]!.messageCount = 7;
  const { db, checker } = setup({ personal: new FakeGmail([search], { threads: { t1: full } }) });
  await checker.checkAll();
  assert.deepEqual(db.knownIds("personal"), new Set(full.map((r) => r.id)));
});

test("a message that can't be fetched doesn't stop the check", async (t) => {
  captureLog(t);
  const { db, checker, rows } = setup({ personal: new FakeGmail([page([ref("m1"), ref("m2")])], { failIds: ["m1"] }) });
  await checker.checkAll();
  const m1 = rows().get("m1")!;
  assert.deepEqual([m1.status, m1.attempts, m1.lastError], ["error", 1, "GmailError: cannot fetch m1"]);
  assert.equal(rows().get("m2")!.status, "ok");
  assert.deepEqual(db.accountState("personal").lastSuccess, NOW);
});

test("a failure is retried up to three attempts", async (t) => {
  captureLog(t);
  const { jev, checker, rows } = setup({ personal: new FakeGmail([page([ref("m1")])]) });
  jev.raises = new JevError("JEV timed out");
  for (let i = 0; i < 4; i++) await checker.checkAll();
  const m1 = rows().get("m1")!;
  assert.deepEqual([m1.status, m1.attempts, m1.lastError], ["error", 3, "JevError: JEV timed out"]);
  assert.equal(jev.texts.length, 3);
});

test("a config error leaves new messages for later", async (t) => {
  captureLog(t);
  const { db, jev, checker, rows } = setup({ personal: new FakeGmail([page([ref("new")])]) });
  const before = new Date(NOW.getTime() - 2 * HOUR);
  db.saveMessage("personal", ref("old"));
  db.recordFailure("old", "JevError: JEV timed out");
  db.setAccountOk("personal", before, null);

  jev.raises = new JevConfigError("invalid API key");
  await checker.checkAll();
  assert.deepEqual(db.accountState("personal"),
    { lastSuccess: before, lastError: "invalid API key", needsSignin: false, warning: null });
  assert.deepEqual([...rows().keys()], ["old"]);
  assert.equal(rows().get("old")!.attempts, 1);

  jev.raises = null;
  await checker.checkAll();
  assert.deepEqual([rows().get("new")!.status, rows().get("new")!.attempts], ["ok", 0]);
  assert.deepEqual([rows().get("old")!.status, rows().get("old")!.attempts], ["ok", 1]);
  assert.deepEqual(db.accountState("personal").lastSuccess, NOW);
});

test("an account that needs a sign-in is marked, then skipped; others continue", async (t) => {
  const { lines } = captureLog(t);
  const personal = new FakeGmail([], { openError: lost() });
  const { db, checker } = setup({ personal, family: new FakeGmail([page([ref("f1")])]) }, { settings: TWO });
  await checker.checkAll();
  await checker.checkAll();
  assert.deepEqual(db.accountState("personal"),
    { lastSuccess: null, lastError: "needs sign-in", needsSignin: true, warning: null });
  assert.equal(personal.opened, 1);
  assert.deepEqual(lines.filter((l) => l.includes("personal")), Array(2).fill("check personal stopped: needs sign-in"));
  assert.deepEqual(db.listRows().map((r) => [r.account, r.messageId, r.status]), [["family", "f1", "ok"]]);
});

test("a sign-in lost during the check saves nothing", async (t) => {
  captureLog(t);
  const g = new FakeGmail([page([ref("m1")])]);
  g.getMessage = async () => { throw lost(); };
  const { db, checker } = setup({ personal: g });
  await checker.checkAll();
  assert.equal(db.accountState("personal").needsSignin, true);
  assert.deepEqual(db.listRows(), []);
});

test("a failed search stops only its account", async (t) => {
  captureLog(t);
  const broken = new FakeGmail();
  broken.searchThreads = async () => { throw new GmailError("quota exceeded"); };
  const { db, checker } = setup({ personal: broken, family: new FakeGmail([page([ref("f1")])]) }, { settings: TWO });
  await checker.checkAll();
  assert.deepEqual(db.accountState("personal"),
    { lastSuccess: null, lastError: "Gmail: quota exceeded", needsSignin: false, warning: null });
  assert.deepEqual(db.listRows().map((r) => r.messageId), ["f1"]);
});

test("a bad questions file is reported on every account", async (t) => {
  const { lines } = captureLog(t);
  const gmails = { personal: new FakeGmail(), family: new FakeGmail() };
  const { db, checker } = setup(gmails, {
    settings: TWO, loadQs: () => { throw new QuestionsError("urgency options differ"); },
  });
  await checker.checkAll();
  for (const account of ["personal", "family"] as const) {
    assert.equal(db.accountState(account).lastError, "questions.toml: urgency options differ");
    assert.equal(gmails[account].opened, 0);
  }
  assert.deepEqual(lines, TWO.accounts.map((a) => `check ${a} stopped: questions.toml: urgency options differ`));
});

test("warns after more than seven days", async (t) => {
  captureLog(t);
  const g = new FakeGmail([page([ref("m1")])]);
  const { db, checker } = setup({ personal: g });
  db.setAccountOk("personal", new Date(NOW.getTime() - 10 * DAY_MS), null);
  await checker.checkAll();
  assert.equal(g.calls[0]![1], "in:inbox newer_than:7d");
  assert.deepEqual([db.accountState("personal").lastSuccess, db.accountState("personal").warning],
    [NOW, "Stopped for more than 7 days: mail before 2026-12-13 was not checked"]);
});

test("checks never overlap", async (t) => {
  captureLog(t);
  let active = 0;
  let peak = 0;
  const g = new FakeGmail([page([ref("m1")])]);
  const search = g.searchThreads.bind(g);
  g.searchThreads = async (...args) => {
    peak = Math.max(peak, ++active);
    await sleep(5);
    active -= 1;
    return search(...args);
  };
  const { checker } = setup({ personal: g });
  await Promise.all([checker.checkAll(), checker.checkAll()]);
  assert.deepEqual([peak, g.opened], [1, 2]);
});

test("the lock survives a failed task", async () => {
  const lock = createLock();
  await assert.rejects(lock(async () => { throw new Error("x"); }));
  assert.equal(await lock(async () => 1), 1);
});

test("the loop survives a failed round and stops when told to", async (t) => {
  const { lines } = captureLog(t);
  const stop = new AbortController();
  const { checker } = setup({}, { settings: settings({ checkIntervalSeconds: 0 }) });
  let rounds = 0;
  checker.checkAll = async () => {
    if (++rounds === 1) throw new Error("boom");
    stop.abort();
  };
  await checker.runForever(stop.signal);
  assert.deepEqual([rounds, lines], [2, ["check round failed"]]);
});

test("a very long interval doesn't turn into no pause", async (t) => {
  captureLog(t);
  const stop = new AbortController();
  const { checker } = setup({}, { settings: settings({ checkIntervalSeconds: 30 * 86_400 }) });
  let rounds = 0;
  checker.checkAll = async () => { rounds += 1; };
  const loop = checker.runForever(stop.signal);
  await sleep(30);
  stop.abort();
  await loop;
  assert.equal(rounds, 1);
});

test("an unexpected error is stored and logged in full", async (t) => {
  const { errors } = captureLog(t);
  const { db, checker } = setup({ personal: new FakeGmail([page([])]) });
  const error = new RangeError("database full");
  db.knownIds = () => { throw error; };
  await checker.checkAll();
  assert.equal(db.accountState("personal").lastError, "RangeError: database full");
  assert.deepEqual(errors, [error]);
});

test("promoted mail becomes a dashboard card", async (t) => {
  captureLog(t);
  const linked = ref("m1", { viewUrl: "https://mail.google.com/m1" });
  const { db, checker } = setup({ personal: new FakeGmail([page([linked, ref("m2")])]) });
  await checker.checkAll();
  await checker.checkAll();
  const cards = db.openEvents().sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  assert.deepEqual(cards.map((c) => [c.source, c.sourceId, c.title, c.from, c.occurredAt, c.link, c.sure]), [
    ["personal (Gmail)", "m1", linked.subject, linked.sender, linked.date, linked.viewUrl, true],
    ["personal (Gmail)", "m2", "Subject m2", "m2@example.com", linked.date, null, true],
  ]);
});

test("skipped mail gets no card", async (t) => {
  captureLog(t);
  const { db, jev, checker, rows } = setup({ personal: new FakeGmail([page([ref("m1")])]) });
  jev.answers = answers({ worth_acting_on: 0.2 });
  await checker.checkAll();
  assert.equal(rows().get("m1")!.status, "ok");
  assert.deepEqual(db.openEvents(), []);
});

test("a message that succeeds on a retry gets a card with its Gmail link", async (t) => {
  captureLog(t);
  const link = "https://mail.google.com/m1";
  const { db, jev, checker } = setup({ personal: new FakeGmail([page([ref("m1", { viewUrl: link })])]) });
  jev.raises = new JevError("JEV timed out");
  await checker.checkAll();
  assert.deepEqual(db.openEvents(), []);
  jev.raises = null;
  await checker.checkAll();
  assert.deepEqual(db.openEvents().map((c) => [c.sourceId, c.link]), [["m1", link]]);
});
