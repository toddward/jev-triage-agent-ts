/** The standard dashboard event. A source supplies a SourceItem; Jev's answers supply the rest. */

import type { Settings } from "./config.ts";
import { verdict } from "./gate.ts";
import { ACTIONS, URGENCY_LEVELS, type TriageAnswers } from "./models.ts";

export type SourceItem = {
  /** As shown on the card, such as "personal (Gmail)". */
  source: string;
  /** The source's own ID for it: a second item with the same one is a repeat. */
  sourceId: string;
  title: string;
  from: string;
  occurredAt: Date;
  link: string | null;
};

export type BoardEvent = SourceItem & { category: string; action: string; urgency: string; sure: boolean };

export type Card = BoardEvent & {
  id: number;
  state: "open" | "done" | "dismissed";
  clearedBy: string | null;
  clearedAt: Date | null;
};

export class EventError extends Error {
  override name = "EventError";
}

/** null if Jev wouldn't promote it. */
export function toEvent(
  item: SourceItem, a: TriageAnswers, { skipBelow, proceedAt }: Pick<Settings, "skipBelow" | "proceedAt">,
): BoardEvent | null {
  const v = verdict(a, skipBelow, proceedAt);
  if (v === "skip") return null;
  return { ...item, category: a.category, action: a.action, urgency: a.urgency_label, sure: v === "proceed" };
}

export function checkEvent(e: BoardEvent): void {
  for (const field of ["source", "sourceId", "category"] as const) if (!e[field]) throw new EventError(`${field} is empty`);
  if (Number.isNaN(e.occurredAt.getTime())) throw new EventError("occurredAt isn't a date");
  // it lands in an href: no javascript: links
  if (e.link !== null && !e.link.startsWith("https://")) throw new EventError("link must start with https://");
  if (!ACTIONS.includes(e.action)) throw new EventError(`unknown action ${e.action}`);
  if (!URGENCY_LEVELS.includes(e.urgency)) throw new EventError(`unknown urgency ${e.urgency}`);
}
