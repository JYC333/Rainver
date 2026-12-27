import { runModelSelection } from "./runModelSelection.js";
import { TurnOutputRefSchema, runNotice, type RunTurn, type TurnReadingSubject } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { actionPreviewsForViewerChecked, loadProjectChatActionPreviews, sharedActionPreviews } from "../agents/projectChatActionPreviews.js";
import { sharedHostConnectionRegistry } from "../hosts/connectionRegistry.js";
import { readDelegationQueueWait } from "../agentGroups/delegationScheduling.js";
import { attentionReplyReadSql, replyRevisionSql } from "../access/conversationReadSql.js";
import { linkedOutputRefs, loadTurnOutputs } from "./turnOutputs.js";
import {
  appendActionPreviewParts,
  createHostTurnProjector,
  createRunTurnProjector,
  type HostThreadEventRow,
  type RunEventRow,
} from "./turnProjection.js";

/**
 * The turn a Run produced, whichever log recorded it.
 *
 * The caller has already decided the viewer may read this Run; this only
 * chooses the log, loads it, and folds it into parts.
 *
 * A Run bound to a host thread wrote `host_thread_events` — the richer trace,
 * with the assistant's own text. A managed Run wrote `run_events`, which
 * records what happened but not what was said, so its prose comes from the
 * assistant message the Run finalized into.
 */
export async function loadRunTurn(
  db: Queryable,
  /**
   * `viewerUserId` is who reads the turn: a card only one person may decide
   * (an owner-only draft, an Agent persona) is shown to that person alone,
   * never to another reader of the Run. Without a viewer only shared cards remain.
   * `includeReadingSubject` also says which exact reading subject the viewer is
   * shown; it costs an access check, so the streams, which poll, leave it out.
   */
  input: { spaceId: string; runId: string; viewerUserId?: string | null; includeResultVersion?: boolean; includeReadingSubject?: boolean },
  /** Whether a host has queued this Run's launch behind another writer of its directory. */
  waitingForWorkspace: (runId: string) => boolean = (runId) => sharedHostConnectionRegistry.isWaitingForWorkspace(runId),
  eventCursor = new TurnEventCursor(),
): Promise<RunTurn | null> {
  const run = await db.query<{
    id: string;
    host_task_thread_id: string | null;
    status: string;
    is_chat_turn: boolean;
    model_override_json: unknown;
    error_message: string | null;
    error_code: string | null;
    authorization_request_id: string | null;
    supervisor_review: boolean | null;
    quota_wait: boolean | null;
    turn_wait: boolean | null;
    parent_run_id: string | null;
    delegation_id: string | null;
    updated_at: string | Date | null;
    result_attempt_id: string | null;
    result_ended_at: string | Date | null;
  }>(
    `SELECT runs.id, host_task_thread_id, status, updated_at, error_message, model_override_json, parent_run_id, delegation_id,
            result.attempt_id AS result_attempt_id, result.ended_at AS result_ended_at,
            error_json->>'error_code' AS error_code,
            error_json->>'authorization_request_id' AS authorization_request_id,
            (error_json->>'supervisor_review' = 'true') AS supervisor_review,
            (status = 'queued' AND output_json ? 'waiting_for_quota') AS quota_wait,
            (status = 'queued' AND output_json ? 'waiting_for_turn') AS turn_wait,
            (model_override_json->'chat_turn'->>'schema_version' = 'chat_turn.v1') AS is_chat_turn
       FROM runs
       LEFT JOIN LATERAL (
         SELECT id AS attempt_id, ended_at FROM run_attempts
         WHERE run_id = runs.id AND space_id = runs.space_id ORDER BY attempt_number DESC LIMIT 1
       ) result ON true
       WHERE runs.id = $1 AND runs.space_id = $2`,
    [input.runId, input.spaceId],
  );
  const row = run.rows[0];
  if (!row) return null;
  const queueWait = row.quota_wait || row.turn_wait ? null
    : await readDelegationQueueWait(db, { ...row, space_id: input.spaceId });

  // `chat_completed` is written to `run_events` for every chat turn, whichever
  // host it ran on — so the host projection, which only sees
  // `host_thread_events`, cannot find its own terminal. It is read here
  // instead of being folded in, because the two logs answer different
  // questions: one is what the Agent did, the other is whether the reply has
  // been written.
  const chatCompleted = row.is_chat_turn
    ? await loadChatCompletion(db, input.spaceId, input.runId)
    : null;

  // Observe chat completion before freezing the log watermark and reading the message:
  // a finalization committed during a long first replay is picked up on the next poll.
  const log = await eventCursor.read(db, input.spaceId, row.id, row.host_task_thread_id);
  const reader = input.includeReadingSubject ? input.viewerUserId ?? null : null;
  const reply = await loadReply(db, input.spaceId, input.runId, row.error_code, reader);
  const projection = log.snapshot(reply?.content, reply?.outputRef);

  const statusState = chatReplyPending(row.status, row.error_code, chatCompleted, Boolean(row.is_chat_turn))
    ? "working" as const
    : turnState(row.status, chatCompleted, Boolean(row.is_chat_turn));
  // A running Run whose host has queued its launch behind another Run writing
  // the same directory has not started. Shown through the blocked rendering
  // so the reader sees why nothing is happening; it clears on its own once
  // the host lets it in.
  const workspaceWait = statusState === "working" && row.status === "running" && waitingForWorkspace(row.id);
  const state = workspaceWait || row.quota_wait ? "blocked" as const : statusState;
  // A paused turn is waiting on a person, and the reader needs to know which
  // kind of waiting: an authorization they can grant, or a review somebody
  // else owes it. Saying only "working" hides that anything is expected of
  // them at all.
  // Classified on `supervisor_review`, not on the presence of an
  // authorization id. Three paths pause a Run: an authorization request
  // (which sets the id), a supervisor hold (which sets this flag), and a
  // policy that requires approval on a run action — and that third one sets
  // neither. It is an approval, so the flag is what tells the three apart.
  const blockedOn = row.quota_wait ? "quota" as const : workspaceWait
    ? "workspace" as const
    : state === "blocked"
      ? (row.supervisor_review === true ? "run_decision" as const : "authorization" as const)
      : null;

  // A Run can fail with nothing in either log to say why: the stale-run
  // reaper marks `orphaned` in one statement that writes no event, and a
  // cancellation writes none either. The Run row itself is then the only
  // record, and a person asking what went wrong deserves better than
  // "the assistant could not complete this turn".
  const withFailure = state === "failed"
      && !projection.parts.some((part) => part.type === "diagnostic" && (row.status === "cancelled"
        ? part.error_code === "run_cancelled"
        : part.level === "error" && part.error_code !== "runtime_notice"))
    ? {
        ...projection,
        parts: [...projection.parts, {
          type: "diagnostic" as const,
          index: projection.parts.length,
          level: row.status === "cancelled" ? "info" as const : "error" as const,
          text: row.error_message ?? (row.status === "cancelled" ? "" : failureText(row.status)),
          error_code: row.status === "cancelled" ? "run_cancelled" : row.error_code,
        }],
      }
    : projection;

  const loaded = await loadProjectChatActionPreviews(db, input.spaceId, input.runId);
  const previews = input.viewerUserId ? await actionPreviewsForViewerChecked(db, input.spaceId, loaded, input.viewerUserId) : sharedActionPreviews(loaded);
  const withPreviews = appendActionPreviewParts(withFailure, previews.map((preview) => ({
    action_id: preview.action_id,
    tool_call_id: preview.tool_call_id ?? null,
    status: preview.status,
    proposal_id: preview.proposal_id ?? null,
    proposal_type: preview.proposal_type ?? null,
    title: preview.title ?? null,
    summary: preview.summary ?? null,
    risk_level: preview.risk_level ?? null,
    scope: preview.scope ?? null,
    decidable_by_user_id: preview.decidable_by_user_id ?? null,
    ...(preview.owner_view ? { owner_view: true as const } : {}),
  })));

  // Which output links a reader can open, decided before any click.
  const outputRefs = input.viewerUserId ? linkedOutputRefs(withPreviews.parts) : [];
  const outputs = outputRefs.length > 0
    ? await loadTurnOutputs(db, { spaceId: input.spaceId, runId: row.id, viewerUserId: input.viewerUserId!, refs: outputRefs })
    : [];

  const ended = state === "done" || state === "failed";
  const result = ended && row.result_attempt_id && row.result_ended_at
    ? { attempt_id: row.result_attempt_id, revision: `${row.status}:${new Date(row.result_ended_at).toISOString()}` } : null;
  // A reply this reader reads in its conversation is all there is to confirm, and
  // only when the turn shows it; without one it is the Run's own result.
  const readingSubject: TurnReadingSubject | null = !ended ? null
    : reply?.readable ? reply.shown
      : result && { kind: "run_result", schema_version: 1, run_id: row.id, ...result };

  return {
    schema_version: "run_turn.v1",
    run_id: row.id,
    model_selection: runModelSelection(row.model_override_json, row.status),
    state,
    ...(input.includeResultVersion !== false && !reply && result ? { result_version: result } : {}),
    ...(reader ? { reading_subject: readingSubject } : {}),
    source: withPreviews.source,
    parts: withPreviews.parts,
    blocked_on: blockedOn,
    ...(queueWait ? { queue_wait_reason: queueWait } : {}),
    cursor: withPreviews.cursor,
    updated_at: isoDate(row.updated_at),
    ...(outputs.length > 0 ? { outputs } : {}),
  };
}

/** One live connection keeps its fold. Reconnects and retries build it from the durable log. */
export class TurnEventCursor {
  private key = "";
  private head = -1;
  private attempt = 1;
  private host = createHostTurnProjector();
  private managed = createRunTurnProjector();

  constructor(private readonly pageSize = 500) {}

  async read(db: Queryable, spaceId: string, runId: string, threadId: string | null) {
    const table = threadId ? "host_thread_events" : "run_events";
    const key = JSON.stringify([spaceId, runId, threadId]);
    if (this.key !== key) {
      this.key = key;
      this.reset(1);
    }
    // Both writers serialize event indexes before commit. Late events from a superseded
    // attempt still advance the log watermark, without entering the current attempt's parts.
    const { rows: [version] } = await db.query<{ attempt: number | null; head: number | null }>(
      `SELECT MAX(attempt_number) AS attempt, MAX(event_index) AS head FROM ${table}
        WHERE run_id=$1 AND event_index>$2`, [runId, this.head]);
    if (version!.attempt !== null && version!.attempt > this.attempt) this.reset(version!.attempt);
    const end = version!.head ?? this.head;
    while (this.head < end) {
      const scope = threadId ?? spaceId;
      const params = [scope, runId, this.attempt, this.head, end, this.pageSize];
      const where = `WHERE ${threadId ? "host_task_thread_id" : "space_id"}=$1 AND run_id=$2
        AND COALESCE(attempt_number,1)=$3 AND event_index>$4 AND event_index<=$5
        ORDER BY event_index LIMIT $6`;
      if (threadId) {
        // A tool can replace its pending output many times before it finishes. Fold the
        // first and last equivalent snapshots in each raw page, preserving the page watermark.
        const { rows } = await db.query<HostThreadEventRow & { raw_count: number }>(
          `WITH page AS (
             SELECT event_index,event_type,text,tool_call_id,tool_name,tool_input_summary,tool_kind,
               tool_result_summary,tool_details_json,status,launch_id,created_at,
               (event_type='tool_activity_finished' AND (status IS NULL OR status IN ('in_progress','pending'))
                AND tool_call_id IS NOT NULL AND tool_result_summary IS NOT NULL) AS output_snapshot
             FROM host_thread_events ${where}
           ), ranked AS (
             SELECT *,min(event_index) OVER output_group AS first_output,max(event_index) OVER output_group AS last_output,
               (count(*) OVER ())::int AS raw_count FROM page
             WINDOW output_group AS (PARTITION BY output_snapshot, tool_call_id, status, tool_name, tool_kind,
                                      tool_input_summary, tool_details_json)
           )
           SELECT event_index,event_type,text,tool_call_id,tool_name,tool_input_summary,tool_kind,tool_result_summary,
             tool_details_json,status,launch_id,created_at,raw_count FROM ranked
           WHERE NOT output_snapshot OR event_index IN (first_output,last_output) ORDER BY event_index`, params);
        this.host.append(rows);
        this.head = rows[0]?.raw_count === this.pageSize ? rows.at(-1)!.event_index : end;
      } else {
        const { rows } = await db.query<RunEventRow>(
          `SELECT event_index,attempt_number,event_type,status,summary,error_code,error_message,metadata_json,created_at
            FROM run_events ${where}`, params);
        this.managed.append(rows);
        this.head = rows.length === this.pageSize ? rows.at(-1)!.event_index : end;
      }
    }
    return threadId ? this.host : this.managed;
  }

  private reset(attempt: number) {
    this.attempt = attempt;
    this.head = -1;
    this.host = createHostTurnProjector();
    this.managed = createRunTurnProjector();
  }
}

/**
 * Whether the turn's reply has been written, and whether it succeeded.
 *
 * `chat_completed` is appended after the assistant message, so its presence
 * is the one signal that a client may go and read that message. Read with
 * `turnState` by anything that decides on how a chat turn ended — the retry
 * admission among them — so a decision never disagrees with what the turn
 * stream told the person.
 */
export async function loadChatCompletion(
  db: Queryable,
  spaceId: string,
  runId: string,
): Promise<"succeeded" | "failed" | null> {
  const result = await db.query<{ status: string }>(
    `SELECT status FROM run_events
      WHERE space_id = $1 AND run_id = $2 AND event_type = 'chat_completed'
      ORDER BY event_index DESC
      LIMIT 1`,
    [spaceId, runId],
  );
  const status = result.rows[0]?.status;
  if (!status) return null;
  return status === "failed" ? "failed" : "succeeded";
}

interface TurnReply {
  /** Absent when the stored text is not the Agent's own. */
  content?: string;
  outputRef?: string;
  /** Whether `reader` reads this reply in its conversation. */
  readable: boolean;
  /** The exact reply whose text the turn shows `reader`; null when it shows none of it. */
  shown: TurnReadingSubject | null;
}

/**
 * A managed Run's prose.
 *
 * `run_events` does not carry it: the text arrives as deltas on the live
 * stream and is never persisted there. What survives is the assistant message
 * the Run finalized into, which is this Run's reply by `messages.run_id`.
 *
 * With a `reader`, the statement that reads the text also says which version it
 * is and whether they read it in its conversation. Someone who reads only the
 * Run gets the text, as before, and learns nothing about the message.
 */
async function loadReply(db: Queryable, spaceId: string, runId: string, errorCode: string | null, reader: string | null): Promise<TurnReply | null> {
  const reading = reader === null ? "" : `,
            ${replyRevisionSql("m", `(SELECT attempt.id FROM run_attempts attempt
              WHERE attempt.space_id = m.space_id AND attempt.run_id = m.run_id ORDER BY attempt.attempt_number DESC LIMIT 1)`)} AS revision,
            (${attentionReplyReadSql("m", "$3")}) AS readable`;
  const result = await db.query<{ id: string; content: string; metadata_json: Record<string, unknown> | null; revision?: string; readable?: boolean }>(
    `SELECT m.id, m.content, m.metadata_json${reading} FROM messages m
      WHERE m.space_id = $1 AND m.run_id = $2 AND m.role = 'assistant'
      LIMIT 1`,
    reader === null ? [spaceId, runId] : [spaceId, runId, reader],
  );
  const row = result.rows[0];
  if (!row) return null;
  const readable = row.readable === true;
  // The server's own failure or pause text is a record, not something the Agent said:
  // the turn states it through its diagnostic and what it is blocked on.
  if (runNotice({ role: "assistant", content: row.content, metadata_json: row.metadata_json }, errorCode)) return { readable, shown: null };
  const ref = TurnOutputRefSchema.safeParse(row.metadata_json?.output_ref);
  return {
    content: row.content,
    outputRef: ref.success ? ref.data : undefined,
    readable,
    shown: readable && row.content.trim() ? { kind: "message", schema_version: 1, message_id: row.id, revision: row.revision! } : null,
  };
}

/**
 * Why a conversation turn whose Run completed is not retried. A retry runs the
 * instruction again, so only a Run whose execution `failed` is retried; a
 * `succeeded` or `degraded` Run already carried it out, including one whose
 * reply could not be published (its turn reads `failed`). Direct and Room
 * retries refuse with this message, and the web offers Retry on the same rule.
 */
export const COMPLETED_TURN_NOT_RETRIED = "This Agent's Run completed, so it is not run again; send a new message to continue";
/** A Room turn is dispatched again as a whole, so one recipient that completed keeps every recipient from running again. */
export const ROOM_TURN_PARTLY_COMPLETED_NOT_RETRIED = "Another recipient of this Room turn completed its work, so the turn is not run again; send a new message to continue";

/**
 * Whether the turn is over, and how it ended.
 *
 * The Run's status is the authority for anything that fails or is abandoned:
 * a reaped Run is marked `orphaned` in one statement that writes no event at
 * all, so a reader that trusted the log alone would wait on it forever.
 *
 * Success is the other way round. A chat Run reaches `succeeded` several
 * steps before its reply is written — usage, materialization, verification
 * and finalization all still to come — so for a chat turn only the log's own
 * `chat_completed`, appended after the message, may say the turn is done.
 * Reporting `done` any earlier tells a client to go and read a reply that is
 * not there yet.
 */
export function turnState(
  status: string,
  chatCompleted: "succeeded" | "failed" | null,
  isChatTurn: boolean,
): RunTurn["state"] {
  switch (status) {
    case "failed":
    case "cancelled":
    case "orphaned":
      return "failed";
    case "succeeded":
    case "degraded":
      if (!isChatTurn) return "done";
      return chatCompleted === null ? "working" : chatCompleted === "failed" ? "failed" : "done";
    case "queued":
    case "running":
    case "cancelling":
    case "waiting_for_dependency":
      return "working";
    case "waiting_for_review":
      // Stopped, waiting on a person. Not `working` — nothing is happening —
      // and not `failed`; the turn resumes when somebody decides.
      return "blocked";
    default:
      // `ck_runs_status` admits nothing else. A value that reaches here is a
      // status this switch does not name. Treat it as still running. A turn
      // called finished sends a reader after a reply that is not there.
      return "working";
  }
}

/**
 * A failed chat turn whose reply is still being written.
 *
 * `verification_failed` is the one failure that keeps the runtime's reply:
 * the Run is published `failed` first, and `finalizeChatTurn` saves the reply
 * (with its output ref) afterwards. Calling the turn over before
 * `chat_completed` would send the client to read a reply that is not there
 * yet. The wait is bounded: the terminal-chat sweep appends `chat_completed`
 * for every terminal chat Run, as `failed` after
 * `MAX_CHAT_FINALIZATION_ATTEMPTS`. Other failures save no direct-chat reply
 * and stay failed at once, as `turnState` says.
 */
export function chatReplyPending(
  status: string,
  errorCode: string | null,
  chatCompleted: "succeeded" | "failed" | null,
  isChatTurn: boolean,
): boolean {
  return isChatTurn && status === "failed" && errorCode === "verification_failed" && chatCompleted === null;
}

/** What a Run that failed silently is telling us, from its status alone. */
function failureText(status: string): string {
  switch (status) {
    case "orphaned":
      return "This turn was abandoned: its worker stopped without finishing.";
    case "cancelled":
      return "This turn was cancelled.";
    default:
      return "The assistant could not complete this turn.";
  }
}

function isoDate(value: string | Date | null): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}
