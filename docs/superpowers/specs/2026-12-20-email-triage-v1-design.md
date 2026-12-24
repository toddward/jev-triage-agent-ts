# Email triage agent, v1: design

Date: 2026-12-20. Status: draft, waiting for the user's approval. Not committed (the folder isn't a
git repo, and nothing gets committed unless the user asks).

Earlier context: `HANDOFF.md` and `concept-diagram.png` in this folder. This document replaces the
handoff wherever they differ.

## Intent

The user's words: "For the purposes of learning, I'm fine with switching things up for the easiest
path." This is a learning project. Building an agent that reads mail through MCP and classifies it
with JEV is the point. Where two options tie, take the simpler one.

The longer-term idea, which is Claude's reading and hasn't been corrected: stop mail that needs
attention from getting lost across several inboxes, and have the agent take the first step. The
concept diagram shows where that leads (extractors, a model router, handlers). v1 builds only the
first half: watch, classify, show.

The user wants to start simple and build up from there.

## Goals (v1)

- Watch one Gmail account (the user's personal account) through Google's Gmail MCP server, checking
  every 5 minutes.
- Classify each new incoming message with one JEV call that asks five questions, and store the
  answers, the answering model and the raw response.
- Show the results on a page: newest first, filterable, with a dry-run gate verdict on every row.
- Let the user mark a row right, or mark it wrong and save the correct answers. These marks are the
  data for tuning the questions and cutoffs later.
- Turn the marks into a test set: one button runs JEV again on every marked email with the current
  questions and shows how many answers agree with the marks, next to the previous run's score. The
  user picked this (option A) over sending marks to JEV as examples. Marks never train JEV: the
  model is pinned, and TypeSafe doesn't train on customer data without consent.
- Make a second account cost one config entry, one Google client made from that account, and one
  sign-in. The handoff said "one config entry plus one sign-in". The Google client was added because
  a personal-mode client works only for the account that made it (see Sign-in).

## Non-goals (v1)

- No extractors, no model router, no handlers, no notifications. The agent does nothing to the mail
  (enforced by the read-only Google scope).
- No login on the page. It is reachable only on `127.0.0.1` through an SSH tunnel.
- No Quadlet or systemd unit. After a reboot the user runs `podman start email-triage` by hand.
- No Proton or IMAP, and no family account yet.
- No storing of email bodies (see Storage).

## Anti-goals (a failure even if it technically works)

- The agent changes, sends or deletes mail.
- An LLM gets MCP tools. Only the poller holds the Gmail connection, and JEV only receives text.
- Work or federal mailboxes are connected. Every body goes to TypeSafe, so those stay out.
- Infrastructure eats the learning. If a piece turns into a project of its own, pick the easier path.

## Constraints (decided by the user)

- **Stack:** Python + FastAPI.
- **Runs as:** one process in one Podman container (Podman 5.8, no Docker), started with a plain
  `podman run`: `--restart=on-failure`, port bound to `127.0.0.1` (the user reaches it from a Mac
  through SSH port forwarding), SQLite database and Google token files on a named volume, API keys
  as Podman secrets.
- **v1 is triage only.**
- **Mailbox:** the personal Gmail account to start.
- **Gmail goes through MCP.** The agent is a plain MCP client. It is not an LLM choosing tools.
- **Classification goes through JEV (TypeSafe).**

## Approaches

Both were settled in the earlier conversation:

- **v1 scope.** (A) Triage only: **picked**, so real mail decides the categories and the downstream
  work before any of it gets built. (B) One end-to-end path for events (Haiku extracts the details,
  then the agent proposes a calendar entry for approval): rejected for now, because it fixes the
  categories and schema before there's any data.
- **Process shape.** (1) One FastAPI process with a background polling loop: **picked**, because a
  single container needs it. (2) A timer-driven polling script plus a read-only FastAPI viewer:
  rejected, because it needs cron inside the image or a second container.

## What real mail showed (checked 2026-12-20)

The latest 50 threads in the personal inbox, out of about 200 that arrive a week:

- about 18 money and orders: bank alerts, statements, bills, receipts, Amazon, USPS
- 13 automated account and service notices
- 10 marketing (Celebrity Cruises alone sent five in two days)
- 2 school newsletters
- 7 written by people: the volleyball club three times, a shelf order, the lawn service, a friend,
  and family forwards

Nothing looked like a review of the user, and nothing was clearly an event invitation. Four threads
included the user's own replies. `search_threads` returned the shape described below.

## Design

### Sign-in (Claude's call)

- **Google client:** created with Google's "Quick setup for personal use" (Personal mode onboarding
  in the Cloud console). It makes a client that works only for the user's own account and needs no
  app verification or consent-screen setup. It also enables the Gmail API and the Gmail MCP API and
  ticks "Use this client for an AI-powered agent". Google rejects requests from clients that don't
  have that setting. Pick the **Web application** type, with the redirect URI
  `http://localhost:8000/oauth/callback`.
- **One client per account (Claude's call).** A personal-mode client works only for the Google
  account that made it, so the family Gmail would need its own client, made while signed in as that
  account. Client credentials are therefore stored per account, not globally. The other way would be
  one ordinary client in "Testing" status with both accounts as test users, but that brings back the
  7-day refresh-token problem.
- **Scope:** `https://www.googleapis.com/auth/gmail.readonly` only.
- **The sign-in is a link on the page**, not a command. Each account row on the page has a "Connect"
  link that goes to Google with that account's client, `access_type=offline` and `prompt=consent`
  (a Web client gets no refresh token without them). The OAuth `state` carries the account name, so
  the callback knows which token file to write. Google sends the browser back to `localhost:8000` on the Mac, the
  SSH tunnel carries that to the app, and the app writes `/data/tokens/<account>.json` on the volume.
  This replaces the handoff's sign-in command: it needs no extra port and no copying of codes.
- **Expired or revoked tokens:** if refreshing fails (`invalid_grant`), the account is marked "needs
  sign-in" on the page, the poller skips it, and the Connect link fixes it. The handoff's warning
  about 7-day refresh tokens applied to apps in "Testing" status. Personal mode skips that setup, so
  it probably doesn't apply. The first week of running will show.

### Gmail MCP client (Claude's call)

- Endpoint: **`https://gmailmcp.googleapis.com/mcp/v1self`**, not `/mcp/v1`. Google's servers can
  ask the user to approve sensitive calls mid-request ("form elicitation"). An unattended poller can't
  answer those. `/mcp/v1self` is Google's endpoint for clients that don't support them, and it offers
  the tools that work without approval. Read-only search and get should be among them; verify on the
  first run.
- MCP Python SDK 2.x, streamable HTTP, with an `Authorization: Bearer <access token>` header. Google
  documents this method. The access token comes from the stored refresh token through `google-auth`
  and is refreshed before it expires (it lasts about an hour).

### Each check

Runs every 5 minutes for each connected account. `POST /poll` triggers a check right away. A lock
makes sure only one check runs at a time.

1. **Search:** `search_threads` with `query="in:inbox newer_than:Nd"`, `pageSize=50`,
   `view=THREAD_VIEW_MINIMAL`, following `pageToken` until the results run out. N is the number of
   whole days since the last successful check plus 1, between 1 and 7, so the agent catches up after
   the container has been stopped. The first check ever uses 1. Gmail's date filters work by whole
   days, so the deduplication in step 2 is required.
2. **Pick the messages to classify.** Each thread lists up to 5 messages (ID, sender, recipients,
   date, labels, subject, snippet). Keep a message only if:
   - it doesn't carry the `SENT` label (the user's own replies are skipped)
   - its ID isn't in the database yet
   - its date falls inside the search window (older messages in the same thread are skipped)

   If a thread's `messageCount` is larger than the number of messages listed, call `get_thread` for
   the full list. Which 5 messages the search returns for long threads is unverified.
3. **Fetch:** `get_message` with `messageFormat=PLAIN_TEXT`. Google converts HTML to text, and
   attachments come back as names only.
4. **Classify:** one JEV call (below), then store the result.

**Failures:** if fetching or classifying fails, store the message with an error and its attempt
count. Later checks retry it, up to 3 attempts, after which it stays on the page as an error row. A
failure in one message never stops the rest of the check.

### JEV call

- `typesafe-sdk`, `AsyncTypeSafeClient` (it retries 429 responses by itself), key in
  `TYPESAFE_API_KEY`.
- **US-only endpoint, `https://api.us.typesafe.ai` (Claude's call).** TypeSafe emailed on 2026-12-19
  that starting no earlier than 2027-01-16, `api.typesafe.ai` may process requests in the EU and
  Asia-Pacific. US-only costs 1.1×. At about 200 emails a week, JEV costs well under a dollar a month either way.
- Model pinned to `jev-1.16.0` (LTS, 24 months). Don't use `jev-latest`, which can move.
- **Input text:** From, To, Date, Subject, attachment names, then the plain-text body. The body is
  cut at 50,000 characters, well inside the limits of 64k tokens per request and 32k per question.
  Cut rows are flagged (Claude's call).
- **The questions live in `questions.toml`, not in code (Claude's call).** That file holds the
  wording, the options and the category definitions below. The agent reads it again at each check,
  so a wording change takes effect without rebuilding the image. Every classification records a
  short version of the question set it used (a hash of the file).

### The five questions

`review_of_you` was dropped: a week of personal mail had none, and with learning as the goal there
was no reason to keep a category with no data behind it. It can come back when an account that gets
reviews is connected. `personal` became `correspondence` and `newsletter` became `bulk`, based on
the real mail above.

| Question | Type | Wording and options |
|---|---|---|
| worth_acting_on | Noul | Does this email need the recipient to do, decide, reply to or keep track of something? |
| category | Choice | Which kind of email is this? Options below. |
| category_fits | Noul | Does one of those categories clearly fit this email? (TypeSafe's "companion Noul", used instead of an `other` option.) |
| action | Choice | What should happen next? `add_to_calendar` (it has a date to keep), `draft_reply` (someone expects an answer), `create_task` (something to do later, such as pay, sign or fix), `file` (nothing to do, keep for reference) |
| urgency | Score | How soon does this need attention? can wait / this week / today / right now |

The category options go into the question with these definitions:

- `event`: an invitation, appointment or schedule with a date
- `request`: someone asks the recipient to do, decide or review something, including reviewing a
  document
- `correspondence`: a person writing to the recipient directly, including businesses they're dealing
  with (a coach, a contractor, a shop about an order), when it isn't an event or a request
- `transaction`: money moved or an order changed: charges, payments, bills, statements, receipts,
  shipping
- `notification`: any other automated notice about an account or service
- `bulk`: promotions, sales and newsletters sent to a list

There's no `ignore` action, because worth_acting_on covers that.

### Gate (dry run)

Nothing is skipped or acted on. Each row shows what the gate *would* do:

- **skip** if worth_acting_on is below 0.3
- **proceed** if worth_acting_on, category_fits, the probability of the chosen category and the
  probability of the chosen action are all 0.7 or higher
- **review** otherwise

The cutoffs live in config. The verdict is computed when the page is drawn, not stored, so changing
a cutoff re-scores every past row (Claude's call, so tuning can be judged against history).

### Re-checking marked rows (the user picked this)

The loop it supports: change a question in `questions.toml`, press "Re-check marked rows", and see
whether agreement with your marks went up or down.

- **What runs:** for every row with a mark, fetch the body again with `get_message` and make one
  JEV call with the current question set. Emails that can no longer be fetched (deleted, for
  example) are counted as "couldn't fetch" and skipped. Rows under the `test` mailbox are left out,
  because their pasted bodies aren't stored (Claude's call). It runs in the background under the
  same lock as a check, and the page shows "re-checking…" while it runs. At 50 marked rows it costs
  a fraction of a cent.
- **What it's compared against:** for a row marked right, JEV's original answers; for a row marked
  wrong, your corrected answers.
- **How agreement is counted (Claude's call, adjustable):**
  - worth_acting_on agrees when the new answer, read as yes at 0.5 or higher, matches
  - category agrees when the new chosen category matches, and `none fits` agrees when the new
    category_fits is below 0.5
  - action agrees when the new chosen action matches
- **What the page shows:** the latest run's scores per question, next to the previous run's. For
  example: "question set 3f9a1c, Dec 28: worth acting on 47/50, category 41/50 (was 35), action
  38/50". Below that, a list of the emails that disagree, with the new answer next to your mark.
- **Nothing is overwritten.** A re-check never changes a row's original answers on the main table.
  Its results are stored separately.

### Storage (SQLite on the volume)

- **messages:** account, message ID, thread ID, received time, sender, subject, snippet, Gmail
  labels (raw), Gmail tab (from the `CATEGORY_*` label) and the `IMPORTANT` flag, body length,
  whether it was cut, status (ok / error), attempts, last error.
- **triage:** message ID, model that answered, question-set version, parsed answers, raw JEV
  response, time.
- **recheck runs:** run ID, question-set version, model, start and end time, scores per question,
  number of emails that couldn't be fetched.
- **recheck results:** run ID, message ID, parsed answers, raw JEV response, and whether each of
  the three answers agreed.
- **marks:** message ID, `right` or `wrong`, time, and for `wrong`: correct worth_acting_on
  (yes / no), correct category (one of the six or `none fits`), correct action, optional note. The
  latest mark counts. Rows with no mark are unchecked and are left out of tuning.
- **accounts state:** last successful check and last error, per account.

Bodies are not stored (Claude's call): they can be fetched again by message ID, and not keeping them
keeps the database free of personal mail beyond headers and snippets.

Gmail's own tab and Important flag are stored because they come free with each search result, so the
page can show where JEV and Gmail's own sorting disagree (Claude's call).

### Page and endpoints

- `GET /`: the table, newest first. Filters (query parameters): mailbox, category, verdict. Columns:
  time, mailbox, sender, subject, category / action, urgency, confidence, gate verdict, Gmail tab.
  Each row has two controls (Claude's call, replacing the handoff's "wrong" control alone):
  - **right**: one click confirms JEV's answers.
  - **wrong**: a small form with worth acting on (yes / no), category (including `none fits`),
    action and a note. The corrected values then show next to JEV's.

  Together these cover three of the four gate inputs: worth_acting_on, the category with its fit,
  and the action. Confirmed rows count as evidence too, so the 0.3 and 0.7 cutoffs can be checked
  against both kinds. Urgency can't be corrected in v1, because it doesn't feed the gate. Above the table: each account
  with its last check, its last error, and a Connect link when it needs sign-in. Plus a "Check now"
  button.
- `POST /poll`: check now.
- `POST /test`: paste a sample email (from, subject, body) and classify it. It is stored under the
  mailbox `test` and appears in the table like any other row.
- `POST /marks/{message_id}`: save a right or wrong mark.
- `POST /recheck`: start a re-check of marked rows. The latest run's scores sit above the table,
  with a link to its list of disagreeing emails (`GET /recheck/{run_id}`).
- `GET /signin/{account}` and `GET /oauth/callback`: the sign-in flow.

Server-rendered HTML with plain forms, no front-end build (Claude's call).

### Running it

- A `config.toml` in the repo, with no secrets: the accounts (name only, one to start: `personal`),
  the gate cutoffs, the check interval, and the public base URL (`http://localhost:8000`).
- Podman secrets exposed as environment variables: `TYPESAFE_API_KEY`, plus, for each account,
  `GOOGLE_CLIENT_ID_<ACCOUNT>` and `GOOGLE_CLIENT_SECRET_<ACCOUNT>` (for v1:
  `GOOGLE_CLIENT_ID_PERSONAL` and `GOOGLE_CLIENT_SECRET_PERSONAL`).
- Volume `email-triage-data` mounted at `/data`: `triage.db` and `tokens/`.
- `questions.toml` lives in the repo's `tuning/` folder, and that folder is bind-mounted read-only,
  so editing the file on the Linux box changes the questions without a rebuild. The folder is
  mounted rather than the single file: an editor that saves by renaming would otherwise leave the
  container reading the old file. This was changed after the plan review.
- Shape of the run command:
  `podman run -d --name email-triage --restart=on-failure -p 127.0.0.1:8000:8000 -v email-triage-data:/data -v ./tuning:/app/tuning:ro,Z --secret ... <image>`
- One uvicorn worker. The polling loop starts and stops with the app's lifespan.
- From the Mac: `ssh -L 8000:127.0.0.1:8000 <linux box>`, then open `http://localhost:8000`. The
  local port must be 8000, because it's part of the Google redirect URI.

## Not yet verified (check early in the build)

1. A token from the user's own personal-mode client is accepted at `/mcp/v1self` as a Bearer header.
   Google's docs describe exactly this, but it hasn't been tried.
2. `search_threads` and `get_message` are offered at `/mcp/v1self` without an approval prompt.
3. Which 5 messages `search_threads` lists for threads with more than 5.
4. How refresh tokens from a personal-mode client behave over more than 7 days.
5. How `typesafe-sdk` expresses Noul, Choice and Score questions and their probabilities. The
   builder reads the SDK docs.

**The plan's first task checks items 1 and 2 with a small script and a real token.** The script
lists the tools at `/mcp/v1self`, then calls `search_threads` and `get_message` once each. If that
fails, try these in order (Claude's call):

1. If the token is rejected, check that the client has "Use this client for an AI-powered agent"
   ticked, that both APIs are enabled, and that the token carries the `gmail.readonly` scope.
2. If `/mcp/v1self` lacks the tools, try `/mcp/v1`. Google describes its approval prompts as being
   for sensitive actions such as sending, so plain reads may go through without one.
3. If neither works, stop and ask the user. Don't switch to the Gmail REST API without asking:
   going through MCP is the point of the project.

The `search_threads` response shape on the real account is confirmed: thread `id`, `messageCount`,
and per message `id`, `threadId`, `sender`, `addressDisplayNames`, `toRecipients`, `date`,
`labelIds`, `subject`, `snippet`. There's also a top-level `nextPageToken`.

## Left to the builder

Project layout, the libraries beyond those named (for example templating and HTTP), how SQLite is
accessed, the Containerfile, logging, and the test approach. Tests should at least cover the gate,
the message-picking rules in step 2, the building of the JEV input, and how re-check agreement is
counted. A fake MCP client and a fake
JEV client make the check loop testable without the network.

## Later (not v1)

From the concept diagram: a model router by category (Haiku for events, Sonnet for reviews, Haiku
for everything else), handlers for actions (calendar, reply draft, task) that start out only
*proposing*, a human review queue, notifications based on urgency, and more accounts (the family
Gmail, and possibly Proton through an IMAP MCP server pointed at Proton Bridge).

From this conversation: sending a few marked emails to JEV as examples (option B). The re-check
scores would show whether that helps.
