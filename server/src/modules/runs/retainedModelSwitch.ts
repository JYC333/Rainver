import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import type { Queryable } from "../routeUtils/common.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";
import type { RunRecord } from "./runRepositoryTypes.js";

/** A retained session needs known, low context occupancy before changing models. */
export async function canSwitchRetainedSessionModel(db: Queryable, threadId: string | null | undefined, resumeSessionId: string): Promise<boolean> {
  const thread = threadId ? await new PgHostThreadRepository(db).getById(threadId) : null;
  return thread?.vendor_session_id === resumeSessionId
    && thread.context_tokens !== null && thread.context_window_tokens !== null
    && thread.context_tokens <= Math.min(4096, thread.context_window_tokens / 4);
}

/**
 * Whether this retained session last worked on exactly this model, so that asking for it is no switch. A runtime may
 * open a resumed session on its own configured model (Codex resumes a thread without naming one) and report that: the
 * session's model then has to be set again, not refused. The evidence is what the runtime reported to the last launch
 * on the thread that sent a prompt; a launch that failed before its prompt reported nothing and is passed over. That
 * launch must have been in this session, on the Host's own login, and without the runtime having fallen back.
 *
 * A runtime with model aliases is left to its controller: the same alias can stand for another model today.
 */
async function sessionLastRanOnModel(
  db: Queryable, run: Pick<RunRecord, "space_id" | "host_task_thread_id">, resumeSessionId: string, model: string,
): Promise<boolean> {
  if (!run.host_task_thread_id) return false;
  const last = (await db.query<{ runtime_key: string; same: boolean }>(
    `SELECT thread.runtime_key,
            (previous.model_override_json->>'runtime_reported_model' = $4 AND previous.model_provider_id IS NULL
             AND NOT (previous.model_override_json ? 'runtime_model_fallback')
             AND (COALESCE(previous.model_override_json#>>'{host_thread,runtime_session_id}', '') = $3
                  OR EXISTS (SELECT 1 FROM token_usage_events used WHERE used.space_id = previous.space_id
                              AND used.run_id = previous.id AND used.external_session_id = $3))) AS same
       FROM host_threads thread
       JOIN runs previous ON previous.space_id = thread.space_id AND previous.host_task_thread_id = thread.id
       JOIN LATERAL (SELECT max(attempt.created_at) AS at FROM run_attempts attempt
                      WHERE attempt.space_id = previous.space_id AND attempt.run_id = previous.id
                        AND attempt.launch_id IS NOT NULL) launch ON launch.at IS NOT NULL
      WHERE thread.space_id = $1 AND thread.id = $2 AND thread.vendor_session_id = $3
        AND previous.model_override_json->>'runtime_reported_model' IS NOT NULL
      ORDER BY launch.at DESC, previous.id DESC LIMIT 1`,
    [run.space_id, run.host_task_thread_id, resumeSessionId, model],
  )).rows[0];
  return last?.same === true && getRuntimeAdapterSpec(last.runtime_key)?.model.acp_model_aliases !== true;
}

/**
 * Whether a resumed conversation session may be set to the model this Run asks for. A person's chat switch is
 * explicit. An unattended switch keeps the cost guard, and going back to the model the session already ran on is no
 * switch. `requestedModel` is null when the Run asks for no particular one.
 */
export async function canApplyConversationModel(
  db: Queryable,
  run: Pick<RunRecord, "space_id" | "trigger_origin" | "delegation_id" | "model_override_json" | "host_task_thread_id">,
  resumeSessionId: string,
  requestedModel: string | null,
): Promise<boolean> {
  const model = run.model_override_json as { wechat_reply?: boolean; wechat_personal_reply?: boolean } | null;
  if (run.trigger_origin === "manual" && !run.delegation_id && model?.wechat_reply !== true && model?.wechat_personal_reply !== true) return true;
  return await canSwitchRetainedSessionModel(db, run.host_task_thread_id, resumeSessionId)
    || (requestedModel !== null && await sessionLastRanOnModel(db, run, resumeSessionId, requestedModel));
}
