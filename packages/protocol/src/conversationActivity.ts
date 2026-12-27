import { z } from "zod";
import type { RunStatus } from "./runOrchestration.js";

/**
 * What unfinished Agent work in one conversation (or whole work) is doing,
 * strongest first: when several are true at once, the first one listed is the
 * conversation's activity. This is the only definition; every reader and every
 * list uses it (`.agent/modules/agent-attention.md`, "Conversation status").
 *
 * - `executing`: an Agent is running, or its finished turn's reply is still being delivered.
 * - `cancelling`: a stop was accepted and the Run has not ended yet.
 * - `merging`: no Agent is running; its changes are being merged into the target.
 * - `waiting`: held by a dependency, a resource (workspace, quota, turn) or a delegation handoff.
 * - `queued`: admitted, not started.
 * - `awaiting_person`: held for someone's decision. Unfinished, so still activity;
 *   what the viewer owes is said separately by `needs_you`.
 * - `active`: only Agents the viewer may not read are unfinished. Nothing more is
 *   said: not a phase, a person, a reason or that any of these changed.
 *
 * No activity (`null`) means every Agent has ended, handed off and replied.
 */
export const CONVERSATION_ACTIVITY_VALUES = [
  "executing",
  "cancelling",
  "merging",
  "waiting",
  "queued",
  "awaiting_person",
  "active",
] as const;
export const ConversationActivitySchema = z.enum(CONVERSATION_ACTIVITY_VALUES);
export type ConversationActivity = z.infer<typeof ConversationActivitySchema>;

/** One Run's own contribution. `held`: a running or queued Run its Host, quota or predecessor keeps from proceeding. */
export function runActivity(status: RunStatus, held = false): ConversationActivity | null {
  switch (status) {
    case "running": return held ? "waiting" : "executing";
    case "cancelling": return "cancelling";
    case "waiting_for_dependency": return "waiting";
    case "queued": return held ? "waiting" : "queued";
    case "waiting_for_review": return "awaiting_person";
    case "succeeded":
    case "failed":
    case "degraded":
    case "cancelled":
    case "orphaned": return null;
  }
}

export function strongestActivity(values: Iterable<ConversationActivity | null | undefined>): ConversationActivity | null {
  let best = CONVERSATION_ACTIVITY_VALUES.length as number;
  for (const value of values) {
    if (value) best = Math.min(best, CONVERSATION_ACTIVITY_VALUES.indexOf(value));
  }
  return CONVERSATION_ACTIVITY_VALUES[best] ?? null;
}

/**
 * The only rule for whether unread is shown, counted or alerted by a dot: once
 * all of it has ended and it is still unread. `unread` itself stays the real
 * reading state. Every row, count and navigation dot asks this, directly for a
 * conversation or through `workUnreadPrompt` for a whole work.
 */
export function promptsUnread(status: { activity: ConversationActivity | null; unread: boolean }): boolean {
  return status.unread && status.activity === null;
}

/** Opt-in for stream frames: clients released before `activity` validate frames strictly. */
export const ATTENTION_ACTIVITY_HEADER = "x-rainver-work-activity";
