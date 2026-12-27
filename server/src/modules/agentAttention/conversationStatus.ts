import { CONVERSATION_UNREAD_STATES, runActivity, strongestActivity, type AgentAttentionReadState, type AgentAttentionReason, type AgentWorkIdentity, type AgentWorkItem, type ConversationActivity, type ConversationStatus } from "@rainver/protocol";
import { integrationSessionKey, type ConversationIntegrationSummary } from "../projectFolders/workspaceIntegrationSummary.js";
import { attentionResourceWait, attentionWorkspaceWait, runTurnState } from "../runs/index.js";
import type { RunFact, ActiveSession } from "./repository.js";
import { reasonNeedsUser } from "./semantics.js";

/**
 * The one server derivation of a conversation's status. The rules and their
 * order are `packages/protocol/src/conversationActivity.ts`; this only reads
 * the owning facts into them. It decides no scheduling, access, grouping,
 * reading or notice.
 */

/** The Session whose transcript a Run's work belongs to; the one `session_readable` answers for. */
const conversationOf = (run: RunFact) => run.group?.session_id ?? run.session_id ?? null;

/** One current Run's own contribution; what a retry replaced is left out before (`currentRunRules`). */
export function runFactActivity(run: RunFact): ConversationActivity | null {
  const wait = attentionResourceWait({
    status: run.status,
    workspace: run.status === "running" && attentionWorkspaceWait(run.id),
    quota: run.wait_quota,
    turn: run.wait_turn,
    scope: run.wait_scope,
  });
  const unfinished = runActivity(run.status, wait !== null && wait !== "queued");
  if (unfinished) return unfinished;
  // Ended, but the conversation has not heard from it yet: its reply is being
  // delivered, or its delegated result has still to resume the parent.
  if (runTurnState(run.status, run.chat_completed, run.is_chat_turn) === "working") return "executing";
  return run.pending_delegations ? "waiting" : null;
}

/**
 * Activity of every readable conversation that has any, by `space:session`.
 * `rules` are the list's own (`currentRunRules`), so replaced retries and
 * routine background turns hold no conversation active.
 */
export function conversationActivities(input: {
  runs: readonly RunFact[];
  rules: { current: (run: RunFact) => boolean; identity: (run: RunFact) => AgentWorkIdentity | null };
  unreadable?: readonly ActiveSession[];
  integrations?: ReadonlyMap<string, ConversationIntegrationSummary>;
}): ReadonlyMap<string, ConversationActivity> {
  const found = new Map<string, ConversationActivity>();
  const add = (key: string, activity: ConversationActivity | null) => {
    const strongest = strongestActivity([found.get(key), activity]);
    if (strongest) found.set(key, strongest);
  };
  for (const run of input.runs) {
    if (run.execution_kind !== "agent" || !input.rules.current(run)) continue;
    const session = conversationOf(run);
    if (session) { if (run.session_readable) add(integrationSessionKey(run.space_id, session), runFactActivity(run)); continue; }
    // A step without a conversation of its own is part of the readable one its lineage works for.
    const work = input.rules.identity(run);
    if (work?.kind === "session") add(integrationSessionKey(run.space_id, work.source_id), runFactActivity(run));
  }
  // Runs the viewer cannot read keep the conversation active and say nothing else: the weakest
  // activity, so it never replaces a readable phase, and one value, so their own changes are not visible.
  for (const session of input.unreadable ?? []) add(integrationSessionKey(session.space_id, session.session_id), "active");
  for (const [key, integration] of input.integrations ?? []) if (integration.active) add(key, "merging");
  return found;
}

/**
 * Every readable conversation that has something to show, sorted. `owner`
 * names the member Run a reason belongs to, so a decision inside a Task's Run
 * marks the conversation that Run speaks in.
 */
export function conversationStatuses(input: {
  userId: string;
  works: readonly AgentWorkItem[];
  runs: readonly RunFact[];
  activities: ReadonlyMap<string, ConversationActivity>;
  integrations: ReadonlyMap<string, ConversationIntegrationSummary>;
  owner: (item: AgentWorkItem, reason: AgentAttentionReason) => string | null;
}): ConversationStatus[] {
  const runs = new Map(input.runs.map(run => [run.id, run]));
  const found = new Map<string, ConversationStatus>();
  const mark = (spaceId: string, sessionId: string, change: Partial<ConversationStatus>) => {
    const key = integrationSessionKey(spaceId, sessionId);
    found.set(key, { ...(found.get(key) ?? { space_id: spaceId, session_id: sessionId, activity: null, needs_you: false, unread: false }), ...change });
  };
  /** Unread versions by conversation. */
  const unread = new Map<string, AgentAttentionReadState[]>();
  const split = (key: string) => [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)] as const;
  for (const [key, activity] of input.activities) mark(...split(key), { activity });
  for (const [key, integration] of input.integrations) mark(...split(key), { workspace_integration_status: integration.status });
  for (const item of input.works) {
    for (const session of item.unread_session_ids ?? []) {
      mark(item.space_id, session, { unread: true });
      const key = integrationSessionKey(item.space_id, session);
      unread.set(key, [...unread.get(key) ?? [], ...item.read_states.filter(state => state.unread && state.conversation_session_id === session)]);
    }
    if (item.group !== "needs_you") continue;
    for (const reason of item.reasons) {
      if (!reasonNeedsUser(reason, input.userId)) continue;
      const run = runs.get(input.owner(item, reason) ?? "");
      const session = reason.kind === "awaiting_answer" ? reason.session_id
        : (run?.session_readable ? conversationOf(run) : null) ?? (item.identity.kind === "session" ? item.identity.source_id : null);
      if (session) mark(item.space_id, session, { needs_you: true });
    }
  }
  return [...found].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, status]) => {
    const states = unread.get(key);
    return status.unread ? { ...status, unread_states: states && states.length <= CONVERSATION_UNREAD_STATES ? states : [] } : status;
  });
}
