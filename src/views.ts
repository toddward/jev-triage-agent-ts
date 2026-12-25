/** The two pages. `html` escapes every value put into it. */

import { html } from "hono/html";
import type { AccountState, Disagreement, RecheckRun, Row } from "./db.ts";
import type { Verdict } from "./gate.ts";
import { ACTIONS, CATEGORIES, NONE_FITS, type Agreement, type Truth } from "./models.ts";

type Html = ReturnType<typeof html>;

const FIELDS: [string, keyof Agreement][] = [["worth acting on", "worth"], ["category", "category"], ["action", "action"]];

const yesNo = (value: boolean) => (value ? "yes" : "no");
const minute = (date: Date) => date.toISOString().slice(0, 16).replace("T", " ");
const answer = (t: Truth) => `${yesNo(t.worth)}, ${t.category} / ${t.action}`;

const layout = (content: Html) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Email triage</title>
<style>
table { border-collapse: collapse; }
th, td { border: 1px solid #ccc; padding: 2px 6px; text-align: left; vertical-align: top; }
form { display: inline; }
</style>
</head>
<body>
${content}
</body>
</html>
`;

const select = (name: string, options: string[], current: string | null, blank?: string) => html`<select name="${name}">
${blank && html`<option value="">${blank}</option>`}${options.map((o) =>
    html`<option value="${o}"${o === current ? html` selected` : ""}>${o}</option>`)}</select>`;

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

function markCell(row: Row, d: IndexData): Html {
  const { mark, answers: a } = row;
  const action = `/marks/${encodeURIComponent(row.messageId)}${d.keep}`;
  return html`${mark && html`${mark.kind === "right" ? "marked right" : `corrected: ${answer(mark)}`}${mark.note && ` (${mark.note})`}<br>`}
${a && html`<form method="post" action="${action}"><input type="hidden" name="kind" value="right"><button>right</button></form>
<form method="post" action="${action}"><input type="hidden" name="kind" value="wrong">
${select("worth", ["yes", "no"], yesNo(a.worth_acting_on >= d.yesAt))}
${select("category", [...CATEGORIES, NONE_FITS], a.category)}
${select("action", ACTIONS, a.action)}
<input name="note" placeholder="note"><button>wrong</button></form>`}`;
}

function tableRow({ row, verdict, confidence }: IndexData["rows"][number], d: IndexData): Html {
  const a = row.answers;
  return html`<tr>
<td>${minute(row.received)}</td>
<td>${row.account}</td>
<td>${row.sender}</td>
<td>${row.viewUrl ? html`<a href="${row.viewUrl}" target="_blank" rel="noopener noreferrer">${row.subject}</a>` : row.subject}${row.wasCut && html` <small>cut</small>`}${row.important && html` <small>important</small>`}</td>
${a ? html`<td>${yesNo(a.worth_acting_on >= d.yesAt)} ${a.worth_acting_on.toFixed(2)}</td>
<td>${a.category}${a.category_fits < d.yesAt && ` (fit ${a.category_fits.toFixed(2)})`} / ${a.action}</td>
<td>${a.urgency_label}</td>
<td>${confidence!.toFixed(2)}</td>
<td>${verdict}</td>` : html`<td colspan="5">error: ${row.lastError} (attempts: ${row.attempts})</td>`}
<td>${row.gmailTab}</td>
<td>${markCell(row, d)}</td>
</tr>
`;
}

export const indexPage = (d: IndexData) => layout(html`<h1>Email triage</h1>
<p><a href="/dashboard">Dashboard</a></p>

<form method="get" action="/">
<label>mailbox ${select("mailbox", d.mailboxes, d.mailbox, "all")}</label>
<label>category ${select("category", CATEGORIES, d.category, "all")}</label>
<label>verdict ${select("verdict", ["skip", "review", "proceed"], d.verdict, "all")}</label>
<button>Filter</button>
</form>

<ul>
${d.accounts.map(({ name, state, connect }) => html`<li>${name}: last check ${state.lastSuccess ? minute(state.lastSuccess) : "never"}${state.lastError && `; error: ${state.lastError}`}${state.warning && `; ${state.warning}`}${connect && html`; <a href="/signin/${name}">Connect</a>`}</li>
`)}</ul>

<div>
<form method="post" action="/poll${d.keep}"><button>Check now</button></form>
${d.recheckRunning ? "re-checking…" : html`<form method="post" action="/recheck${d.keep}"><button>Re-check marked rows</button></form>`}
</div>

${d.latest && summary(d.latest, d.previous)}

<form method="post" action="/test${d.keep}">
Try a sample:
<input name="sender" placeholder="from" required>
<input name="subject" placeholder="subject" required>
<textarea name="body" placeholder="body" rows="3" cols="60" required></textarea>
<button>Classify</button>
</form>

<table>
<tr><th>time (UTC)</th><th>mailbox</th><th>sender</th><th>subject</th><th>worth acting on</th><th>category / action</th>
<th>urgency</th><th>confidence</th><th>gate verdict</th><th>Gmail tab</th><th>mark</th></tr>
${d.rows.map((r) => tableRow(r, d))}</table>`);

export const recheckPage = (run: RecheckRun, rows: { d: Disagreement; answers: Truth; truth: Truth }[]) => layout(html`<p><a href="/">back</a></p>
<h1>Re-check ${run.id}: question set ${run.questionVersion}</h1>
<p>${run.scores
    ? html`${FIELDS.map(([label, field]) => `${label} ${run.scores![field]}/${run.scores!.compared}`).join(", ")}, ${run.skipped} couldn't check`
    : "still running"}</p>
${run.error && html`<p>error: ${run.error}</p>`}

<table>
<tr><th>sender</th><th>subject</th><th>new answer</th><th>your mark</th><th>disagree on</th></tr>
${rows.map(({ d, answers, truth }) => html`<tr>
<td>${d.sender}</td>
<td>${d.subject}</td>
<td>${answer(answers)}</td>
<td>${answer(truth)}${d.mark.kind === "right" && " (original, marked right)"}</td>
<td>${FIELDS.filter(([, field]) => !d.agreement[field]).map(([label]) => label).join(", ")}</td>
</tr>
`)}</table>`);
