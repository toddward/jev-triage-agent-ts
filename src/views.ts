/** The triage page and the re-check page. `html` escapes every value put into it. */

import { html } from "hono/html";
import type { AccountState, Disagreement, RecheckRun, Row } from "./db.ts";
import type { Verdict } from "./gate.ts";
import { ACTIONS, CATEGORIES, NONE_FITS, type Agreement, type Truth } from "./models.ts";
import { layout, select, time, type Html } from "./page.ts";

const FIELDS: [string, keyof Agreement][] = [["worth acting on", "worth"], ["category", "category"], ["action", "action"]];

const yesNo = (value: boolean) => (value ? "yes" : "no");
const answer = (t: Truth) => `${yesNo(t.worth)}, ${t.category} / ${t.action}`;

const TAG: Partial<Record<Verdict, string>> = { proceed: "sure", review: "unsure" };

const STYLE = html`<style>
main { display: grid; gap: 12px; }
.panel { background: var(--card); border-radius: 8px; padding: 14px; display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: center; }
.panel > div { flex: 1 1 320px; overflow-wrap: anywhere; }
.panel .acts { margin: 0; flex: none; flex-wrap: wrap; }
summary { cursor: pointer; padding: 7px 14px; list-style: none; width: max-content; }
summary::-webkit-details-marker { display: none; }
details[open] > summary { background: var(--lane); }
details form { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
input, textarea { background: var(--card); color: var(--ink); padding: 8px 10px; min-width: 0; max-width: 100%; }
textarea { flex: 1 1 100%; }
.sample { flex: 1 1 100%; }
.sample input { flex: 1 1 220px; }
.mark { flex-wrap: wrap; }
.tags + .meta { margin-top: 8px; }
.tags .sure { background: var(--act); color: var(--on-act); border-color: transparent; }
@media (min-width: 761px) {
  article { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 24px; align-items: center; }
  article:has(details[open]) { grid-template-columns: minmax(0, 1fr); }
  article:not(:has(details[open])) .acts { margin-top: 0; }
}
.scroll { background: var(--card); border-radius: 8px; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid var(--rule); padding: 10px 14px; text-align: left; vertical-align: top; }
th { color: var(--soft); font-size: 14px; font-weight: 400; }
tr:last-child td { border-bottom: 0; }
</style>`;

export type IndexData = {
  rows: { row: Row; verdict: Verdict | null; confidence: number | null }[];
  accounts: { name: string; state: AccountState; connect: boolean }[];
  latest: RecheckRun | undefined;
  previous: RecheckRun | undefined;
  recheckRunning: boolean;
  /** The request's query string, so a POST lands back on the same filtered page. */
  keep: string;
  yesAt: number;
  mailboxes: string[];
  mailbox: string | null;
  category: string | null;
  verdict: string | null;
};

function summary(latest: RecheckRun, previous: RecheckRun | undefined): Html {
  const day = latest.finished!.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const scores = FIELDS.map(([label, field]) =>
    `${label} ${latest.scores![field]}/${latest.scores!.compared}${previous ? ` (was ${previous.scores![field]})` : ""}`);
  return html`<p><a href="/recheck/${latest.id}">question set ${latest.questionVersion}, ${day}: ${scores.join(", ")}, ${latest.skipped} couldn't check</a>${latest.error && `; error: ${latest.error}`}</p>`;
}

const titleOf = (row: Row) => row.subject.trim() || "(no subject)";

function markForms(row: Row, d: IndexData): Html {
  const a = row.answers!;
  const action = `/marks/${encodeURIComponent(row.messageId)}${d.keep}`;
  return html`<div class="acts mark"><form method="post" action="${action}"><input type="hidden" name="kind" value="right"><button aria-label="Right: ${titleOf(row)}">Right</button></form>
<details><summary aria-label="Wrong: ${titleOf(row)}">Wrong…</summary>
<form method="post" action="${action}"><input type="hidden" name="kind" value="wrong">
${select("worth", ["yes", "no"], yesNo(a.worth_acting_on >= d.yesAt), { label: "worth acting on" })}
${select("category", [...CATEGORIES, NONE_FITS], a.category, { label: "category" })}
${select("action", ACTIONS, a.action, { label: "action" })}
<input name="note" placeholder="note" aria-label="note"><button class="done">Save correction</button></form></details></div>`;
}

function emailCard({ row, verdict, confidence }: IndexData["rows"][number], d: IndexData): Html {
  const { answers: a, mark } = row;
  return html`<article>
<div>
<h3>${row.viewUrl ? html`<a href="${row.viewUrl}" target="_blank" rel="noopener noreferrer">${titleOf(row)}</a>` : titleOf(row)}</h3>
<p class="from">${row.sender}</p>
<p class="meta">${row.account}, ${time(row.received, true)}</p>
<p class="meta">${a && `worth acting on: ${yesNo(a.worth_acting_on >= d.yesAt)} ${a.worth_acting_on.toFixed(2)}, confidence ${confidence!.toFixed(2)}, `}Gmail tab: ${row.gmailTab}</p>
${!a && html`<p class="hot">error: ${row.lastError} (attempts: ${row.attempts})</p>`}
<div class="tags">${a && html`<span${TAG[verdict!] ? html` class="${TAG[verdict!]}"` : ""}>${verdict}</span><span>${a.category}${a.category_fits < d.yesAt && ` (fit ${a.category_fits.toFixed(2)})`} / ${a.action}</span><span>${a.urgency_label}</span>`}${row.important && html`<span>important</span>`}${row.wasCut && html`<span>cut</span>`}</div>
${mark && html`<p class="meta">${mark.kind === "right" ? "marked right" : `corrected: ${answer(mark)}`}${mark.note && ` (${mark.note})`}</p>`}
</div>
${a && markForms(row, d)}
</article>
`;
}

export const indexPage = (d: IndexData) => layout("Email triage", STYLE, html`<header>
<div><h1>Email triage</h1>
<p>${d.rows.length} email${d.rows.length === 1 ? "" : "s"} shown</p></div>
<form class="filters" method="get" action="/">
<label>Mailbox ${select("mailbox", d.mailboxes, d.mailbox, { blank: "All", submit: true })}</label>
<label>Category ${select("category", CATEGORIES, d.category, { blank: "All", submit: true })}</label>
<label>Verdict ${select("verdict", ["skip", "review", "proceed"], d.verdict, { blank: "All", submit: true })}</label>
<noscript><button>Show</button></noscript>
<a href="/dashboard">Dashboard</a>
</form>
</header>
<main>
<div class="panel">
<div>${d.accounts.map(({ name, state, connect }) => html`<p>${name}: last check ${state.lastSuccess ? time(state.lastSuccess, true) : "never"}${state.lastError && html`; <span class="hot">error: ${state.lastError}</span>`}${state.warning && `; ${state.warning}`}${connect && html`; <a href="/signin/${name}">Connect</a>`}</p>
`)}${d.latest && summary(d.latest, d.previous)}</div>
<div class="acts">
<form method="post" action="/poll${d.keep}"><button class="done">Check now</button></form>
${d.recheckRunning ? "re-checking…" : html`<form method="post" action="/recheck${d.keep}"><button>Re-check marked rows</button></form>`}
</div>
<details class="sample"><summary>Try a sample…</summary>
<form method="post" action="/test${d.keep}">
<input name="sender" placeholder="from" aria-label="from" required>
<input name="subject" placeholder="subject" aria-label="subject" required>
<textarea name="body" placeholder="body" aria-label="body" rows="3" required></textarea>
<button class="done">Classify</button>
</form></details>
</div>
<section>
${d.rows.length ? d.rows.map((r) => emailCard(r, d)) : html`<p class="empty">Nothing here.</p>`}</section>
</main>`);

export const recheckPage = (run: RecheckRun, rows: { d: Disagreement; answers: Truth; truth: Truth }[]) => layout(`Re-check ${run.id}`, STYLE, html`<header>
<div><h1>Re-check ${run.id}</h1>
<p>question set ${run.questionVersion}</p></div>
<a href="/">Email triage</a>
</header>
<main>
<p>${run.scores
    ? html`${FIELDS.map(([label, field]) => `${label} ${run.scores![field]}/${run.scores!.compared}`).join(", ")}, ${run.skipped} couldn't check`
    : "still running"}</p>
${run.error && html`<p class="hot">error: ${run.error}</p>`}
<div class="scroll"><table>
<tr><th>sender</th><th>subject</th><th>new answer</th><th>your mark</th><th>disagree on</th></tr>
${rows.map(({ d, answers, truth }) => html`<tr>
<td>${d.sender}</td>
<td>${d.subject}</td>
<td>${answer(answers)}</td>
<td>${answer(truth)}${d.mark.kind === "right" && " (original, marked right)"}</td>
<td>${FIELDS.filter(([, field]) => !d.agreement[field]).map(([label]) => label).join(", ")}</td>
</tr>
`)}</table></div>
</main>`);
