import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Db } from "../src/db.ts";
import type { BoardEvent } from "../src/events.ts";
import { SignIn, Tokens } from "../src/google_auth.ts";
import { createApp } from "../src/web.ts";
import { event, FakeJev, HOUR, NOW, qs, settings, tempDir } from "./helpers.ts";

const BASE = "http://localhost:8000";

/** A board with these cards, numbered from 1. */
function setup(t: TestContext, events: BoardEvent[] = [], people = ["Alex", "Sam"]) {
  const s = settings({ dataDir: tempDir(t), people });
  const db = new Db(":memory:");
  events.forEach((e) => db.saveEvent(e));
  const clock = { now: NOW };
  const app = createApp({
    settings: s, db, jev: new FakeJev(), rechecker: { running: false, run: async () => 1 },
    checker: { checkAll: async () => {} }, signin: new SignIn(s, {}), tokens: new Tokens(s), loadQs: () => qs,
    now: () => clock.now,
  });
  const html = async (path = "/dashboard") => (await app.request(BASE + path)).text();
  const post = async (path: string, form: Record<string, string> = {}, headers = {}) => {
    const r = await app.request(BASE + path, { method: "POST", body: new URLSearchParams(form), headers });
    return { status: r.status, to: r.headers.get("location") ?? "" };
  };
  return { db, clock, html, post };
}

const text = (html: string) => html.replace(/<(style|script)[^]*?<\/\1>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const lanes = (html: string) => html.split("<section").slice(1).map(text);

test("cards are in urgency columns, newest first", async (t) => {
  const { html } = setup(t, [
    event("old", { urgency: "today" }),
    event("new", { urgency: "today", occurredAt: new Date(NOW.getTime() + HOUR) }),
    event("leak", { urgency: "right now" }),
  ]);
  const page = await html();
  const [now, today, week, wait] = lanes(page);
  assert.match(now!, /Right now 1 .*Title leak/);
  assert.match(today!, /Today 2 .*Title new.*Title old/);
  assert.match(week!, /This week 0/);
  assert.match(wait!, /Can wait 0/);
  assert.match(text(page), /3 cards open/);
});

test("the count", async (t) => {
  assert.match(text(await setup(t, [event("m1")]).html()), /1 card open/);
  assert.match(text(await setup(t).html()), /All clear/);
});

test("what a card says", async (t) => {
  const { html } = setup(t, [
    event("m1", { action: "draft_reply", urgency: "right now", category: "request", sure: true }),
    event("m2", { action: "create_task", urgency: "today", sure: false, title: "", link: null }),
    event("m3", { action: "add_to_calendar", urgency: "this week" }),
    event("m4", { action: "file", urgency: "can wait", source: "House alerts" }),
  ]);
  const page = await html();
  const [a, b, c, d] = lanes(page);
  assert.match(a!, /Title m1.*a@example\.com.*personal \(Gmail\).*Reply.*request/);
  assert.doesNotMatch(a!, /isn’t sure/);
  assert.match(b!, /\(no subject\).*Do .*Jev isn’t sure/);
  assert.match(c!, /Put on the calendar/);
  assert.match(d!, /House alerts.*Keep for reference/);
  assert.ok(page.includes('<a href="https://mail.google.com/m1" target="_blank" rel="noopener noreferrer">Title m1</a>'));
  assert.ok(!page.includes("mail.google.com/m2"));
});

test("a title can't inject HTML", async (t) => {
  const page = await setup(t, [event("m1", { title: "<script>x</script>" })]).html();
  assert.ok(page.includes("&lt;script&gt;x&lt;/script&gt;"));
  assert.ok(!page.includes("<script>x"));
});

test("the source filter stays when its last card is cleared", async (t) => {
  const { html, post } = setup(t, [event("m1"), event("m2", { source: "House alerts" })]);
  const page = await html("/dashboard?source=House+alerts");
  assert.match(text(page), /1 card open/);
  assert.ok(page.includes("Title m2") && !page.includes("Title m1"));
  const { to } = await post("/dashboard/2/clear?source=House+alerts&as=Sam", { state: "done", by: "Sam" });
  const after = await html(to);
  assert.match(text(after), /All clear/);
  assert.match(after, /<option value="House alerts" selected>/);
  assert.match(after, /<option value="Sam" selected>/);
});

test("done, then undo", async (t) => {
  const { db, html, post } = setup(t, [event("m1")]);
  const cleared = await post("/dashboard/1/clear?as=Alex", { state: "done", by: "Alex" });
  assert.equal(cleared.status, 303);
  const page = await html(cleared.to);
  assert.match(text(page), /All clear.*Marked done by Alex.*Undo/);
  const at = /name="at" value="([^"]+)"/.exec(page)![1]!;
  const undone = await post("/dashboard/1/undo?as=Alex", { at });
  assert.deepEqual([undone.status, undone.to], [303, "/dashboard?as=Alex"]);
  assert.equal(db.getEvent(1)!.state, "open");
  assert.match(text(await html(cleared.to)), /1 card open/);
  assert.doesNotMatch(await html(cleared.to), /Marked done/); // an old address doesn't bring the bar back
});

test("a second press is harmless", async (t) => {
  const { db, clock, html, post } = setup(t, [event("m1")]);
  await post("/dashboard/1/clear", { state: "done", by: "Alex" });
  clock.now = new Date(NOW.getTime() + HOUR);
  const second = await post("/dashboard/1/clear", { state: "dismissed", by: "Sam" });
  assert.equal(second.status, 303);
  assert.doesNotMatch(await html(second.to), /Marked/);
  const { state, clearedBy, clearedAt } = db.getEvent(1)!;
  assert.deepEqual([state, clearedBy, clearedAt], ["done", "Alex", NOW]);
});

test("a name that is gone falls back to the first", async (t) => {
  const page = await setup(t, [event("m1")]).html("/dashboard?as=Nobody");
  assert.match(page, /<option value="Alex" selected>/);
  assert.match(page, /name="by" value="Alex"/);
});

test("without people, cards are cleared without a name", async (t) => {
  const { db, html, post } = setup(t, [event("m1")], []);
  assert.doesNotMatch(await html(), /View as/);
  const { to } = await post("/dashboard/1/clear", { state: "dismissed", by: "Mallory" });
  assert.match(text(await html(to)), /Marked dismissed Undo/);
  assert.equal(db.getEvent(1)!.clearedBy, null);
});

test("bad requests change nothing", async (t) => {
  const { db, html, post } = setup(t, [event("m1")]);
  assert.equal((await post("/dashboard/2/clear", { state: "done", by: "Alex" })).status, 404);
  assert.equal((await post("/dashboard/2/undo", { at: "x" })).status, 404);
  assert.equal((await post("/dashboard/1/clear", { state: "gone", by: "Alex" })).status, 400);
  assert.equal((await post("/dashboard/1/clear", { state: "done", by: "Nobody" })).status, 400);
  assert.equal((await post("/dashboard/1/clear", { state: "done" })).status, 400);
  assert.equal((await post("/dashboard/1/clear", { state: "done", by: "Alex" }, { origin: "https://evil.example" })).status, 403);
  assert.equal(db.getEvent(1)!.state, "open");
  assert.match(text(await html("/dashboard?cleared=abc&at=x")), /1 card open/);
});

test("the board reloads itself, and the two pages link to each other", async (t) => {
  const { html } = setup(t);
  const page = await html();
  assert.ok(page.includes('<meta http-equiv="refresh" content="60">'));
  assert.ok(page.includes('href="/"'));
  assert.ok((await html("/")).includes('href="/dashboard"'));
});
