import type { ServerConfig } from "../../config.js";
import { LARGE_CONTEXT_TOKENS } from "../agentGroups/handoffBudget.js";
import { prepareRoomPrompt } from "../agentGroups/roomPrompt.js";
import { lockScopedNoteSession, refreshLockedScopedResume } from "../agents/scopedNoteContext.js";
import { hostThreadDispatchInputs } from "../hosts/threadDispatchInputs.js";
import { conversationAgentParticipatesSql } from "../rooms/agentUsageSql.js";
import type { Queryable } from "../routeUtils/common.js";
import type { AgentRunRecord } from "./repository.js";
import { recordValue } from "./runRepositoryHelpers.js";

/** Called only inside claimRunExecution, after the Room and conversation
 * authority locks. A failed or deferred claim rolls back the entire decision. */
export async function prepareQueuedRoomResume(
  db: Queryable, run: AgentRunRecord, roomId: string | null, config?: ServerConfig,
): Promise<boolean> {
  const { thread_id: threadId, resume_session_id: vendor } = hostThreadDispatchInputs(run);
  const override = recordValue(run.model_override_json);
  const turn = recordValue(override.chat_turn);
  const pending = recordValue(recordValue(override.host_thread).pending_room_prompt);
  if (!threadId || !vendor || !roomId || !run.session_id || !run.agent_id
    || override.execution_mode !== "room_conversation.v1" || turn.room_id !== roomId
    || turn.session_id !== run.session_id || turn.agent_id !== run.agent_id
    || typeof turn.user_message_id !== "string" || typeof pending.title !== "string"
    || (pending.project_context !== null && typeof pending.project_context !== "string")) {
    throw new Error("Invalid queued Room resume");
  }

  const thread = (await db.query<{ identity_digest: string | null; context_tokens: number | null }>(
    `SELECT identity_digest, context_tokens FROM host_threads
      WHERE space_id=$1 AND id=$2 AND session_id=$3 AND agent_id=$4 AND dispatch_lock_id=$5
        AND vendor_session_id=$6 AND status='active' AND container_kind='conversation'
      FOR NO KEY UPDATE`, [run.space_id, threadId, run.session_id, run.agent_id, run.id, vendor],
  )).rows[0];
  await lockScopedNoteSession(db, run);
  // Serialize with cancellation and sibling results. Never adopt a newer
  // thread pointer or overwrite a suffix added while this Run was waiting.
  const locked = (await db.query<{ prompt: string | null; same_resume: boolean }>(
    `SELECT prompt, (host_task_thread_id=$3 AND model_override_json #>> '{host_thread,runtime_session_id}'=$4
            AND model_override_json #> '{host_thread,pending_room_prompt}' IS NOT NULL) AS same_resume
       FROM runs WHERE space_id=$1 AND id=$2 AND status='queued' AND execution_kind='agent'
         AND NOT (COALESCE(output_json,'{}'::jsonb) ? 'waiting_for_quota')
         AND ${conversationAgentParticipatesSql("runs.space_id", "runs.session_id", "runs.agent_id")}
       FOR UPDATE`, [run.space_id, run.id, threadId, vendor],
  )).rows[0];
  if (!locked) return false;
  if (!thread || !locked.same_resume) throw new Error("Room thread changed before execution");

  const fresh = await refreshLockedScopedResume(db, run, threadId, vendor, config);
  const { context, identity, historyOmitted } = await prepareRoomPrompt(db, {
    spaceId: run.space_id, agentId: run.agent_id, roomId, sessionId: run.session_id,
    currentMessageId: turn.user_message_id, threadId, threadDigest: thread.identity_digest,
    resume: !fresh, title: pending.title, compactIncrement: (thread.context_tokens ?? 0) >= LARGE_CONTEXT_TOKENS,
  });
  const prompt = [fresh ? pending.project_context : null, context, locked.prompt].filter(Boolean).join("\n\n");
  await db.query(
    `UPDATE runs SET prompt=$3, model_override_json=jsonb_set(model_override_json,'{host_thread}',
       ((model_override_json->'host_thread') - 'pending_room_prompt'::text)
       || jsonb_build_object('identity_digest',$4::text,'identity_sent',$5::boolean)
       || CASE WHEN $6::int>0 THEN jsonb_build_object('history_omitted_messages',$6::int) ELSE '{}'::jsonb END)
     WHERE space_id=$1 AND id=$2`, [run.space_id, run.id, prompt, identity.digest, identity.sent, historyOmitted],
  );
  return true;
}

/** The first placement may fork after a continuation was requested. Omit
 * the prefix only on the exact claimed session in the same reserved tree.
 * Keep the canonical prompt intact for any later fresh attempt. */
export async function checkDelegatedStandingContext(db: Queryable, run: AgentRunRecord): Promise<void> {
  const override = recordValue(run.model_override_json);
  const host = recordValue(override.host_thread);
  if (!host.identity_prefix_chars) return;
  const write = recordValue(override.delegated_write);
  const review = recordValue(override.delegated_review);
  const inherited = recordValue(write.resume_workspace);
  const held = host.runtime_session_id && !host.runtime_session_launch && (await db.query(
    `SELECT 1 FROM host_threads t
       JOIN execution_workspaces w ON w.space_id=t.space_id AND w.id=t.execution_workspace_json->>'id'
         AND w.generation::text=t.execution_workspace_json->>'generation' AND w.state='ready'
      WHERE t.space_id=$1 AND t.id=$2 AND t.dispatch_lock_id=$3 AND t.vendor_session_id=$4
        AND t.identity_digest=$5 AND t.status='active' AND t.last_run_id=$3
        AND NOT (t.retired_vendor_session_ids ? t.vendor_session_id)
        AND ((w.id=$6 AND w.generation=$7 AND EXISTS (
          SELECT 1 FROM execution_workspace_runs b WHERE b.space_id=$1 AND b.run_id=$3
            AND b.workspace_id=w.id AND b.access_mode='write'))
          OR ($8 AND EXISTS (SELECT 1 FROM execution_workspace_reviews b
            WHERE b.space_id=$1 AND b.run_id=$3 AND b.workspace_id=w.id AND b.generation=w.generation)))
      FOR NO KEY UPDATE OF t`,
    [run.space_id, run.host_task_thread_id, run.id, host.runtime_session_id, host.identity_digest,
      inherited.id ?? null, inherited.generation ?? null,
      review.session === "resume_requested"],
  )).rows.length > 0;
  if (host.identity_sent !== !held) {
    await db.query(`UPDATE runs SET model_override_json=jsonb_set(model_override_json,
      '{host_thread,identity_sent}',to_jsonb($3::boolean)) WHERE space_id=$1 AND id=$2 AND status='queued'`,
    [run.space_id, run.id, !held]);
  }
}
