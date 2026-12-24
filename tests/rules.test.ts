/** The pure rules: Gmail tab, gate and message picking. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { confidence, verdict } from "../src/gate.ts";
import { gmailTab } from "../src/models.ts";
import { DAY_MS, needsFullThread, pickNew, searchWindowDays } from "../src/picking.ts";
import { answers, HOUR, NOW, page, ref } from "./helpers.ts";

const ago = (ms: number) => new Date(NOW.getTime() - ms);
const gated = (w: number, fits: number, cat: number, act: number) =>
  answers({ worth_acting_on: w, category_fits: fits, category_probability: cat, action_probability: act });

test("gmail tab", () => {
  for (const [labels, tab] of [
    [["INBOX", "CATEGORY_PROMOTIONS"], "Promotions"], [["CATEGORY_UPDATES"], "Updates"], [["CATEGORY_SOCIAL"], "Social"],
    [["CATEGORY_FORUMS"], "Forums"], [["CATEGORY_PERSONAL", "IMPORTANT"], "Primary"], [[], "Primary"],
  ] as [string[], string][]) assert.equal(gmailTab(labels), tab);
});

test("verdict", () => {
  assert.equal(verdict(gated(0.29, 0.9, 0.9, 0.9), 0.3, 0.7), "skip");
  assert.equal(verdict(gated(0.3, 0.9, 0.9, 0.9), 0.3, 0.7), "review");
  assert.equal(verdict(gated(0.7, 0.7, 0.7, 0.7), 0.3, 0.7), "proceed");
  assert.equal(verdict(gated(0.9, 0.69, 0.9, 0.9), 0.3, 0.7), "review");
  assert.equal(verdict(gated(0.9, 0.9, 0.69, 0.9), 0.3, 0.7), "review");
  assert.equal(verdict(gated(0.9, 0.9, 0.9, 0.69), 0.3, 0.7), "review");
});

test("confidence is the weakest probability", () => {
  assert.equal(confidence(gated(0.1, 0.8, 0.6, 0.7)), 0.6);
});

test("search window", () => {
  assert.deepEqual(searchWindowDays(null, NOW), { days: 1, gap: false });
  assert.deepEqual(searchWindowDays(ago(3 * HOUR), NOW), { days: 1, gap: false });
  assert.deepEqual(searchWindowDays(ago(2 * DAY_MS), NOW), { days: 3, gap: false });
  assert.deepEqual(searchWindowDays(ago(6 * DAY_MS), NOW), { days: 7, gap: false });
  assert.deepEqual(searchWindowDays(ago(10 * DAY_MS), NOW), { days: 7, gap: true });
});

test("picks only new, received, recent messages, once", () => {
  const start = ago(DAY_MS);
  const fresh = ref("fresh");
  const edge = ref("edge", { date: start });
  const { threads: [first] } = page([
    fresh, edge, ref("sent", { labelIds: ["SENT"] }), ref("known"), ref("old", { date: ago(DAY_MS + 60_000) }),
  ]);
  const { threads: [second] } = page([fresh]);
  assert.deepEqual(pickNew([first!, second!], new Set(["known"]), start), [fresh, edge]);
});

test("needs the full thread when the search listed only part of it", () => {
  const messages = [1, 2, 3, 4, 5].map((i) => ref(`m${i}`));
  assert.equal(needsFullThread({ id: "t1", messageCount: 7, messages }), true);
  assert.equal(needsFullThread({ id: "t1", messageCount: 5, messages }), false);
});
