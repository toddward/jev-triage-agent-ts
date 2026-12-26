/** The dashboard page: one shared board of open cards. `html` escapes every value put into it. */

import { html } from "hono/html";
import type { Card } from "./events.ts";
import { iso, URGENCY_LEVELS } from "./models.ts";
import { layout, select, time } from "./page.ts";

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
main { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; align-items: start; }
h2 { font-size: 16px; display: flex; justify-content: space-between; padding: 0 2px; }
h2 span { color: var(--soft); font-weight: 400; }
.bar {
  position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); width: max-content; max-width: calc(100vw - 32px);
  display: flex; gap: 12px; align-items: center; padding: 8px 8px 8px 16px; border-radius: 8px;
  background: var(--ink); color: var(--ground);
}
.bar button { border-color: currentColor; }
@media (max-width: 1000px) { main { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 760px) { main { grid-template-columns: minmax(0, 1fr); } }
</style>`;

const titleOf = (card: Card) => card.title || "(no subject)";

const cardView = (card: Card, { source, as }: BoardData) => html`<article>
<h3>${card.link ? html`<a href="${card.link}" target="_blank" rel="noopener noreferrer">${titleOf(card)}</a>` : titleOf(card)}</h3>
<p class="from">${card.from}</p>
<p class="meta">${card.source}, ${time(card.occurredAt)}</p>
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

export const boardPage = (d: BoardData) => layout("Dashboard", STYLE, html`<header>
<div><h1>Needs attention</h1>
<p>${d.cards.length === 0 ? "All clear" : `${d.cards.length} card${d.cards.length === 1 ? "" : "s"} open`}</p></div>
<form class="filters" method="get" action="/dashboard">
<label>Source ${select("source", d.sources, d.source, { blank: "All", submit: true })}</label>
${d.people.length > 0 && html`<label>View as ${select("as", d.people, d.as, { submit: true })}</label>`}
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
</form>`}`, true);
