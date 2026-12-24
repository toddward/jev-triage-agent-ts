/** Re-check: classify marked rows again with the current questions and count agreement with the marks. */

import type { MarkedRow } from "./db.ts";
import { GmailError } from "./gmail.ts";
import { NeedsSignIn } from "./google_auth.ts";
import { buildInput, JevConfigError, JevError } from "./jev.ts";
import { NONE_FITS, type Agreement, type Mark, type TriageAnswers, type Truth } from "./models.ts";
import type { Deps } from "./poller.ts";
import type { QuestionSet } from "./questions.ts";

export function view(a: TriageAnswers, yesAt: number): Truth {
  return {
    worth: a.worth_acting_on >= yesAt, category: a.category_fits >= yesAt ? a.category : NONE_FITS, action: a.action,
  };
}

export function truthFor(mark: Mark, original: TriageAnswers, yesAt: number): Truth {
  if (mark.kind === "right") return view(original, yesAt);
  return { worth: mark.worth, category: mark.category, action: mark.action };
}

export function agreement(answers: TriageAnswers, truth: Truth, yesAt: number): Agreement {
  const v = view(answers, yesAt);
  return { worth: v.worth === truth.worth, category: v.category === truth.category, action: v.action === truth.action };
}

export class Rechecker {
  running = false;
  #deps: Deps;
  #signal: AbortSignal;
  #cancelled: Promise<never>;

  /** `signal` cancels a run in progress: its scores so far are saved. */
  constructor(deps: Deps, signal: AbortSignal) {
    this.#deps = deps;
    this.#signal = signal;
    this.#cancelled = new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    this.#cancelled.catch(() => {}); // no run in progress: nothing to do
  }

  async run(): Promise<number> {
    this.running = true;
    try {
      return await this.#deps.lock(() => this.#run());
    } finally {
      this.running = false;
    }
  }

  async #run(): Promise<number> {
    const { settings, db, loadQs, now } = this.#deps;
    const qs = loadQs();
    const rows = db.markedRows();
    const runId = db.startRecheck(qs.version, settings.jevModel, now());
    const found: Agreement[] = [];
    let error: string | null = null;
    try {
      await Promise.race([this.#checkRows(rows, qs, runId, found), this.#cancelled]);
    } catch (e) {
      if (!(e instanceof JevConfigError)) {
        error = this.#signal.aborted ? "cancelled" : String(e);
        throw e;
      }
      error = e.message;
    } finally {
      const count = (field: keyof Agreement) => found.filter((a) => a[field]).length;
      const scores = {
        compared: found.length, worth: count("worth"), category: count("category"), action: count("action"),
      };
      // every row is either compared or skipped
      db.finishRecheck(runId, scores, rows.length - found.length, error, now());
    }
    return runId;
  }

  async #checkRows(rows: MarkedRow[], qs: QuestionSet, runId: number, found: Agreement[]): Promise<void> {
    for (const [account, accountRows] of Map.groupBy(rows, (r) => r.account)) {
      await this.#checkAccount(account, accountRows, qs, runId, found);
    }
  }

  /** Re-checks one account's rows, appending each agreement to `found`. */
  async #checkAccount(
    account: string, rows: MarkedRow[], qs: QuestionSet, runId: number, found: Agreement[],
  ): Promise<void> {
    const { settings, db, jev, openGmail } = this.#deps;
    let opened;
    try {
      opened = await openGmail(account);
    } catch (e) {
      const signin = e instanceof NeedsSignIn;
      if (!signin && !(e instanceof GmailError)) throw e;
      const error = signin ? "needs sign-in" : `Gmail: ${e.message}`;
      db.setAccountError(account, error, signin);
      for (const row of rows) db.saveRecheckError(runId, row.messageId, error);
      return;
    }
    await using g = opened;
    for (const row of rows) {
      try {
        const { text } = buildInput(await g.getMessage(row.messageId), settings.bodyCharLimit);
        const result = await jev.classify(text, qs);
        this.#signal.throwIfAborted(); // the run is already saved as cancelled
        const a = agreement(result.answers, truthFor(row.mark, row.original, settings.yesAt), settings.yesAt);
        db.saveRecheckResult(runId, row.messageId, result, a, row.mark);
        found.push(a);
      } catch (e) {
        if (e instanceof JevConfigError || this.#signal.aborted) throw e; // stops the whole run
        if (!(e instanceof GmailError || e instanceof JevError || e instanceof NeedsSignIn)) throw e;
        db.saveRecheckError(runId, row.messageId, String(e));
      }
    }
  }
}
