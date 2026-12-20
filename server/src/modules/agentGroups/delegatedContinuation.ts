import { LARGE_CONTEXT_TOKENS } from "./handoffBudget.js";
import { workspaceContributorsReadableSql } from "../projectFolders/workspaceContributors.js";
import { visibleMessagePathSql } from "../sessions/messagePath.js";
import { createHash } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { delegatedFramingSummary } from "../runs/contextTaint.js";

// A Room child is selected_users even when its only private input is its
// own framing. Require the complete current proof, including the absence of
// plugin reads. Missing, malformed and future summaries all fail closed.
function safeContext(alias: "previous" | "history"): string {
  return `(${alias}.has_context_taint = false AND ${alias}.context_taint_json IS NULL
    OR (${alias}.visibility = 'selected_users' AND ${alias}.owner_user_id = $7
      AND ${alias}.instructed_by_user_id = $7 AND ${alias}.parent_run_id = $3
      AND ${alias}.has_context_taint AND ${alias}.context_taint_json = $20::jsonb)) IS TRUE`;
}

export function delegationAudienceDigest(userIds: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...new Set(userIds)].sort())).digest("hex");
}

interface Continuation {
  thread_id: string | null;
  old_commit: string;
  workspace_id: string;
  generation: number;
  aged_cache: boolean;
}

/** Check a completed sibling's saved basis, then lock any reusable session. */
export async function lockDelegatedContinuation(
  db: Queryable,
  input: {
    previousRunId: string;
    spaceId: string;
    parentRunId: string;
    sessionId: string;
    agentId: string;
    agentVersionId: string;
    userId: string;
    profileId: string;
    hostId: string;
    locationId: string;
    runtimeKey: string;
    installation: string;
    config: unknown;
    granteeIds: readonly string[];
    audienceDigest: string;
    identityDigest: string;
  } & ({ access: "read" } | {
    access: "write";
    modelName: string | null;
    runtimeConfig: Record<string, unknown>;
    runtimePolicy: Record<string, unknown>;
    contextPolicy: Record<string, unknown>;
  }),
): Promise<Continuation | null> {
  const { runtime_installation: _installation, ...runtimeConfig } = input.access === "write" ? input.runtimeConfig : {};
  const profile = input.access === "write" ? [input.modelName, runtimeConfig, input.runtimePolicy] : null;
  const result = await db.query<Continuation>(`
    SELECT CASE WHEN thread.status = 'active'
                AND thread.last_run_id = previous.id AND thread.dispatch_lock_id IS NULL
                AND thread.vendor_session_id IS NOT NULL
                AND NOT (thread.retired_vendor_session_ids ? thread.vendor_session_id)
                AND thread.identity_digest = $16 AND thread.identity_digest_run_id IS NOT NULL
                AND (thread.identity_digest_run_id = previous.id OR
                  (previous.model_override_json#>>'{host_thread,identity_sent}' = 'false'
                   AND previous.model_override_json#>>'{host_thread,identity_digest}' = $16
                   AND previous.model_override_json#>>'{host_thread,runtime_session_id}' = thread.vendor_session_id))
                AND thread.pending_archive_at IS NULL AND thread.handoff_artifact_id IS NULL
                AND thread.context_tokens BETWEEN 1 AND thread.context_window_tokens / 4
                THEN thread.id END AS thread_id,
           CASE WHEN thread.runtime_key='claude_code' AND thread.context_tokens >= $21
                AND thread.last_run_id=previous.id AND thread.vendor_session_id IS NOT NULL
             THEN EXISTS (
               SELECT 1 FROM token_usage_events u
                WHERE u.space_id=previous.space_id AND u.run_id=previous.id AND u.runtime_key=thread.runtime_key
                  AND u.source_type='local_run' AND u.execution_channel='local_cli' AND u.usage_accuracy='provider_reported'
                  AND u.external_session_id=thread.vendor_session_id AND u.dimensions_json->>'run_outcome'='succeeded'
                  AND previous.ended_at <= now() - CASE u.metadata_json#>>'{cli_usage,cache_ttl_seconds}'
                    WHEN '3600' THEN interval '54 minutes' WHEN '300' THEN interval '5 minutes' END
             ) ELSE false END AS aged_cache,
           COALESCE(review.expected_commit, saved.checkpoint_commit) AS old_commit,
           workspace.id AS workspace_id, workspace.generation
      FROM runs previous
      JOIN run_delegations delegation ON delegation.id = previous.delegation_id AND delegation.space_id = previous.space_id
      JOIN host_threads thread ON thread.id = previous.host_task_thread_id AND thread.space_id = previous.space_id
      JOIN execution_workspace_runs parent ON parent.run_id = previous.parent_run_id AND parent.space_id = previous.space_id
        AND parent.access_mode = 'write'
      JOIN execution_workspaces workspace ON workspace.id = parent.workspace_id AND workspace.space_id = parent.space_id
        AND workspace.owner_kind = 'conversation' AND workspace.session_id = $4
        AND workspace.workspace_location_id = $10 AND workspace.execution_host_id = $9
      LEFT JOIN execution_workspace_reviews review ON $17 = 'read' AND review.run_id = previous.id
        AND review.space_id = previous.space_id AND review.workspace_id = workspace.id
      LEFT JOIN execution_workspace_runs saved ON $17 = 'write' AND saved.run_id = previous.id
        AND saved.space_id = previous.space_id AND saved.workspace_id = workspace.id
        AND saved.change_set_id = parent.change_set_id AND saved.access_mode = 'write'
      LEFT JOIN workspace_change_sets batch ON batch.id = saved.change_set_id AND batch.space_id = saved.space_id
     WHERE previous.id = $1 AND previous.space_id = $2 AND previous.parent_run_id = $3 AND previous.session_id = $4
       AND previous.agent_id = $5 AND previous.agent_version_id = $6 AND previous.instructed_by_user_id = $7
       AND previous.runtime_profile_id = $8 AND previous.model_provider_id IS NULL
       AND previous.status = 'succeeded' AND previous.delegation_id IS NOT NULL AND ${safeContext("previous")}
       AND previous.contract_snapshot_json->>'workspace_access' = $17
       AND previous.model_override_json->(CASE WHEN $17 = 'read' THEN 'delegated_review' ELSE 'delegated_write' END)->>'audience_digest' = $15
       AND COALESCE(previous.model_override_json->'workspace_access', '[]'::jsonb) = '[]'::jsonb
       AND COALESCE(previous.model_override_json->'acp_session_config', '[]'::jsonb) = $13::jsonb
       AND workspace.state = 'ready'
       AND (($17 = 'read' AND review.state = 'verified' AND review.observed_commit = review.expected_commit
             AND workspace.generation = review.generation AND review.workspace_location_id = $10)
         OR ($17 = 'write' AND saved.checkpoint_state = 'saved' AND saved.checkpoint_commit IS NOT NULL
             AND parent.checkpoint_state = 'saved' AND batch.state = 'open' AND batch.generation = workspace.generation
             AND COALESCE(delegation.context_policy_json, '{}'::jsonb) = $19::jsonb
             AND previous.runtime_profile_snapshot_json->>'backend_mode' = 'runtime_native'
             AND previous.runtime_profile_snapshot_json->>'runtime_installation' = $12
             AND jsonb_build_array(previous.runtime_profile_snapshot_json->'model_name',
                   (previous.runtime_profile_snapshot_json->'runtime_config_json') - 'runtime_installation',
                   previous.runtime_profile_snapshot_json->'runtime_policy_json') = $18::jsonb))
       AND thread.agent_id = $5 AND thread.session_id = $4 AND thread.last_session_id = $4
       AND thread.execution_host_id = $9 AND thread.workspace_mode = 'location'
       AND thread.workspace_location_id = $10
       AND thread.runtime_key = $11 AND thread.runtime_installation = $12
       AND thread.container_kind = 'conversation' AND thread.delegation_id IS NOT NULL
       AND thread.execution_workspace_json->>'id' = workspace.id
       AND thread.execution_workspace_json->>'generation' = workspace.generation::text
       AND ARRAY(SELECT DISTINCT grant_row.grantee_user_id::text FROM content_access_grants grant_row
                  WHERE grant_row.space_id = previous.space_id AND grant_row.resource_type = 'run'
                    AND grant_row.resource_id = previous.id AND grant_row.revoked_at IS NULL
                    AND grant_row.access_level = 'full' ORDER BY 1)
           = ARRAY(SELECT DISTINCT user_id FROM unnest($14::text[]) AS ids(user_id) ORDER BY 1)
       AND NOT EXISTS (
         SELECT 1 FROM runs history WHERE history.host_task_thread_id = thread.id AND history.space_id = previous.space_id
           AND history.id <> previous.id AND (history.started_at IS NOT NULL OR history.has_context_taint)
           AND (NOT (${safeContext("history")}) OR
             ARRAY(SELECT DISTINCT history_grant.grantee_user_id::text FROM content_access_grants history_grant
                     WHERE history_grant.space_id = history.space_id AND history_grant.resource_type = 'run'
                       AND history_grant.resource_id = history.id AND history_grant.revoked_at IS NULL
                       AND history_grant.access_level = 'full' ORDER BY 1)
               <> ARRAY(SELECT DISTINCT user_id FROM unnest($14::text[]) AS ids(user_id) ORDER BY 1)))
     FOR UPDATE OF thread`, [
    input.previousRunId, input.spaceId, input.parentRunId, input.sessionId, input.agentId, input.agentVersionId,
    input.userId, input.profileId, input.hostId, input.locationId, input.runtimeKey, input.installation,
    JSON.stringify(input.config), input.granteeIds, input.audienceDigest, input.identityDigest,
    input.access, JSON.stringify(profile), JSON.stringify(input.access === "write" ? input.contextPolicy : {}), JSON.stringify(delegatedFramingSummary(input.userId)),
    LARGE_CONTEXT_TOKENS,
  ]);
  const candidate = result.rows[0];
  // Decide on the next authorized delegation. Rainver closes the ACP process
  // at settlement, so there is no idle session to compact in the background.
  if (candidate?.aged_cache) candidate.thread_id = null;
  return candidate && (input.access === "write" || candidate.thread_id) ? candidate : null;
}

/** Follow a specific writer or the last writer for an admitted collaboration.
 * Across coordinator Runs only the saved checkpoint/report can travel. The
 * new coordinator must still own the same open workspace batch (ADR 0029).
 * Never infer a task from text, time proximity or the last Agent in a Room. */
export async function resolveWriterSource(db: Queryable, input: {
  space: string; session: string; parent: string; writer: string; user: string;
  requested?: string; task?: string;
}) {
  if (!input.task && !input.requested) return null;
  const source = (await db.query<{ id: string; parent_run_id: string }>(
    `SELECT child.id, child.parent_run_id
       FROM runs current_parent
       JOIN runs child ON child.space_id=current_parent.space_id AND child.session_id=current_parent.session_id
       JOIN run_delegations d ON d.space_id=child.space_id AND d.id=child.delegation_id
         AND d.requesting_agent_id=current_parent.agent_id AND d.parent_run_id=child.parent_run_id
       JOIN runs prior_parent ON prior_parent.space_id=child.space_id AND prior_parent.id=child.parent_run_id
         AND prior_parent.session_id=current_parent.session_id AND prior_parent.agent_id=current_parent.agent_id
         AND prior_parent.agent_version_id=current_parent.agent_version_id AND prior_parent.project_id=current_parent.project_id
       JOIN execution_workspace_runs owner_binding ON owner_binding.run_id=current_parent.id
         AND owner_binding.space_id=current_parent.space_id AND owner_binding.access_mode='write'
         AND owner_binding.checkpoint_state='saved'
       JOIN execution_workspace_runs saved ON saved.space_id=child.space_id AND saved.run_id=child.id
         AND saved.workspace_id=owner_binding.workspace_id AND saved.change_set_id=owner_binding.change_set_id
         AND saved.access_mode='write' AND saved.checkpoint_state='saved'
       JOIN workspace_change_sets batch ON batch.id=saved.change_set_id AND batch.space_id=child.space_id AND batch.state='open'
      WHERE current_parent.id=$1 AND current_parent.space_id=$2 AND current_parent.session_id=$3
        AND child.agent_id=$4 AND current_parent.instructed_by_user_id=$5 AND prior_parent.instructed_by_user_id=$5
        AND child.instructed_by_user_id=$5 AND child.status='succeeded'
        AND ($6::text IS NULL OR child.id=$6)
        AND ($7::text IS NULL OR (d.budget_json->>'collaboration_task_id'=$7
          AND child.model_override_json#>>'{delegated_write,task_id}'=$7))
        AND ${workspaceContributorsReadableSql("batch", "$5")}
        AND (prior_parent.id=current_parent.id OR (
          prior_parent.status='succeeded' AND prior_parent.created_at<current_parent.created_at
          AND EXISTS (SELECT 1 FROM messages trigger_message WHERE trigger_message.session_id=$3
            AND trigger_message.space_id=$2 AND trigger_message.id=prior_parent.model_override_json#>>'{chat_turn,user_message_id}'
            AND ${visibleMessagePathSql({alias:"trigger_message",spaceParam:"$2",sessionParam:"$3"})})))
      ORDER BY child.ended_at DESC NULLS LAST,child.id DESC LIMIT 1`,
    [input.parent, input.space, input.session, input.writer, input.user, input.requested ?? null, input.task ?? null],
  )).rows[0];
  return source ?? null;
}
