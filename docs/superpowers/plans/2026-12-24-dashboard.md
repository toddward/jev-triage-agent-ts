# Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn what Jev promotes into standard events, show them on one shared board at `/dashboard`, and provide a demo copy with made-up events.

**Architecture:** A source supplies a `SourceItem`; one shared function adds Jev's answers to make a `BoardEvent`; one database function checks and saves it. The board is a server-made page with plain forms, like the current one. The demo is the same app started with its own config, port and database.

**Tech Stack:** What's there now: TypeScript on Node 24, Hono, `node:sqlite`, `node:test`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-24-dashboard-design.md`

## In short

1. The standard event, its checks and its table.
2. Promotion: newly classified mail and samples become events.
3. The board: layout A, Done, Dismiss, Undo, source filter, "view as".
4. The demo: `npm run demo` on port 8001, about ten made-up cards.

## Global constraints

- Work on the `Dashboard` branch. Commit per task; don't push. Don't touch the running `email-triage` container, its volume or port 8000.
- Existing tables don't change. No email body or snippet in an event or on the board.
- The dashboard must never stop mail from being checked.
- `sure` is true for `proceed`, false for `review`; `skip` makes no event. Decided once, at classification.
- Smallest complete change, in the style of the surrounding code.
- Every task ends with `npm test` (typecheck, then all tests) passing. Baseline: 102 tests.

## Review focus

- The last card of a filtered source is cleared: the board stays on that filter, empty, and the filter still names it. (Task 3)
- Done pressed twice, or by two people: the second press is harmless and shows the board, not an error. (Task 3)
- A saved link has a "view as" name that's no longer in the config: the page opens on the first name. (Task 3)
- An email fails, then succeeds on a retry: its card still links to Gmail. (Task 2)
- Two sources use the same item ID: both cards appear. (Task 1)

## Task 1: The standard event and its storage

**Files:** create `src/events.ts`, `tests/events.test.ts`; modify `src/db.ts`, `tests/db.test.ts`.

**Produces:**

```ts
// events.ts
type SourceItem = { source: string; sourceId: string; title: string; from: string; occurredAt: Date; link: string | null };
type BoardEvent = SourceItem & { category: string; action: string; urgency: string; sure: boolean };
type Card = BoardEvent & { id: number; state: "open" | "done" | "dismissed"; clearedBy: string | null; clearedAt: Date | null };
class EventError extends Error {}
function toEvent(item: SourceItem, a: TriageAnswers, s: Pick<Settings, "skipBelow" | "proceedAt">): BoardEvent | null;
function checkEvent(event: BoardEvent): void; // throws EventError naming the field
// Db
saveEvent(event: BoardEvent): boolean;        // checks first; false for a repeat
openEvents(): Card[];                         // newest first, no limit
getEvent(id: number): Card | null;
clearEvent(id: number, state: "done" | "dismissed", by: string | null, when: Date): boolean; // only if open
undoClear(id: number, clearedAt: string): boolean; // only if that clearing is still the current one
```

Table `events`: `id INTEGER PRIMARY KEY, source, source_id, title, sender, occurred, link, category, action, urgency, sure, state DEFAULT 'open', cleared_by, cleared_at, UNIQUE (source, source_id)`. Times are saved with `iso()`, as elsewhere.

- [ ] **Step 1: Write the failing tests**
  - `toEvent`: `answers({ worth_acting_on: 0.2 })` gives `null`; the default `answers()` (0.8 worth, 0.7 fit) gives `sure: true`; `answers({ category_fits: 0.5 })` gives `sure: false`; `urgency` equals `urgency_label`.
  - `checkEvent`: a valid event passes, also with an empty `title`, an empty `from`, `link: null` and `category: "sensor"`. Each of these throws `EventError` matching the field name: empty `source`, `sourceId` or `category`; `occurredAt: new Date("x")`; `link: "javascript:alert(1)"`; `link: "http://x"`; `action: "dance"`; `urgency: "soon"`.
  - `saveEvent`: true, then false for the same `source` and `sourceId`; true for the same `sourceId` from another source. After `clearEvent`, a repeat returns false and `openEvents()` stays empty.
  - `clearEvent`: the first call is true, the second (`dismissed`, "Sam") is false, and `getEvent` still says `done`, "Alex" and the first time.
  - `undoClear`: a wrong time is false; the right one is true and empties `clearedBy` and `clearedAt`; again is false. Cleared by Alex, undone, then cleared by Sam later: Alex's time is false.
  - In the existing "opens a database from before the newest columns" test: `openEvents()` is `[]` and the old rows are still there.
- [ ] **Step 2:** `node --test tests/events.test.ts tests/db.test.ts`. Expected: fails, `events.ts` not found.
- [ ] **Step 3:** Implement. `toEvent` uses `verdict()` from `gate.ts`.
- [ ] **Step 4:** `npm test`. Expected: all pass.
- [ ] **Step 5:** Commit "Add the standard dashboard event and its table".

## Task 2: Promote what Jev classifies

**Files:** modify `src/db.ts`, `src/poller.ts`, `src/web.ts` (`POST /test`); test `tests/db.test.ts`, `tests/poller.test.ts`, `tests/web.test.ts`.

**Consumes:** `toEvent`, `saveEvent`.

**Produces:**

```ts
// Db
messageItem(messageId: string, source: string): SourceItem; // from the saved row, so a retry has its Gmail link too
recordTriage(messageId, result, questionVersion, bodyChars, wasCut, event: BoardEvent | null = null): void;
```

`recordTriage` saves the event inside its existing transaction. If `saveEvent` throws, it logs `dashboard event for <messageId> not saved` with the error, and still commits the classification.

- [ ] **Step 1: Write the failing tests**
  - Checker: a new message gives one card with source `personal (Gmail)`, its subject, sender, date and `viewUrl`. An empty `viewUrl` becomes `link: null`.
  - Checker: `worth_acting_on: 0.2` gives a classified row and no card.
  - Checker: a message that fails once, then succeeds, gives one card with its Gmail link. A failed one gives none.
  - `recordTriage` with `action: "dance"` in the event: the row is `ok`, there's no card, and the log has the line above.
  - `POST /test`: a promoted sample gives a card with source `test` and no link.
  - Re-check: running it leaves `openEvents()` unchanged.
- [ ] **Step 2:** Run those three files plus `tests/recheck.test.ts`. Expected: the card tests fail; the re-check one passes already.
- [ ] **Step 3:** Implement. The checker's source is `` `${account} (Gmail)` ``.
- [ ] **Step 4:** `npm test`. Expected: all pass.
- [ ] **Step 5:** Commit "Promote classified mail to dashboard events".

## Task 3: The board

**Files:** create `src/board.ts` (the page), `tests/board.test.ts`; modify `src/config.ts`, `src/web.ts`, `src/views.ts` (a link to `/dashboard`), `config.toml` (a commented `[dashboard] people` example), `tests/helpers.ts`, `tests/config.test.ts`.

**Consumes:** the `Db` functions from Task 1.

**Produces:**

```ts
// Settings gains: people: string[]   from [dashboard] people; [] if missing; anything but a list of non-empty strings stops the start
type BoardData = { cards: Card[]; sources: string[]; source: string | null; people: string[]; as: string | null; cleared: Card | null };
function boardPage(data: BoardData): Html;
```

Addresses:

- `GET /dashboard?source=&as=&cleared=&at=`: the board. The Undo bar shows only if card `cleared` was cleared at exactly `at`.
- `POST /dashboard/:id/clear?source=&as=` with `state` and `by`: 404 for an unknown card, then 400 for a state other than `done` or `dismissed`, or a name not in `people`. With no `people`, `by` is ignored and nothing is recorded. Redirects (303) to the board with `cleared` and `at` if this press cleared the card, without them if not.
- `POST /dashboard/:id/undo?source=&as=` with `at`: 404 for an unknown card, otherwise redirects (303) to the board.

- [ ] **Step 1: Write the failing tests**
  - Config: `people = ["Alex", "Sam"]` is read; missing gives `[]`; `people = "Alex"` and `people = [""]` throw, matching `/people/`.
  - Four columns in order with counts, each card in its own; newest first; `3 cards open`, `1 card open`, `All clear`.
  - Card wording: `Reply`, `Do`, `Put on the calendar`, `Keep for reference`; `Jev isn’t sure` only when unsure; an empty title shows `(no subject)`; a link has `target="_blank" rel="noopener noreferrer"`; no link means plain text.
  - A title of `<script>x</script>` is shown as text.
  - Source filter: shows only that source; clearing its last card keeps it selected with `All clear`.
  - Done: 303, the card is gone, the page says `Marked done by Alex` and has Undo; undo brings it back and the bar goes. `source` and `as` are still in every redirect.
  - A second press on the same card: 303, no bar, and the first clearing stands.
  - `as=Nobody` opens on the first name. With `people: []` there is no "View as" and the bar says `Marked done`.
  - Unknown card 404; `state=gone` 400; `by=Nobody` 400; in each case nothing changes.
  - A foreign `origin` on clear gives 403.
  - The page has `<meta http-equiv="refresh" content="60">`, and `/` and `/dashboard` link to each other.
- [ ] **Step 2:** `node --test tests/board.test.ts tests/config.test.ts`. Expected: fails.
- [ ] **Step 3:** Implement. Take the colors and card, lane, toast and phone styles from `.superpowers/brainstorm/2764910-1798127013/content/board-layouts.html`, without its top strip or layouts B and C. Filters send their form on change, with a button when scripts are off. Times are `<time datetime>` with UTC text; a short script rewrites them in the viewer's time zone: the time if today, the weekday within 6 days, otherwise the date. Each Done and Dismiss button's label for screen readers includes the card title.
- [ ] **Step 4:** `npm test`. Expected: all pass.
- [ ] **Step 5:** Commit "Add the dashboard board".

## Task 4: The demo copy

**Files:** create `demo/config.toml` (no accounts; people Alex, Sam, Jordan), `demo/events.ts`, `demo/start.ts`, `tests/demo.test.ts`; modify `src/config.ts`, `src/main.ts`, `package.json`, `tsconfig.json` (include `demo`), `.gitignore` (`demo/data/`), `README.md`.

**Consumes:** `saveEvent`, `BoardEvent`.

**Produces:**

```ts
function demoEvents(now: Date): BoardEvent[]; // demo/events.ts
// Environment: PORT (default 8000) in main.ts; PUBLIC_BASE_URL overrides public_base_url in loadSettings
```

`demo/start.ts` takes `HOST` (default this machine only, opened as `http://localhost:8001`) and `PORT` (default 8001). It refuses `HOST=0.0.0.0` with a message to use the address people will open. It sets the config, questions, data folder and public address, removes `TYPESAFE_API_KEY`, saves the demo events, then imports `src/main.ts`. Saving them on every start is safe, because repeats are ignored.

- [ ] **Step 1: Write the failing tests**
  - `PUBLIC_BASE_URL: "http://10.0.0.5:8001/"` gives `publicBaseUrl` `http://10.0.0.5:8001`.
  - `demoEvents(NOW)`: ten events, all pass `checkEvent`; they cover all four urgencies, both `sure` values, and the sources `personal (Gmail)`, `family (Gmail)`, `club (IMAP)` and `House alerts`; none is later than `NOW`.
  - Saving them twice, with one cleared in between, leaves nine open.
- [ ] **Step 2:** `node --test tests/demo.test.ts tests/config.test.ts`. Expected: fails.
- [ ] **Step 3:** Implement, with the mockup's ten cards. README: how to start the demo, open it on the home network and reset it; `[dashboard] people`; and what a new source has to supply.
- [ ] **Step 4:** `npm test`. Expected: all pass.
- [ ] **Step 5: Look at the real thing.** Start it with `HOST=<network address> npm run demo`. Check: ten cards; Done, Undo, the filter and "view as" in a real browser; screenshots at 1280 and 390 wide, light and dark, with no sideways scrolling; a restart keeps cleared cards cleared; "Try a sample" records an error even with `TYPESAFE_API_KEY` set; the live app still answers on port 8000 and its container hasn't restarted.
- [ ] **Step 6:** Commit "Add the dashboard demo". Leave the demo running for you to try, and stop the mockup server.

## After this

Nothing goes live. Rebuilding the `email-triage` container with the board, and pushing the branch, are separate steps you'd approve.
