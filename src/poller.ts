/** The checker: one check per account, and the loop that repeats it. */

import { setTimeout as sleep } from "node:timers/promises";
import type { Settings } from "./config.ts";
import type { Db } from "./db.ts";
import { toEvent } from "./events.ts";
import { GmailError, type Gmail, type OpenGmail } from "./gmail.ts";
import { NeedsSignIn } from "./google_auth.ts";
import { buildInput, JevConfigError, type JevClient } from "./jev.ts";
import { log } from "./log.ts";
import type { MessageRef, ThreadRef } from "./models.ts";
import { DAY_MS, needsFullThread, pickNew, searchWindowDays } from "./picking.ts";
import { QuestionsError, type QuestionSet } from "./questions.ts";

/** Runs one task at a time, in the order they were given. */
export type Lock = <T>(work: () => Promise<T>) => Promise<T>;

export function createLock(): Lock {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const result = last.then(work);
    last = result.catch(() => {});
    return result;
  };
}

/** What a check and a re-check need. */
export type Deps = {
  settings: Settings;
  db: Db;
  jev: Pick<JevClient, "classify">;
  openGmail: OpenGmail;
  loadQs: () => QuestionSet;
  now: () => Date;
  lock: Lock;
};

export class Checker {
  #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  checkAll(): Promise<void> {
    const { settings, db, loadQs, lock } = this.#deps;
    return lock(async () => {
      let qs: QuestionSet;
      try {
        qs = loadQs();
      } catch (e) {
        if (!(e instanceof QuestionsError)) throw e;
        for (const account of settings.accounts) this.#stopped(account, `questions.toml: ${e.message}`);
        return;
      }
      for (const account of settings.accounts) await this.#checkAccount(account, qs);
    });
  }

  #stopped(account: string, error: string, needsSignin = false): void {
    this.#deps.db.setAccountError(account, error, needsSignin);
    log(`check ${account} stopped: ${error}`);
  }

  async #checkAccount(account: string, qs: QuestionSet): Promise<void> {
    const { settings, db, openGmail } = this.#deps;
    const state = db.accountState(account);
    // Connect fixes it; until then don't hammer Google with a revoked token
    if (state.needsSignin) return this.#stopped(account, "needs sign-in", true);
    const now = this.#deps.now();
    const { days, gap } = searchWindowDays(state.lastSuccess, now);
    const start = new Date(now.getTime() - days * DAY_MS);
    try {
      await using g = await openGmail(account);
      const threads = await this.#search(g, days);
      db.fillViewUrls(threads.flatMap((t) => t.messages));
      const fresh = pickNew(threads, db.knownIds(account), start);
      const retry = db.retryable(account, settings.maxAttempts);
      let failed = 0;
      for (const ref of fresh) failed += Number(!(await this.#classify(g, account, ref.id, qs, ref)));
      for (const id of retry) failed += Number(!(await this.#classify(g, account, id, qs)));

      const day = start.toISOString().slice(0, 10);
      db.setAccountOk(account, now, gap ? `Stopped for more than 7 days: mail before ${day} was not checked` : null);
      log(`checked ${account}: ${fresh.length} new, ${retry.length} retried, ${failed} failed`);
    } catch (e) {
      if (e instanceof NeedsSignIn) this.#stopped(account, "needs sign-in", true);
      else if (e instanceof JevConfigError) this.#stopped(account, e.message);
      else if (e instanceof GmailError) this.#stopped(account, `Gmail: ${e.message}`);
      else {
        log(`check ${account} failed`, e);
        this.#stopped(account, String(e));
      }
    }
  }

  async #search(g: Gmail, days: number): Promise<ThreadRef[]> {
    const threads: ThreadRef[] = [];
    let token: string | null = null;
    do {
      const page = await g.searchThreads(`in:inbox newer_than:${days}d`, token);
      threads.push(...page.threads);
      token = page.nextPageToken;
    } while (token !== null);
    for (const t of threads) if (needsFullThread(t)) t.messages = await g.getThreadMessages(t.id);
    return threads;
  }

  /** Fetches and classifies one message, then stores the outcome. A new message is saved only with it.
   * Returns false if it recorded a failure. */
  async #classify(g: Gmail, account: string, id: string, qs: QuestionSet, newRef?: MessageRef): Promise<boolean> {
    const { settings, db, jev } = this.#deps;
    let email, input, result;
    try {
      email = await g.getMessage(id);
      input = buildInput(email, settings.bodyCharLimit);
      result = await jev.classify(input.text, qs);
    } catch (e) {
      // stops the account; a new message stays unsaved and is picked again next time
      if (e instanceof JevConfigError || e instanceof NeedsSignIn) throw e;
      if (newRef) db.saveMessage(account, newRef);
      db.recordFailure(id, String(e));
      return false;
    }
    if (newRef) db.saveMessage(account, newRef);
    const event = toEvent(db.messageItem(id, `${account} (Gmail)`), result.answers, settings);
    db.recordTriage(id, result, qs.version, email.body.length, input.wasCut, event);
    return true;
  }

  async runForever(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.checkAll().catch((e) => log("check round failed", e));
      const ms = Math.min(this.#deps.settings.checkIntervalSeconds * 1000, 2 ** 31 - 1); // a longer timer fires at once
      await sleep(ms, undefined, { signal }).catch(() => {}); // aborted
    }
  }
}
