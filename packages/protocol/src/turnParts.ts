import { z } from "zod";
import { IdSchema, ISODateTimeSchema } from "./common.js";
import { JsonObjectSchema } from "./common.js";
import { AgentWaitForResultsScopeSchema } from "./agentGroupRuns.js";
import { RunStatusSchema } from "./runOrchestration.js";
import { RuntimeSessionConfigDroppedSelectionSchema } from "./hosts.js";

/**
 * One Agent turn, as an ordered list of parts.
 *
 * A turn happens in one of two places and leaves two different traces: a
 * managed Run writes `run_events`, a Run on a paired host writes
 * `host_thread_events`. Both are projected into these parts, so a surface that
 * renders a conversation never has to know which one it is looking at.
 *
 * The two logs do not carry the same amount, and the parts say so rather than
 * pretending otherwise:
 *
 * - **Text.** A host Run persists its assistant text; a managed Run does not
 *   (its deltas are an in-memory stream, and what survives is the final
 *   assistant message). So a replayed managed turn has one `text` part
 *   carrying the reply, while a replayed host turn has the segments as they
 *   arrived. Live, both stream deltas.
 * - **Reasoning, plan, tool input and output.** Only a host Run reports
 *   these. A managed Run's `tool_call` part therefore carries a name and a
 *   status but no input or output, and has no `reasoning` or `plan` parts at
 *   all.
 *
 * A renderer degrades on the missing fields; it must not present their
 * absence as a failure, because it is a capability difference between
 * backends rather than something that went wrong in this turn.
 */

export const TurnPartSourceSchema = z.enum(["run_events", "host_thread_events"]);
export type TurnPartSource = z.infer<typeof TurnPartSourceSchema>;

/**
 * Assistant prose.
 *
 * `streamed` marks the copy that exists only while the turn is running: a
 * managed Run's text is never written to its log, so it reaches a client from
 * the delta bus and is replaced by the persisted reply when the turn ends. It
 * is the one part whose position is not fixed by the projection, so a client
 * keeps it apart from the indexed list rather than at an index the next
 * projected part would claim.
 */
/** An opaque reference to the launch that wrote a part, never the launch nonce itself. */
export const TurnOutputRefSchema = z.string().regex(/^[0-9a-f]{32}$/);

/**
 * When the part first became visible in its log. Later updates of the part
 * never move it, so a client can place a turn's work among the conversation's
 * messages. Absent when no log row recorded it (a live delta, a reply only the
 * message holds, a Proposal card, a synthesized failure).
 */
const TurnPartStartSchema = ISODateTimeSchema.optional();

/** Text from `offset` on (UTF-16 units) was written at `at` or shortly after. */
export const TextTurnMarkSchema = z.object({
  offset: z.number().int().positive(),
  at: ISODateTimeSchema,
}).strict();
export type TextTurnMark = z.infer<typeof TextTurnMarkSchema>;

export const TextTurnPartSchema = z.object({
  type: z.literal("text"),
  index: z.number().int().nonnegative(),
  started_at: TurnPartStartSchema,
  text: z.string(),
  streamed: z.boolean().optional(),
  /**
   * The launch that wrote this text, when the log recorded it: its
   * `/__run_output__/` links name that launch's files (`RunTurn.outputs`).
   * Absent on older rows and on a managed Run's text.
   */
  output_ref: TurnOutputRefSchema.optional(),
  /** Where later writes continued this text, ascending; one text can span a message. */
  marks: z.array(TextTurnMarkSchema).optional(),
}).strict();

/** The model thinking out loud, where the backend reports it separately. */
export const ReasoningTurnPartSchema = z.object({
  type: z.literal("reasoning"),
  index: z.number().int().nonnegative(),
  started_at: TurnPartStartSchema,
  text: z.string(),
}).strict();

/** ACP's four tool-call states, projected without collapsing pending into running. */
export const ToolCallStatusSchema = z.enum(["pending", "running", "succeeded", "failed"]);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const ToolCallDetailsSchema = z.object({
  subagent_key: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  title: z.string().optional(),
  name: z.string().optional(),
  exit_code: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
  error: z.string().optional(),
  cancelled: z.boolean().optional(),
  input_truncated: z.boolean().optional(),
  output_truncated: z.boolean().optional(),
  locations: z.array(z.object({ path: z.string(), line: z.number().int().nonnegative().optional() }).strict()).optional(),
  diffs: z.array(z.object({
    path: z.string(), old_text: z.string().nullable(), new_text: z.string(), truncated: z.boolean(),
  }).strict()).optional(),
  terminal_ids: z.array(z.string()).optional(),
}).strict();
export type ToolCallDetails = z.infer<typeof ToolCallDetailsSchema>;

/** A tool observation. Missing input/output means the runtime did not supply it. */
export const ToolCallTurnPartSchema = z.object({
  type: z.literal("tool_call"),
  index: z.number().int().nonnegative(),
  started_at: TurnPartStartSchema,
  call_id: z.string().nullable(),
  name: z.string(),
  kind: z.string().nullable(),
  status: ToolCallStatusSchema,
  /** The failure was resolved by a successful update or a verified matching read. */
  recovered: z.literal(true).optional(),
  input: z.string().nullable(),
  output: z.string().nullable(),
  details: ToolCallDetailsSchema.optional(),
}).strict();

/** The Agent's own checklist for the turn, as its latest snapshot. */
export const PlanTurnPartSchema = z.object({
  type: z.literal("plan"),
  index: z.number().int().nonnegative(),
  started_at: TurnPartStartSchema,
  entries: z.array(z.object({
    content: z.string(),
    status: z.string(),
    priority: z.string().nullish(),
  }).strict()),
}).strict();

/** Something the runtime said about itself: stderr, a warning, a failure. */
export const DiagnosticTurnPartSchema = z.object({
  type: z.literal("diagnostic"),
  index: z.number().int().nonnegative(),
  started_at: TurnPartStartSchema,
  level: z.enum(["info", "warning", "error"]),
  text: z.string(),
  error_code: z.string().nullable(),
  visibility: z.enum(["conversation", "debug"]).optional(),
}).strict();

/**
 * A change the Agent is asking for, and where its decision stands. The turn
 * shows it inline so the person can decide without leaving the conversation.
 */
export const ActionPreviewTurnPartSchema = z.object({
  type: z.literal("action_preview"),
  index: z.number().int().nonnegative(),
  started_at: TurnPartStartSchema,
  action_id: z.string(),
  tool_call_id: z.string().nullable(),
  status: z.enum(["proposed", "auto_applied", "completed", "failed", "rejected"]),
  proposal_id: IdSchema.nullable(),
  proposal_type: z.string().nullable(),
  title: z.string().nullable(),
  summary: z.string().nullable(),
  risk_level: z.string().nullable(),
  scope: JsonObjectSchema.nullable(),
  /** Set when one named person decides this and nobody else may (ADR 0003 §5). */
  decidable_by_user_id: IdSchema.nullable(),
  /** That person's own status panel (a status read where others read withheld their own kinds); shown only to them. */
  owner_view: z.literal(true).optional(),
}).strict();

export const SubagentObservationSchema = z.object({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  title: z.string().max(160).optional(),
  task: z.string().max(2_000).optional(),
  output: z.string().max(8_000).optional(),
  state: z.enum(["running", "waiting", "ended", "completed", "failed", "cancelled", "unknown"]).optional(),
}).strict();

export type SubagentObservation = z.infer<typeof SubagentObservationSchema>;

export const SubagentTurnPartSchema = SubagentObservationSchema.extend({
  type: z.literal("subagent"),
  index: z.number().int().nonnegative(),
  started_at: TurnPartStartSchema,
  state: SubagentObservationSchema.shape.state.unwrap(),
});

export const TurnPartSchema = z.discriminatedUnion("type", [
  TextTurnPartSchema,
  ReasoningTurnPartSchema,
  ToolCallTurnPartSchema,
  PlanTurnPartSchema,
  DiagnosticTurnPartSchema,
  ActionPreviewTurnPartSchema,
  SubagentTurnPartSchema,
]);
export type TurnPart = z.infer<typeof TurnPartSchema>;
export type TextTurnPart = z.infer<typeof TextTurnPartSchema>;
export type ToolCallTurnPart = z.infer<typeof ToolCallTurnPartSchema>;
export type PlanTurnPart = z.infer<typeof PlanTurnPartSchema>;
export type DiagnosticTurnPart = z.infer<typeof DiagnosticTurnPartSchema>;
export type ActionPreviewTurnPart = z.infer<typeof ActionPreviewTurnPartSchema>;

/**
 * How far along the turn is, which decides how the bubble renders.
 *
 * `blocked` is a turn that has stopped and is waiting on a person — an
 * authorization it needs, a decision a supervisor owes it. It is not `working`
 * (nothing is happening) and not `failed` (nothing went wrong); saying either
 * would tell the reader the wrong thing about whether to act.
 */
export const TurnStateSchema = z.enum(["working", "blocked", "done", "failed"]);
export type TurnState = z.infer<typeof TurnStateSchema>;

/** A runtime report is evidence; a requested picker value alone is not. */
export const RunModelSelectionSchema = z.object({
  requested: z.string().nullable(),
  reported: z.string().nullable(),
  status: z.enum(["pending", "reported", "unknown"]),
  /**
   * Saved or inherited session options the Run left at the runtime's default
   * because the runtime no longer offers them. Absent when none were dropped.
   */
  dropped: z.array(RuntimeSessionConfigDroppedSelectionSchema).max(32).optional(),
}).strict();
export type RunModelSelection = z.infer<typeof RunModelSelectionSchema>;

export const TurnResultVersionSchema = z.object({
  attempt_id: IdSchema,
  revision: z.string().min(1).max(256),
}).strict();

/**
 * What an ended turn can show its reader, as Agent Attention identifies it
 * (`AgentAttentionRevisionSchema`): the reply in its conversation, or the Run's
 * own result when that reader has no such reply. Always one exact version.
 */
export const TurnReadingSubjectSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("message"),
    schema_version: z.literal(1),
    message_id: IdSchema,
    revision: z.string().min(1).max(256),
  }).strict(),
  z.object({
    kind: z.literal("run_result"),
    schema_version: z.literal(1),
    run_id: IdSchema,
    attempt_id: IdSchema,
    revision: z.string().min(1).max(256),
  }).strict(),
]);
export type TurnReadingSubject = z.infer<typeof TurnReadingSubjectSchema>;

export const RunTurnSchema = z.object({
  schema_version: z.literal("run_turn.v1"),
  model_selection: RunModelSelectionSchema.optional(),
  run_id: IdSchema,
  state: TurnStateSchema,
  /** Which log this was projected from. For debugging, not for rendering. */
  source: TurnPartSourceSchema,
  parts: z.array(TurnPartSchema),
  /**
   * What the turn is waiting on, when it is `blocked`. `authorization` is a
   * specific request the person can approve; `run_decision` is a supervisor
   * review of the Run itself; `workspace` is another Run still writing the
   * same directory, which the host lets this one into once that Run ends —
   * nobody has to act on it.
   */
  blocked_on: z.enum(["authorization", "run_decision", "workspace", "quota"]).nullable(),
  queue_wait_reason: z.enum(["waiting_for_parent", "waiting_for_delegation_admission"]).nullable().optional(),
  /**
   * The highest event index this projection consumed. A stream resumes from
   * here rather than replaying the turn.
   */
  cursor: z.number().int().nonnegative(),
  updated_at: ISODateTimeSchema.nullable(),
  /** Exact finished result shown by this turn, for conversation reading receipts. */
  result_version: TurnResultVersionSchema.optional(),
  /**
   * The exact reading subject whose content these parts show this reader, so a
   * page showing the turn without its transcript confirms that version and
   * nothing else. `null`: nothing here can be confirmed, because the turn has not
   * ended or its reply is not shown in it (a server notice, an empty text). A
   * reply is named only to someone who reads it in its conversation as that
   * conversation stands now. Plain HTTP reads carry it; streams, which clients
   * validate strictly, omit it.
   */
  reading_subject: TurnReadingSubjectSchema.nullable().optional(),
  /**
   * The Run output files each launch named by a text part's `output_ref`
   * actually delivered and this reader may open. `pending`: the launch is
   * the Run's current one and has not uploaded yet. `delivered`: its upload
   * landed; `files` lists the readable names. `unavailable`: it ended
   * without a delivery this reader can open. Absent when no text links an
   * output, and for logs that do not record launches.
   */
  outputs: z.array(z.object({
    ref: TurnOutputRefSchema,
    state: z.enum(["pending", "delivered", "unavailable"]),
    files: z.array(z.string()),
  }).strict()).optional(),
}).strict();
export type RunTurn = z.infer<typeof RunTurnSchema>;

/**
 * A live turn read again and again by a client that has no stream for it:
 * `GET /api/v1/runs/:runId/turn?held=`, empty at first. It shows what the
 * stream would. `held` is for the next read and names the leading parts that
 * have come to rest; while the reader's are still those, `parts` goes on at
 * `parts_from` instead of beginning anew.
 */
export const FollowedTurnSchema = RunTurnSchema.extend({
  held: z.string(),
  parts_from: z.number().int().nonnegative(),
});
export type FollowedTurn = z.infer<typeof FollowedTurnSchema>;
export type TurnOutputs = NonNullable<RunTurn["outputs"]>;

/**
 * Resource waits reported by the owning Run/Room/Host paths. These are exact
 * status, marker and scope codes, never classifications of a reason's prose.
 * Host directory locks and concurrency admission both report workspace waits.
 */
export const RunResourceWaitCodeSchema = z.enum([
  RunStatusSchema.enum.queued,
  RunStatusSchema.enum.waiting_for_dependency,
  RunTurnSchema.shape.blocked_on.unwrap().enum.workspace,
  "waiting_for_quota",
  "waiting_for_turn",
  "conversation_serialization",
  ...AgentWaitForResultsScopeSchema.options,
]);
export type RunResourceWaitCode = z.infer<typeof RunResourceWaitCodeSchema>;

/** Opt-in for `turn.text_appended`: clients released before it know only whole parts. */
export const TURN_TEXT_APPENDED_HEADER = "x-rainver-turn-text-appended";

/** One frame of the live part stream. */
export const TurnStreamFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("turn.model_changed"),
    run_id: IdSchema,
    model_selection: RunModelSelectionSchema,
  }).strict(),
  z.object({
    type: z.literal("turn.snapshot"),
    turn: RunTurnSchema,
  }).strict(),
  z.object({
    type: z.literal("turn.part_appended"),
    run_id: IdSchema,
    cursor: z.number().int().nonnegative(),
    part: TurnPartSchema,
  }).strict(),
  z.object({
    /**
     * A part that replaces the one at its index — a tool call finishing, a
     * plan being revised, text growing as it streams.
     */
    type: z.literal("turn.part_updated"),
    run_id: IdSchema,
    cursor: z.number().int().nonnegative(),
    part: TurnPartSchema,
  }).strict(),
  z.object({
    /**
     * In place of `turn.part_updated`, for `TURN_TEXT_APPENDED_HEADER` only,
     * when a part's `text` went on and nothing else about the part changed.
     * It continues the text a client holds of that part, which is `from`
     * UTF-16 units long; a client holding any other length has lost its place
     * and opens the stream again.
     */
    type: z.literal("turn.text_appended"),
    run_id: IdSchema,
    cursor: z.number().int().nonnegative(),
    index: z.number().int().nonnegative(),
    /** The part is the `streamed` one, which a client does not hold by index. */
    streamed: z.literal(true).optional(),
    from: z.number().int().nonnegative(),
    text: z.string(),
    /** The marks past those already sent; their offsets count from the start of the part. */
    marks: z.array(TextTurnMarkSchema).optional(),
  }).strict(),
  z.object({
    type: z.literal("turn.state_changed"),
    run_id: IdSchema,
    state: TurnStateSchema,
    /**
     * Carried with the state, not separately: `blocked` on its own does not
     * say what the turn is waiting for, and a client that guessed would send
     * the person to the wrong place.
     */
    blocked_on: RunTurnSchema.shape.blocked_on,
    queue_wait_reason: RunTurnSchema.shape.queue_wait_reason,
    /** Sent when what the turn's launches delivered changed, with or without a state change. */
    outputs: RunTurnSchema.shape.outputs,
    result_version: RunTurnSchema.shape.result_version,
  }).strict(),
]);
export type TurnStreamFrame = z.infer<typeof TurnStreamFrameSchema>;

/**
 * The `server.error` event: the stream ended before the turn settled.
 *
 * `status` is the HTTP status the same request would now receive. 401 means
 * the session that opened the stream ended (logout, revocation, a disabled
 * account); 404 means the Run is no longer readable in full by this viewer
 * (Space/Project removal, private, summary-only). Absent for a server-side
 * read failure. The response itself was already 200, so this is the only
 * place a client learns which of those happened.
 */
export const TurnStreamErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
  status: z.union([z.literal(401), z.literal(404)]).optional(),
});
export type TurnStreamError = z.infer<typeof TurnStreamErrorSchema>;
