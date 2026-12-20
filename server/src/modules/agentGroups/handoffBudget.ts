import { hasScopedPrompt } from "../agents/scopedNoteContext.js";

// Orca's bounded history window and worker handoff sizes. Budget optional
// excerpts, never new instructions, access checks, ids or failure status.
export const HISTORY_CHARS = 36_000;
export const LARGE_CONTEXT_TOKENS = 200_000;
export const WORKER_EXCERPT_CHARS = 2_000;
export const RECENT_RESULTS = 4;

export function resultBudget(count: number) {
  // Reserve the larger share for evidence. The task is in the original call.
  const each = Math.floor(HISTORY_CHARS / Math.max(1, count));
  const payload = Math.max(0, each - 256);
  const report = Math.min(WORKER_EXCERPT_CHARS, Math.floor(payload * 2 / 3));
  const task = Math.min(WORKER_EXCERPT_CHARS + 100, payload - report);
  return { task, report, change: Math.max(0, payload - task - report) };
}

export function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit < 48 || hasScopedPrompt(text)) return "[Read by run_id]";
  let end = limit - 24;
  if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(0, end) + "… [read by run_id]";
}
