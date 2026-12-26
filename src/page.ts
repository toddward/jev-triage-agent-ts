/** What every page shares: the shell, the look, and the time display. */

import { html } from "hono/html";
import { iso } from "./models.ts";

export type Html = ReturnType<typeof html>;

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
button, select, input, textarea, summary { font: inherit; color: inherit; min-height: 40px; border-radius: 6px; border: 1px solid var(--rule); }
button { cursor: pointer; background: none; padding: 6px 14px; }
:focus-visible { outline: 3px solid var(--act); outline-offset: 2px; }
header { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: end; margin-bottom: 14px; }
header div { flex: 1 1 240px; }
header p, label { color: var(--soft); }
h1 { font-size: 30px; line-height: 1.1; letter-spacing: -.02em; }
.filters { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: center; }
label { font-size: 14px; }
select { background: var(--card); color: var(--ink); padding: 8px; font-size: 16px; max-width: 60vw; }
label select { margin-left: 6px; }
section { background: var(--lane); border-radius: 10px; padding: 12px; display: grid; gap: 10px; }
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
</style>`;

// Shows times in the viewer's own time zone: the time today, the weekday within 6 days, otherwise the date.
// With data-clock, earlier days show the time too.
const TIMES = html`<script>
for (const t of document.querySelectorAll("time")) {
  const date = new Date(t.dateTime), days = (Date.now() - date) / 864e5;
  const clock = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  t.textContent = date.toDateString() === new Date().toDateString() ? clock
    : date.toLocaleDateString([], days >= 0 && days < 6 ? { weekday: "long" } : { month: "short", day: "numeric", year: "numeric" })
      + ("clock" in t.dataset ? " " + clock : "");
}
</script>`;

export const time = (date: Date, clock = false) =>
  html`<time datetime="${iso(date)}"${clock ? html` data-clock` : ""}>${iso(date).slice(0, 16).replace("T", " ")} UTC</time>`;

/** With `submit`, a choice applies at once. */
export function select(name: string, options: string[], current: string | null,
  { blank, submit, label }: { blank?: string; submit?: boolean; label?: string } = {}): Html {
  // autocomplete="off": Firefox would otherwise put an old choice back when the page reloads itself
  return html`<select name="${name}" autocomplete="off"${submit ? html` onchange="this.form.submit()"` : ""}${label ? html` aria-label="${label}"` : ""}>
${blank && html`<option value="">${blank}</option>`}${options.map((o) =>
    html`<option value="${o}"${o === current ? html` selected` : ""}>${o}</option>`)}</select>`;
}

export const layout = (title: string, style: Html, content: Html, refresh = false) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh && html`<meta http-equiv="refresh" content="60">`}
<title>${title}</title>
${STYLE}
${style}
</head>
<body>
${content}
${TIMES}
</body>
</html>
`;
