import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import type { Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "./runRepositoryTypes.js";

/** A retained session needs known, low context occupancy before changing models. */
export async function canSwitchRetainedSessionModel(db: Queryable, threadId: string | null | undefined, resumeSessionId: string): Promise<boolean> {
  const thread = threadId ? await new PgHostThreadRepository(db).getById(threadId) : null;
  return thread?.vendor_session_id === resumeSessionId
    && thread.context_tokens !== null && thread.context_window_tokens !== null
    && thread.context_tokens <= Math.min(4096, thread.context_window_tokens / 4);
}

/** A person's chat switch is explicit. Unattended switches keep the cost guard. */
export async function canApplyConversationModel(
  db: Queryable, run: Pick<RunRecord, "trigger_origin" | "delegation_id" | "model_override_json" | "host_task_thread_id">,
  resumeSessionId: string,
): Promise<boolean> {
  const model = run.model_override_json as { wechat_reply?: boolean; wechat_personal_reply?: boolean } | null;
  if (run.trigger_origin === "manual" && !run.delegation_id && model?.wechat_reply !== true && model?.wechat_personal_reply !== true) return true;
  return canSwitchRetainedSessionModel(db, run.host_task_thread_id, resumeSessionId);
}
