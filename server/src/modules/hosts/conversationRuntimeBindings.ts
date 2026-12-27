import { canSwitchRetainedSessionModel } from "../runs/retainedModelSwitch.js";
import { clearRetainedContext } from "../agents/retainedModelContext.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { ConversationTurnInProgressError } from "../sessions/conversationRuntimeSessionRepository.js";
import { PgConversationExecutionContextRepository } from "../sessions/executionContextRepository.js";
import type { ResolvedConversationBackend } from "../sessions/conversationBackendRepository.js";
import { PgHostThreadRepository } from "./threadRepository.js";

/**
 * Reconcile the execution thread for an admitted, claimed WeChat personal turn.
 * Keep the Session and its messages on the control plane. Never carry a
 * vendor session or managed workspace between Hosts.
 */
export async function reconcileWechatPersonalRuntime(db: Queryable, input: {
  spaceId: string; sessionId: string; agentId: string;
  backend: ResolvedConversationBackend;
  backendChanged: boolean;
  requestedModel: string;
}) {
  const { spaceId, sessionId, agentId, backend } = input;
  if (!backend.execution_host_id || backend.workspace_mode !== 'managed' || backend.workspace_location_id) {
    throw new HttpError(409, 'WeChat personal chat requires a managed Host backend');
  }
  const threads = new PgHostThreadRepository(db);
  const thread = await threads.getForConversationAgent(spaceId, sessionId, agentId);
  if (thread && (input.backendChanged || thread.execution_host_id !== backend.execution_host_id
    || thread.runtime_key !== backend.runtime_key || thread.runtime_installation !== backend.runtime_installation
    || thread.workspace_mode !== backend.workspace_mode || thread.workspace_location_id !== backend.workspace_location_id)) {
    if (!await threads.closeForRuntimeReplacement(thread.id)) throw new ConversationTurnInProgressError();
    // The new session starts with nothing retained: the received list starts empty with it.
    await clearRetainedContext(db, sessionId);
  } else if (thread?.runtime_key === "opencode" && thread.vendor_session_id && thread.last_run_id) {
    const last = (await db.query<{ model: string | null; unavailable: boolean }>(
      `SELECT COALESCE(model_override_json->>'wechat_reply_model_evidence', (
          SELECT option->>'value' FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(model_override_json->'acp_session_config')='array'
              THEN model_override_json->'acp_session_config' ELSE '[]'::jsonb END
          ) option WHERE option->>'category'='model' LIMIT 1
        )) AS model,
        error_json->>'error_text' = 'OpenCode ACP did not advertise the selected WeChat reply model' AS unavailable
        FROM runs WHERE id=$1 AND space_id=$2 AND model_override_json->'wechat_personal_reply'='true'::jsonb`,
      [thread.last_run_id, spaceId],
    )).rows[0];
    if (last?.unavailable || (last?.model && last.model !== input.requestedModel
      && !await canSwitchRetainedSessionModel(db, thread.id, thread.vendor_session_id))) {
      // This turn already owns the conversation claim. Retire only its settled
      // vendor session; fresh dispatch loads history from the Rainver Session.
      if (thread.dispatch_lock_id || !await threads.resetConversationAgent(thread.id, thread.vendor_session_id)) {
        throw new ConversationTurnInProgressError();
      }
      await clearRetainedContext(db, sessionId);
    }
  }
  await new PgConversationExecutionContextRepository(db).moveWechatPersonalManagedHost(spaceId, sessionId, backend.execution_host_id);
}
