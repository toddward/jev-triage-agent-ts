/** SQLite storage. Email bodies are never stored. Times are ISO text, all UTC, so text order is time order. */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { checkEvent, type BoardEvent, type Card, type SourceItem } from "./events.ts";
import { log } from "./log.ts";
import {
  gmailTab, iso, type Agreement, type JevResult, type Mark, type MessageRef, type Scores, type TriageAnswers,
} from "./models.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    received TEXT NOT NULL,
    sender TEXT NOT NULL,
    subject TEXT NOT NULL,
    snippet TEXT NOT NULL,
    labels TEXT NOT NULL,
    gmail_tab TEXT NOT NULL,
    important INTEGER NOT NULL,
    body_chars INTEGER,
    was_cut INTEGER NOT NULL DEFAULT 0,
    -- 'error' until classified, so a crash before the outcome is saved leaves the message retryable
    status TEXT NOT NULL DEFAULT 'error',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    view_url TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS triage (
    message_id TEXT PRIMARY KEY REFERENCES messages(id),
    model TEXT NOT NULL,
    question_version TEXT NOT NULL,
    answers TEXT NOT NULL,
    raw TEXT NOT NULL,
    created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS marks (
    id INTEGER PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id),
    mark TEXT NOT NULL,
    created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
    account TEXT PRIMARY KEY,
    last_success TEXT,
    last_error TEXT,
    needs_signin INTEGER NOT NULL DEFAULT 0,
    warning TEXT
);
CREATE TABLE IF NOT EXISTS recheck_runs (
    id INTEGER PRIMARY KEY,
    question_version TEXT NOT NULL,
    model TEXT NOT NULL,
    started TEXT NOT NULL,
    finished TEXT,
    scores TEXT,
    skipped INTEGER NOT NULL DEFAULT 0,
    error TEXT
);
CREATE TABLE IF NOT EXISTS recheck_results (
    run_id INTEGER NOT NULL REFERENCES recheck_runs(id),
    message_id TEXT NOT NULL REFERENCES messages(id),
    answers TEXT,
    raw TEXT,
    agreement TEXT,
    mark TEXT,
    error TEXT
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    title TEXT NOT NULL,
    sender TEXT NOT NULL,
    occurred TEXT NOT NULL,
    link TEXT,
    category TEXT NOT NULL,
    action TEXT NOT NULL,
    urgency TEXT NOT NULL,
    sure INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    cleared_by TEXT,
    cleared_at TEXT,
    UNIQUE (source, source_id)
);
`;

// Joins each message to its latest mark, if any.
const LATEST_MARK = "marks k ON k.id = (SELECT MAX(id) FROM marks WHERE message_id = m.id)";

export type Row = {
  messageId: string;
  account: string;
  received: Date;
  sender: string;
  subject: string;
  gmailTab: string;
  important: boolean;
  status: string;
  attempts: number;
  lastError: string | null;
  answers: TriageAnswers | null;
  model: string | null;
  questionVersion: string | null;
  wasCut: boolean;
  mark: Mark | null;
  viewUrl: string;
};

export type MarkedRow = { account: string; messageId: string; mark: Mark; original: TriageAnswers };

export type AccountState = {
  lastSuccess: Date | null;
  lastError: string | null;
  needsSignin: boolean;
  warning: string | null;
};

export type RecheckRun = {
  id: number;
  questionVersion: string;
  model: string;
  started: Date;
  finished: Date | null;
  scores: Scores | null;
  skipped: number;
  error: string | null;
};

export type Disagreement = {
  messageId: string;
  sender: string;
  subject: string;
  new: TriageAnswers;
  mark: Mark;
  original: TriageAnswers;
  agreement: Agreement;
};

const dump = (value: unknown) => (value === null ? null : JSON.stringify(value));
const load = (text: string | null) => (text === null ? null : JSON.parse(text));
const time = (text: string | null) => (text === null ? null : new Date(text));

const toRun = (r: any): RecheckRun => ({
  id: r.id, questionVersion: r.question_version, model: r.model, started: new Date(r.started),
  finished: time(r.finished), scores: load(r.scores), skipped: r.skipped, error: r.error,
});

const toCard = (r: any): Card => ({
  id: r.id, source: r.source, sourceId: r.source_id, title: r.title, from: r.sender, occurredAt: new Date(r.occurred),
  link: r.link, category: r.category, action: r.action, urgency: r.urgency, sure: Boolean(r.sure), state: r.state,
  clearedBy: r.cleared_by, clearedAt: time(r.cleared_at),
});

export class Db {
  conn: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.conn = new DatabaseSync(path);
    this.conn.exec(SCHEMA);
    // older databases
    this.#addColumn("messages", "view_url", "TEXT NOT NULL DEFAULT ''");
    this.#addColumn("recheck_results", "mark", "TEXT");
  }

  #addColumn(table: string, column: string, type: string): void {
    if (!this.#all(`PRAGMA table_info(${table})`).some((r) => r.name === column)) {
      this.conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  #all(sql: string, ...params: SQLInputValue[]): any[] {
    return this.conn.prepare(sql).all(...params);
  }

  #get(sql: string, ...params: SQLInputValue[]): any {
    return this.conn.prepare(sql).get(...params);
  }

  #run(sql: string, ...params: SQLInputValue[]) {
    return this.conn.prepare(sql).run(...params);
  }

  #transaction(work: () => void): void {
    this.conn.exec("BEGIN");
    try {
      work();
      this.conn.exec("COMMIT");
    } catch (e) {
      this.conn.exec("ROLLBACK");
      throw e;
    }
  }

  knownIds(account: string): Set<string> {
    return new Set(this.#all("SELECT id FROM messages WHERE account = ?", account).map((r) => r.id));
  }

  messageExists(messageId: string): boolean {
    return this.#get("SELECT 1 FROM messages WHERE id = ?", messageId) !== undefined;
  }

  retryable(account: string, maxAttempts: number): string[] {
    return this.#all(
      "SELECT id FROM messages WHERE account = ? AND status = 'error' AND attempts < ? ORDER BY received",
      account, maxAttempts).map((r) => r.id);
  }

  saveMessage(account: string, ref: MessageRef): void {
    this.#run(
      `INSERT OR IGNORE INTO messages (id, account, thread_id, received, sender, subject, snippet, labels,
       gmail_tab, important, view_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ref.id, account, ref.threadId, iso(ref.date), ref.sender, ref.subject, ref.snippet,
      JSON.stringify(ref.labelIds), gmailTab(ref.labelIds), Number(ref.labelIds.includes("IMPORTANT")), ref.viewUrl);
  }

  /** Gives stored messages that have no Gmail link yet the one from these refs. */
  fillViewUrls(refs: MessageRef[]): void {
    this.#transaction(() => {
      for (const ref of refs) {
        if (ref.viewUrl) this.#run("UPDATE messages SET view_url = ? WHERE id = ? AND view_url = ''", ref.viewUrl, ref.id);
      }
    });
  }

  saveTestMessage(sender: string, subject: string, when: Date): string {
    const id = `test-${randomUUID().replaceAll("-", "")}`;
    this.saveMessage("test", { id, threadId: id, sender, date: when, labelIds: [], subject, snippet: "", viewUrl: "" });
    return id;
  }

  /** A saved message as a dashboard item. */
  messageItem(messageId: string, source: string): SourceItem {
    const r = this.#get("SELECT * FROM messages WHERE id = ?", messageId);
    return {
      source, sourceId: r.id, title: r.subject, from: r.sender, occurredAt: new Date(r.received), link: r.view_url || null,
    };
  }

  /** `event` is the dashboard card, if it gets one. A card that can't be saved doesn't lose the classification. */
  recordTriage(
    messageId: string, result: JevResult, questionVersion: string, bodyChars: number, wasCut: boolean,
    event: BoardEvent | null = null,
  ): void {
    this.#transaction(() => {
      this.#run(
        "INSERT OR REPLACE INTO triage (message_id, model, question_version, answers, raw) VALUES (?, ?, ?, ?, ?)",
        messageId, result.model, questionVersion, dump(result.answers), JSON.stringify(result.raw));
      this.#run("UPDATE messages SET status = 'ok', last_error = NULL, body_chars = ?, was_cut = ? WHERE id = ?",
        bodyChars, Number(wasCut), messageId);
      try {
        if (event) this.saveEvent(event);
      } catch (e) {
        log(`dashboard event for ${messageId} not saved`, e);
      }
    });
  }

  recordFailure(messageId: string, error: string): void {
    this.#run("UPDATE messages SET status = 'error', attempts = attempts + 1, last_error = ? WHERE id = ?",
      error, messageId);
  }

  addMark(messageId: string, mark: Mark, when: Date): void {
    this.#run("INSERT INTO marks (message_id, mark, created) VALUES (?, ?, ?)", messageId, dump(mark), iso(when));
  }

  markedRows(): MarkedRow[] {
    return this.#all(
      `SELECT m.account, m.id, k.mark, t.answers FROM messages m
       JOIN triage t ON t.message_id = m.id JOIN ${LATEST_MARK}
       WHERE m.account != 'test' ORDER BY m.received`,
    ).map((r) => ({ account: r.account, messageId: r.id, mark: load(r.mark), original: load(r.answers) }));
  }

  listRows(account: string | null = null, category: string | null = null, limit = 500): Row[] {
    return this.#all(
      `SELECT m.*, t.answers, t.model, t.question_version, k.mark FROM messages m
       LEFT JOIN triage t ON t.message_id = m.id LEFT JOIN ${LATEST_MARK}
       WHERE (?1 IS NULL OR m.account = ?1) AND (?2 IS NULL OR t.answers ->> '$.category' = ?2)
       ORDER BY m.received DESC LIMIT ?3`,
      account, category, limit,
    ).map((r) => ({
      messageId: r.id, account: r.account, received: new Date(r.received), sender: r.sender, subject: r.subject,
      gmailTab: r.gmail_tab, important: Boolean(r.important), status: r.status, attempts: r.attempts,
      lastError: r.last_error, answers: load(r.answers), model: r.model, questionVersion: r.question_version,
      wasCut: Boolean(r.was_cut), mark: load(r.mark), viewUrl: r.view_url,
    }));
  }

  setAccountOk(account: string, when: Date, warning: string | null): void {
    this.#run(
      `INSERT INTO accounts (account, last_success, warning) VALUES (?, ?, ?) ON CONFLICT (account)
       DO UPDATE SET last_success = excluded.last_success, warning = excluded.warning,
       last_error = NULL, needs_signin = 0`, account, iso(when), warning);
  }

  setAccountError(account: string, error: string, needsSignin = false): void {
    // only a sign-in (clearAccountSignin) or a good check (setAccountOk) clears needs_signin
    this.#run(
      `INSERT INTO accounts (account, last_error, needs_signin) VALUES (?, ?, ?) ON CONFLICT (account)
       DO UPDATE SET last_error = excluded.last_error,
       needs_signin = MAX(needs_signin, excluded.needs_signin)`, account, error, Number(needsSignin));
  }

  clearAccountSignin(account: string): void {
    this.#run("UPDATE accounts SET needs_signin = 0, last_error = NULL WHERE account = ?", account);
  }

  accountState(account: string): AccountState {
    const r = this.#get("SELECT * FROM accounts WHERE account = ?", account);
    if (!r) return { lastSuccess: null, lastError: null, needsSignin: false, warning: null };
    return {
      lastSuccess: time(r.last_success), lastError: r.last_error, needsSignin: Boolean(r.needs_signin), warning: r.warning,
    };
  }

  startRecheck(questionVersion: string, model: string, when: Date): number {
    return Number(this.#run("INSERT INTO recheck_runs (question_version, model, started) VALUES (?, ?, ?)",
      questionVersion, model, iso(when)).lastInsertRowid);
  }

  saveRecheckResult(runId: number, messageId: string, result: JevResult, agreement: Agreement, mark: Mark | null): void {
    this.#run(
      "INSERT INTO recheck_results (run_id, message_id, answers, raw, agreement, mark) VALUES (?, ?, ?, ?, ?, ?)",
      runId, messageId, dump(result.answers), JSON.stringify(result.raw), dump(agreement), dump(mark));
  }

  saveRecheckError(runId: number, messageId: string, error: string): void {
    this.#run("INSERT INTO recheck_results (run_id, message_id, error) VALUES (?, ?, ?)", runId, messageId, error);
  }

  finishRecheck(runId: number, scores: Scores, skipped: number, error: string | null, when: Date): void {
    this.#run("UPDATE recheck_runs SET scores = ?, skipped = ?, error = ?, finished = ? WHERE id = ?",
      dump(scores), skipped, error, iso(when), runId);
  }

  getRecheck(runId: number): RecheckRun | null {
    const r = this.#get("SELECT * FROM recheck_runs WHERE id = ?", runId);
    return r ? toRun(r) : null;
  }

  latestRechecks(n = 2): RecheckRun[] {
    return this.#all("SELECT * FROM recheck_runs WHERE finished IS NOT NULL ORDER BY id DESC LIMIT ?", n).map(toRun);
  }

  recheckDisagreements(runId: number): Disagreement[] {
    return this.#all(
      `SELECT m.id, m.sender, m.subject, r.answers, COALESCE(r.mark, k.mark) AS mark, t.answers AS original, r.agreement
       FROM recheck_results r JOIN messages m ON m.id = r.message_id
       JOIN triage t ON t.message_id = m.id JOIN ${LATEST_MARK}
       WHERE r.run_id = ? AND r.agreement IS NOT NULL ORDER BY m.received`, runId,
    ).map((r) => ({
      messageId: r.id, sender: r.sender, subject: r.subject, new: load(r.answers), mark: load(r.mark),
      original: load(r.original), agreement: load(r.agreement) as Agreement,
    })).filter(({ agreement: a }) => !(a.worth && a.category && a.action));
  }

  /** The only way onto the dashboard. Returns false for a repeat, which changes nothing. */
  saveEvent(e: BoardEvent): boolean {
    checkEvent(e);
    return this.#run(
      `INSERT INTO events (source, source_id, title, sender, occurred, link, category, action, urgency, sure)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source, source_id) DO NOTHING`,
      e.source, e.sourceId, e.title, e.from, iso(e.occurredAt), e.link, e.category, e.action, e.urgency, Number(e.sure),
    ).changes === 1;
  }

  openEvents(): Card[] {
    return this.#all("SELECT * FROM events WHERE state = 'open' ORDER BY occurred DESC, id DESC").map(toCard);
  }

  getEvent(id: number): Card | null {
    const r = this.#get("SELECT * FROM events WHERE id = ?", id);
    return r ? toCard(r) : null;
  }

  /** Returns false if someone cleared it first. */
  clearEvent(id: number, state: "done" | "dismissed", by: string | null, when: Date): boolean {
    return this.#run("UPDATE events SET state = ?, cleared_by = ?, cleared_at = ? WHERE id = ? AND state = 'open'",
      state, by, iso(when), id).changes === 1;
  }

  /** `clearedAt` names the clearing to reverse: a later one by someone else stays. */
  undoClear(id: number, clearedAt: string): boolean {
    return this.#run("UPDATE events SET state = 'open', cleared_by = NULL, cleared_at = NULL WHERE id = ? AND cleared_at = ?",
      id, clearedAt).changes === 1;
  }
}
