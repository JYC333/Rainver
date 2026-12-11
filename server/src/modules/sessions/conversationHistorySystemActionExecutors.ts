import type { SystemActionId } from "@rainver/protocol";
import { historyRecordWithheld, personalHistoryWithheldForRun, PERSONAL_HISTORY_WITHHELD_TEXT, recordHistoryRelease, verifiedOutputRefs, type PersonalHistoryFilter } from "../agents/personalModelSources.js";
import { launchDestinationFor, recordedLaunchRun } from "../agents/personalSourceRelease.js";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { escapeLikePattern, HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/repository.js";
import { runToolRequest } from "../runs/runToolRequest.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import { visibleMessagePathSql } from "./messagePath.js";
import { readImportedConversationHistory, wholeImportIdSql } from "./importedConversationHistory.js";

/**
 * `conversation.search` / `conversation.read`: the recorded history of the
 * conversation a Run belongs to, read on demand.
 *
 * The vendor CLI session is the Agent's working memory; Rainver keeps every
 * message and every Agent event (`host_thread_events`) as the record. A
 * summary written before a session was renewed, or a session that was
 * compacted, points here for what it left out — the Agent looks a thing up
 * instead of being handed the whole transcript again.
 *
 * Scope is the Run's own conversation and only its visible message path. A
 * Room's messages are shared by its members, and the Run already acts for a
 * person who may read them; the Agent events are those of threads in the same
 * conversation. Bodies are bounded: a search returns excerpts around the
 * match, a read returns whole messages up to a total budget and says when it
 * stopped. Nothing here writes, except that the personal Assistant's Session
 * records the Personal Space as a source when a reply drawing on it is given
 * back, with the Source dependencies that reply carries (`recordHistoryRelease`).
 */
const EXCERPT_RADIUS = 160;
const READ_TOTAL_CHARS = 24_000;
const READ_MESSAGE_CHARS = 8_000;

interface SearchInput {
  imported_session_id?: string;
  query: string;
  since?: string;
  until?: string;
  max_results: number;
}

interface ReadInput {
  imported_session_id?: string;
  after_record_id?: string;
  message_ids?: string[];
  since?: string;
  until?: string;
  max_messages: number;
}

interface SearchHit {
  kind: "message" | "agent_event";
  id: string;
  at: string;
  role: string | null;
  agent_id: string | null;
  excerpt: string;
  imported_session_id?: string;
}

interface ReadMessage {
  id: string;
  at: string;
  role: string;
  user_id: string | null;
  agent_id: string | null;
  content: string;
  imported_session_id?: string;
  truncated: boolean;
}

function historyTimeWindow(createdAt: "message.created_at" | "event.created_at"): string {
  return `
    AND ($4::timestamptz IS NULL OR ${createdAt} >= $4::timestamptz)
    AND CASE
      WHEN $5::text IS NULL THEN true
      WHEN length($5::text) = 10 THEN ${createdAt} < (($5::text::date + 1)::timestamp AT TIME ZONE 'UTC')
      ELSE ${createdAt} <= $5::text::timestamptz
    END`;
}

function historyStart(since: string | undefined): string | null {
  return since?.length === 10 ? `${since}T00:00:00Z` : since ?? null;
}

export class ConversationHistoryService {
  constructor(private readonly db: Queryable) {}

  /**
   * `personal`: the personal Assistant's own Session. Its replies written from
   * rows that may not reach this turn's model are left out, and tool activity
   * (whose results carry the rows of earlier reads) is never history.
   */
  async search(input: { spaceId: string; sessionId: string; request: SearchInput; personal?: PersonalHistoryFilter | null }): Promise<{ hits: SearchHit[]; truncated: boolean; runIds: (string | null)[] }> {
    const { spaceId, sessionId, request, personal } = input;
    const limit = request.max_results + 1;
    // Withheld records are left out before the limit, so a page of them never hides an older visible match.
    const withheldRuns = personal ? [...personal.runs] : null;
    const withheldAll = personal?.unattributed === "all";
    // A `LEGACY` Session's records are history only when written by a launch verified at its bind
    // (`historyRecordWithheld`): a reply's producing launch, an Agent event's own; a record naming none stays out.
    // An event names its launch by nonce; a reply by the digest of its producing launch (`output_ref`).
    const verified = personal?.verified ? [...personal.verified] : null;
    const verifiedRefs = personal ? verifiedOutputRefs(personal) : null;
    const keptSql = (alias: string, personRow: string, launch: string) => `($7::boolean IS NOT TRUE OR ${personRow} OR NOT (
      COALESCE(${alias}.run_id = ANY($8::text[]), false) OR $9::boolean
      OR ($10::text[] IS NOT NULL AND NOT COALESCE(${launch} = ANY($10::text[]), false))))`;
    const since = historyStart(request.since);
    const until = request.until ?? null;
    const pattern = `%${escapeLikePattern(request.query)}%`;
    const messages = await this.db.query<{ id: string; at: string; role: string; sender_agent_id: string | null; content: string; imported_session_id: string | null; run_id: string | null }>(
      `SELECT message.id, to_char(message.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, message.role, message.sender_agent_id, message.content,
              ${wholeImportIdSql("message")} AS imported_session_id, message.run_id
         FROM messages message
        WHERE message.space_id = $1 AND message.session_id = $2
          AND message.content ILIKE $3 ESCAPE '\\'
          ${historyTimeWindow("message.created_at")}
          AND ${visibleMessagePathSql({ alias: "message", spaceParam: "$1", sessionParam: "$2" })}
          AND ${keptSql("message", "message.role = 'user'", "message.metadata_json->>'output_ref'")}
        ORDER BY message.created_at DESC
        LIMIT $6`,
      [spaceId, sessionId, pattern, since, until, limit, !!personal, withheldRuns ?? [], withheldAll, verifiedRefs],
    );
    const events = await this.db.query<{ id: string; at: string; event_type: string; agent_id: string | null; text: string; run_id: string }>(
      `SELECT event.id, to_char(event.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, event.event_type, thread.agent_id,
              matched.text, event.run_id
         FROM host_thread_events event
         JOIN host_threads thread ON thread.id = event.host_task_thread_id
         CROSS JOIN LATERAL (
           SELECT candidate.text
             FROM (VALUES (1, event.text), (2, event.tool_input_summary), (3, event.tool_result_summary))
                  AS candidate(priority, text)
             WHERE candidate.text ILIKE $3 ESCAPE '\\'
             ORDER BY candidate.priority
             LIMIT 1
         ) matched
        WHERE thread.space_id = $1 AND thread.session_id = $2 AND thread.container_kind = 'conversation'
          AND event.event_type IN ('assistant_text', 'tool_activity_started', 'tool_activity_finished')
          AND ($7::boolean IS NOT TRUE OR event.event_type = 'assistant_text')
          AND ${keptSql("event", "false", "event.launch_id")}
          ${historyTimeWindow("event.created_at")}
        ORDER BY event.created_at DESC
        LIMIT $6`,
      [spaceId, sessionId, pattern, since, until, limit, !!personal, withheldRuns ?? [], withheldAll, verified],
    );
    const rows = [
      ...messages.rows.map(row => ({ at: row.at, run_id: row.role === "user" ? null : row.run_id, hit: {
        kind: "message" as const, id: row.id, at: row.at, role: row.role,
        agent_id: row.sender_agent_id, excerpt: excerpt(row.content, request.query),
        ...(row.imported_session_id ? { imported_session_id: row.imported_session_id } : {}),
      } })),
      ...events.rows.map(row => ({ at: row.at, run_id: row.run_id, hit: {
        kind: "agent_event" as const, id: row.id, at: row.at, role: row.event_type,
        agent_id: row.agent_id, excerpt: excerpt(row.text, request.query),
      } })),
    ].sort((left, right) => right.at.localeCompare(left.at));
    const page = rows.slice(0, request.max_results);
    return { hits: page.map(row => row.hit), truncated: rows.length > request.max_results, runIds: page.map(row => row.run_id) };
  }

  async read(input: { spaceId: string; sessionId: string; request: ReadInput; personal?: PersonalHistoryFilter | null }): Promise<{ messages: ReadMessage[]; truncated: boolean; runIds: (string | null)[] }> {
    const { spaceId, sessionId, request, personal } = input;
    if (request.after_record_id) throw new HttpError(422, "after_record_id requires imported_session_id");
    if (!request.message_ids?.length && !request.since && !request.until) {
      throw new HttpError(422, "conversation.read needs message_ids, or a since/until window");
    }
    const rows = await this.db.query<{ id: string; at: string; role: string; user_id: string | null; sender_agent_id: string | null; content: string; imported_session_id: string | null; run_id: string | null; output_ref: string | null }>(
      `SELECT message.id, to_char(message.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, message.role, message.user_id, message.sender_agent_id, message.content,
              ${wholeImportIdSql("message")} AS imported_session_id, message.run_id, message.metadata_json->>'output_ref' AS output_ref
         FROM messages message
        WHERE message.space_id = $1 AND message.session_id = $2
          AND ($3::text[] IS NULL OR message.id = ANY($3::text[]))
          ${historyTimeWindow("message.created_at")}
          AND ${visibleMessagePathSql({ alias: "message", spaceParam: "$1", sessionParam: "$2" })}
        ORDER BY message.path_depth ASC, message.id ASC
        LIMIT $6`,
      [spaceId, sessionId, request.message_ids?.length ? request.message_ids : null, historyStart(request.since), request.until ?? null, request.max_messages + 1],
    );
    const messages: ReadMessage[] = [];
    const runIds: (string | null)[] = [];
    let total = 0;
    let truncated = rows.rows.length > request.max_messages;
    for (const found of rows.rows.slice(0, request.max_messages)) {
      const withheld = !!personal && found.role !== "user" && historyRecordWithheld(personal, { runId: found.run_id, outputRef: found.output_ref });
      const row = withheld ? { ...found, content: PERSONAL_HISTORY_WITHHELD_TEXT } : found;
      if (total >= READ_TOTAL_CHARS) { truncated = true; break; }
      if (!withheld && found.role !== "user") runIds.push(found.run_id);
      const room = Math.min(READ_MESSAGE_CHARS, READ_TOTAL_CHARS - total);
      const content = row.content.length > room ? row.content.slice(0, room) : row.content;
      total += content.length;
      messages.push({
        id: row.id, at: row.at, role: row.role, user_id: row.user_id,
        agent_id: row.sender_agent_id, content,
        ...(row.imported_session_id ? { imported_session_id: row.imported_session_id } : {}),
        truncated: content.length < row.content.length,
      });
    }
    return { messages, truncated, runIds };
  }
}

export function registerConversationHistoryExecutors(
  executors: Map<SystemActionId, SystemActionExecutor>,
  config: ServerConfig,
  run: RunRecord,
): void {
  if (!config.databaseUrl || !run.session_id) return;
  const sessionId = run.session_id;
  const db = getDbPool(config.databaseUrl);
  const scope = { spaceId: run.space_id, sessionId, runId: run.id };
  executors.set("conversation.search" as SystemActionId, async (input) => {
    const request = input as SearchInput;
    if (request.imported_session_id) {
      const output = await readImportedConversationHistory(db, { ...scope, request: { ...request, imported_session_id: request.imported_session_id } });
      return {
        modelResult: { ok: true, tool: "conversation.search", ...output },
        summary: { tool_name: "conversation.search", ok: true, imported_session_id: request.imported_session_id, truncated: output.truncated },
      };
    }
    const { runIds: _released, ...output } = await personalHistory(db, config, run, (service, personal) => service.search({ ...scope, request, personal }));
    return {
      modelResult: { ok: true, tool: "conversation.search", ...output },
      summary: { tool_name: "conversation.search", ok: true, hit_count: output.hits.length, truncated: output.truncated },
    };
  });
  executors.set("conversation.read" as SystemActionId, async (input) => {
    const request = input as ReadInput;
    if (request.imported_session_id) {
      const output = await readImportedConversationHistory(db, { ...scope, request: { ...request, imported_session_id: request.imported_session_id } });
      return {
        modelResult: { ok: true, tool: "conversation.read", ...output },
        summary: { tool_name: "conversation.read", ok: true, imported_session_id: request.imported_session_id, truncated: output.truncated },
      };
    }
    const { runIds: _released, ...output } = await personalHistory(db, config, run, (service, personal) => service.read({ ...scope, request, personal }));
    return {
      modelResult: { ok: true, tool: "conversation.read", ...output },
      summary: { tool_name: "conversation.read", ok: true, message_count: output.messages.length, truncated: output.truncated },
    };
  });
}

/**
 * One history call in its own transaction. For the personal Assistant's
 * Session: its lock first, then only the Run's current launch, still running
 * and not stopped, may read (a stop committed first is seen; one after waits
 * for this commit); the filter is judged with the Personal Space's settings
 * pinned, and a released reply that drew on it is recorded as this Run's
 * source before the result leaves. A caller that went away commits nothing.
 */
async function personalHistory<T extends { runIds: (string | null)[] }>(
  db: Queryable, config: ServerConfig, run: RunRecord, call: (service: ConversationHistoryService, personal: PersonalHistoryFilter | null) => Promise<T>,
): Promise<T> {
  const caller = runToolRequest();
  return withQueryableTransaction(db, async tx => {
    const personal = await personalHistoryWithheldForRun(tx, run, tx => launchActive(tx, run, caller?.launchId ?? null, caller?.signal),
      async tx => {
        // Replies are judged for this launch: its Agent and where its model call goes (`launchDestinationFor`).
        const recorded = caller?.launchId ? await recordedLaunchRun(tx, run.space_id, run.id, { lock: true }) : null;
        return recorded && {
          agentId: recorded.agent_id, config,
          // The lease judged must still be this launch's when the given-back history commits.
          destination: launchDestinationFor(tx, recorded, { launchId: caller!.launchId!, providerId: recorded.model_provider_id }, { lock: true, guardCommit: true }),
        };
      });
    const output = await call(new ConversationHistoryService(tx), personal);
    if (personal) {
      await recordHistoryRelease(tx, personal, run, output.runIds);
      caller?.signal?.throwIfAborted();
    }
    return output;
  });
}

/** Whether `launchId` is the Run's current launch, running and not asked to stop; its rows held until commit. */
async function launchActive(tx: Queryable, run: RunRecord, launchId: string | null, signal?: AbortSignal): Promise<boolean> {
  if (!launchId || signal?.aborted) return false;
  const running = await tx.query("SELECT 1 FROM runs WHERE space_id=$1 AND id=$2 AND status='running' FOR SHARE", [run.space_id, run.id]);
  const { rows: [attempt] } = await tx.query<{ launch_id: string | null; status: string; cancel_requested_at: Date | null }>(
    `SELECT launch_id,status,cancel_requested_at FROM run_attempts
      WHERE space_id=$1 AND run_id=$2 ORDER BY attempt_number DESC LIMIT 1 FOR SHARE`, [run.space_id, run.id],
  );
  return !!running.rows.length && attempt?.launch_id === launchId && attempt.status === "running" && !attempt.cancel_requested_at && !signal?.aborted;
}

function excerpt(text: string, query: string): string {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, (index < 0 ? 0 : index) - EXCERPT_RADIUS);
  const end = Math.min(text.length, (index < 0 ? 0 : index) + query.length + EXCERPT_RADIUS);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}
