# Email triage agent: brainstorming handoff

Status as of 2026-12-20 (later the same day): the design is approved and the build plan is
written. Design: `docs/superpowers/specs/2026-12-20-email-triage-v1-design.md`. Plan:
`docs/superpowers/plans/2026-12-20-email-triage-v1.md` (reviewed by Gemini Neon; all findings
fixed). Those two documents replace everything below. No code yet, nothing committed.

Earlier status: still in brainstorming. No code, no design doc yet, nothing committed.
`concept-diagram.png` in this folder is the long-term concept from the earlier conversation.

## What it's for

An agent that watches several email accounts through MCP. Each new email goes to JEV (TypeSafe)
for a classification (event, review, and so on) and an assessment of what needs to happen. Later,
that assessment drives the downstream parts of the agent: which model extracts details, and which
handler acts on the email.

Claude's reading of the why, which the user hasn't corrected: stop emails that need attention from
getting lost across several inboxes, and have the agent do the first step.

The user wants to start simple and build up from there.

## Decided

- **Stack:** Python + FastAPI.
- **Runs as:** one process in a single Podman container (Podman 5.8 on this machine, no Docker).
  Started with a plain `podman run`, **no Quadlet**:
  `--restart=on-failure`, port bound to `127.0.0.1` (reached from the Mac through SSH port
  forwarding), SQLite database and Google token files on a named volume, API keys as Podman secrets.
  After a reboot the user starts it by hand (`podman start email-triage`).
- **v1 scope is triage only:** no extractors, no handlers, nothing done to the mail.
- **Mailbox:** one Gmail account to start (personal). Adding a second account is one config entry
  plus one more sign-in.

## Proposed by Claude, not yet objected to

- **Gmail through Google's own MCP server** (`https://gmailmcp.googleapis.com/mcp/v1`), confirmed as
  the server behind the claude.ai Gmail connector. The agent is a plain MCP client (MCP Python SDK
  2.x, streamable HTTP, Bearer token). It is not an LLM choosing tools.
- **Auth:** the user's own Google Cloud OAuth client, `gmail.readonly` scope only, one token file
  per account, and a one-time sign-in command for each account that writes the token to the volume.
  Watch out: refresh tokens may expire after 7 days while the OAuth app is in "Testing" status.
- **Each check, every 5 minutes:**
  1. `search_threads` (args: `query`, `pageSize`, `pageToken`, `view`). It returns thread IDs,
     headers and up to 5 message IDs per thread, but no bodies.
  2. Skip message IDs already in SQLite. Gmail's `after:` only works by whole days, so dedupe
     on message ID is required.
  3. `get_message` (args: `messageId`, `messageFormat=PLAIN_TEXT`). The server already converts
     HTML to text. Attachments come back as names only.
  4. One JEV call, then store the answers.
- **JEV, called directly through TypeSafe:** `typesafe-sdk` (`AsyncTypeSafeClient`), which retries
  rate-limited (429) responses on its own. Key in `TYPESAFE_API_KEY`, endpoint
  `POST https://api.typesafe.ai/v1/systemone`, model pinned to `jev-1.16.0` (LTS, 24 months;
  the `jev-latest` alias still points to 1.14 and can move). Store the answering model and the raw
  response on every row. Limits: 64k tokens per request, 32k per question. Trim long bodies.
  Cost is about $0.042 per million input tokens. A US-only endpoint, `api.us.typesafe.ai`, costs
  1.1×.
- **Five questions in one call:**

  | Question | Type | Options |
  |---|---|---|
  | worth_acting_on | Noul | |
  | category | Choice | event, review_of_you, request, transaction, newsletter, notification, personal |
  | category_fits | Noul | Does any of those categories fit? (TypeSafe's "companion Noul" pattern, used instead of an `other` option) |
  | action | Choice | add_to_calendar, draft_reply, create_task, file |
  | urgency | Score | can wait / this week / today / right now |

  `request` covers someone asking the user to review a document. `review_of_you` covers someone
  reviewing the user or their business. There's no `ignore` action, because worth_acting_on
  covers it.
- **Gate as a dry run:** nothing is skipped or acted on. Each row shows what the gate *would* do
  (skip, review or proceed). Starting cutoffs: worth_acting_on below 0.3 means skip. Proceed needs
  worth_acting_on, category_fits, the probability of the picked category, and action confidence
  all at 0.7 or higher. Anything else goes to review.
- **Page:** a table, newest first, filterable by mailbox and category. Columns: time, mailbox,
  sender, subject, category/action, urgency, confidence, gate verdict. Each row has a "wrong"
  control to save the correct category and action. Those corrections are the data for tuning the
  questions and cutoffs.
- **Endpoints:** `GET /` (page), `POST /poll` (check now), `POST /test` (paste a sample email).
- **Safety:** the LLMs never get MCP tools. Only the poller holds the Gmail connection.

## Approaches considered (for the design doc)

- **v1 scope:** (A) triage only, **picked**, so real mail decides the categories and the downstream
  work before any of it is built. (B) one end-to-end path for events (Haiku extracts the details,
  then the agent proposes a calendar entry for approval). Rejected for now, because it fixes the
  categories and schema before there's any data.
- **Process shape:** (1) one FastAPI process with a background polling loop, **picked**, which a
  single container requires. (2) A timer-driven polling script plus a read-only FastAPI viewer.
  Rejected, because it needs cron inside the image or a second container.

## Later (not v1)

From the concept diagram: a model router by category (Haiku for events, Sonnet for reviews, Haiku
for everything else), action dispatch to handlers (calendar, reply draft, task) that start out
only *proposing*, a human review queue, urgency-based notification, and more accounts (the family
Gmail, and possibly Proton through an IMAP MCP server pointed at Proton Bridge).

## Open / next

1. The user reviews the five-question set above. That was the last open question.
2. Write the full design doc in `docs/superpowers/specs/` here, run the builder check, and get
   approval.
3. Write the implementation plan (superpowers:writing-plans).

Not yet verified: whether Google's MCP endpoint accepts an access token minted by the user's own
OAuth client outside the MCP sign-in flow. Also not yet checked: the exact shape of
`search_threads`/`get_message` responses on a real account.

Privacy note: every email body goes to TypeSafe. Keep work and federal mailboxes out of this agent.

Constraint: don't commit anything without the user asking.
