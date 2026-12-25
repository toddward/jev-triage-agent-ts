import assert from "node:assert/strict";
import { test } from "node:test";
import { demoEvents } from "../demo/events.ts";
import { Db } from "../src/db.ts";
import { checkEvent } from "../src/events.ts";
import { URGENCY_LEVELS } from "../src/models.ts";
import { NOW } from "./helpers.ts";

test("the demo events are valid and cover the board", () => {
  const events = demoEvents(NOW);
  events.forEach(checkEvent);
  assert.equal(events.length, 10);
  assert.deepEqual(new Set(events.map((e) => e.urgency)), new Set(URGENCY_LEVELS));
  assert.deepEqual(new Set(events.map((e) => e.sure)), new Set([true, false]));
  assert.deepEqual(new Set(events.map((e) => e.source)),
    new Set(["personal (Gmail)", "family (Gmail)", "club (IMAP)", "House alerts"]));
  assert.ok(events.every((e) => e.occurredAt <= NOW));
});

test("a restart loads the demo events once and keeps cleared cards cleared", () => {
  const db = new Db(":memory:");
  demoEvents(NOW).forEach((e) => db.saveEvent(e));
  db.clearEvent(1, "done", "Alex", NOW);
  demoEvents(new Date(NOW.getTime() + 60_000)).forEach((e) => db.saveEvent(e));
  assert.equal(db.openEvents().length, 9);
});
