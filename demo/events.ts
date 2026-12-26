/** Made-up dashboard events, dated back from `now`. */

import type { BoardEvent } from "../src/events.ts";

const HOUR = 3_600_000;

// hours ago, source, title, from, category, action, urgency, sure
const EVENTS: [number, string, string, string, string, string, string, boolean][] = [
  [0.5, "House alerts", "Water sensor tripped in the laundry room", "Leak sensor", "notification", "create_task", "right now", true],
  [1, "club (IMAP)", "Practice moved to 6pm tonight", "Riverside Volleyball", "event", "add_to_calendar", "today", true],
  [20, "personal (Gmail)", "Can you confirm the shelf measurements?", "Oak & Iron Joinery", "request", "draft_reply", "today", true],
  [52, "family (Gmail)", "Water bill is due tonight", "City Utilities", "transaction", "create_task", "today", true],
  [22, "family (Gmail)", "Permission slip needed this week", "Lakeview School", "request", "create_task", "this week", true],
  [70, "personal (Gmail)", "Your dentist appointment is confirmed", "Harbor Dental", "event", "add_to_calendar", "this week", true],
  [26, "personal (Gmail)", "Lunch next week?", "Priya N.", "correspondence", "draft_reply", "this week", false],
  [75, "personal (Gmail)", "Your card statement is ready", "First Harbor Bank", "transaction", "create_task", "this week", false],
  [98, "personal (Gmail)", "Your domain renews next month", "Name Registry", "notification", "create_task", "can wait", true],
  [200, "family (Gmail)", "Photos from the reunion", "Uncle Ray", "correspondence", "file", "can wait", false],
];

export const demoEvents = (now: Date): BoardEvent[] =>
  EVENTS.map(([hours, source, title, from, category, action, urgency, sure], i) => ({
    source, sourceId: `demo-${i + 1}`, title, from, occurredAt: new Date(now.getTime() - hours * HOUR),
    link: source === "House alerts" ? null : "https://example.com/", category, action, urgency, sure,
  }));
