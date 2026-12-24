import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Questions } from "@typesafe-ai/sdk";
import { parse } from "smol-toml";
import { ACTIONS, CATEGORIES, URGENCY_LEVELS } from "./models.ts";

const KINDS: Record<string, string> = {
  worth_acting_on: "noul", category: "choice", category_fits: "noul", action: "choice", urgency: "score",
};

export class QuestionsError extends Error {
  override name = "QuestionsError";
}

export type QuestionSet = { version: string; questions: Questions };

/** What is wrong with one question, or null. */
function problem(q: any, kind: string): string | null {
  if (q?.type !== kind) return `type must be "${kind}"`;
  const extra = Object.keys(q).filter((key) => !["type", "instructions", "criteria"].includes(key));
  if (extra.length) return `unexpected field: ${extra.join(", ")}`;
  if (typeof q.instructions !== "string") return "instructions must be text";
  if (q.criteria === undefined) return kind === "noul" ? null : "criteria are missing";
  if (typeof q.criteria !== "object" || q.criteria instanceof Date || Array.isArray(q.criteria) !== (kind === "score")) {
    return `criteria must be a ${kind === "score" ? "list" : "table"}`;
  }
  if (!Object.values(q.criteria).every((c) => typeof c === "string")) return "criteria must be text";
  if (kind === "noul" && !Object.keys(q.criteria).every((key) => key === "true" || key === "false")) {
    return "criteria can only be true and false";
  }
  return null;
}

export function loadQuestions(path: string): QuestionSet {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (e) {
    throw new QuestionsError(`cannot read questions file: ${e}`, { cause: e });
  }
  let data: Record<string, any>;
  try {
    data = parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch (e) {
    throw new QuestionsError(`TOML syntax error: ${e}`, { cause: e });
  }

  const missing = Object.keys(KINDS).filter((name) => !Object.hasOwn(data, name));
  if (missing.length) throw new QuestionsError(`missing question: ${missing.join(", ")}`);
  const extra = Object.keys(data).filter((name) => !Object.hasOwn(KINDS, name));
  if (extra.length) throw new QuestionsError(`unexpected question: ${extra.join(", ")}`);
  for (const [name, kind] of Object.entries(KINDS)) {
    const wrong = problem(data[name], kind);
    if (wrong) throw new QuestionsError(`bad question ${name}: ${wrong}`);
  }

  for (const [name, got, expected] of [
    ["category", Object.keys(data.category.criteria), CATEGORIES],
    ["action", Object.keys(data.action.criteria), ACTIONS],
    ["urgency", data.urgency.criteria, URGENCY_LEVELS],
  ]) {
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      throw new QuestionsError(`${name} options differ: got ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
    }
  }
  return { version: createHash("sha256").update(raw).digest("hex").slice(0, 6), questions: data };
}
