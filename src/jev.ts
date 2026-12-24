import { AuthenticationError, PermissionDeniedError, TypeSafeClient, TypeSafeError } from "@typesafe-ai/sdk";
import type { Settings } from "./config.ts";
import { iso, URGENCY_LEVELS, type Email, type JevResult, type TriageAnswers } from "./models.ts";
import type { QuestionSet } from "./questions.ts";

/** One classification failed: the message uses up an attempt. */
export class JevError extends Error {
  override name = "JevError";
}

/** The TypeSafe key is missing, wrong or revoked: no message can be classified. */
export class JevConfigError extends JevError {
  override name = "JevConfigError";
}

export function buildInput(email: Email, limit: number): { text: string; wasCut: boolean } {
  const text = [
    `From: ${email.sender}`,
    `To: ${email.to.join(", ")}`,
    `Date: ${iso(email.date)}`,
    `Subject: ${email.subject}`,
    `Attachments: ${email.attachmentNames.join(", ") || "none"}`,
    "",
    email.body.slice(0, limit) || "(no text body)",
  ].join("\n");
  return { text: text.toWellFormed(), wasCut: email.body.length > limit }; // the cut can split an emoji
}

export function parseAnswers(raw: any): TriageAnswers {
  const number = (value: unknown): number => {
    if (typeof value !== "number") throw new TypeError(`expected a number, got ${typeof value}`);
    return value;
  };
  try {
    const { worth_acting_on, category, category_fits, action, urgency } = raw.answers;
    const score = number(urgency.score);
    // a tie goes to the even level, as Python's round() does
    const level = Math.abs(score % 1) === 0.5 ? 2 * Math.round(score / 2) : Math.round(score);
    const urgency_label = URGENCY_LEVELS[level];
    if (urgency_label === undefined) throw new RangeError(`urgency score ${score}`);
    return {
      worth_acting_on: number(worth_acting_on.noul),
      category: category.choice,
      category_probability: number(category.probabilities[category.choice]),
      category_fits: number(category_fits.noul),
      action: action.choice,
      action_probability: number(action.probabilities[action.choice]),
      urgency: score,
      urgency_label,
    };
  } catch (e) {
    throw new JevError(`unexpected JEV answers: ${e}`, { cause: e });
  }
}

export class JevClient {
  #settings: Settings;
  #sdk: TypeSafeClient | undefined;

  constructor(settings: Settings, sdk?: TypeSafeClient) {
    this.#settings = settings;
    this.#sdk = sdk;
  }

  async classify(text: string, qs: QuestionSet): Promise<JevResult> {
    const { jevBaseUrl: baseURL, jevModel: model } = this.#settings;
    try {
      // Created on first use, so a missing TYPESAFE_API_KEY shows on the page instead of stopping the app.
      this.#sdk ??= new TypeSafeClient({ baseURL });
    } catch (e) {
      throw new JevConfigError((e as Error).message, { cause: e });
    }
    try {
      const raw = await this.#sdk.systemOne({ state: text, questions: qs.questions, model });
      const answers = parseAnswers(raw);
      if (typeof raw.model !== "string") throw new JevError("unexpected JEV answers: no model"); // the SDK doesn't check
      return { answers, model: raw.model, raw };
    } catch (e) {
      if (e instanceof AuthenticationError || e instanceof PermissionDeniedError) {
        throw new JevConfigError(e.message, { cause: e });
      }
      if (e instanceof TypeSafeError) throw new JevError(e.message, { cause: e });
      throw e;
    }
  }
}
