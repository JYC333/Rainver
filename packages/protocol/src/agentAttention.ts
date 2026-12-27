import { z } from "zod";
import { WorkspaceIntegrationStatusSchema } from "./executionWorkspaces.js";
import { ConversationActivitySchema, promptsUnread, runActivity, strongestActivity, type ConversationActivity } from "./conversationActivity.js";
import { ContentAccessLevelSchema, IdSchema, ISODateTimeSchema, RunTriggerOriginSchema } from "./common.js";
import { RunContractSourceKindSchema, RunStatusSchema } from "./runOrchestration.js";
import { RunResourceWaitCodeSchema, RunTurnSchema, TurnReadingSubjectSchema, TurnResultVersionSchema } from "./turnParts.js";
import { ResponsibleActorSchema, TASK_STATUSES, TaskMergeBlockedOutcomeSchema, TaskWorkViewResponseSchema } from "./projectWork.js";
import { AgentRunGroupMemberRoleSchema } from "./agentGroupRuns.js";
import { RunDTOSchema } from "./schemas.js";

/** Read identities, never execution authority. Room conversations use their Session id. */
export const AgentWorkIdentitySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("task"),
    source_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("session"),
    source_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("agent_group"),
    source_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("run"),
    source_id: IdSchema,
  }).strict(),
]);
export type AgentWorkIdentity = z.infer<typeof AgentWorkIdentitySchema>;
export const AgentAttentionScopeSchema = z.enum(["mine", "all_visible"]);
export const AgentAttentionGroupSchema = z.enum(["needs_you", "recently_finished", "working", "waiting", "idle"]);

/** Reasons reference owning resources; no prompt/output text classification. */
export const AgentAttentionReasonSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("awaiting_answer"),
    message_id: IdSchema,
    session_id: IdSchema,
    agent_id: IdSchema,
    responsible: ResponsibleActorSchema,
  }).strict(),
  z.object({
    kind: z.literal("authorization"),
    run_id: IdSchema,
    authorization_request_id: IdSchema.nullable(),
    responsible: ResponsibleActorSchema,
  }).strict(),
  z.object({
    kind: z.literal("run_decision"),
    run_id: IdSchema,
    responsible: ResponsibleActorSchema,
  }).strict(),
  z.object({
    kind: z.literal("task"),
    task_id: IdSchema,
    status: z.enum(TASK_STATUSES),
    responsible: ResponsibleActorSchema,
  }).strict(),
  z.object({
    kind: z.literal("task_merge"),
    task_id: IdSchema,
    merge_id: IdSchema,
    /** Owning Task merge outcome, never its outcome:hash event deduplication key. */
    code: TaskMergeBlockedOutcomeSchema,
    responsible: ResponsibleActorSchema,
  }).strict(),
  z.object({
    kind: z.literal("proposal"),
    proposal_id: IdSchema,
    responsible: ResponsibleActorSchema,
  }).strict(),
  // Resource codes use RunResourceWaitCodeSchema; Task merge codes use its owning outcome schema.
  z.object({
    kind: z.literal("resource"),
    run_id: IdSchema,
    code: RunResourceWaitCodeSchema,
    dependency_run_ids: z.array(IdSchema).max(100),
  }).strict(),
]);
export type AgentAttentionReason = z.infer<typeof AgentAttentionReasonSchema>;

export const AgentAttentionRevisionSchema = z.discriminatedUnion("kind", [
  // A reply and a Run's own result: what a Run's turn can show (`RunTurn.reading_subject`).
  ...TurnReadingSubjectSchema.options,
  z.object({
    kind: z.literal("authorization"),
    schema_version: z.literal(1),
    authorization_request_id: IdSchema,
    revision: z.string().min(1).max(256),
  }).strict(),
  z.object({
    kind: z.literal("run_decision"),
    schema_version: z.literal(1),
    run_id: IdSchema,
    revision: z.string().min(1).max(256),
  }).strict(),
  z.object({
    kind: z.literal("proposal"),
    schema_version: z.literal(1),
    proposal_id: IdSchema,
    revision: z.string().min(1).max(256),
  }).strict(),
  z.object({
    kind: z.literal("task"),
    schema_version: z.literal(1),
    task_id: IdSchema,
    revision: z.string().min(1).max(256),
  }).strict(),
  z.object({
    kind: z.literal("task_merge"),
    schema_version: z.literal(1),
    merge_id: IdSchema,
    revision: z.string().min(1).max(256),
  }).strict(),
]);
export const AgentAttentionReadStateSchema = z.object({
  /** Exactly the displayed source revision; never a parent-wide acknowledgement. */
  subject: AgentAttentionRevisionSchema,
  unread: z.boolean(),
  manual_unread: z.boolean(),
  read_at: ISODateTimeSchema.nullable(),
  state_version: z.number().int().nonnegative(),
  /** The conversation whose transcript shows this message or result: opening it reads this. */
  conversation_session_id: IdSchema.optional(),
}).strict();

/** Unread versions one conversation status names; beyond that it only says that there are some. */
export const CONVERSATION_UNREAD_STATES = 20;
/**
 * One conversation's status for one viewer: independent facts, not a display
 * decision. It names no Run or Agent, and an unfinished Run the viewer cannot
 * read only ever contributes `active`.
 */
export const ConversationStatusSchema = z.object({
  space_id: IdSchema,
  session_id: IdSchema,
  activity: ConversationActivitySchema.nullable(),
  /** An open decision or question in this conversation is the viewer's to answer. */
  needs_you: z.boolean(),
  /** The viewer's real reading state, reported even while the conversation is active. */
  unread: z.boolean(),
  /**
   * Every version `unread` stands for, whichever work it belongs to, so that a
   * confirmed reading ends that version's unread and no other's. Only while
   * `unread`: empty when they cannot all be named, absent for a client that does
   * not ask (`ATTENTION_CONVERSATIONS_HEADER`) or from a server released before it.
   */
  unread_states: z.array(AgentAttentionReadStateSchema).max(CONVERSATION_UNREAD_STATES).optional(),
  workspace_integration_status: WorkspaceIntegrationStatusSchema.optional(),
}).strict();
export type ConversationStatus = z.infer<typeof ConversationStatusSchema>;

/** Conversations one status read may name; a client splits a longer list into batches. */
export const CONVERSATION_STATUS_BATCH = 50;
export const ConversationStatusPageSchema = z.object({
  /** Database time of the snapshot, the same clock as a page's. Of two answers about one conversation the later wins, whichever arrived last. */
  as_of: ISODateTimeSchema,
  /** Only the named conversations that have something to show; an absent one is idle, read or not readable. */
  items: z.array(ConversationStatusSchema).max(CONVERSATION_STATUS_BATCH),
  /**
   * The state it was read in, by the same name as a stream frame's `version`: whoever was told of that state already learns
   * nothing new. Absent like `unread_states`.
   */
  version: z.string().max(256).optional(),
}).strict();
export type ConversationStatusPage = z.infer<typeof ConversationStatusPageSchema>;

export const AgentAttentionRunSchema = z.object({
  run_id: IdSchema,
  agent_id: IdSchema,
  /** Bounded display metadata from the authorized Run; no Agent configuration. */
  agent_name: z.string().max(500).nullable().optional(),
  runtime_key: z.string().max(64).nullable().optional(),
  started_at: ISODateTimeSchema.nullable().optional(),
  status: RunStatusSchema,
  /**
   * Database-owned counter bumped on every status change of this Run, so a
   * client can order two reads of it (a failed Run requeued under the same id,
   * a review hold resumed) by server state. HTTP reads carry it; stream frames
   * omit it, because older clients validate frames strictly.
   */
  status_version: z.number().int().nonnegative().optional(),
  /** Copied from the owning Turn reader; not derived from status here. */
  turn_state: RunTurnSchema.shape.state.nullable(),
  blocked_on: RunTurnSchema.shape.blocked_on,
  trigger_origin: RunTriggerOriginSchema,
  parent_run_id: IdSchema.nullable(),
  root_run_id: IdSchema.nullable(),
  cause_run_id: IdSchema.nullable(),
  run_group_id: IdSchema.nullable(),
  delegation_id: IdSchema.nullable(),
  session_id: IdSchema.nullable(),
  room_id: IdSchema.nullable(),
  /** Collaboration group member role; not the Task execution link's role. */
  task_role: AgentRunGroupMemberRoleSchema.nullable(),
  /** task_runs.role remains an owning-domain string (primary/planning/review/merge). */
  task_run_role: TaskWorkViewResponseSchema.shape.runs.element.shape.role.nullable(),
  /** Executable Run versus orchestration coordinator. */
  run_role: RunDTOSchema.shape.run_role,
  plan_id: IdSchema.nullable(),
  plan_node_id: IdSchema.nullable(),
  workflow_execution_id: IdSchema.nullable(),
  /** Immutable contract provenance, which can have no source object id. */
  contract_source: z.object({
    kind: RunContractSourceKindSchema,
    id: IdSchema.nullable(),
  }).strict().nullable(),
  automation_id: IdSchema.nullable(),
  autonomy_tick_id: IdSchema.nullable(),
  autonomy_candidate_id: IdSchema.nullable(),
  owner_user_id: IdSchema.nullable(),
  instructed_by_user_id: IdSchema.nullable(),
  ended_at: ISODateTimeSchema.nullable(),
  retry_of_run_id: IdSchema.nullable(),
  retry_superseded: z.boolean(),
}).strict();
export type AgentAttentionRun = z.infer<typeof AgentAttentionRunSchema>;

/** Known commands map to existing clients; descriptors never grant permission. */
export const AgentAttentionOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("open_session"),
    space_id: IdSchema,
    session_id: IdSchema,
    room_id: IdSchema.nullable(),
    agent_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("open_task"),
    space_id: IdSchema,
    task_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("stop_run"),
    space_id: IdSchema,
    run_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("resume_run"),
    space_id: IdSchema,
    run_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("authorization"),
    space_id: IdSchema,
    authorization_request_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("run_decision"),
    space_id: IdSchema,
    run_id: IdSchema,
  }).strict(),
  z.object({
    kind: z.literal("proposal"),
    space_id: IdSchema,
    proposal_id: IdSchema,
  }).strict(),
]);
export const AgentWorkItemSchema = z.object({
  workspace_integration_status: WorkspaceIntegrationStatusSchema.optional(),
  identity: AgentWorkIdentitySchema,
  /** Opaque locator issued by the server, never permission to execute. */
  work_key: z.string().min(1).max(512),
  space_id: IdSchema,
  project_id: IdSchema.nullable(),
  project_name: z.string().max(256).nullable().optional(),
  title: z.string().max(500),
  /** Provenance only; never merges Task execution into its originating conversation. */
  source_run_id: IdSchema.nullable(),
  access_level: ContentAccessLevelSchema,
  group: AgentAttentionGroupSchema,
  /**
   * Whether this work is still active and how (`conversationActivity.ts`); a
   * conversation's own work carries its conversation's activity. Independent of
   * `group`, which orders work by what the viewer owes. Stream frames omit it
   * for clients that do not ask for it.
   */
  activity: ConversationActivitySchema.nullable().optional(),
  /** Personal association after access checks; all_visible grants no extra actions. */
  mine: z.boolean(),
  responsible: ResponsibleActorSchema,
  task_status: z.enum(TASK_STATUSES).nullable(),
  /** Task acceptance remains separate from Run/Turn completion. */
  task_completed_at: ISODateTimeSchema.nullable(),
  runs: z.array(AgentAttentionRunSchema).max(100),
  reasons: z.array(AgentAttentionReasonSchema).max(100),
  read_states: z.array(AgentAttentionReadStateSchema).max(100),
  unread: z.boolean(),
  /** Authorized conversations with unread subjects, before child pagination. */
  unread_session_ids: z.array(IdSchema).optional(),
  /**
   * Conversations holding a reply of this work, read or not, that have any
   * activity, whichever work that activity belongs to. Stream frames omit it for clients that do not ask for it.
   */
  active_session_ids: z.array(IdSchema).optional(),
  /** Business activity time; reading cannot extend the retention window. */
  last_activity_at: ISODateTimeSchema,
  /** All visible members before child pagination; never counts hidden members. */
  visible_run_count: z.number().int().nonnegative(),
  runs_next_cursor: z.string().max(2048).nullable(),
  operations: z.array(AgentAttentionOperationSchema).max(100),
}).strict();
export type AgentWorkItem = z.infer<typeof AgentWorkItemSchema>;

export const AgentAttentionQuerySchema = z.object({
  scope: AgentAttentionScopeSchema.default("mine"),
  space_id: IdSchema.optional(),
  project_id: IdSchema.optional(),
  group: AgentAttentionGroupSchema.optional(),
  /** History uses the same sources/access gates, with optional time bounds. */
  view: z.enum(["current", "history"]).default("current"),
  since: z.string().datetime({
    offset: true,
  }).optional(),
  until: z.string().datetime({
    offset: true,
  }).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  /** Bounds transport only, never the complete eligible candidate set. */
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict().superRefine((query, ctx) => {
  if (query.since && query.until && Date.parse(query.since) >= Date.parse(query.until)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["until"],
      message: "until must follow since",
    });
  }
  if (query.view === "current" && (query.since || query.until)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["view"],
      message: "Time windows require history",
    });
  }
});
export type AgentAttentionQuery = z.infer<typeof AgentAttentionQuerySchema>;
export type AgentAttentionQueryInput = z.input<typeof AgentAttentionQuerySchema>;
/** Works one page of outlines holds (`ATTENTION_OUTLINE_HEADER`). */
export const ATTENTION_OUTLINE_LIMIT = 2000;
export const AgentAttentionPageSchema = z.object({
  /** At most 100 whole works, or `ATTENTION_OUTLINE_LIMIT` outlines for a reader that asked for them. */
  items: z.array(AgentWorkItemSchema).max(ATTENTION_OUTLINE_LIMIT),
  next_cursor: z.string().max(2048).nullable(),
  /** Complete eligible visible counts before pagination/group filter. */
  counts: z.object({
    needs_you: z.number().int().nonnegative(),
    recently_finished: z.number().int().nonnegative(),
    working: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
    idle: z.number().int().nonnegative(),
  }).strict(),
  /**
   * The status, at the same moment, of every conversation the works name
   * (`namedConversations`); a named one that is absent has nothing to show.
   * Absent for a client that does not ask for it.
   */
  conversations: z.array(ConversationStatusSchema).optional(),
  /** Database time of the reading. Two answers of any kind about one work or conversation compare by it. */
  as_of: ISODateTimeSchema,
  /**
   * Of the viewer's own current works, whichever page of them: the state it was
   * read in, by the same name as a stream frame's `version`, and that frame's
   * `unread_count`, so works on every page. A narrower or wider list has
   * neither, nor has one for a client that does not ask
   * (`ATTENTION_CONVERSATIONS_HEADER`) or from a server released before them.
   */
  version: z.string().max(256).optional(),
  unread_count: z.number().int().nonnegative().optional(),
}).strict();
export const AgentAttentionReadRequestSchema = z.object({
  identity: AgentWorkIdentitySchema,
  space_id: IdSchema,
  subject: AgentAttentionRevisionSchema,
  state_version: z.number().int().nonnegative(),
  action: z.enum(["read", "unread"]),
}).strict();
/** A conversation surface saying which messages and exact Run results it displayed. */
export const AgentAttentionViewRequestSchema = z.object({
  space_id: IdSchema,
  session_id: IdSchema,
  message_ids: z.array(IdSchema).max(200),
  run_results: z.array(TurnResultVersionSchema.extend({ run_id: IdSchema })).max(200).optional(),
}).strict().refine(input => {
  const count = input.message_ids.length + (input.run_results?.length ?? 0);
  return count > 0 && count <= 200;
}, "Report 1 to 200 displayed subjects");
export const AgentAttentionViewResultSchema = z.object({
  read_count: z.number().int().nonnegative(),
  /** Confirmed displayed subjects and conversation subjects read through them. */
  read_states: z.array(AgentAttentionReadStateSchema).max(200),
}).strict();
/** Keyset paging of current execution results, newest first by immutable creation time then Run id. */
export const AgentAttentionResultsQuerySchema = z.object({
  space_id: IdSchema,
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
}).strict();
export const AgentAttentionItemResultsQuerySchema = AgentAttentionResultsQuerySchema.extend({
  kind: z.enum(["task", "session", "agent_group", "run"]),
  source_id: IdSchema,
}).strict();
export const AgentAttentionConversationQuerySchema = AgentAttentionResultsQuerySchema.extend({
  session_id: IdSchema,
}).strict();
export const AgentAttentionResultPageSchema = z.object({
  /** Superseded retries are excluded; they stay in the conversation and Run history. */
  runs: z.array(AgentAttentionRunSchema).max(50),
  next_cursor: z.string().max(2048).nullable(),
}).strict();
/**
 * One conversation as the person may act on it, whichever works (its own,
 * a Task's) its Runs belong to: only reasons owned by Runs speaking in this
 * conversation, and its current Runs. Nothing from another conversation or
 * from a Task's Runs elsewhere; Task-level reasons stay with the Task.
 */
export const AgentAttentionConversationSchema = AgentAttentionResultPageSchema.extend({
  space_id: IdSchema,
  session_id: IdSchema,
  reasons: z.array(AgentAttentionReasonSchema).max(200),
  /** Tasks whose Runs speak here; navigation only, never a command. */
  task_ids: z.array(IdSchema).max(100),
}).strict();
export type AgentAttentionResultsQueryInput = z.input<typeof AgentAttentionResultsQuerySchema>;
export type AgentAttentionResultPage = z.infer<typeof AgentAttentionResultPageSchema>;
export type AgentAttentionConversation = z.infer<typeof AgentAttentionConversationSchema>;
export type AgentAttentionPage = z.infer<typeof AgentAttentionPageSchema>;
export type AgentAttentionReadRequest = z.infer<typeof AgentAttentionReadRequestSchema>;
export type AgentAttentionViewRequest = z.infer<typeof AgentAttentionViewRequestSchema>;
export type AgentAttentionViewResult = z.infer<typeof AgentAttentionViewResultSchema>;
export type AgentAttentionReadState = z.infer<typeof AgentAttentionReadStateSchema>;
export const ATTENTION_READING_RECEIPTS_HEADER = "x-rainver-reading-receipts";

/** Opt-in for stream frames: clients released before `active_session_ids` validate frames strictly. */
export const ATTENTION_UNREAD_PROMPT_HEADER = "x-rainver-unread-prompt";

/** Opt-in for a stream that says only what changed (`order` below), and says that nothing did once per `ATTENTION_BEAT_MS`. */
export const ATTENTION_CHANGES_HEADER = "x-rainver-attention-changes";
export const ATTENTION_BEAT_MS = 10_000;
/**
 * Opt-in for what a client released before it would refuse, as it validates
 * strictly: a page's `conversations`, in a frame or a list, a list's `version`
 * and `unread_count`, and of a status read its `version` and every status's
 * `unread_states`. A list of outlines has its `conversations` always.
 */
export const ATTENTION_CONVERSATIONS_HEADER = "x-rainver-attention-conversations";
/**
 * Opt-in for a current list of works as outlines, up to `ATTENTION_OUTLINE_LIMIT`
 * in one page whatever the query's own `limit`: the same work without its ended
 * Runs, read revisions and the unread ones its `conversations` name. One Run of
 * every other conversation it names (`namedConversations`) stays, as that is
 * what says where the conversation is. For a reader of a whole window that
 * shows no work's content.
 */
export const ATTENTION_OUTLINE_HEADER = "x-rainver-work-outline";

/** The conversations a page speaks for: each conversation's own work, and every one a work has unread, active or waiting for a person. */
export function namedConversations(items: readonly Pick<AgentWorkItem, "identity" | "space_id" | "unread_session_ids" | "active_session_ids" | "reasons" | "runs">[]): { space_id: string; session_id: string }[] {
  const named = new Map<string, { space_id: string; session_id: string }>();
  for (const item of items) {
    const waiting = item.reasons.map(reason => reason.kind === "awaiting_answer" ? reason.session_id
      : "run_id" in reason ? item.runs.find(run => run.run_id === reason.run_id)?.session_id : null);
    for (const session_id of [item.identity.kind === "session" ? item.identity.source_id : null,
      ...item.unread_session_ids ?? [], ...item.active_session_ids ?? [], ...waiting]) {
      if (session_id) named.set(`${item.space_id}:${session_id}`, { space_id: item.space_id, session_id });
    }
  }
  return [...named.values()];
}

/** A work's activity; a server released before `activity` sends only the Runs it lists. */
export function workActivity(item: Pick<AgentWorkItem, "activity" | "runs">): ConversationActivity | null {
  return item.activity !== undefined ? item.activity : strongestActivity(item.runs.map(run => run.retry_superseded ? null
    : runActivity(run.status, run.turn_state === "blocked") ?? (run.turn_state === "working" ? "executing" : null)));
}

/** What a reader knows about a conversation ahead of the work's own page; an absent fact leaves the page's. */
export type KnownConversation = { activity?: ConversationActivity | null; unread?: boolean };

/**
 * `promptsUnread` for a whole work, which can speak in several conversations.
 * A reply waits for its own conversation to end; anything else unread in the
 * work waits for the work. A decision the viewer owes has its own indicator
 * and is not also unread.
 *
 * `own`: replies in the work's own conversation (for a Task, Run or group, all
 * of it). `other`: replies a conversation's work gave in another conversation.
 * The work counts once when either is true.
 *
 * Conversations are read by opening them, which reads what the server names
 * them for (`unread_session_ids`). Nothing else in a conversation's work can be
 * cleared, such as a decision somebody else owes, so nothing else is counted.
 */
export function workUnreadPrompt(
  item: Pick<AgentWorkItem, "identity" | "unread" | "group" | "activity" | "runs" | "active_session_ids" | "unread_session_ids" | "runs_next_cursor" | "read_states">,
  known: (sessionId: string) => KnownConversation | undefined = () => undefined,
): { own: boolean; other: boolean } {
  if (!item.unread) return { own: false, other: false };
  const session = item.identity.kind === "session" ? item.identity.source_id : null;
  const listed = workActivity(item);
  const activityOf = (id: string) => {
    const now = known(id)?.activity;
    if (now !== undefined) return now;
    // A server released before `active_session_ids` says only what the whole work does.
    return id === session || !item.active_session_ids ? listed : item.active_session_ids.includes(id) ? "active" : null;
  };
  const activity = session ? activityOf(session) : listed;
  const unread = item.read_states.filter(read => read.unread);
  // Complete before child paging, unlike `read_states`.
  const sessions = new Set([...item.unread_session_ids ?? [], ...unread.flatMap(read => read.conversation_session_id ?? [])]);
  let own = false, other = false;
  for (const id of sessions) {
    if (!promptsUnread({ activity: activityOf(id), unread: known(id)?.unread ?? true })) continue;
    if (!session || id === session) own = true; else other = true;
  }
  if (session && item.unread_session_ids) return { own, other };
  if (promptsUnread({ activity, unread: true })) {
    // A reply no conversation is named for is the work's own: of a Task, Run or group, or
    // of a conversation from a server released before it named them.
    const unnamed = !sessions.size && ((session ? known(session)?.unread : undefined) ?? true);
    for (const { subject, conversation_session_id } of unread) {
      if (subject.kind !== "message" && subject.kind !== "run_result") own ||= !session && item.group !== "needs_you";
      else if (!conversation_session_id && unnamed) own = true;
    }
    // Unread on a later child page that no conversation accounts for.
    if (item.runs_next_cursor) own ||= unnamed;
  }
  return { own, other };
}
/**
 * The only rule for which group a work is in. A conversation's own work is
 * grouped by all that goes on in that conversation, any other work by its own
 * Runs (`AgentWorkItem.activity`), so a group never contradicts its rows.
 * Unread that cannot be prompted yet (`workUnreadPrompt`) stays real and keeps
 * the work listed, but the work has not just finished for the viewer.
 */
export function attentionGroup(facts: {
  activity: ConversationActivity | null;
  /** The viewer owes an open decision or answer. */
  needs_you: boolean;
  /** Someone else owes one. A resource wait is activity, not a decision. */
  awaits_other: boolean;
  /** `workUnreadPrompt` says so, for any part of the work. */
  unread_prompt: boolean;
}): z.infer<typeof AgentAttentionGroupSchema> {
  if (facts.needs_you) return "needs_you";
  switch (facts.activity) {
    case "executing":
    case "cancelling":
    case "merging":
    // Says only that someone's Agent is unfinished; not which phase it is in.
    case "active": return "working";
    case "waiting":
    case "queued":
    case "awaiting_person": return "waiting";
    case null: return facts.awaits_other ? "waiting" : facts.unread_prompt ? "recently_finished" : "idle";
  }
}

/** Whether a work no longer current but recent stays listed: hours after its last business activity. */
export const ATTENTION_RETENTION_HOURS = 24;
/** The current list's retention rule. Real unread keeps a work listed even while it is not prompted. */
export function isRetainedWork(item: Pick<AgentWorkItem, "identity" | "group" | "unread" | "last_activity_at">, now: string): boolean {
  return item.group === "needs_you" || item.group === "working" || item.group === "waiting" || item.unread
    || item.identity.kind !== "run" && Date.parse(item.last_activity_at) >= Date.parse(now) - ATTENTION_RETENTION_HOURS * 3_600_000;
}

/** Whether this work is one of the viewer's unread, in every count and dot. */
export function workPromptsUnread(...input: Parameters<typeof workUnreadPrompt>): boolean {
  const { own, other } = workUnreadPrompt(...input);
  return own || other;
}
export type AgentAttentionRevision = z.infer<typeof AgentAttentionRevisionSchema>;
export type AgentAttentionOperation = z.infer<typeof AgentAttentionOperationSchema>;

/** Delivery identity is an exact source revision, never a personal read decision. */
export const AgentAttentionNoticeSchema = z.object({
  key: z.string().min(1).max(256),
  work_key: z.string().min(1).max(512),
  kind: z.enum(["answer", "decision", "finished", "failed"]),
}).strict();
export type AgentAttentionNotice = z.infer<typeof AgentAttentionNoticeSchema>;
export const AgentAttentionStreamFrameSchema = z.object({
  type: z.enum(["attention.snapshot", "attention.invalidation", "attention.resync", "attention.heartbeat", "attention.denied"]),
  /** Starts at one per connection; not a global business cursor. */
  seq: z.number().int().positive(),
  version: z.string().max(256),
  page: AgentAttentionPageSchema.nullable(),
  /**
   * Only for `ATTENTION_CHANGES_HEADER`. Absent, `page` is the whole window. Present, `page.items` holds the works
   * that differ from this connection's last window: `order` names the whole new window, or is null while the same
   * works stand in the same order. `page.conversations` is then there only when any of them changed, and whole.
   */
  order: z.array(z.string().min(1).max(512)).max(100).nullable().optional(),
  /** Complete group counts even when the unchanged display window is omitted. */
  counts: AgentAttentionPageSchema.shape.counts.optional(),
  /** Works in the complete personal window for which `workPromptsUnread` holds. */
  unread_count: z.number().int().nonnegative(),
  notices: z.array(AgentAttentionNoticeSchema).max(100),
}).strict();
export type AgentAttentionStreamFrame = z.infer<typeof AgentAttentionStreamFrameSchema>;

/** `metadata.code` of a refused reading: the works it names changed while it was checked, nothing was written, and it may be asked again. */
export const ATTENTION_SCOPE_CHANGED = "attention_scope_changed";

export const ATTENTION_OPERATION_SCHEMAS={
 'attention.views.record':{input:AgentAttentionViewRequestSchema,output:AgentAttentionViewResultSchema.extend({space_id:IdSchema,session_id:IdSchema}).strict()},
 'attention.read_state.change':{input:AgentAttentionReadRequestSchema,output:z.object({space_id:IdSchema,identity:AgentWorkIdentitySchema,state:AgentAttentionReadStateSchema}).strict()},
} as const;
