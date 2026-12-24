/** Shared types and fixed option lists. */

export const CATEGORIES = ["event", "request", "correspondence", "transaction", "notification", "bulk"];
export const ACTIONS = ["add_to_calendar", "draft_reply", "create_task", "file"];
export const URGENCY_LEVELS = ["can wait", "this week", "today", "right now"];
export const NONE_FITS = "none fits";

const TABS: Record<string, string> = {
  CATEGORY_SOCIAL: "Social",
  CATEGORY_PROMOTIONS: "Promotions",
  CATEGORY_UPDATES: "Updates",
  CATEGORY_FORUMS: "Forums",
};

export type MessageRef = {
  id: string;
  threadId: string;
  sender: string;
  date: Date;
  labelIds: string[];
  subject: string;
  snippet: string;
  viewUrl: string;
};

export type ThreadRef = { id: string; messageCount: number; messages: MessageRef[] };

export type SearchPage = { threads: ThreadRef[]; nextPageToken: string | null };

export type Email = {
  id: string;
  threadId: string;
  sender: string;
  to: string[];
  date: Date;
  subject: string;
  body: string;
  attachmentNames: string[];
};

/** Stored as JSON in the database, so the names must match the rows the Python version wrote. */
export type TriageAnswers = {
  worth_acting_on: number;
  category: string;
  category_probability: number;
  category_fits: number;
  action: string;
  action_probability: number;
  urgency: number;
  urgency_label: string;
};

export type JevResult = { answers: TriageAnswers; model: string; raw: unknown };

export type Truth = { worth: boolean; category: string; action: string };

export type Mark =
  | { kind: "right"; worth: null; category: null; action: null; note: string }
  | ({ kind: "wrong"; note: string } & Truth);

export type Agreement = { worth: boolean; category: boolean; action: boolean };

export type Scores = { compared: number; worth: number; category: number; action: number };

export function gmailTab(labelIds: string[]): string {
  return labelIds.map((label) => TABS[label]).find(Boolean) ?? "Primary";
}

/** UTC in the form the Python version stored and sent to JEV: 2026-12-20T15:00:00+00:00 */
export function iso(date: Date): string {
  return date.toISOString().replace(/(\.000)?Z$/, "+00:00");
}
