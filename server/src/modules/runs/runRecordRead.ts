import { contentAccessLevelSql, runRowReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { summarizeRunUsage } from '../usage/runUsage.js';
import type { Queryable, RunAttemptRecord, RunRecord, VisibleRunRecord } from './runRepositoryTypes.js';

/** What a read of whole Runs selects (`getRun`, `getVisibleRuns`), with each Run's Agent name and version prompt. */
export const RUN_READ_COLUMNS = `r.id, r.space_id, r.agent_id, r.agent_version_id,
              r.execution_kind, r.runtime_key,
              a.name AS agent_name,
              r.run_role, r.requested_runtime_profile_id,
              r.runtime_profile_id, r.runtime_profile_selection_source,
              av.system_prompt AS system_prompt,
              r.run_type, r.status, r.mode, r.prompt,
              r.instruction, r.project_folder_id, r.workspace_location_id, r.trust_mode, r.host_task_thread_id, r.session_id, r.parent_run_id,
              r.root_run_id, r.run_group_id, r.delegation_id,
              r.project_id, r.scheduled_at, r.runtime_key, r.capability_id,
              r.capabilities_json, r.model_provider_id, r.model_override_json, r.required_sandbox_level,
              r.runtime_profile_snapshot_json, r.permission_snapshot_json,
              COALESCE(r.runtime_profile_snapshot_json->'runtime_config_json', '{}'::jsonb) AS runtime_config_json,
              r.contract_snapshot_json, r.workflow_version_id, r.route_decision_id,
              r.trigger_origin, r.instructed_by_user_id, r.instructed_by_agent_id, r.error_message,
              r.error_json, r.output_json, r.started_at,
              r.ended_at, r.created_at, r.updated_at, r.owner_user_id, r.visibility, r.access_level,
              r.has_context_taint, r.context_taint_json`;
export const RUN_READ_SOURCE = `runs r
         LEFT JOIN agent_versions av
           ON av.id = r.agent_version_id
          AND av.space_id = r.space_id
          AND av.agent_id = r.agent_id
         LEFT JOIN agents a
           ON a.id = r.agent_id
          AND a.space_id = r.space_id`;

/** Internal record and usage. The caller owns the viewer or execution gate. */
export async function readRunRecord(db: Queryable, spaceId: string, runId: string): Promise<RunRecord | null> {
  const result = await db.query<RunRecord>(
    `SELECT ${RUN_READ_COLUMNS} FROM ${RUN_READ_SOURCE} WHERE r.space_id = $1 AND r.id = $2`,
    [spaceId, runId],
  );
  const run = result.rows[0];
  if (!run) return null;
  return {
    ...run,
    usage: await summarizeRunUsage(db, run.space_id, run.project_id, [run.id]),
  };
}

/** Latest execution attempt for callers that own the access gate. */
export async function readLatestRunAttempt(db: Queryable, spaceId: string, runId: string): Promise<RunAttemptRecord | null> {
  const result = await db.query<RunAttemptRecord>(
    `SELECT id, space_id, run_id, attempt_number, status,
            started_at, ended_at, last_activity_at,
            cancel_requested_at, cancel_confirmed_at, exit_code,
            error_code, error_json, launch_id, launch_isolation_json->>'host_id' AS launch_host_id, created_at, updated_at
       FROM run_attempts
      WHERE space_id = $1 AND run_id = $2
      ORDER BY attempt_number DESC
      LIMIT 1`,
    [spaceId, runId],
  );
  return result.rows[0] ?? null;
}

/** A command-authorized live Message on the currently executing attempt.
 * Ordinary Messages cannot replace a Run's immutable triggering Message. */
export async function isPendingLiveInputMessage(db: Queryable, spaceId: string, runId: string, messageId: string, userId: string): Promise<boolean> {
  const result = await db.query<{ allowed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_events event
       JOIN runs run ON run.id=event.run_id AND run.space_id=event.space_id
       JOIN invocation_snapshots snapshot
         ON snapshot.delivery_id=event.metadata_json->>'binding_id'
        AND snapshot.invocation_id=event.run_id AND snapshot.space_id=event.space_id
       JOIN actors actor ON actor.id=event.actor_id AND actor.space_id=event.space_id
       WHERE event.space_id=$1 AND event.run_id=$2 AND actor.user_id=$4 AND actor.actor_type='user' AND actor.status='active'
         AND event.event_type='action_invoked' AND event.status='pending' AND event.metadata_json->>'action_name'='run.live_input'
         AND event.metadata_json->>'message_id'=$3 AND run.status='running'
         AND event.attempt_number IS NOT DISTINCT FROM
           (SELECT MAX(attempt_number) FROM run_attempts WHERE space_id=$1 AND run_id=$2)
         AND NOT EXISTS (
           SELECT 1 FROM run_events settled WHERE settled.space_id=event.space_id AND settled.run_id=event.run_id
             AND settled.event_type='action_completed' AND settled.metadata_json->>'action_name'='run.live_input'
             AND settled.metadata_json->>'message_id'=$3 AND settled.event_index>event.event_index
         )
     ) AS allowed`, [spaceId, runId, messageId, userId],
  );
  return result.rows[0]?.allowed === true;
}

const RUN_ACCESS = contentResourceDefinition("run")!;

/** The row-level Run and Room predicates. Callers still apply the domain's read gate before releasing any body. */
export async function selectVisibleRunRows(
  db: Queryable, spaceId: string, userId: string, runIds: readonly string[],
): Promise<VisibleRunRecord[]> {
  const { rows } = await db.query<VisibleRunRecord>(
    `SELECT ${RUN_READ_COLUMNS},
            ${contentAccessLevelSql({ definition: RUN_ACCESS, alias: "r", userExpr: "$3" })} AS effective_access_level
       FROM ${RUN_READ_SOURCE}
      WHERE r.space_id = $1 AND r.id = ANY($2::varchar[])
        AND ${runRowReadSql("$3")}`,
    [spaceId, runIds, userId],
  );
  return rows;
}
