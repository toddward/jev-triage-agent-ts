import type { TriageAnswers } from "./models.ts";

export type Verdict = "skip" | "review" | "proceed";

export function verdict(a: TriageAnswers, skipBelow: number, proceedAt: number): Verdict {
  if (a.worth_acting_on < skipBelow) return "skip";
  return Math.min(a.worth_acting_on, confidence(a)) >= proceedAt ? "proceed" : "review";
}

export function confidence(a: TriageAnswers): number {
  return Math.min(a.category_fits, a.category_probability, a.action_probability);
}
