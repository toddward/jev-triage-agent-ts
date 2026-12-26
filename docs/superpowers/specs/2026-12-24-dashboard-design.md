# Dashboard: design

Date: 2026-12-24. Status: approved by the user on 2026-12-24. Branch: `Dashboard`.

"(User)" marks what the user decided. "(Claude's call)" marks what Claude filled in; the user can change any of it.

## Intent

Jev already sorts mail. This adds a graphical dashboard: items that matter are promoted to one shared board, and
people work through them. Every source has to produce the same standard event, because more Gmail accounts, IMAP or POP
accounts and sources that aren't email are expected later. (User)

The why, as Claude reads it and the user hasn't corrected: things that need attention shouldn't get lost across several
inboxes, and the people involved should see them without reading the mail.

This round is a soft version for testing the concept. (User)

## Goals

- One standard event that any source can fill in, checked in one place.
- One board that everyone sees and works from. Cards leave it when marked **done** or **dismissed**. (User)
- Mail that Jev promotes becomes an event automatically.
- A demo copy with made-up events, usable from a phone or laptop on the home network, separate from the live app.

## Non-goals

- Real logins, private boards, owners, sharing. The user first agreed to a board each plus a shared one, then chose
  "just one big board for now".
- An IMAP, POP or other new source. The demo only has made-up events from such sources.
- A network endpoint for other programs to send events to.
- Summaries, due dates, notifications, or acting on mail (replying, adding to a calendar).
- Changing the running `email-triage` container. That is a separate step the user approves.

## Anti-goals (a failure even if it works)

- Email text or snippets on the board, or in an event.
- Real mail in the demo, or real mail on a page the network can reach without a login.
- The dashboard having to know which kind of source an event came from.
- A failure in the dashboard stopping mail from being checked.

## Constraints

- Same app, language, libraries and style as now: TypeScript run by Node 24 without a build step, Hono, `node:sqlite`,
  pages made on the server. No new dependency.
- The Python version must still be able to open the database, so existing tables don't change.

## Approaches

1. **Clickable mockup only.** Quickest way to judge the look, but doesn't test the standard event, and gets thrown away.
2. **A new page in the current app: picked by the user.** Includes the real event format, saved cards and working
   buttons, and what's tested can be kept. The dashboard and the email checker run as one program.
3. **A separate dashboard app** that sources send events to over the network. The cleanest split for many outside
   systems, but it needs a second container and secured access between them before the concept is proven. The event
   format would carry over unchanged.

## The standard event

| Field | Meaning | Rule |
|---|---|---|
| `source` | Where it came from, as shown on the card: `personal (Gmail)`, `House alerts` | not empty |
| `sourceId` | The source's own ID for the item | not empty; unique within the source |
| `title` | One line saying what it is (an email's subject) | empty is shown as "(no subject)" |
| `from` | Who or what sent it | may be empty |
| `occurredAt` | When it arrived | a valid date |
| `link` | Opens the original | optional; only `https://` |
| `category` | Kind of item | not empty; any text, so other sources aren't tied to email's six |
| `action` | Suggested next step | one of the existing `ACTIONS` |
| `urgency` | How soon | one of the existing `URGENCY_LEVELS` |
| `sure` | Whether Jev was confident | true or false |

An event is made in two halves, and this is the interface a new source implements:

- **The source fills in** `source`, `sourceId`, `title`, `from`, `occurredAt` and `link`.
- **Jev's answers fill in** `category`, `action`, `urgency` (from `urgency_label`) and `sure`. One shared function does
  this for every source, and also decides whether the item is promoted at all.

One function saves events and checks the rules above; nothing else writes to the events table. A broken rule throws an
error that names the field. (Claude's call)

**Repeats:** an event with the same `source` and `sourceId` as a saved one is ignored. It makes no second card, and a
cleared card doesn't come back. (Claude's call)

## What gets promoted

It uses the existing gate and its cutoffs. The user saw this rule and didn't object:

- `proceed`: promoted, `sure` is true.
- `review`: promoted, `sure` is false, and the card says "Jev isn't sure". Hiding these would lose things.
- `skip`: not promoted.

More calls by Claude:

- **Decided once,** when the item is classified. Changing a cutoff or a question later doesn't add or remove cards. (The
  existing email page recalculates its verdict each time; the board doesn't, since people have already acted on cards.)
- **Saved together with the classification,** in the same database transaction, so a crash can't leave a classified email
  without its card. If saving the event fails for any reason, the classification is still saved, the problem is logged,
  and checking continues.
- **Only newly classified mail is promoted.** The mail already in the database doesn't appear on the board.
- **A retried message** that succeeds is promoted like a new one.
- **"Try a sample" results** are promoted too, with the source `test`. That exercises the whole path without real mail.
- **Re-checks** never create or change events.
- **Gmail's source name** is the account name plus "(Gmail)".

## The board

Layout A from the mockups, picked by the user: four columns, **Right now, Today, This week, Can wait**. The working
mockup is `.superpowers/brainstorm/2764910-1798127013/content/board-layouts.html` (kept on this machine, not in git).
Follow it for the look, light and dark colors, and phone layout, leaving out its dark top strip and layouts B and C.

```
Needs attention                                Source [All v]   View as [Alex v]
10 cards open

Right now     1 | Today         3 | This week     4 | Can wait      2
+--------------+ +--------------+ +--------------+ +--------------+
| Water sensor | | Practice     | | Permission   | | Domain       |
| tripped      | | moved to 6pm | | slip needed  | | renews       |
| Leak sensor  | | Volleyball   | | School       | | Registry     |
| House, 7:52a | | Club, 8:10a  | | Family, Wed  | | Personal,Sun |
| [Do] [notif.]| | [Calendar]   | | [Do] [req.]  | | [Do]         |
| Done Dismiss | | Done Dismiss | | Done Dismiss | | Done Dismiss |
+--------------+ +--------------+ +--------------+ +--------------+
```

- **Address:** `/dashboard`. The existing email page stays at `/`, and each links to the other.
- **Card:** title (a link that opens the original in a new tab, if there is one), from, source and time, the next step,
  the category, "Jev isn't sure" when it applies, and the Done and Dismiss buttons.
- **Next step wording:** `draft_reply` is "Reply", `create_task` is "Do", `add_to_calendar` is "Put on the calendar",
  `file` is "Keep for reference".
- **Order:** newest first in each column. Every open card is shown, with no age limit.
- **Times** show in the viewer's own time zone.
- **Source filter:** All, or one of the sources that has open cards. It applies as soon as it's changed.
- **View as:** a list of names from the config file (`[dashboard] people`). It only records who cleared a card. It
  changes nothing about what's visible, and it isn't security. It starts on the first name, as in the mockup, and the bar
  after each press shows whose name was used. If the list is missing or empty, the choice is hidden and cards are
  cleared without a name. (Claude's call)
- **Keeping choices:** the source and "view as" choices are kept in the page address, so they survive every button press.
- **Done or Dismiss:** the card leaves the board, and a bar says for example "Marked done by Alex" with an **Undo**
  button, which puts it back. Clearing saves the state, the name and the time. The bar survives the page's reload and
  stays until the next card is cleared or a filter changes. After that, a card can't be brought back from the page.
  (Claude's call)
- **Two people, one card:** the first one counts. The second person's press changes nothing and just shows the current
  board. Undo only reverses the clearing it was shown for: it changes nothing if the card is already open, or if someone
  else has cleared it again since.
- **Seeing others' changes:** the page reloads itself every minute.
- **Bad requests:** an unknown card is "not found"; an unknown name or state is refused, and nothing changes.
- **Cleared cards** stay in the database but have no page of their own yet.
- **Dismissed isn't a "wrong" mark.** It doesn't change the tuning data. Using dismissals to tune Jev is a later idea.
- The existing protection against other websites covers the new page and its buttons.

## Storage

One new table, `events`, in the same `triage.db`: the fields above plus state (`open`, `done` or `dismissed`), who
cleared it and when. It is created at startup if missing, like the other tables.

## The demo copy

- One command, `npm run demo`, starts a second copy of the app on port 8001 with its own database in a git-ignored
  folder, so the live app and its data aren't touched. It takes the address to listen on, and defaults to this machine
  only.
- It has no mail accounts, so it checks no mail, and needs no Google or TypeSafe key. It ignores a TypeSafe key set
  in the shell, so nobody on the network can spend it. "Try a sample" on the demo's email page therefore records an error.
- On first start it loads about ten made-up events, like the mockup's: two Gmail accounts, an IMAP one and a non-email
  one, covering all four columns and both sure and unsure. They go through the same save function as real events.
  Dates are relative to the start time. Restarting keeps cleared cards cleared; deleting the folder starts over.
- To make this possible, the port and the public address become settable from the environment. Today the port is fixed at
  8000, and the app refuses any address other than the one in `config.toml`. The app accepts one address at a time, so a
  demo opened to the network works at its network address and not also at `localhost`.
- On the home network anyone can open it without a login. That's acceptable because everything in it is made up.

## Before real mail goes on a board other people can reach

Not part of this work, but it must come first: a login, and HTTPS. Until then the live board is reachable only the way
the current page is, from this machine or through the SSH tunnel.

## Checks

At least: each event rule; repeats, including after clearing; what each verdict does; the classification surviving a bad
event; clear, undo and two people clearing the same card; the source filter; unknown card, name and state; HTML in a
title being shown as text; other websites being refused; an existing database gaining the table without losing
anything; and the demo's events loading once. Then a look at the real page at desktop and phone size.

## Left to the builder

File layout, function names, exact addresses of the button requests, table column names, how times are converted in the
browser, the demo's folder and environment variable names, and the made-up wording.

## Later

Logins and private boards, IMAP and POP, other sources, a network endpoint for events, tuning from dismissals, a page of
cleared cards, and summaries or due dates on cards.
