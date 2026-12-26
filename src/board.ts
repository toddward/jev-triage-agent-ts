/** The dashboard page: one shared board of open cards. `html` escapes every value put into it. */

import { html } from "hono/html";
import type { Card } from "./events.ts";
import { iso, URGENCY_LEVELS } from "./models.ts";

const STEPS: Record<string, string> = {
  draft_reply: "Reply",
  create_task: "Do",
  add_to_calendar: "Put on the calendar",
  file: "Keep for reference",
};

export type BoardData = {
  cards: Card[];
  sources: string[];
  source: string | null;
  people: string[];
  /** Who is looking: recorded when they clear a card, and nothing else. */
  as: string | null;
  /** The card just cleared, which can be undone. */
  cleared: Card | null;
};

/** The choices kept in the page address. Empty ones are left out. */
export function boardQuery(values: Record<string, string | null>): string {
  const query = new URLSearchParams(Object.entries(values).filter((v): v is [string, string] => Boolean(v[1])));
  return query.size ? `?${query}` : "";
}

const STYLE = html`<style>
:root {
  color-scheme: light dark;
  --ground: #e9eeec; --lane: #dfe6e3; --card: #fbfcfc; --ink: #16211e; --soft: #53645f; --rule: #c6d1cd;
  --act: #0f5c4d; --on-act: #ffffff; --hot: #b3261e; --unsure: #7a5200; --unsure-bg: #f6e7c1;
}
@media (prefers-color-scheme: dark) { :root {
  --ground: #111917; --lane: #18221f; --card: #202c29; --ink: #e6eeeb; --soft: #9db0aa; --rule: #33433e;
  --act: #7fd1bd; --on-act: #0b1f1a; --hot: #ff8a7a; --unsure: #f2cf7e; --unsure-bg: #43350f;
} }
* { box-sizing: border-box; }
body {
  margin: 0 auto; max-width: 1320px; padding: 24px 16px 96px; background: var(--ground); color: var(--ink);
  font: 16px/1.45 "Avenir Next", Seravek, "Segoe UI", system-ui, sans-serif;
}
h1, h2, h3, p { margin: 0; }
a { color: inherit; text-underline-offset: 3px; }
button, select { font: inherit; color: inherit; min-height: 40px; border-radius: 6px; border: 1px solid var(--rule); }
button { cursor: pointer; background: none; padding: 6px 14px; }
:focus-visible { outline: 3px solid var(--act); outline-offset: 2px; }
header { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: end; margin-bottom: 14px; }
header div { flex: 1 1 240px; }
header p, label { color: var(--soft); }
h1 { font-size: 30px; line-height: 1.1; letter-spacing: -.02em; }
.filters { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: center; }
label { font-size: 14px; }
select { background: var(--card); color: var(--ink); padding: 8px; margin-left: 6px; font-size: 16px; max-width: 60vw; }
main { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; align-items: start; }
section { background: var(--lane); border-radius: 10px; padding: 12px; display: grid; gap: 10px; }
h2 { font-size: 16px; display: flex; justify-content: space-between; padding: 0 2px; }
h2 span { color: var(--soft); font-weight: 400; }
.hot { color: var(--hot); }
.empty { color: var(--soft); font-size: 14px; padding: 6px 2px 10px; }
article { background: var(--card); border-radius: 8px; padding: 14px; min-width: 0; overflow-wrap: anywhere; }
h3 { font-size: 17px; line-height: 1.3; text-wrap: pretty; }
.from { margin-top: 4px; }
.meta { color: var(--soft); font-size: 14px; margin-top: 2px; }
.tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; font-size: 13px; }
.tags span { border: 1px solid var(--rule); border-radius: 4px; padding: 1px 7px; }
.tags .unsure { background: var(--unsure-bg); color: var(--unsure); border-color: transparent; }
.acts { display: flex; gap: 8px; margin-top: 12px; }
.done { background: var(--act); color: var(--on-act); border-color: var(--act); font-weight: 600; }
.bar {
  position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); width: max-content; max-width: calc(100vw - 32px);
  display: flex; gap: 12px; align-items: center; padding: 8px 8px 8px 16px; border-radius: 8px;
  background: var(--ink); color: var(--ground);
}
.bar button { border-color: currentColor; }
@media (max-width: 1000px) { main { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 760px) { main { grid-template-columns: minmax(0, 1fr); } }
</style>`;

// Shows times in the viewer's own time zone: the time today, the weekday within 6 days, otherwise the date.
const TIMES = html`<script>
for (const t of document.querySelectorAll("time")) {
  const date = new Date(t.dateTime), days = (Date.now() - date) / 864e5;
  t.textContent = date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], days >= 0 && days < 6 ? { weekday: "long" } : { month: "short", day: "numeric", year: "numeric" });
}
</script>`;

const titleOf = (card: Card) => card.title || "(no subject)";

// autocomplete="off": Firefox would otherwise put an old choice back when the page reloads itself
const select = (name: string, options: string[], current: string | null, blank?: string) => html`<select name="${name}" autocomplete="off" onchange="this.form.submit()">
${blank && html`<option value="">${blank}</option>`}${options.map((o) =>
    html`<option value="${o}"${o === current ? html` selected` : ""}>${o}</option>`)}</select>`;

const cardView = (card: Card, { source, as }: BoardData) => html`<article>
<h3>${card.link ? html`<a href="${card.link}" target="_blank" rel="noopener noreferrer">${titleOf(card)}</a>` : titleOf(card)}</h3>
<p class="from">${card.from}</p>
<p class="meta">${card.source}, <time datetime="${iso(card.occurredAt)}">${iso(card.occurredAt).slice(0, 16).replace("T", " ")} UTC</time></p>
<div class="tags"><span>${STEPS[card.action]}</span><span>${card.category}</span>${!card.sure && html`<span class="unsure">Jev isn’t sure</span>`}</div>
<form class="acts" method="post" action="/dashboard/${card.id}/clear${boardQuery({ source, as })}">
${as && html`<input type="hidden" name="by" value="${as}">`}
<button class="done" name="state" value="done" aria-label="Done: ${titleOf(card)}">Done</button>
<button name="state" value="dismissed" aria-label="Dismiss: ${titleOf(card)}">Dismiss</button>
</form>
</article>
`;

function lane(urgency: string, d: BoardData) {
  const cards = d.cards.filter((card) => card.urgency === urgency);
  const name = urgency[0]!.toUpperCase() + urgency.slice(1);
  return html`<section><h2${urgency === "right now" && cards.length ? html` class="hot"` : ""}>${name} <span>${cards.length}</span></h2>
${cards.length ? cards.map((card) => cardView(card, d)) : html`<p class="empty">Nothing here.</p>`}</section>
`;
}

export const boardPage = (d: BoardData) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>Dashboard</title>
${STYLE}
</head>
<body>
<header>
<div><h1>Needs attention</h1>
<p>${d.cards.length === 0 ? "All clear" : `${d.cards.length} card${d.cards.length === 1 ? "" : "s"} open`}</p></div>
<form class="filters" method="get" action="/dashboard">
<label>Source ${select("source", d.sources, d.source, "All")}</label>
${d.people.length > 0 && html`<label>View as ${select("as", d.people, d.as)}</label>`}
<noscript><button>Show</button></noscript>
<a href="/">Email triage</a>
</form>
</header>
<main>
${URGENCY_LEVELS.toReversed().map((urgency) => lane(urgency, d))}</main>
${d.cleared && html`<form class="bar" method="post" action="/dashboard/${d.cleared.id}/undo${boardQuery({ source: d.source, as: d.as })}">
<span role="status">Marked ${d.cleared.state}${d.cleared.clearedBy && ` by ${d.cleared.clearedBy}`}</span>
<input type="hidden" name="at" value="${iso(d.cleared.clearedAt!)}">
<button>Undo</button>
</form>`}
${TIMES}
</body>
</html>
`;
