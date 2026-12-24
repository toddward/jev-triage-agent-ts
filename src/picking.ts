/** Which messages a check searches for and classifies. */

import type { MessageRef, ThreadRef } from "./models.ts";

export const DAY_MS = 86_400_000;

/** Days to search back (1 to 7), and whether more than 7 were missed. */
export function searchWindowDays(lastSuccess: Date | null, now: Date): { days: number; gap: boolean } {
  if (lastSuccess === null) return { days: 1, gap: false };
  const d = Math.floor((now.getTime() - lastSuccess.getTime()) / DAY_MS) + 1;
  return { days: Math.min(Math.max(d, 1), 7), gap: d > 7 };
}

export function pickNew(threads: ThreadRef[], known: Set<string>, start: Date): MessageRef[] {
  const picked = new Map<string, MessageRef>(); // first appearance wins
  for (const m of threads.flatMap((t) => t.messages)) {
    if (!m.labelIds.includes("SENT") && !known.has(m.id) && m.date >= start && !picked.has(m.id)) picked.set(m.id, m);
  }
  return [...picked.values()];
}

export function needsFullThread(t: ThreadRef): boolean {
  return t.messageCount > t.messages.length;
}
