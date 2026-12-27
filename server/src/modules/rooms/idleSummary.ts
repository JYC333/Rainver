import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import { conversationModel, loadAccountStates, promptCacheTtl } from "../hosts/accountSelection.js";
import { isStale } from "../hosts/liveness.js";
import { idleSummarySetting } from "../sessions/accountChoice.js";
import { IDLE_SUMMARY_MIN_TTL_SECONDS } from "./conversationAgentAccounts.js";
import { RoomService } from "./service.js";

/**
 * Before a long idle session's prompt cache expires, the Agent writes a
 * summary of it while reading it is still cheap (`modules/rooms.md`, "Idle
 * summary"). Off until the Host's owner turns it on. The summary is Rainver's
 * Artifact; the next turn starts from it only if the cache has expired by
 * then (`agentGroups/carriedContext.ts`), and no message is changed.
 */
/** Leave the summary turn this long to reach the vendor before the cache goes. */
const LATEST_BEFORE_EXPIRY_MS = 2 * 60_000;
const EARLIEST_BEFORE_EXPIRY_MS = 5 * 60_000;
/** An account this full keeps what is left for the person's own turns. */
const MAX_USED_PCT = 90;

/** Whether an idle summary is due: near the end of the cache's life, never after it. */
export function idleSummaryDue(lastRunEndedAt: string | Date, ttlSeconds: number, now: Date): boolean {
  const ttl = ttlSeconds * 1000, idle = now.getTime() - new Date(lastRunEndedAt).getTime();
  return idle >= Math.min(ttl * 0.9, ttl - EARLIEST_BEFORE_EXPIRY_MS) && idle < ttl - LATEST_BEFORE_EXPIRY_MS;
}

interface Candidate {
  space_id: string; session_id: string; room_id: string; agent_id: string; user_id: string; host_id: string;
  runtime_key: string; runtime_installation: string; capabilities_json: unknown; last_heartbeat_at: string | null;
  context_tokens: number; ended_at: Date;
}

export async function summarizeIdleConversations(
  pool: Pool, config: ServerConfig,
  options: { now?: Date; onError?: (sessionId: string, error: unknown) => void; rooms?: Pick<RoomService, "summarizeAgentContext"> } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const candidates = (await pool.query<Candidate>(
    `SELECT thread.space_id, thread.session_id, session.room_id, thread.agent_id, host.owner_user_id AS user_id, host.id AS host_id,
            thread.runtime_key, thread.runtime_installation, host.capabilities_json, host.last_heartbeat_at, thread.context_tokens, run.ended_at
       FROM host_threads thread
       JOIN runs run ON run.id = thread.last_run_id AND run.space_id = thread.space_id
       JOIN hosts host ON host.id = thread.execution_host_id AND host.status = 'online' AND host.owner_user_id IS NOT NULL
       JOIN sessions session ON session.id = thread.session_id AND session.space_id = thread.space_id AND session.status = 'active' AND session.room_id IS NOT NULL
       JOIN session_conversation_backends binding ON binding.space_id = thread.space_id AND binding.session_id = thread.session_id
        AND binding.agent_id = thread.agent_id AND binding.participating AND binding.backend_mode_snapshot = 'runtime_native'
      WHERE thread.container_kind = 'conversation' AND thread.delegation_id IS NULL AND thread.status = 'active'
        AND thread.vendor_session_id IS NOT NULL AND thread.dispatch_lock_id IS NULL AND thread.context_tokens >= 10000
        AND run.status IN ('succeeded', 'degraded') AND run.ended_at > $1::timestamptz - interval '3 hours'
        AND run.model_override_json->'chat_turn'->>'kind' IS DISTINCT FROM 'handoff'
        -- The person's own conversation: their last instruction, on their own login.
        AND run.instructed_by_user_id = host.owner_user_id
        AND NOT EXISTS (SELECT 1 FROM runs active WHERE active.space_id = thread.space_id AND active.session_id = thread.session_id
          AND active.status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency'))
        AND NOT EXISTS (SELECT 1 FROM messages asked WHERE asked.space_id = thread.space_id AND asked.run_id = run.id
          AND asked.metadata_json->'awaiting_answer' = 'true'::jsonb)
      ORDER BY run.ended_at LIMIT 500`,
    [now.toISOString()],
  )).rows;
  const rooms = options.rooms ?? new RoomService(config, pool);
  let written = 0;
  for (const candidate of candidates) {
    try {
      if (isStale(candidate.last_heartbeat_at)) continue;
      const ttl = await promptCacheTtl(pool, candidate.runtime_key, candidate.host_id);
      if (ttl === null || ttl < IDLE_SUMMARY_MIN_TTL_SECONDS || !idleSummaryDue(candidate.ended_at, ttl, now)) continue;
      const target = { spaceId: candidate.space_id, sessionId: candidate.session_id, agentId: candidate.agent_id };
      const { setting } = await idleSummarySetting(pool, { ...target, hostId: candidate.host_id, runtimeKey: candidate.runtime_key }, candidate.user_id);
      if (!setting.enabled || candidate.context_tokens < setting.min_tokens) continue;
      const { model } = await conversationModel(pool, target, candidate.capabilities_json, candidate.runtime_key, candidate.runtime_installation);
      const account = (await loadAccountStates(pool, { target, hostId: candidate.host_id, runtimeKey: candidate.runtime_key,
        installation: candidate.runtime_installation, capabilities: candidate.capabilities_json, model, now }))
        .find(state => state.installation === candidate.runtime_installation);
      if (!account?.usable || (account.used ?? 0) >= MAX_USED_PCT) continue;
      await rooms.summarizeAgentContext({ spaceId: candidate.space_id, userId: candidate.user_id }, candidate.room_id, candidate.agent_id,
        { sessionId: candidate.session_id, idle: true });
      written += 1;
    } catch (error) {
      options.onError?.(candidate.session_id, error);
    }
  }
  return written;
}
