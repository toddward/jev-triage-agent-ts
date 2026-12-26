/** Settings, sample data and stand-ins for Gmail and JEV, shared by the tests. */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type TestContext } from "node:test";
import type { Settings } from "../src/config.ts";
import type { BoardEvent } from "../src/events.ts";
import { GmailError, type Gmail } from "../src/gmail.ts";
import type { Email, JevResult, Mark, MessageRef, SearchPage, TriageAnswers } from "../src/models.ts";
import { loadQuestions } from "../src/questions.ts";

export const QUESTIONS = join(import.meta.dirname, "../tuning/questions.toml");
export const NOW = new Date("2026-12-20T12:00:00Z");
export const HOUR = 3_600_000;
export const qs = loadQuestions(QUESTIONS);

export const RIGHT: Mark = { kind: "right", worth: null, category: null, action: null, note: "" };
export const WRONG: Mark = { kind: "wrong", worth: true, category: "request", action: "draft_reply", note: "" };

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "triage-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

export function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    accounts: ["personal"], people: [], checkIntervalSeconds: 300, publicBaseUrl: "http://localhost:8000", dataDir: "/nonexistent",
    questionsPath: QUESTIONS, skipBelow: 0.3, proceedAt: 0.7, yesAt: 0.5, maxAttempts: 3, bodyCharLimit: 50_000,
    jevModel: "jev-1.16.0", jevBaseUrl: "https://jev.invalid", gmailMcpUrl: "https://gmail.invalid/mcp", ...overrides,
  };
}

export function fixture(name: string): any {
  return JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));
}

export function answers(overrides: Partial<TriageAnswers> = {}): TriageAnswers {
  return {
    worth_acting_on: 0.8, category: "request", category_probability: 0.9, category_fits: 0.7, action: "draft_reply",
    action_probability: 0.85, urgency: 1, urgency_label: "this week", ...overrides,
  };
}

export function jevResult(a = answers()): JevResult {
  return { answers: a, model: "jev-1.16.0", raw: { model: "jev-1.16.0", answers: { x: 1 } } };
}

export function ref(id: string, overrides: Partial<MessageRef> = {}): MessageRef {
  return {
    id, threadId: "t1", sender: `${id}@example.com`, date: new Date(NOW.getTime() - HOUR), labelIds: ["INBOX"],
    subject: `Subject ${id}`, snippet: "snip", viewUrl: "", ...overrides,
  };
}

export function event(sourceId: string, overrides: Partial<BoardEvent> = {}): BoardEvent {
  return {
    source: "personal (Gmail)", sourceId, title: `Title ${sourceId}`, from: "a@example.com", occurredAt: NOW,
    link: `https://mail.google.com/${sourceId}`, category: "request", action: "draft_reply", urgency: "today", sure: true,
    ...overrides,
  };
}

export function email(id: string): Email {
  return {
    id, threadId: "t1", sender: `${id}@example.com`, to: ["me@example.com"], date: NOW, subject: `Subject ${id}`,
    body: `body of ${id}`, attachmentNames: [],
  };
}

/** One search page holding one thread with these messages. */
export function page(refs: MessageRef[], nextPageToken: string | null = null): SearchPage {
  return { threads: [{ id: "t1", messageCount: refs.length, messages: refs }], nextPageToken };
}

export class FakeGmail implements Gmail {
  opened = 0;
  calls: unknown[][] = [];
  pages: SearchPage[];
  threads: Record<string, MessageRef[]>;
  failIds: string[];
  openError: Error | undefined;

  constructor(pages: SearchPage[] = [], { threads = {}, failIds = [], openError }: {
    threads?: Record<string, MessageRef[]>; failIds?: string[]; openError?: Error;
  } = {}) {
    this.pages = pages;
    this.threads = threads;
    this.failIds = failIds;
    this.openError = openError;
  }

  async open(): Promise<this> {
    this.opened += 1;
    if (this.openError) throw this.openError;
    return this;
  }

  async searchThreads(query: string, pageToken: string | null): Promise<SearchPage> {
    this.calls.push(["searchThreads", query, pageToken]);
    // each page is found by the token that leads to it: null for the first
    const found = this.pages[pageToken === null ? 0 : this.pages.findIndex((p) => p.nextPageToken === pageToken) + 1]!;
    return structuredClone(found);
  }

  async getMessage(id: string): Promise<Email> {
    this.calls.push(["getMessage", id]);
    if (this.failIds.includes(id)) throw new GmailError(`cannot fetch ${id}`);
    return email(id);
  }

  async getThreadMessages(id: string): Promise<MessageRef[]> {
    this.calls.push(["getThreadMessages", id]);
    return this.threads[id]!;
  }

  async [Symbol.asyncDispose](): Promise<void> {}
}

export const opener = (gmails: Record<string, FakeGmail>) => (account: string) => gmails[account]!.open();

export class FakeJev {
  texts: string[] = [];
  answers: TriageAnswers;
  raises: Error | null;

  constructor(a = answers(), raises: Error | null = null) {
    this.answers = a;
    this.raises = raises;
  }

  async classify(text: string): Promise<JevResult> {
    this.texts.push(text);
    if (this.raises) throw this.raises;
    return jevResult(this.answers);
  }
}

/** Captures log lines, without their timestamps, for one test. */
export function captureLog(t: TestContext): { lines: string[]; errors: unknown[] } {
  const lines: string[] = [];
  const errors: unknown[] = [];
  const add = (line: string, error?: unknown) => {
    lines.push(line.replace(/^\S+ /, ""));
    if (error !== undefined) errors.push(error);
  };
  const mocks = [mock.method(console, "log", add), mock.method(console, "error", add)];
  t.after(() => mocks.forEach((m) => m.mock.restore()));
  return { lines, errors };
}
