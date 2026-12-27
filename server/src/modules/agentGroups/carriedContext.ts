import { latestConversationSummary } from "./conversationSummaryRead.js";
import { cacheIsWarm, promptCacheTtl } from "../hosts/accountSelection.js";
import type { HostThread } from "../hosts/threadRepository.js";
import type { Queryable } from "../routeUtils/common.js";
import { contextResetAt, type ConversationAgent } from "../sessions/accountChoice.js";
import { loadHandoffText } from "./sessionHandoff.js";

export interface CarriedContext { summaryText: string | null; historyAfter: string | null }

/**
 * For the first turn of a thread that took over from an earlier one of the
 * same CLI: the latest summary the audience may read, and from when the
 * messages themselves are repeated. Null when nothing was taken over.
 */
export async function carriedContext(db: Queryable, input: ConversationAgent & {
  thread: Pick<HostThread, "id" | "runtime_key" | "vendor_session_id">; audience: readonly string[]; withoutSummary?: boolean;
}): Promise<CarriedContext | null> {
  if (input.thread.vendor_session_id) return null;
  const since = await contextResetAt(db, input);
  const earlier = await db.query(
    `SELECT 1 FROM host_threads thread JOIN runs run ON run.id = thread.last_run_id
      WHERE thread.space_id = $1 AND thread.session_id = $2 AND thread.agent_id = $3 AND thread.id <> $4
        AND thread.runtime_key = $5 AND thread.delegation_id IS NULL AND thread.status = 'closed' AND thread.pending_archive_at IS NULL
        AND ($6::timestamptz IS NULL OR run.created_at > $6::timestamptz) LIMIT 1`,
    [input.spaceId, input.sessionId, input.agentId, input.thread.id, input.thread.runtime_key, since],
  );
  if (!earlier.rows.length) return null;
  const summary = input.withoutSummary ? null : await latestConversationSummary(db, input, since);
  const summaryText = summary ? await loadHandoffText(db, input.spaceId, summary.id, input.audience) : null;
  return { summaryText, historyAfter: summaryText ? summary!.covers_until : since };
}

/**
 * The summary the next turn starts from instead of the long session, when the
 * session's last turn was that summary: always after "compact now", and after
 * an idle summary once the session's prompt cache has expired. While it is
 * warm the whole session is still the cheaper and fuller one to continue.
 */
export async function summaryToOpenFrom(
  db: Queryable, target: ConversationAgent, audience: readonly string[], now = new Date(),
): Promise<{ artifact_id: string; run_id: string; vendor_session_id: string } | null> {
  const row = (await db.query<{ artifact_id: string; run_id: string; vendor_session_id: string; compact: boolean; ended_at: Date | null; runtime_key: string; host_id: string }>(
    `SELECT summary.id AS artifact_id, run.id AS run_id, thread.vendor_session_id, run.ended_at, thread.runtime_key,
            thread.execution_host_id AS host_id,
            COALESCE(run.model_override_json->'handoff'->'compact' = 'true'::jsonb, false) AS compact
       FROM host_threads thread
       JOIN runs run ON run.id = thread.last_run_id AND run.space_id = thread.space_id AND run.status IN ('succeeded', 'degraded')
       JOIN artifacts summary ON summary.run_id = run.id AND summary.space_id = run.space_id AND summary.artifact_type = 'agent_handoff'
        AND summary.metadata_json->>'vendor_session_id' = thread.vendor_session_id
      WHERE thread.space_id = $1 AND thread.session_id = $2 AND thread.agent_id = $3 AND thread.container_kind = 'conversation'
        AND thread.delegation_id IS NULL AND thread.status = 'active'
        AND (run.model_override_json->'handoff'->'compact' = 'true'::jsonb OR run.model_override_json->'handoff'->'idle' = 'true'::jsonb)
      ORDER BY summary.created_at DESC LIMIT 1`,
    [target.spaceId, target.sessionId, target.agentId],
  )).rows[0];
  if (!row || (!row.compact && cacheIsWarm(row.ended_at, await promptCacheTtl(db, row.runtime_key, row.host_id), now))) return null;
  if (!await loadHandoffText(db, target.spaceId, row.artifact_id, audience)) return null;
  return { artifact_id: row.artifact_id, run_id: row.run_id, vendor_session_id: row.vendor_session_id };
}
