import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEvent, toEvent, type BoardEvent, type SourceItem } from "../src/events.ts";
import { answers, event, NOW, settings } from "./helpers.ts";

const ITEM: SourceItem = {
  source: "personal (Gmail)", sourceId: "m1", title: "Hello", from: "a@example.com", occurredAt: NOW,
  link: "https://mail.google.com/m1",
};

test("Jev's answers decide what is promoted, and whether it's sure", () => {
  assert.equal(toEvent(ITEM, answers({ worth_acting_on: 0.2 }), settings()), null);
  assert.deepEqual(toEvent(ITEM, answers(), settings()),
    { ...ITEM, category: "request", action: "draft_reply", urgency: "this week", sure: true });
  assert.equal(toEvent(ITEM, answers({ category_fits: 0.5 }), settings())!.sure, false);
});

test("an event with only the required fields is valid", () => {
  checkEvent(event("m1"));
  checkEvent(event("m1", { title: "", from: "", link: null, category: "sensor" }));
});

const BAD: [keyof BoardEvent, Partial<BoardEvent>][] = [
  ["source", { source: "" }],
  ["sourceId", { sourceId: "" }],
  ["category", { category: "" }],
  ["occurredAt", { occurredAt: new Date("x") }],
  ["link", { link: "javascript:alert(1)" }],
  ["link", { link: "http://x" }],
  ["action", { action: "dance" }],
  ["urgency", { urgency: "soon" }],
];

for (const [field, change] of BAD) {
  test(`a bad ${field} is refused by name: ${JSON.stringify(change)}`, () => {
    assert.throws(() => checkEvent(event("m1", change)), { name: "EventError", message: new RegExp(`\\b${field}\\b`) });
  });
}
