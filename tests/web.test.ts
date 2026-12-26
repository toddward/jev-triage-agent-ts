import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { Db } from "../src/db.ts";
import { SignIn, tokenPath, Tokens } from "../src/google_auth.ts";
import { JevError } from "../src/jev.ts";
import { ACTIONS, CATEGORIES, NONE_FITS, type TriageAnswers } from "../src/models.ts";
import { QuestionsError } from "../src/questions.ts";
import { createApp, type Parts } from "../src/web.ts";
import { answers, FakeJev, jevResult, NOW, qs, ref, RIGHT, settings, tempDir } from "./helpers.ts";

const BASE = "http://localhost:8000";
const ENV = { GOOGLE_CLIENT_ID_PERSONAL: "cid", GOOGLE_CLIENT_SECRET_PERSONAL: "sec" };
const A = (overrides: Partial<TriageAnswers> = {}) => answers({
  worth_acting_on: 0.9, category_probability: 0.95, category_fits: 0.88, action_probability: 0.92, ...overrides,
});
const broken = () => { throw new QuestionsError("TOML syntax error"); };

function setup(t: TestContext, overrides: Partial<Parts> = {}) {
  const s = settings({ dataDir: tempDir(t) });
  const db = new Db(":memory:");
  const jev = new FakeJev(A());
  const calls = { check: 0, recheck: 0 };
  const rechecker = { running: false, run: async () => { rechecker.running = true; return ++calls.recheck; } };
  const app = createApp({
    settings: s, db, jev, rechecker, checker: { checkAll: async () => { calls.check += 1; } },
    signin: new SignIn(s, ENV), tokens: new Tokens(s), loadQs: () => qs, now: () => NOW, ...overrides,
  });
  const get = async (path: string) => app.request(BASE + path);
  return {
    s, db, jev, calls, rechecker, app, get,
    html: async (path = "/") => (await get(path)).text(),
    post: async (path: string, form: Record<string, string> = {}, headers = {}) =>
      app.request(BASE + path, { method: "POST", body: new URLSearchParams(form), headers }),
    seed: (id: string, { account = "personal", a = A() as TriageAnswers | null, wasCut = false, ...rest } = {} as {
      account?: string; a?: TriageAnswers | null; wasCut?: boolean;
    } & Parameters<typeof ref>[1]) => {
      db.saveMessage(account, ref(id, rest));
      if (a) db.recordTriage(id, jevResult(a), "v1", 10, wasCut);
    },
  };
}

function includes(html: string, ...texts: string[]): void {
  for (const text of texts) assert.ok(html.includes(text), `missing ${text}`);
}

test("each email shows verdict, tab, confidence and errors", async (t) => {
  const { db, seed, html } = setup(t);
  seed("m1", { labelIds: ["INBOX", "CATEGORY_PROMOTIONS"] });
  seed("m2", { a: null });
  db.recordFailure("m2", "boom");
  seed("m3", { a: A({ worth_acting_on: 0.2, category_fits: 0.4 }), labelIds: ["INBOX", "IMPORTANT"], wasCut: true });
  includes(await html(), "2026-12-20 11:00 UTC</time>", "m1@example.com", ">Subject m1</h3>", '<span class="sure">proceed</span>',
    "worth acting on: yes 0.90, confidence 0.88, Gmail tab: Promotions", "<span>request / draft_reply</span>", "<span>this week</span>",
    "error: boom (attempts: 1)", "worth acting on: no 0.20", "<span>request (fit 0.40) / draft_reply</span>", "<span>skip</span>",
    "<span>cut</span>", "<span>important</span>");
});

test("the subject links to Gmail, and mail can't inject HTML", async (t) => {
  const { seed, html } = setup(t);
  seed("m1", { viewUrl: "https://mail.google.com/mail/u/1/#all/m1" });
  seed("m2", { subject: "<script>x</script>", sender: '"><img src=x>' });
  const page = await html();
  includes(page, '<h3><a href="https://mail.google.com/mail/u/1/#all/m1" target="_blank" rel="noopener noreferrer">Subject m1</a></h3>',
    "&lt;script&gt;x&lt;/script&gt;");
  assert.ok(!page.includes("<script>x") && !page.includes("<img"));
  assert.ok(!(await html('/?mailbox="><img src=x>')).includes("<img"));
});

test("both pages and the re-check page share one look", async (t) => {
  const { db, html } = setup(t);
  const id = db.startRecheck("abc123", "jev-1.16.0", NOW);
  const look = (page: string) => /:root \{[^]*?\n@media \(prefers-color-scheme: dark\)[^]*?\n\} \}/.exec(page)?.[0];
  const board = await html("/dashboard");
  assert.ok(look(board));
  for (const page of [await html(), await html(`/recheck/${id}`)]) {
    assert.equal(look(page), look(board));
    includes(page, 'name="viewport"');
    assert.ok(!page.includes('http-equiv="refresh"')); // a reload would throw away a half-typed note or sample
  }
  includes(board, 'http-equiv="refresh"');
});

test("filters", async (t) => {
  const { seed, html } = setup(t);
  seed("m1");
  seed("m2", { account: "test", a: A({ worth_acting_on: 0.1, category: "bulk" }) });
  seed("m3", { a: A({ worth_acting_on: 0.5, category: "event" }) });
  for (const [query, expected] of [["mailbox=test", ["m2"]], ["category=event", ["m3"]], ["verdict=proceed", ["m1"]],
    ["mailbox=&category=&verdict=", ["m1", "m2", "m3"]]] as [string, string[]][]) {
    const page = await html(`/?${query}`);
    assert.deepEqual(["m1", "m2", "m3"].filter((id) => page.includes(`${id}@example.com`)), expected, query);
  }
  includes(await html("/?category=event"), '<option value="event" selected>', 'action="/poll?category=event"');
});

test("the page works without a valid questions file", async (t) => {
  const { seed, html } = setup(t, { loadQs: broken });
  seed("m1");
  includes(await html(), ...[...CATEGORIES, NONE_FITS, ...ACTIONS].map((o) => `<option value="${o}"`));
});

test("marks", async (t) => {
  const { db, seed, post, html } = setup(t);
  seed("m1");
  let r = await post("/marks/m1", { kind: "right" });
  assert.deepEqual([r.status, r.headers.get("location")], [303, "/"]);
  assert.deepEqual(db.listRows()[0]!.mark, RIGHT);
  includes(await html(), "marked right");

  r = await post("/marks/m1?mailbox=personal", { kind: "wrong", worth: "no", category: NONE_FITS, action: "file", note: "ad" });
  assert.deepEqual([r.status, r.headers.get("location")], [303, "/?mailbox=personal"]);
  assert.deepEqual(db.listRows()[0]!.mark, { kind: "wrong", worth: false, category: NONE_FITS, action: "file", note: "ad" });
  includes(await html(), "corrected: no, none fits / file (ad)");
});

test("invalid marks are refused", async (t) => {
  const { db, seed, post } = setup(t);
  seed("m1");
  const wrong = { kind: "wrong", worth: "yes", category: "request", action: "file" };
  for (const bad of [{ category: "spam" }, { kind: "maybe" }, { worth: "" }, { action: "reply" }]) {
    assert.equal((await post("/marks/m1", { ...wrong, ...bad })).status, 400);
  }
  assert.equal((await post("/marks/nope", { kind: "right" })).status, 404);
  assert.equal(db.listRows()[0]!.mark, null);
});

const SAMPLE = { sender: "s@example.com", subject: "Sample", body: "SECRET-PHRASE" };

test("a sample is classified and its body isn't stored", async (t) => {
  const { db, jev, post } = setup(t);
  assert.equal((await post("/test", SAMPLE)).status, 303);
  const [row] = db.listRows("test");
  assert.deepEqual([row!.sender, row!.subject, row!.status, row!.answers], ["s@example.com", "Sample", "ok", A()]);
  assert.ok(jev.texts[0]!.includes("SECRET-PHRASE"));
  for (const { name } of db.conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    assert.ok(!JSON.stringify(db.conn.prepare(`SELECT * FROM ${name}`).all()).includes("SECRET-PHRASE"), String(name));
  }
});

test("a promoted sample gets a dashboard card", async (t) => {
  const { db, post } = setup(t);
  await post("/test", SAMPLE);
  assert.deepEqual(db.openEvents().map((c) => [c.source, c.title, c.from, c.occurredAt, c.link]),
    [["test", "Sample", "s@example.com", NOW, null]]);
});

test("a failed or incomplete sample", async (t) => {
  const { db, jev, post } = setup(t);
  assert.equal((await post("/test", { ...SAMPLE, body: "" })).status, 422);
  jev.raises = new JevError("bad answer");
  assert.equal((await post("/test", SAMPLE)).status, 303);
  assert.deepEqual(db.listRows("test").map((r) => [r.status, r.attempts, r.lastError]), [["error", 1, "JevError: bad answer"]]);
});

test("a bad questions file refuses samples and re-checks", async (t) => {
  const { db, calls, post } = setup(t, { loadQs: broken });
  for (const r of [await post("/test", SAMPLE), await post("/recheck")]) {
    assert.equal(r.status, 400);
    includes(await r.text(), "questions.toml: TOML syntax error");
  }
  assert.deepEqual([db.listRows(), calls.recheck], [[], 0]);
});

test("check now, and one re-check at a time", async (t) => {
  const { calls, post, html } = setup(t);
  assert.equal((await post("/poll")).status, 303);
  assert.equal(calls.check, 1);
  includes(await html(), "Re-check marked rows");
  assert.equal((await post("/recheck")).status, 303);
  assert.equal((await post("/recheck")).status, 303);
  assert.equal(calls.recheck, 1);
  const page = await html();
  assert.ok(page.includes("re-checking…") && !page.includes("Re-check marked rows"));
});

test("re-check page", async (t) => {
  const { db, seed, get, html } = setup(t);
  seed("m1");
  const mark = { kind: "wrong", worth: true, category: "event", action: "add_to_calendar", note: "" } as const;
  db.addMark("m1", mark, NOW);
  const id = db.startRecheck("abc123", "jev-1.16.0", NOW);
  includes(await html(`/recheck/${id}`), "still running");
  db.saveRecheckResult(id, "m1", jevResult(A()), { worth: true, category: false, action: false }, mark);
  db.finishRecheck(id, { compared: 1, worth: 1, category: 0, action: 0 }, 0, null, NOW);
  includes(await html(`/recheck/${id}`), "worth acting on 1/1, category 0/1, action 0/1, 0 couldn't check", "m1@example.com",
    "<td>yes, request / draft_reply</td>", "<td>yes, event / add_to_calendar</td>", "<td>category, action</td>");
  assert.equal((await get("/recheck/999")).status, 404);
});

test("re-check summary", async (t) => {
  const { db, html } = setup(t);
  const run = (version: string, [worth, category, action]: [number, number, number], skipped: number, error: string | null) => {
    const id = db.startRecheck(version, "jev-1.16.0", NOW);
    db.finishRecheck(id, { compared: 50, worth, category, action }, skipped, error, NOW);
    return id;
  };
  run("aaa111", [45, 35, 30], 2, null);
  includes(await html(), "question set aaa111, Dec 20: worth acting on 45/50, category 35/50, action 30/50, 2 couldn't check");
  const second = run("bbb222", [47, 41, 38], 1, "invalid API key");
  includes(await html(), "question set bbb222, Dec 20: worth acting on 47/50 (was 45), category 41/50 (was 35),"
    + " action 38/50 (was 30), 1 couldn't check</a>; error: invalid API key", `href="/recheck/${second}"`);
});

test("sign-in", async (t) => {
  const { get } = setup(t);
  const r = await get("/signin/personal");
  assert.equal(r.status, 307);
  assert.ok(r.headers.get("location")!.startsWith("https://accounts.google.com/"));
  assert.equal((await get("/signin/nobody")).status, 404);

  const without = await setup(t, { signin: new SignIn(settings(), {}) }).get("/signin/personal");
  assert.equal(without.status, 400);
  includes(await without.text(), "GOOGLE_CLIENT_ID_PERSONAL", "GOOGLE_CLIENT_SECRET_PERSONAL");
});

test("sign-in callback", async (t) => {
  const urls: string[] = [];
  const { db, get } = setup(t, { signin: { start: () => "", finish: async (url) => { urls.push(url); return "personal"; } } });
  db.setAccountError("personal", "needs sign-in", true);
  const path = "/oauth/callback?code=x&state=personal:abc";
  const r = await get(path);
  assert.deepEqual([r.status, r.headers.get("location"), urls], [303, "/", [BASE + path]]);
  assert.equal(db.accountState("personal").needsSignin, false);

  const unknown = await setup(t).get(path); // the real sign-in never started this state
  assert.equal(unknown.status, 400);
  includes(await unknown.text(), "unknown or expired sign-in state");
});

test("the Connect link shows when a sign-in is needed", async (t) => {
  const { s, db, html } = setup(t);
  const link = 'href="/signin/personal"';
  includes(await html(), link); // no token file yet
  const path = tokenPath(s, "personal");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}");
  assert.ok(!(await html()).includes(link));
  db.setAccountError("personal", "needs sign-in", true);
  includes(await html(), link);
});

test("other hosts and origins are refused", async (t) => {
  const { app, calls, post } = setup(t);
  assert.equal((await app.request("http://evil.example:8000/")).status, 400);
  for (const origin of ["https://evil.example", "null", "http://localhost:9000"]) {
    assert.equal((await post("/poll", {}, { origin })).status, 403);
  }
  assert.equal(calls.check, 0);
  assert.equal((await post("/poll", {}, { origin: BASE })).status, 303);
  assert.equal(calls.check, 1);
});
