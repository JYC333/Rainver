import type { BROWSER_INTERACTION_ACTION, BROWSER_PAGE_ACTION } from '@rainver/protocol';
import { projectReadAccessSql, roomSessionReadAccessSql } from '../access/contentAccessSql.js';
import type { ContentVisibility } from '../access/contentAccessTypes.js';
import type { Queryable } from '../routeUtils/common.js';

export type BrowserPageRun = {
  runId: string;
  spaceId: string;
  userId: string;
  launchId: string;
  actionId: typeof BROWSER_PAGE_ACTION | typeof BROWSER_INTERACTION_ACTION;
};

/** The instructor must still be able to read the destination of their own Run. */
export async function browserPageRunAuthority(db: Queryable, run: BrowserPageRun) {
  const row = (
    await db.query<{ project_id: string | null; visibility: ContentVisibility; summary: boolean; private_task: boolean }>(
      `
    SELECT r.project_id,r.visibility,
      (r.trigger_origin<>'manual' OR coalesce(r.contract_snapshot_json#>>'{source,kind}','')='task'
        OR r.project_id IS NOT NULL OR r.session_id IS NULL OR s.room_id IS NOT NULL
        OR s.project_id IS NOT NULL OR r.visibility<>'private') AS summary,
      (r.trigger_origin='manual' AND r.session_id IS NULL AND r.project_id IS NULL AND r.visibility='private'
        AND r.contract_snapshot_json#>>'{source,kind}'='task' AND EXISTS (
          SELECT FROM task_runs tr JOIN tasks t ON t.id=tr.task_id AND t.space_id=r.space_id
          WHERE tr.run_id=r.id AND t.id=r.contract_snapshot_json#>>'{source,id}' AND t.owner_user_id=u.id
            AND t.visibility='private' AND t.project_id IS NULL
        )) AS private_task
    FROM runs r
    LEFT JOIN sessions s ON (s.id,s.space_id)=(r.session_id,r.space_id)
    JOIN users u ON u.id=$3 AND u.status='active'
    JOIN space_memberships m ON m.space_id=r.space_id AND m.user_id=u.id AND m.status='active'
    JOIN LATERAL (
      SELECT launch_id,launch_isolation_json,status,cancel_requested_at FROM run_attempts
      WHERE run_id=r.id AND space_id=r.space_id ORDER BY attempt_number DESC LIMIT 1
    ) attempt ON attempt.status='running' AND attempt.cancel_requested_at IS NULL AND attempt.launch_id=$4
    WHERE r.id=$1 AND r.space_id=$2 AND r.instructed_by_user_id=$3
      AND r.status='running' AND r.trigger_origin IN ('manual','automation','delegation') AND r.owner_user_id=u.id
      AND EXISTS (SELECT FROM agents a WHERE a.id=r.agent_id AND a.owner_user_id=u.id)
      AND EXISTS (SELECT FROM hosts h WHERE h.id=attempt.launch_isolation_json->>'host_id'
        AND h.status='online' AND (h.kind='server' OR h.owner_user_id=u.id)) AND r.run_type='agent' AND r.mode='live'
      AND (r.project_id IS NULL OR ${projectReadAccessSql('r.space_id', 'r.project_id', 'u.id')})
      AND (
        (r.trigger_origin='automation' AND r.session_id IS NULL AND r.parent_run_id IS NULL
          AND EXISTS (SELECT FROM automation_runs ar JOIN automations a ON a.id=ar.automation_id
            WHERE ar.run_id=r.id AND ar.target_type='agent_run' AND a.status='active' AND a.owner_user_id=u.id AND a.space_id=r.space_id
              AND a.agent_id=r.agent_id AND a.project_id IS NOT DISTINCT FROM r.project_id))
        OR (r.trigger_origin='manual' AND r.session_id IS NULL AND r.parent_run_id IS NULL
          AND r.contract_snapshot_json#>>'{source,kind}'='task' AND EXISTS (
          SELECT FROM task_runs tr JOIN tasks t ON t.id=tr.task_id AND t.space_id=r.space_id
          WHERE tr.run_id=r.id AND t.id=r.contract_snapshot_json#>>'{source,id}' AND t.owner_user_id=u.id))
        OR (s.status='active' AND r.project_id IS NOT DISTINCT FROM s.project_id
          AND ((r.trigger_origin='manual' AND r.delegation_id IS NULL AND r.instructed_by_agent_id IS NULL)
            OR (r.trigger_origin='delegation' AND r.delegation_id IS NOT NULL AND EXISTS (
              SELECT FROM runs parent
              JOIN run_delegations d ON d.parent_run_id=parent.id AND d.space_id=parent.space_id
              JOIN agent_run_groups grp ON grp.id=d.group_id AND grp.space_id=d.space_id
              JOIN agents sender ON sender.id=parent.agent_id AND sender.owner_user_id=parent.owner_user_id
              WHERE parent.id=r.parent_run_id AND parent.space_id=r.space_id
              AND grp.status='active' AND grp.id=r.run_group_id AND grp.manager_user_id=u.id
              AND d.status='running' AND d.id=r.delegation_id AND d.child_run_id=r.id
              AND d.target_agent_id=r.agent_id AND d.requesting_agent_id=parent.agent_id
              AND parent.project_id IS NOT DISTINCT FROM r.project_id
              AND parent.status NOT IN ('cancelled','failed','orphaned')
              AND parent.session_id=s.id AND parent.agent_id=r.instructed_by_agent_id
              AND parent.instructed_by_user_id=u.id AND parent.owner_user_id=u.id AND parent.trigger_origin='manual'
              AND parent.permission_snapshot_json->'tool_grants' @> jsonb_build_array(jsonb_build_object('action_id',$5::text)))))
          AND ((s.room_id IS NULL AND s.user_id=u.id AND s.agent_id=coalesce(r.instructed_by_agent_id,r.agent_id))
            OR (s.room_id IS NOT NULL AND ${roomSessionReadAccessSql('s.space_id', 's.room_id', 's.id', 'u.id')})))
      )
      AND r.permission_snapshot_json->'tool_grants' @> jsonb_build_array(jsonb_build_object('action_id',$5::text))
  `,
      [run.runId, run.spaceId, run.userId, run.launchId, run.actionId],
    )
  ).rows[0];
  return row;
}
