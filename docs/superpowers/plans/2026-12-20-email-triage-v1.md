# Email Triage Agent v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A single-container FastAPI app that checks one Gmail account through Google's Gmail MCP server every 5 minutes, classifies each new message with one JEV call (five questions), and shows the results on a page with a dry-run gate, right/wrong marks and a re-check of marked rows.

**Architecture:** One Python process. A background asyncio loop (the checker) reads Gmail through the MCP Python SDK, sends text to JEV through `typesafe-sdk`, and writes to SQLite. FastAPI serves a server-rendered page and the sign-in flow. External services sit behind small classes (`McpGmail`, `JevClient`, `Tokens`) so the loop is tested with fakes.

**Tech Stack:** Python 3.14, FastAPI 0.168, uvicorn 0.58, Jinja2, python-multipart, `mcp` 2.4, `typesafe-sdk` 0.7, `google-auth` + `google-auth-oauthlib`, stdlib `sqlite3`, pytest + pytest-asyncio + httpx (for `TestClient`), hatchling, uv, Podman 5.8.

**Spec:** `docs/superpowers/specs/2026-12-20-email-triage-v1-design.md`. Read it first. It holds the reasons. This plan holds the decisions about files, names and tests.

**Revision:** a reviewer (Gemini Neon, high) checked the first draft against the spec and both SDKs' source. All 16 of its findings are fixed below. The reviewer's report is not part of this plan.

## Global Constraints

- **Commits:** the folder is not a git repo, and the user commits nothing without being asked. Before Task 1, ask the user: "Shall I run `git init` and commit after each task?" If no, skip every Commit step.
- **Python:** `requires-python = ">=3.13"`. Container base `python:3.14-slim`. Dependencies managed with `uv` (`uv sync`, `uv run`). Build backend `hatchling` (`[tool.hatch.build.targets.wheel] packages = ["src/triage"]`, which also ships `templates/`). No `readme` field in `pyproject.toml`.
- **Pinned versions:** `mcp>=2.4,<3`, `typesafe-sdk>=0.7.6,<0.8`. The others: latest at build time.
- **JEV:** model `jev-1.16.0`, base URL `https://api.us.typesafe.ai`, key in `TYPESAFE_API_KEY`. Never `jev-latest`.
- **Gmail MCP:** URL `https://gmailmcp.googleapis.com/mcp/v1self`. Scope `https://www.googleapis.com/auth/gmail.readonly` only. The code calls only `search_threads`, `get_message` and `get_thread`. No LLM ever gets MCP tools.
- **MCP SDK 2.4 specifics:** `from mcp import Client`, `from mcp.client.oauth import BearerAuth` (it is not reachable as `mcp.client.oauth` after a bare `import mcp`). Tool results are `mcp_types.CallToolResult` with snake_case `is_error`, `structured_content`, `content`. Exceptions from a token function are wrapped in `OAuthError` (original on `__cause__`). Open `Client(..., keep_open_on_network_error=True)`.
- **Search:** `query="in:inbox newer_than:{N}d"` with N from 1 to 7, `pageSize=50`, `view="THREAD_VIEW_MINIMAL"`. Fetch with `messageFormat="PLAIN_TEXT"`.
- **Sign-in:** redirect URI `http://localhost:8000/oauth/callback`, with `access_type=offline` and `prompt=consent`. The app sets `OAUTHLIB_INSECURE_TRANSPORT=1` (the callback is plain http on localhost) and `OAUTHLIB_RELAX_TOKEN_SCOPE=1`.
- **Secrets (env):** `TYPESAFE_API_KEY`, `GOOGLE_CLIENT_ID_<ACCOUNT>`, `GOOGLE_CLIENT_SECRET_<ACCOUNT>` (account upper-cased: `PERSONAL`).
- **Data:** `DATA_DIR` (default `/data`) holds `triage.db` and `tokens/<account>.json`. Every token write uses mode 0600. Directories are created when missing.
- **Questions file:** `tuning/questions.toml` in the repo. `QUESTIONS_PATH` defaults to `/app/tuning/questions.toml`. In production the **directory** `tuning/` is bind-mounted read-only, not the single file. With a single-file mount, an editor that saves by renaming would leave the container reading the old file. This is a plan decision refining the spec's "bind-mounted read-only".
- **Numbers from the spec:** check every 300 s; body cut at 50,000 characters; at most 3 attempts per message; gate skip below 0.3, proceed at 0.7 or higher on all four inputs; re-check "yes" at 0.5 or higher.
- **Fixed option lists (in `models.py` as `CATEGORIES`, `ACTIONS`, `URGENCY_LEVELS`):** categories `event`, `request`, `correspondence`, `transaction`, `notification`, `bulk` (marks may also use `none fits`); actions `add_to_calendar`, `draft_reply`, `create_task`, `file`; urgency levels (score 0 to 3) `can wait`, `this week`, `today`, `right now`. The web layer validates against these constants, never by loading `questions.toml`.
- **Web:** every FastAPI route is `async def`. Jinja2 autoescaping stays on.
- **Privacy:** email bodies are never written to the database or logs. Pasted `/test` bodies aren't stored either.
- **Network:** the app listens on port 8000 in the container, published only on `127.0.0.1:8000`.

## Review Focus

1. **Gmail returns `{}` for zero results.** Expected: treated as "no threads", not an error, including when the `{}` arrives as structured content. Tests `test_parse_search_empty_object` and `test_tool_json_cases` (Task 6).
2. **The TypeSafe key is wrong or revoked.** Expected: the check stops for that account with the error shown. New messages stay unsaved, so they're classified once the key is fixed, and no message uses up an attempt. Test `test_config_error_leaves_new_messages_for_later` (Task 7).
3. **The Google token is revoked or expires mid-check.** Expected: that account shows "needs sign-in" with a Connect link, other accounts keep running, no message attempts are used, and the loop doesn't crash. Tests `test_translate_errors` (Task 6), `test_force_refresh_*` (Task 5) and `test_needs_signin_marks_account_and_others_continue` (Task 7).
4. **`questions.toml` gets a typo while tuning.** Expected: the page still loads and marks can still be saved. Every account shows the questions error, nothing is classified with a broken set, and `/test` and re-check answer 400 with the message. Tests `test_invalid_questions_raise` (Task 2), `test_bad_questions_file_reports_error_and_skips` (Task 7), and `test_index_ok_when_questions_broken` plus `test_test_and_recheck_400_when_questions_broken` (Task 9).
5. **The container was stopped for more than 7 days.** Expected: the catch-up window stops at 7 days, and the page says that mail before a given date wasn't checked. Test `test_gap_over_seven_days_sets_warning` (Task 7).

---

## File map

```
pyproject.toml, uv.lock, .gitignore, .containerignore, Containerfile, README.md
config.toml                 accounts, interval, cutoffs, public base URL (no secrets)
tuning/questions.toml       the five questions (directory bind-mounted read-only in production)
scripts/smoke_mcp.py        Task 1: one-off check of Google's MCP server with a real token
docs/notes/mcp-smoke.md     Task 1: what the smoke test showed
src/triage/
  models.py                 shared frozen dataclasses, option constants, gmail_tab()
  config.py                 Settings, load_settings(), client_credentials()
  questions.py              QuestionSet, load_questions()
  jev.py                    build_input(), parse_answers(), JevClient
  gate.py                   verdict(), confidence()
  db.py                     Db: schema and every query
  google_auth.py            SignIn (OAuth start/finish), Tokens (access tokens), NeedsSignIn
  gmail.py                  Gmail protocol, McpGmail, parse_* helpers, translate_error()
  picking.py                search_window_days(), window_start(), pick_new(), needs_full_thread()
  poller.py                 Checker: one check per account + the 5-minute loop
  recheck.py                view(), truth_for(), agreement(), Rechecker
  web.py                    create_app(), app_from_env()
  templates/                base.html, index.html, recheck.html
tests/
  conftest.py               fixtures qs, settings
  fakes.py                  FakeGmail, FakeJev, fixed clock
  fixtures/                 search_threads.json, get_thread.json, get_message.json (synthetic data, real shape)
  test_*.py                 one per module
```

---

### Task 1: Project skeleton and the MCP smoke test (needs the user)

**Files:**
- Create: `pyproject.toml`, `.gitignore`, `src/triage/__init__.py`, `scripts/smoke_mcp.py`, `docs/notes/mcp-smoke.md`

**Interfaces:**
- Produces: an installable package `triage` (src layout), `uv run pytest` working, and `docs/notes/mcp-smoke.md`. Task 6 builds its parsers and fixtures from those notes.

- [ ] **Step 1: Ask the commit question** from Global Constraints and record the answer.

- [ ] **Step 2: Write `pyproject.toml`.** Project `email-triage`, `requires-python = ">=3.13"`, no `readme`. `[build-system]` hatchling, with `[tool.hatch.build.targets.wheel] packages = ["src/triage"]`. Dependencies: `fastapi`, `uvicorn`, `jinja2`, `python-multipart`, `mcp>=2.4,<3`, `typesafe-sdk>=0.7.6,<0.8`, `google-auth`, `google-auth-oauthlib`. `[dependency-groups] dev = ["pytest", "pytest-asyncio", "httpx"]`. `[tool.pytest.ini_options] asyncio_mode = "auto"`, `testpaths = ["tests"]`. `.gitignore`: `.venv/`, `.smoke/`, `*.db`, `__pycache__/`.

- [ ] **Step 3: Install and verify**

Run: `uv sync && uv run python -c "import mcp, typesafe_sdk, fastapi, httpx, google_auth_oauthlib; from mcp.client.oauth import BearerAuth; print('ok')"`
Expected: `ok`

- [ ] **Step 4: The user creates the Google client.** Ask them to open Google's personal-mode setup (`https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true`) while signed in as the personal account, create a new project, pick **Web application**, add the redirect URI `http://localhost:8000/oauth/callback`, check that **Use this client for an AI-powered agent** is ticked, and keep the client ID and secret for the next step. Wait for them.

- [ ] **Step 5: Write `scripts/smoke_mcp.py`.** A standalone async script, not imported by the app. Arguments: `--url` (default `https://gmailmcp.googleapis.com/mcp/v1self`), `--token-file` (default `.smoke/personal.json`). It reads `GOOGLE_CLIENT_ID_PERSONAL` and `GOOGLE_CLIENT_SECRET_PERSONAL`, and sets both `OAUTHLIB_*` variables. Then:
  1. If there's no token file: build `google_auth_oauthlib.flow.Flow.from_client_config({"web": {...}}, scopes=[GMAIL_READONLY], redirect_uri="http://localhost:8000/oauth/callback")`. Print `flow.authorization_url(access_type="offline", prompt="consent")[0]`, ask the user to paste the address the browser lands on (the page itself won't load), call `flow.fetch_token(authorization_response=pasted)`, and write `flow.credentials.to_json()` to the token file (parent directory created, mode 0600).
  2. Load the credentials and refresh them if they've expired.
  3. `async with Client(url, auth=BearerAuth(token=creds.token), keep_open_on_network_error=True) as c:` print each tool's `name` and `input_schema` from `list_tools()`.
  4. Call `search_threads` with `{"query": "in:inbox newer_than:1d", "pageSize": 5, "view": "THREAD_VIEW_MINIMAL"}`. If no threads come back, repeat with `newer_than:7d`. Call `get_thread` on the first thread ID, using the parameters from its `input_schema`. Then call `get_message` with `{"messageId": <first message id>, "messageFormat": "PLAIN_TEXT"}`.
  5. For each of the three results, print whether the JSON came in `structured_content` or as a text block, and the **shape** with values replaced by their types (for example `{"threads": [{"id": "str", "messages": [{"toRecipients": ["str"], ...}]}]}`). Show a value only for the `date` field (to see its format) and the attachment field names. Never print a body or other personal values.

- [ ] **Step 6: The user runs it**

Run (the user, in the project folder): `GOOGLE_CLIENT_ID_PERSONAL=... GOOGLE_CLIENT_SECRET_PERSONAL=... uv run python scripts/smoke_mcp.py`
Expected: a tool list with schemas that includes `search_threads`, `get_message` and `get_thread`, then three shapes, with no approval prompt.

If it fails, follow the spec's order ("Not yet verified" section): check the client's agent setting, the APIs and the scope; then rerun with `--url https://gmailmcp.googleapis.com/mcp/v1`; if that fails too, **stop and ask the user**. Don't switch to the Gmail REST API.

- [ ] **Step 7: Write `docs/notes/mcp-smoke.md`.** Record which URL worked, each tool's parameters, the three result shapes, where the JSON arrives (structured or text), the `date` format, the attachment fields, and whether any approval prompt appeared. No personal data. Delete `.smoke/`.

- [ ] **Step 8: Commit** (if allowed): `git add pyproject.toml uv.lock .gitignore src scripts docs/notes && git commit -m "project skeleton and MCP smoke test"`

---

### Task 2: Config, question set and shared types

**Files:**
- Create: `src/triage/models.py`, `src/triage/config.py`, `src/triage/questions.py`, `config.toml`, `tuning/questions.toml`, `tests/conftest.py`
- Test: `tests/test_config.py`, `tests/test_questions.py`, `tests/test_models.py`

**Interfaces:**
- Produces (`models.py`; all `@dataclass(frozen=True)`; datetimes timezone-aware UTC):
  - `CATEGORIES`, `ACTIONS`, `URGENCY_LEVELS` (tuples, exact values from Global Constraints), `NONE_FITS = "none fits"`
  - `MessageRef(id: str, thread_id: str, sender: str, date: datetime, label_ids: tuple[str, ...], subject: str, snippet: str)`
  - `ThreadRef(id: str, message_count: int, messages: tuple[MessageRef, ...])`
  - `SearchPage(threads: tuple[ThreadRef, ...], next_page_token: str | None)`
  - `Email(id: str, thread_id: str, sender: str, to: tuple[str, ...], date: datetime, subject: str, body: str, attachment_names: tuple[str, ...], label_ids: tuple[str, ...] = ())`
  - `TriageAnswers(worth_acting_on: float, category: str, category_probability: float, category_fits: float, action: str, action_probability: float, urgency: float, urgency_label: str)`
  - `JevResult(answers: TriageAnswers, model: str, raw: dict)`
  - `Mark(kind: Literal["right", "wrong"], worth: bool | None, category: str | None, action: str | None, note: str)`. For `right`, the middle fields are `None`. For `wrong`, all three are set.
  - `Truth(worth: bool, category: str, action: str)`, `Agreement(worth: bool, category: bool, action: bool)`, `Scores(compared: int, worth: int, category: int, action: int)`
  - `gmail_tab(label_ids: Iterable[str]) -> str`: `CATEGORY_SOCIAL`→`Social`, `CATEGORY_PROMOTIONS`→`Promotions`, `CATEGORY_UPDATES`→`Updates`, `CATEGORY_FORUMS`→`Forums`, otherwise `Primary`.
- Produces (`config.py`):
  - `Settings` (`@dataclass(frozen=True, kw_only=True)`): `accounts: tuple[str, ...]`, `check_interval_seconds: int = 300`, `public_base_url: str = "http://localhost:8000"`, `data_dir: Path = Path("/data")`, `questions_path: Path = Path("/app/tuning/questions.toml")`, `skip_below: float = 0.3`, `proceed_at: float = 0.7`, `yes_at: float = 0.5`, `max_attempts: int = 3`, `body_char_limit: int = 50_000`, `jev_model: str = "jev-1.16.0"`, `jev_base_url: str = "https://api.us.typesafe.ai"`, `gmail_mcp_url: str = "https://gmailmcp.googleapis.com/mcp/v1self"`
  - `load_settings(path: Path, env: Mapping[str, str]) -> Settings`. Reads `config.toml` (tables `[accounts] names = [...]`, `[check] interval_seconds`, `[gate] skip_below / proceed_at`, `[recheck] yes_at`, `[web] public_base_url`). `DATA_DIR` and `QUESTIONS_PATH` from `env` override the defaults.
  - `client_credentials(account: str, env: Mapping[str, str]) -> tuple[str, str]`. Raises `MissingCredentials(account)`.
- Produces (`questions.py`):
  - `QuestionSet` (frozen dataclass): `version: str` (first 6 hex chars of the file's SHA-256), `questions: dict[str, typesafe_sdk.Question]`, `categories: tuple[str, ...]`, `actions: tuple[str, ...]`, `urgency_levels: tuple[str, ...]`
  - `load_questions(path: Path) -> QuestionSet`. Builds `Noul`/`Choice`/`Score` from `type`, `instructions` and `criteria`. Raises `QuestionsError(str)` with a message naming the problem, for example `TOML syntax error: …`, `cannot read questions file: …`, `missing question: category_fits`, `unexpected question: category_fit`, `urgency needs 4 levels, got 3`, `category options differ: …`, `bad question action: …`. That covers a TOML syntax error, `OSError`, missing or extra names, a wrong type, categories, actions or urgency levels that differ from the constants, and any `pydantic.ValidationError`/`KeyError`/`TypeError` while building questions.
- Produces (`tests/conftest.py`): `REPO = Path(__file__).parent.parent`. Fixture `qs` = `load_questions(REPO / "tuning/questions.toml")`. Fixture `settings` = `Settings(accounts=("personal",), data_dir=tmp_path, questions_path=REPO / "tuning/questions.toml")`.

- [ ] **Step 1: Write `tuning/questions.toml` exactly as below** (wording from the spec):

```toml
[worth_acting_on]
type = "noul"
instructions = "Does this email need the recipient to do, decide, reply to or keep track of something?"

[category]
type = "choice"
instructions = "Which kind of email is this?"
[category.criteria]
event = "An invitation, appointment or schedule with a date."
request = "Someone asks the recipient to do, decide or review something, including reviewing a document."
correspondence = "A person writing to the recipient directly, including businesses they're dealing with (a coach, a contractor, a shop about an order), when it isn't an event or a request."
transaction = "Money moved or an order changed: charges, payments, bills, statements, receipts, shipping."
notification = "Any other automated notice about an account or service."
bulk = "Promotions, sales and newsletters sent to a list."

[category_fits]
type = "noul"
instructions = "Does one of these categories clearly fit this email: event, request, correspondence, transaction, notification, bulk?"

[action]
type = "choice"
instructions = "What should happen next with this email?"
[action.criteria]
add_to_calendar = "It has a date to keep."
draft_reply = "Someone expects an answer."
create_task = "Something to do later, such as pay, sign or fix."
file = "Nothing to do; keep it for reference."

[urgency]
type = "score"
instructions = "How soon does this need attention?"
criteria = ["can wait", "this week", "today", "right now"]
```

  And `config.toml`: `[accounts] names = ["personal"]`, `[check] interval_seconds = 300`, `[gate] skip_below = 0.3` / `proceed_at = 0.7`, `[recheck] yes_at = 0.5`, `[web] public_base_url = "http://localhost:8000"`.

- [ ] **Step 2: Write the failing tests**

```python
# tests/test_questions.py
Q = REPO / "tuning/questions.toml"

def test_load_questions_repo_file():
    qs = load_questions(Q)
    assert set(qs.questions) == {"worth_acting_on", "category", "category_fits", "action", "urgency"}
    assert qs.categories == CATEGORIES == ("event", "request", "correspondence", "transaction", "notification", "bulk")
    assert qs.actions == ACTIONS == ("add_to_calendar", "draft_reply", "create_task", "file")
    assert qs.urgency_levels == URGENCY_LEVELS == ("can wait", "this week", "today", "right now")
    assert isinstance(qs.questions["worth_acting_on"], Noul)
    assert isinstance(qs.questions["category"], Choice)
    assert isinstance(qs.questions["urgency"], Score)
    assert len(qs.version) == 6

def test_version_changes_with_content(tmp_path):
    a = tmp_path / "a.toml"; b = tmp_path / "b.toml"
    a.write_text(Q.read_text()); b.write_text(Q.read_text().replace("How soon", "How quickly"))
    assert load_questions(a).version == load_questions(a).version
    assert load_questions(a).version != load_questions(b).version

@pytest.mark.parametrize("mutate, needle", [
    (lambda t: t.replace("[category_fits]", "[category_fit]"), "category_fit"),
    (lambda t: t.replace('"right now"]', ']').replace('"today", ', '"today"'), "urgency"),
    (lambda t: t.replace("bulk =", "spam ="), "category"),
    (lambda t: t.replace('type = "score"', 'type = "rating"'), "urgency"),
    (lambda t: t + "\n[[[", "TOML"),
])
def test_invalid_questions_raise(tmp_path, mutate, needle):
    p = tmp_path / "q.toml"; p.write_text(mutate(Q.read_text()))
    with pytest.raises(QuestionsError, match=needle):
        load_questions(p)

def test_missing_file_raises(tmp_path):
    with pytest.raises(QuestionsError, match="cannot read"):
        load_questions(tmp_path / "nope.toml")
```

```python
# tests/test_config.py
def test_load_settings_defaults(tmp_path):
    cfg = tmp_path / "config.toml"; cfg.write_text('[accounts]\nnames = ["personal"]\n')
    s = load_settings(cfg, env={})
    assert s.accounts == ("personal",) and s.check_interval_seconds == 300
    assert s.skip_below == 0.3 and s.proceed_at == 0.7 and s.yes_at == 0.5 and s.max_attempts == 3
    assert s.data_dir == Path("/data") and s.questions_path == Path("/app/tuning/questions.toml")
    assert s.jev_base_url == "https://api.us.typesafe.ai" and s.jev_model == "jev-1.16.0"
    assert s.gmail_mcp_url == "https://gmailmcp.googleapis.com/mcp/v1self"

def test_load_settings_env_overrides(tmp_path): ...  # DATA_DIR / QUESTIONS_PATH in env -> used
def test_client_credentials_per_account():
    env = {"GOOGLE_CLIENT_ID_PERSONAL": "id", "GOOGLE_CLIENT_SECRET_PERSONAL": "sec"}
    assert client_credentials("personal", env) == ("id", "sec")
def test_client_credentials_missing():
    with pytest.raises(MissingCredentials):
        client_credentials("family", {})
```

```python
# tests/test_models.py
@pytest.mark.parametrize("labels, tab", [
    (["INBOX", "CATEGORY_PROMOTIONS"], "Promotions"), (["CATEGORY_UPDATES"], "Updates"),
    (["CATEGORY_SOCIAL"], "Social"), (["CATEGORY_FORUMS"], "Forums"),
    (["CATEGORY_PERSONAL", "IMPORTANT"], "Primary"), ([], "Primary"),
])
def test_gmail_tab(labels, tab):
    assert gmail_tab(labels) == tab
```

  Write the `...` test in full, as its comment says.

- [ ] **Step 3: Run and confirm they fail:** `uv run pytest tests/test_questions.py tests/test_config.py tests/test_models.py -v`. Expected: FAIL (ImportError).
- [ ] **Step 4: Implement `models.py`, `config.py`, `questions.py` and `tests/conftest.py`** with the signatures above (`tomllib` for parsing).
- [ ] **Step 5: Run and confirm they pass.** Same command. Expected: PASS.
- [ ] **Step 6: Commit** (if allowed): `git commit -m "config, question set and shared types"` with the files above.

---

### Task 3: JEV input, call and answers; the gate

**Files:**
- Create: `src/triage/jev.py`, `src/triage/gate.py`
- Test: `tests/test_jev.py`, `tests/test_gate.py`

**Interfaces:**
- Consumes: `Email`, `TriageAnswers`, `JevResult`, `Settings`, `QuestionSet` (Task 2).
- Produces (`jev.py`):
  - `build_input(email: Email, limit: int) -> tuple[str, bool]`: the text, and whether the body was cut.
  - `parse_answers(raw: dict, qs: QuestionSet) -> TriageAnswers`. `raw` is the wire JSON (`{"model", "usage", "answers": {...}}`). Category and action probabilities are `probabilities[choice]`. `urgency` is the score's `score`, and `urgency_label = qs.urgency_levels[round(score)]`. A missing answer raises `JevError`.
  - `JevError(Exception)` and `JevConfigError(JevError)`. `TypeSafeAuthenticationError` and `TypeSafePermissionDeniedError` become `JevConfigError`. Any other `TypeSafeError`, or a parsing failure, becomes `JevError`.
  - `make_sdk_client(settings: Settings) -> AsyncTypeSafeClient`: `AsyncTypeSafeClient(base_url=settings.jev_base_url, model=settings.jev_model)` (the key comes from `TYPESAFE_API_KEY`).
  - `class JevClient`: `__init__(self, settings: Settings, sdk: AsyncTypeSafeClient | None = None)` (creates the client lazily with `make_sdk_client` on first use when `sdk` is `None`). `async classify(self, text: str, qs: QuestionSet) -> JevResult` calls `sdk.system_one(state=text, questions=qs.questions, model=settings.jev_model)`. `raw = response.raw_http_response.json()`, and `model = response.model`.
- Produces (`gate.py`):
  - `verdict(a: TriageAnswers, skip_below: float, proceed_at: float) -> Literal["skip", "review", "proceed"]`
  - `confidence(a: TriageAnswers) -> float = min(a.category_fits, a.category_probability, a.action_probability)`. This is the page's "confidence" column (a plan decision: the weakest of the three probabilities). worth_acting_on is shown separately.

- [ ] **Step 1: Write the failing tests**

```python
# tests/test_jev.py
EMAIL = Email(id="m1", thread_id="t1", sender="coach@club.example", to=("me@example.com",),
              date=datetime(2026, 12, 20, 15, 0, tzinfo=UTC), subject="Refund",
              body="Hi, your refund is approved.", attachment_names=("form.pdf",))

def test_build_input_format():
    text, cut = build_input(EMAIL, 50_000)
    assert text == ("From: coach@club.example\nTo: me@example.com\nDate: 2026-12-20T15:00:00+00:00\n"
                    "Subject: Refund\nAttachments: form.pdf\n\nHi, your refund is approved.")
    assert cut is False

def test_build_input_cuts_at_limit():
    text, cut = build_input(replace(EMAIL, body="x" * 50_001), 50_000)
    assert cut is True and text.endswith("\n\n" + "x" * 50_000)
    assert build_input(replace(EMAIL, body="x" * 50_000), 50_000)[1] is False

def test_build_input_empty_body_and_no_attachments():
    text, _ = build_input(replace(EMAIL, body="", attachment_names=()), 50_000)
    assert "Attachments: none" in text and text.endswith("(no text body)")

RAW = {"model": "jev-1.16.0", "usage": {"input_tokens": 120, "output_tokens": 5}, "answers": {
    "worth_acting_on": {"type": "noul", "noul": 0.82},
    "category": {"type": "choice", "choice": "correspondence", "confidence": 0.9,
                 "probabilities": {"correspondence": 0.88, "request": 0.07, "event": 0.01,
                                   "transaction": 0.02, "notification": 0.01, "bulk": 0.01}},
    "category_fits": {"type": "noul", "noul": 0.91},
    "action": {"type": "choice", "choice": "draft_reply", "confidence": 0.8,
               "probabilities": {"draft_reply": 0.75, "create_task": 0.15, "file": 0.08, "add_to_calendar": 0.02}},
    "urgency": {"type": "score", "score": 1.6, "confidence": 0.7,
                "legend": {"0": "can wait", "1": "this week", "2": "today", "3": "right now"},
                "probabilities": {"0": 0.1, "1": 0.3, "2": 0.5, "3": 0.1}}}}

def test_parse_answers(qs):
    assert parse_answers(RAW, qs) == TriageAnswers(0.82, "correspondence", 0.88, 0.91, "draft_reply", 0.75, 1.6, "today")

def test_parse_answers_missing_answer(qs):
    raw = deepcopy(RAW); del raw["answers"]["action"]
    with pytest.raises(JevError):
        parse_answers(raw, qs)

async def test_classify_uses_pinned_model(qs, settings):
    calls = []
    class Sdk:
        async def system_one(self, **kw):
            calls.append(kw)
            return SimpleNamespace(model="jev-1.16.0", raw_http_response=SimpleNamespace(json=lambda: RAW))
    result = await JevClient(settings, sdk=Sdk()).classify("text", qs)
    assert calls[0]["model"] == "jev-1.16.0" and calls[0]["state"] == "text"
    assert calls[0]["questions"] is qs.questions
    assert result.model == "jev-1.16.0" and result.raw == RAW and result.answers.category == "correspondence"

async def test_auth_error_becomes_config_error(qs, settings):
    class Sdk:
        async def system_one(self, **kw):
            raise TypeSafeAuthenticationError(401, {}, httpx2.Headers())
    with pytest.raises(JevConfigError):
        await JevClient(settings, sdk=Sdk()).classify("text", qs)

async def test_rate_limit_error_becomes_jev_error(qs, settings): ...  # TypeSafeRateLimitError(429, {}, httpx2.Headers()) -> JevError, not JevConfigError

def test_make_sdk_client_uses_us_endpoint(monkeypatch, settings):
    seen = {}
    monkeypatch.setattr(jev, "AsyncTypeSafeClient", lambda **kw: seen.update(kw) or object())
    jev.make_sdk_client(settings)
    assert seen == {"base_url": "https://api.us.typesafe.ai", "model": "jev-1.16.0"}
```

```python
# tests/test_gate.py
def A(w, fits, cat, act):
    return TriageAnswers(w, "event", cat, fits, "file", act, 0.0, "can wait")

@pytest.mark.parametrize("answers, expected", [
    (A(0.29, 0.9, 0.9, 0.9), "skip"),
    (A(0.30, 0.9, 0.9, 0.9), "review"),
    (A(0.70, 0.70, 0.70, 0.70), "proceed"),
    (A(0.9, 0.69, 0.9, 0.9), "review"),
    (A(0.9, 0.9, 0.69, 0.9), "review"),
    (A(0.9, 0.9, 0.9, 0.69), "review"),
])
def test_verdict(answers, expected):
    assert verdict(answers, 0.3, 0.7) == expected

def test_confidence_is_weakest_probability():
    assert confidence(A(0.9, 0.8, 0.6, 0.7)) == 0.6
```

  Write the `...` test in full, as its comment says.

- [ ] **Step 2: Run and confirm they fail:** `uv run pytest tests/test_jev.py tests/test_gate.py -v`. Expected: FAIL (ImportError).
- [ ] **Step 3: Implement `jev.py` and `gate.py`.** Date line: `email.date.isoformat()`.
- [ ] **Step 4: Run and confirm they pass.** Expected: PASS.
- [ ] **Step 5: Commit** (if allowed): `git commit -m "JEV input, answers and gate"`

---

### Task 4: Database

**Files:**
- Create: `src/triage/db.py`
- Test: `tests/test_db.py`

**Interfaces:**
- Consumes: the dataclasses from Task 2.
- Produces: `class Db`, `__init__(self, path: Path | str)` (`":memory:"` allowed). For a file path it creates parent directories, then the schema with `CREATE TABLE IF NOT EXISTS`. Uses one stdlib `sqlite3` connection (`check_same_thread=False`), exposed as `db.conn` for tests. Every method holds a `threading.Lock` for its whole body. Answers and raw responses are stored as JSON text. Methods:
  - `known_ids(account: str) -> set[str]`; `message_exists(message_id: str) -> bool`
  - `retryable(account: str, max_attempts: int) -> list[str]`: message IDs with status `error` and `attempts < max_attempts`
  - `save_message(account: str, ref: MessageRef) -> None`. Insert-or-ignore. Stores `gmail_tab(ref.label_ids)`, `"IMPORTANT" in label_ids`, and the raw labels as JSON. Callers save a message only together with its outcome (Task 7).
  - `save_test_message(sender: str, subject: str, when: datetime) -> str`: returns `"test-" + uuid4().hex`, account `test`
  - `record_triage(message_id: str, result: JevResult, question_version: str, body_chars: int, was_cut: bool) -> None`: sets status `ok` and clears `last_error`
  - `record_failure(message_id: str, error: str) -> int`: sets status `error` and `attempts + 1`, returns the new attempt count
  - `add_mark(message_id: str, mark: Mark, when: datetime) -> None`; `latest_mark(message_id: str) -> Mark | None`
  - `marked_rows() -> list[MarkedRow]`, where `MarkedRow(account, message_id, mark: Mark, original: TriageAnswers)`. Leaves out the account `test` and rows without a triage.
  - `list_rows(account: str | None = None, category: str | None = None, limit: int = 500) -> list[Row]`, newest first. `Row(message_id, account, received, sender, subject, gmail_tab, important, status, attempts, last_error, answers: TriageAnswers | None, model: str | None, question_version: str | None, was_cut: bool, mark: Mark | None)`. `category` filters on JEV's category.
  - `set_account_ok(account: str, when: datetime, warning: str | None) -> None`: also clears `last_error` and `needs_signin`. `set_account_error(account: str, error: str, needs_signin: bool = False) -> None`. `clear_account_signin(account: str) -> None`: clears `needs_signin` and `last_error`. `account_state(account: str) -> AccountState(last_success: datetime | None, last_error: str | None, needs_signin: bool, warning: str | None)`.
  - `start_recheck(question_version: str, model: str, when: datetime) -> int`; `save_recheck_result(run_id: int, message_id: str, result: JevResult | None, agreement: Agreement | None, error: str | None) -> None`; `finish_recheck(run_id: int, scores: Scores, skipped: int, error: str | None, when: datetime) -> None`; `get_recheck(run_id: int) -> RecheckRun | None`; `latest_rechecks(n: int = 2) -> list[RecheckRun]` (**finished runs only**, newest first); `recheck_disagreements(run_id: int) -> list[Disagreement]`.
  - Frozen dataclasses defined in `db.py`: `Row`, `MarkedRow`, `AccountState`, `RecheckRun(id, question_version, model, started, finished: datetime | None, scores: Scores | None, skipped: int, error: str | None)`, `Disagreement(message_id, sender, subject, new: TriageAnswers, mark: Mark, original: TriageAnswers, agreement: Agreement)`.

- [ ] **Step 1: Write the failing tests** (helpers `ref(id, date=...)` → `MessageRef` and `result(answers=...)` → `JevResult`):

```python
def test_save_and_list_newest_first(): ...                # dates 10:00 and 11:00 -> list_rows()[0] is the 11:00 one
def test_list_rows_filters_by_account_and_category(): ...
def test_known_ids_retryable_and_exists():
    db = Db(":memory:"); db.save_message("personal", ref("m1"))
    assert db.known_ids("personal") == {"m1"} and db.message_exists("m1") and not db.message_exists("x")
    assert db.record_failure("m1", "boom") == 1 and db.record_failure("m1", "boom") == 2
    assert db.retryable("personal", 3) == ["m1"]
    db.record_failure("m1", "boom")
    assert db.retryable("personal", 3) == []
def test_record_triage_sets_ok_clears_error_and_stores_version(): ...  # failure then triage -> status ok, last_error None, question_version "abc123", raw round-trips
def test_latest_mark_wins(): ...                          # right then wrong -> latest_mark is the wrong one with its fields
def test_marked_rows_excludes_test_and_untriaged(): ...
def test_account_state_roundtrip_and_clear_signin(): ...  # error(needs_signin=True) -> clear_account_signin -> needs_signin False, last_error None; ok(warning="w") -> warning "w"
def test_latest_rechecks_skips_unfinished(): ...          # start two runs, finish only the first -> latest_rechecks() == [first]; get_recheck(second).finished is None
def test_recheck_disagreements(): ...
def test_creates_parent_dirs(tmp_path):
    Db(tmp_path / "a" / "b" / "triage.db"); assert (tmp_path / "a" / "b" / "triage.db").exists()
def test_no_body_column():
    db = Db(":memory:")
    cols = {r[1] for t in ("messages", "triage") for r in db.conn.execute(f"PRAGMA table_info({t})")}
    assert not any(c == "body" or c.endswith("_body") for c in cols)
```

  Write each `...` test in full, as its comment says.

- [ ] **Step 2: Run and confirm they fail:** `uv run pytest tests/test_db.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement `db.py`.**
- [ ] **Step 4: Run and confirm they pass.** Expected: PASS.
- [ ] **Step 5: Commit** (if allowed): `git commit -m "SQLite storage"`

---

### Task 5: Google sign-in and access tokens

**Files:**
- Create: `src/triage/google_auth.py`
- Test: `tests/test_google_auth.py`

**Interfaces:**
- Consumes: `Settings`, `client_credentials` (Task 2).
- Produces:
  - `GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly"`
  - `class NeedsSignIn(Exception)` (attribute `account`) and `class SignInError(Exception)`
  - `class SignIn`: `__init__(self, settings: Settings, env: Mapping[str, str])`. `start(self, account: str) -> str` builds a `google_auth_oauthlib.flow.Flow` from `{"web": {client_id, client_secret, auth_uri: "https://accounts.google.com/o/oauth2/auth", token_uri: "https://oauth2.googleapis.com/token"}}`, with `scopes=[GMAIL_READONLY]` and `redirect_uri=f"{settings.public_base_url}/oauth/callback"`. The state is `f"{account}:{secrets.token_urlsafe(16)}"`. It keeps the flow in memory under that state (so the PKCE verifier survives until the callback) and returns `authorization_url(access_type="offline", prompt="consent", state=state)[0]`. `finish(self, callback_url: str) -> str` looks up the flow by the URL's `state` (unknown → `SignInError`), calls `self._exchange(flow, callback_url)` (a seam: `flow.fetch_token(authorization_response=...)`, returning `flow.credentials`; any OAuth error → `SignInError`), writes `creds.to_json()` to `data_dir/tokens/<account>.json` (directory created, mode 0600), and returns the account.
  - `class Tokens`: `__init__(self, settings: Settings)`. `has_token(self, account) -> bool`. `async access_token(self, account: str) -> str`: a missing file raises `NeedsSignIn`. It loads `Credentials.from_authorized_user_file`. If `not creds.valid`, it refreshes. Returns `creds.token`. `async force_refresh(self, account: str, rejected_token: str) -> None` always refreshes. This is the `on_unauthorized` hook: Google may reject a token that still looks valid locally (revoked, clock skew). Refreshing uses `google.auth.transport.requests.Request()` inside `asyncio.to_thread`, then writes the new JSON with mode 0600. A `google.auth.exceptions.RefreshError` raises `NeedsSignIn(account)`.

- [ ] **Step 1: Write the failing tests**

```python
def test_start_url_has_offline_consent_scope_and_state(settings):
    env = {"GOOGLE_CLIENT_ID_PERSONAL": "cid", "GOOGLE_CLIENT_SECRET_PERSONAL": "sec"}
    q = parse_qs(urlparse(SignIn(settings, env).start("personal")).query)
    assert q["access_type"] == ["offline"] and q["prompt"] == ["consent"]
    assert q["scope"] == [GMAIL_READONLY]
    assert q["redirect_uri"] == ["http://localhost:8000/oauth/callback"]
    assert q["state"][0].startswith("personal:") and q["client_id"] == ["cid"]

def test_finish_unknown_state_rejected(settings): ...      # finish(".../oauth/callback?code=x&state=personal:nope") -> SignInError
def test_finish_writes_token_file(settings, monkeypatch): ... # patch SignIn._exchange -> object with to_json() == '{"token": "t"}' -> returns "personal"; tokens dir created; content matches; mode & 0o777 == 0o600
async def test_access_token_missing_file(settings): ...     # -> NeedsSignIn
async def test_access_token_refresh_error(settings, monkeypatch): ...  # expired authorized-user JSON; Credentials.refresh raises RefreshError("invalid_grant") -> NeedsSignIn
async def test_access_token_valid_no_refresh(settings, monkeypatch): ... # unexpired -> returned; refresh not called
async def test_force_refresh_refreshes_valid_token(settings, monkeypatch): ...  # unexpired token; force_refresh -> refresh called once; file rewritten with mode 0o600
async def test_force_refresh_revoked_raises(settings, monkeypatch): ...  # refresh raises RefreshError -> NeedsSignIn
```

  Write each `...` test in full, as its comment says.

- [ ] **Step 2: Run and confirm they fail:** `uv run pytest tests/test_google_auth.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement `google_auth.py`.**
- [ ] **Step 4: Run and confirm they pass.** Expected: PASS.
- [ ] **Step 5: Commit** (if allowed): `git commit -m "Google sign-in and tokens"`

---

### Task 6: Gmail through MCP

**Files:**
- Create: `src/triage/gmail.py`, `tests/fixtures/search_threads.json`, `tests/fixtures/get_thread.json`, `tests/fixtures/get_message.json`
- Test: `tests/test_gmail.py`

**Interfaces:**
- Consumes: `MessageRef`, `ThreadRef`, `SearchPage`, `Email` (Task 2), `NeedsSignIn` and `Tokens` (Task 5), and `docs/notes/mcp-smoke.md` (Task 1) for the real field names.
- Produces:
  - `class GmailError(Exception)`
  - `class Gmail(Protocol)`: `async search_threads(self, query: str, page_token: str | None) -> SearchPage`, `async get_message(self, message_id: str) -> Email`, `async get_thread_messages(self, thread_id: str) -> tuple[MessageRef, ...]`
  - `class TokenSource(Protocol)`: `async access_token(self, account: str) -> str`, `async force_refresh(self, account: str, rejected_token: str) -> None` (`Tokens` satisfies it).
  - `translate_error(exc: BaseException, account: str) -> Exception`. `mcp.client.oauth.AuthorizationRequiredError` → `NeedsSignIn(account)`. An `OAuthError` whose `__cause__` is a `NeedsSignIn` → that `NeedsSignIn`. A `NeedsSignIn` or `GmailError` → itself. Any other exception (`OAuthError`, `MCPError`, `ConnectionClosedError`, `RuntimeError` from result validation, `httpx2` errors, an `ExceptionGroup`) → `GmailError(f"{type(exc).__name__}: {exc}")`.
  - `class McpGmail` (implements `Gmail`, async context manager): `__init__(self, url: str, account: str, tokens: TokenSource)`. `__aenter__` first awaits `tokens.access_token(account)` once, so a `NeedsSignIn` comes out directly. Then it opens `Client(url, auth=BearerAuth(token=lambda: tokens.access_token(account), on_unauthorized=lambda t: tokens.force_refresh(account, t)), keep_open_on_network_error=True)`. `__aenter__` and every tool call re-raise any exception as `translate_error(e, account)`. `__aexit__` logs and swallows errors from closing the transport. `search_threads` sends `{"query", "pageSize": 50, "view": "THREAD_VIEW_MINIMAL"}`, plus `pageToken` when given. `get_message` sends `{"messageId", "messageFormat": "PLAIN_TEXT"}`. `get_thread_messages` calls `get_thread` with the parameters recorded in the smoke notes.
  - `tool_json(result: mcp_types.CallToolResult) -> dict`: if `result.is_error`, raise `GmailError` with the text of the first text block. If `result.structured_content is not None`, return it (so `{}` counts). Otherwise return `json.loads` of the first `TextContent` block's `text`, with no text block meaning `{}`.
  - `parse_search(data: dict) -> SearchPage` (`{}` → no threads, no token), `parse_thread(data: dict) -> tuple[MessageRef, ...]`, `parse_message(data: dict) -> Email` (body from `plaintextBody`, `""` if absent; attachment names from the field in the smoke notes, `()` if absent; `label_ids` from `labelIds`). Dates are parsed from `date` (ISO with `Z`) into aware UTC datetimes. Recipient lists follow the shape in the smoke notes.

- [ ] **Step 1: Write the three fixtures** with invented senders and subjects, in the exact shape recorded in `docs/notes/mcp-smoke.md`. Put 2 threads in the search fixture: one with a `SENT` message, and one with `messageCount` 7 but 5 messages listed. The thread fixture lists 7 messages.

- [ ] **Step 2: Write the failing tests**

```python
def test_parse_search_fixture():
    page = parse_search(load("search_threads.json"))
    assert len(page.threads) == 2 and page.next_page_token == "<token in fixture>"
    m = page.threads[0].messages[0]
    assert m.date.tzinfo is not None and "INBOX" in m.label_ids and m.subject
def test_parse_search_empty_object():
    assert parse_search({}) == SearchPage(threads=(), next_page_token=None)
def test_parse_thread_fixture(): ...          # 7 MessageRefs with ids, dates, labels
def test_parse_message_fixture(): ...         # body == fixture plaintextBody; attachment_names as in fixture
def test_parse_message_without_body(): ...    # key removed -> body == ""

def test_tool_json_cases():
    text = mcp_types.TextContent(type="text", text='{"threads": []}')
    assert tool_json(mcp_types.CallToolResult(content=[text])) == {"threads": []}
    assert tool_json(mcp_types.CallToolResult(content=[], structured_content={})) == {}
    assert tool_json(mcp_types.CallToolResult(content=[], structured_content={"a": 1})) == {"a": 1}
    with pytest.raises(GmailError, match="nope"):
        tool_json(mcp_types.CallToolResult(content=[mcp_types.TextContent(type="text", text="nope")], is_error=True))

def test_translate_errors():
    assert isinstance(translate_error(AuthorizationRequiredError(reason="no_tokens"), "personal"), NeedsSignIn)
    wrapped = OAuthError("Your token function failed", reason="application_error")
    wrapped.__cause__ = NeedsSignIn("personal")
    assert translate_error(wrapped, "personal") is wrapped.__cause__
    assert isinstance(translate_error(RuntimeError("bad result"), "personal"), GmailError)
    assert isinstance(translate_error(ExceptionGroup("x", [OSError()]), "personal"), GmailError)
```

  Write each `...` test in full, as its comment says. If the 2.4 constructors take different arguments, use the ones the installed `mcp`/`mcp_types` define, and keep the assertions.

- [ ] **Step 3: Run and confirm they fail:** `uv run pytest tests/test_gmail.py -v`. Expected: FAIL.
- [ ] **Step 4: Implement `gmail.py`.**
- [ ] **Step 5: Run and confirm they pass.** Expected: PASS.
- [ ] **Step 6: Commit** (if allowed): `git commit -m "Gmail MCP client"`

---

### Task 7: Picking messages and the check loop

**Files:**
- Create: `src/triage/picking.py`, `src/triage/poller.py`, `tests/fakes.py`
- Test: `tests/test_picking.py`, `tests/test_poller.py`

**Interfaces:**
- Consumes: `Db` (Task 4), `JevClient`/`JevError`/`JevConfigError`/`build_input` (Task 3), `Gmail`/`GmailError` (Task 6), `NeedsSignIn` (Task 5), `QuestionSet`/`QuestionsError` (Task 2).
- Produces (`picking.py`):
  - `search_window_days(last_success: datetime | None, now: datetime) -> tuple[int, bool]`: `None` → `(1, False)`. Otherwise `d = (now - last_success).days + 1`, and the result is `(min(max(d, 1), 7), d > 7)`.
  - `window_start(now: datetime, days: int) -> datetime = now - timedelta(days=days)`
  - `pick_new(threads: Sequence[ThreadRef], known: set[str], start: datetime) -> list[MessageRef]`: leaves out messages with `SENT`, IDs in `known`, and dates before `start`. Deduplicates by ID and keeps the order of first appearance.
  - `needs_full_thread(t: ThreadRef) -> bool = t.message_count > len(t.messages)`
- Produces (`poller.py`):
  - `class Checker`: `__init__(self, settings: Settings, db: Db, jev: JevClient, gmail_for: Callable[[str], AbstractAsyncContextManager[Gmail]], load_qs: Callable[[], QuestionSet], now: Callable[[], datetime], lock: asyncio.Lock)`.
  - `async check_all(self) -> None`: takes `lock`, then loads the questions once. On `QuestionsError`, it calls `set_account_error(a, f"questions.toml: {e}")` for every account and returns. Otherwise it runs `check_account` for each account in turn.
  - `async check_account(self, account: str, qs: QuestionSet) -> None`:
    1. Work out `days, gap = search_window_days(account_state().last_success, now())` and `start = window_start(now, days)`.
    2. Inside `async with gmail_for(account) as g`, page through `search_threads(f"in:inbox newer_than:{days}d", token)` until the token is `None`. Threads that pass `needs_full_thread` are replaced by `get_thread_messages`. Then `new = pick_new(threads, db.known_ids(account), start)` and `retry = db.retryable(account, settings.max_attempts)`.
    3. **New messages** (`MessageRef`): `get_message`, `build_input`, `jev.classify`. On success: `save_message` then `record_triage`. On any other per-message exception (`GmailError`, `JevError`, unexpected): `save_message` then `record_failure(id, repr(e))`. A message is saved only together with an outcome.
    4. **Retry IDs** (`str`, already saved): `get_message`, `build_input`, `classify`, then `record_triage`; on failure `record_failure`.
    5. **Stop the account without saving the current message or advancing `last_success`:** `JevConfigError` → `set_account_error(account, str(e))`; `NeedsSignIn` from anywhere → `set_account_error(account, "needs sign-in", needs_signin=True)`; any other exception outside the per-message steps (entering the client, search, `get_thread_messages`) → `set_account_error(account, f"Gmail: {e}")`. Then return, so other accounts still run.
    6. After all messages: `set_account_ok(account, now, warning)`. `warning = f"Stopped for more than 7 days: mail before {start:%Y-%m-%d} was not checked"` when `gap`, else `None`.
  - `async run_forever(self) -> None`: loops `check_all()` then `asyncio.sleep(settings.check_interval_seconds)`. It logs and survives any exception from one round.
- `tests/fakes.py`: `FakeGmail(pages: list[SearchPage], emails: dict[str, Email], threads: dict[str, tuple[MessageRef, ...]] = {}, fail_ids: set[str] = set(), enter_error: Exception | None = None)`. It records calls, is its own async context manager, and raises `enter_error` on enter. `FakeJev(answers: TriageAnswers, raises: Exception | None = None)` records the texts and has a settable `raises`. `fixed_now = lambda: datetime(2026, 12, 20, 12, 0, tzinfo=UTC)`.

- [ ] **Step 1: Write the failing tests**

```python
# tests/test_picking.py
NOW = datetime(2026, 12, 20, 12, 0, tzinfo=UTC)
@pytest.mark.parametrize("last, expected", [
    (None, (1, False)), (NOW - timedelta(hours=3), (1, False)),
    (NOW - timedelta(days=2), (3, False)), (NOW - timedelta(days=6), (7, False)),
    (NOW - timedelta(days=10), (7, True)),
])
def test_search_window_days(last, expected):
    assert search_window_days(last, NOW) == expected
def test_pick_new_skips_sent_known_old_and_dupes(): ...  # SENT msg, known id, date < start, same id in two threads -> only the fresh one, once
def test_needs_full_thread(): ...                        # count 7 / 5 listed -> True; 5 / 5 -> False
```

```python
# tests/test_poller.py
async def test_check_classifies_new_messages(): ...                  # 2 fresh -> 2 rows ok, question_version == qs.version, last_success == fixed_now
async def test_long_thread_fetches_full_list(): ...                  # count 7 -> get_thread_messages called; 6th message classified
async def test_failure_retried_then_stays_error_after_three(): ...   # FakeJev raises JevError; 3 check_all -> attempts 3; 4th -> FakeJev not called for it
async def test_config_error_leaves_new_messages_for_later():
    ...  # one prior error row (attempts 1) + one new message; FakeJev raises JevConfigError ->
         # last_error set; new id NOT in known_ids; prior row attempts still 1; last_success unchanged.
         # Then FakeJev.raises = None; check_all -> new message classified, prior row ok
async def test_needs_signin_marks_account_and_others_continue():
    ...  # accounts ("personal", "family"); personal FakeGmail(enter_error=NeedsSignIn("personal")) ->
         # personal needs_signin True; family rows classified
async def test_account_level_gmail_error_continues_other_accounts(): ...  # personal search raises GmailError -> last_error startswith "Gmail:"; family classified
async def test_bad_questions_file_reports_error_and_skips():
    ...  # load_qs raises QuestionsError("urgency needs 4 levels, got 3") -> every account last_error startswith "questions.toml:"; FakeGmail never entered
async def test_gap_over_seven_days_sets_warning():
    ...  # last_success 10 days before fixed_now -> query uses newer_than:7d; warning contains "2026-12-13"
async def test_checks_never_overlap():
    ...  # FakeGmail.search_threads awaits asyncio.sleep(0.01) and tracks concurrency; gather(check_all(), check_all()) -> max concurrency 1
```

  Write each `...` test in full, as its comment says.

- [ ] **Step 2: Run and confirm they fail:** `uv run pytest tests/test_picking.py tests/test_poller.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement `picking.py`, `poller.py` and `tests/fakes.py`.**
- [ ] **Step 4: Run and confirm they pass.** Expected: PASS.
- [ ] **Step 5: Commit** (if allowed): `git commit -m "message picking and check loop"`

---

### Task 8: Re-checking marked rows

**Files:**
- Create: `src/triage/recheck.py`
- Test: `tests/test_recheck.py`

**Interfaces:**
- Consumes: `Db.marked_rows/start_recheck/save_recheck_result/finish_recheck/set_account_error` (Task 4), `JevClient`, `build_input`, `JevError`, `JevConfigError` (Task 3), `Gmail`, `GmailError` (Task 6), `NeedsSignIn` (Task 5), the `Checker`'s lock (Task 7, the same `asyncio.Lock` instance).
- Produces:
  - `view(a: TriageAnswers, yes_at: float) -> Truth`: `Truth(worth=a.worth_acting_on >= yes_at, category=a.category if a.category_fits >= yes_at else NONE_FITS, action=a.action)`
  - `truth_for(mark: Mark, original: TriageAnswers, yes_at: float) -> Truth`: `right` → `view(original, yes_at)`; `wrong` → `Truth(mark.worth, mark.category, mark.action)`
  - `agreement(new: TriageAnswers, truth: Truth, yes_at: float) -> Agreement`: compares `view(new, yes_at)` with `truth` field by field.
  - `class Rechecker`: `__init__(self, settings, db, jev, gmail_for, load_qs, now, lock)` (same types as `Checker`). `running: bool` (true from the call to `run()` until it returns).
  - `async run(self) -> int | None`: sets `running`, then takes the lock. It loads the questions **before** creating a run (a `QuestionsError` propagates and no run row is made), then calls `start_recheck(qs.version, settings.jev_model, now())`. Inside `try/finally`, it always calls `finish_recheck(run_id, Scores(...), skipped, error, now())` and resets `running`. Rows from `marked_rows()` are grouped by account, with one `gmail_for(account)` per account:
    - `NeedsSignIn` entering an account → `set_account_error(account, "needs sign-in", needs_signin=True)`, and each of that account's rows is saved with that error and counted in `skipped`. A `GmailError` entering an account → the same, without `needs_signin`.
    - Per row: `get_message`, `build_input`, `classify`, `agreement`, `save_recheck_result`. A `GmailError`, `JevError` (not config) or `NeedsSignIn` for one row → saved with the error, `skipped += 1`.
    - `JevConfigError` → stop the whole run. Remaining rows count as skipped, and the run's `error` is `str(e)`.
    - Returns `run_id`. It never touches the `triage` table.

- [ ] **Step 1: Write the failing tests**

```python
def T(w=0.9, cat="bulk", fits=0.9, act="file"):
    return TriageAnswers(w, cat, 0.9, fits, act, 0.9, 0.0, "can wait")

def test_view_none_fits_below_threshold():
    assert view(T(fits=0.49), 0.5).category == "none fits"
    assert view(T(fits=0.5), 0.5).category == "bulk"
def test_truth_right_uses_original():
    assert truth_for(Mark("right", None, None, None, ""), T(w=0.2), 0.5) == Truth(False, "bulk", "file")
def test_truth_wrong_uses_mark():
    assert truth_for(Mark("wrong", True, "request", "draft_reply", ""), T(), 0.5) == Truth(True, "request", "draft_reply")
def test_agreement_per_field():
    assert agreement(T(), Truth(True, "request", "file"), 0.5) == Agreement(True, False, True)
async def test_run_scores_and_stores_results(): ...      # 2 marked rows; FakeJev agrees with one -> Scores(2, ...); triage rows unchanged; latest_rechecks()[0].question_version == qs.version
async def test_run_skips_unfetchable(): ...              # FakeGmail fail_ids={"m2"} -> skipped 1, compared 1
async def test_run_finishes_on_config_error(): ...       # FakeJev raises JevConfigError -> run finished, error set, skipped == 2, latest_rechecks() includes it
async def test_run_account_needs_signin_skips_rows(): ... # FakeGmail(enter_error=NeedsSignIn) -> rows skipped; account needs_signin True; run finished
async def test_bad_questions_makes_no_run(): ...         # load_qs raises QuestionsError -> raises; no recheck row; running False afterwards
```

  Write each `...` test in full, as its comment says.

- [ ] **Step 2: Run and confirm they fail:** `uv run pytest tests/test_recheck.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement `recheck.py`.**
- [ ] **Step 4: Run and confirm they pass.** Expected: PASS.
- [ ] **Step 5: Commit** (if allowed): `git commit -m "re-check marked rows"`

---

### Task 9: The page and endpoints

**Files:**
- Create: `src/triage/web.py`, `src/triage/templates/base.html`, `src/triage/templates/index.html`, `src/triage/templates/recheck.html`
- Test: `tests/test_web.py`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `create_app(settings: Settings, db: Db, checker: Checker, rechecker: Rechecker, signin: SignIn, tokens: Tokens, jev: JevClient, load_qs: Callable[[], QuestionSet], now: Callable[[], datetime]) -> FastAPI`. `app.state.tasks = set()` is created here, not in the lifespan. `spawn(coro)` adds an `asyncio.create_task` to that set, removes it when done, and logs its exception if any. The lifespan starts `checker.run_forever()` through `spawn`, and on shutdown cancels and awaits everything in `app.state.tasks`. Every route is `async def`.
  - `app_from_env() -> FastAPI`: production wiring from `os.environ`. It loads `config.toml` (path from `CONFIG_PATH`, default `/app/config.toml`) and builds `Db(data_dir / "triage.db")`, `Tokens`, `SignIn`, `JevClient(settings)`, and `gmail_for = lambda account: McpGmail(settings.gmail_mcp_url, account, tokens)`. It also creates one shared `asyncio.Lock` for `Checker` and `Rechecker`, and sets both `OAUTHLIB_*` variables if unset.
  - Routes (POSTs answer 303 to `/`, keeping filter query parameters where present):
    - `GET /`. Query parameters `mailbox`, `category`, `verdict`, with empty strings normalized to `None`. Above the table:
      - A GET filter form (mailbox: settings accounts + `test`; category: `CATEGORIES`; verdict: skip/review/proceed).
      - Per account: the last check, last error, warning, and a **Connect** link to `/signin/{account}` when `needs_signin` is true or `tokens.has_token(account)` is false.
      - A **Check now** button (POST `/poll`).
      - **Re-check marked rows** (POST `/recheck`), replaced by the text "re-checking…" while `rechecker.running`.
      - A summary of the latest finished run, if any, in one line: `question set {v}, {Mon D}: worth acting on {w}/{n} (was {pw}), category {c}/{n} (was {pc}), action {a}/{n} (was {pa}), {skipped} couldn't check`. "(was …)" appears only when a previous finished run exists. It links to `/recheck/{id}`, and the run's `error` shows when set.
      - A "try a sample" form (POST `/test`: sender, subject, body).

      The table columns, in order:
      - time
      - mailbox
      - sender
      - subject, with "cut" and "important" tags when those flags are set
      - worth acting on (`yes`/`no` at `yes_at`, plus the value)
      - category / action, with "fit {x}" when `category_fits < yes_at`
      - urgency (`urgency_label`)
      - confidence (`gate.confidence`, 2 decimals)
      - gate verdict (`gate.verdict` with the settings' cutoffs; filtered in Python)
      - Gmail tab

      Each row has a **right** form, and a **wrong** form (`worth` yes/no, `category` = `CATEGORIES` + `none fits`, `action` = `ACTIONS`, `note`). A row with a latest `wrong` mark shows the corrected values next to JEV's. An error row shows its last error and attempt count. `GET /` never calls `load_qs`.
    - `POST /poll`: `spawn(checker.check_all())`.
    - `POST /test`: form `sender`, `subject`, `body`. It calls `load_qs()` first; a `QuestionsError` → 400 with the message. Then `db.save_test_message(sender, subject, now())`. It builds an `Email` (to `()`, date `now()`, no attachments), runs `build_input` and `jev.classify`, then `record_triage`. On a `JevError`, it calls `record_failure`. The body is never stored.
    - `POST /marks/{message_id}`: form fields are all plain strings: `kind: str = Form(...)`, `worth: str | None = Form(None)`, `category: str | None = Form(None)`, `action: str | None = Form(None)`, `note: str = Form("")`. An unknown message (`db.message_exists`) → 404. `kind` must be `right` or `wrong`. For `wrong`, `worth` must be `yes`/`no`, `category` must be in `CATEGORIES + ("none fits",)`, and `action` must be in `ACTIONS`. Anything else → 400.
    - `POST /recheck`: if `rechecker.running`, it does nothing and redirects. Otherwise it calls `load_qs()` (a `QuestionsError` → 400 with the message), then `spawn(rechecker.run())`.
    - `GET /recheck/{run_id}`: `db.get_recheck` (`None` → 404). Shows the scores, skipped count and error, then `db.recheck_disagreements(run_id)`: sender, subject, the new answer, your mark (or the original for `right`), and which fields disagree.
    - `GET /signin/{account}`: 404 for an account not in settings, else 307 to `signin.start(account)`.
    - `GET /oauth/callback`: `account = signin.finish(str(request.url))`, then `db.clear_account_signin(account)` and 303 to `/`. A `SignInError` → 400 with a short message.

- [ ] **Step 1: Write the failing tests** with `fastapi.testclient.TestClient`, an in-memory `Db` and `FakeJev`. The stub `checker` has `async check_all()` that records a call and a no-op `async run_forever()`. The stub `rechecker` has `running` and an `async run()` that records a call. After a POST that spawns work, the test waits until `app.state.tasks` is empty before asserting.

```python
def test_index_lists_rows_with_verdict_tab_and_confidence(): ...  # seeded ok row (probabilities giving confidence 0.88, proceed) -> sender, subject, "proceed", "Promotions", "0.88" present
def test_index_shows_worth_fit_cut_and_important(): ...           # worth 0.2 -> "no"; fits 0.4 -> "fit 0.40"; was_cut and important -> "cut", "important"
def test_index_filters_by_mailbox_category_verdict(): ...         # 3 seeded rows -> each filter returns only the matching row
def test_empty_filter_params_ignored(): ...                       # GET /?mailbox=&category=&verdict= -> all rows
def test_index_ok_when_questions_broken(): ...                    # load_qs raises QuestionsError -> GET / is 200 and the wrong-form options are listed
def test_mark_right_and_wrong(): ...                              # right -> 303, latest_mark right; wrong -> corrected values shown on GET /
def test_mark_validation(): ...                                   # category "spam" -> 400; kind "maybe" -> 400; wrong without worth -> 400; unknown id -> 404
def test_post_test_classifies_without_storing_body():
    ...  # POST /test body="SECRET-PHRASE" -> row under mailbox "test"; "SECRET-PHRASE" absent from every text column of every table (iterate sqlite_master + PRAGMA table_info)
def test_test_and_recheck_400_when_questions_broken(): ...        # load_qs raises -> POST /test 400 and no test row saved; POST /recheck 400 and stub run not called
def test_poll_and_recheck_start_background_work(): ...            # POST /poll -> check_all called once; POST /recheck -> run called once
def test_recheck_noop_while_running(): ...                        # stub running True -> POST /recheck 303, run not called; GET / shows "re-checking…"
def test_recheck_page_and_404(): ...                              # finished run with a disagreement -> listed; /recheck/999 -> 404
def test_recheck_summary_line(): ...                              # two finished runs -> "category 41/50 (was 35)" style text for all three questions
def test_signin_redirect_and_unknown_account(): ...               # /signin/personal -> 307 to accounts.google.com; /signin/nobody -> 404
def test_callback_clears_signin_and_bad_state_400(): ...          # patched signin.finish -> needs_signin cleared, 303; SignInError -> 400
def test_account_needing_signin_shows_connect_link(): ...         # set_account_error(needs_signin=True) -> href="/signin/personal" present
def test_html_escapes_subject(): ...                              # subject "<script>x</script>" -> escaped in output
```

  Write each `...` test in full, as its comment says.

- [ ] **Step 2: Run and confirm they fail:** `uv run pytest tests/test_web.py -v`. Expected: FAIL.
- [ ] **Step 3: Implement `web.py` and the templates.**
- [ ] **Step 4: Run the whole suite:** `uv run pytest -v`. Expected: all PASS.
- [ ] **Step 5: Commit** (if allowed): `git commit -m "page and endpoints"`

---

### Task 10: Container and first real run (needs the user)

**Files:**
- Create: `Containerfile`, `.containerignore`, `README.md`

**Interfaces:**
- Consumes: `triage.web:app_from_env` (Task 9), `config.toml` and `tuning/questions.toml` (Task 2).

- [ ] **Step 1: Write the `Containerfile`.** Base `python:3.14-slim`, uv copied from `ghcr.io/astral-sh/uv:latest`, workdir `/app`. Copy `pyproject.toml`, `uv.lock`, `src/`, `config.toml` and `tuning/`, then run `uv sync --frozen --no-dev`. Set `ENV DATA_DIR=/data QUESTIONS_PATH=/app/tuning/questions.toml CONFIG_PATH=/app/config.toml OAUTHLIB_INSECURE_TRANSPORT=1 OAUTHLIB_RELAX_TOKEN_SCOPE=1`. `EXPOSE 8000`. `CMD ["/app/.venv/bin/uvicorn", "triage.web:app_from_env", "--factory", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]`. `.containerignore`: `.venv`, `.git`, `tests`, `docs`, `.smoke`.

- [ ] **Step 2: Build**

Run: `podman build -t email-triage .`
Expected: the build succeeds, ending with the image ID.

- [ ] **Step 3: Write `README.md`** with these commands (the user runs the secret commands, so the keys never pass through the agent):

```bash
podman volume create email-triage-data
printf %s "$TYPESAFE_API_KEY" | podman secret create typesafe_api_key -
printf %s "$CLIENT_ID"        | podman secret create google_client_id_personal -
printf %s "$CLIENT_SECRET"    | podman secret create google_client_secret_personal -
podman run -d --name email-triage --restart=on-failure \
  -p 127.0.0.1:8000:8000 \
  -v email-triage-data:/data \
  -v ./tuning:/app/tuning:ro,Z \
  --secret typesafe_api_key,type=env,target=TYPESAFE_API_KEY \
  --secret google_client_id_personal,type=env,target=GOOGLE_CLIENT_ID_PERSONAL \
  --secret google_client_secret_personal,type=env,target=GOOGLE_CLIENT_SECRET_PERSONAL \
  email-triage
# after a reboot:  podman start email-triage
# from the Mac:    ssh -L 8000:127.0.0.1:8000 <linux box>   then open http://localhost:8000
# tuning: edit tuning/questions.toml with any editor; the next check uses it
```

  The README also says: the local port on the Mac must be 8000 (it's in the redirect URI), and Google refresh tokens might expire. If the page shows "needs sign-in", click Connect again.

- [ ] **Step 4: Start it and check the page**

Run: after the user has created the secrets, run the `podman run` command, then `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/`
Expected: `200`, and `curl -s http://127.0.0.1:8000/ | grep -c 'href="/signin/personal"'` prints `1`

- [ ] **Step 5: The user signs in and the first check runs.** The user opens the tunnel, opens `http://localhost:8000`, clicks Connect and approves. Then click **Check now**.
Expected: the Connect link disappears right after sign-in, rows appear within a minute, the account shows a last check time and no error, and `podman logs email-triage` shows no tracebacks.

- [ ] **Step 6: Restart survives**

Run: `podman restart email-triage && sleep 5 && curl -s http://127.0.0.1:8000/ | grep -c 'href="/signin/personal"'`
Expected: `0` (the token persisted on the volume)

- [ ] **Step 7: Tuning reload works**

Run: change a word in one instruction in `tuning/questions.toml` with any editor, click **Check now**, and look for a new question-set version on newly classified rows (or on the next re-check).
Expected: the new version appears without a rebuild or restart. Change the word back afterwards.

- [ ] **Step 8: Commit** (if allowed): `git commit -m "container and run instructions"`
