import type { BROWSER_INTERACTION_ACTION, BROWSER_PAGE_ACTION } from '@rainver/protocol';
import { projectReadAccessSql, roomSessionReadAccessSql } from '../access/contentAccessSql.js';
import type { ContentVisibility } from '../access/contentAccessTypes.js';
import type { Queryable } from '../routeUtils/common.js';

export type BrowserPageRun = { runId: string; spaceId: string; userId: string; launchId: string; actionId: typeof BROWSER_PAGE_ACTION | typeof BROWSER_INTERACTION_ACTION };

/** The instructor must still be able to read the destination of their own manual turn. */
export async function browserPageRunAuthority(db: Queryable, run: BrowserPageRun) {
  const row = (await db.query<{ project_id: string | null; visibility: ContentVisibility }>(`
    SELECT s.project_id,r.visibility
    FROM runs r
    JOIN sessions s ON (s.id,s.space_id)=(r.session_id,r.space_id)
    JOIN users u ON u.id=$3 AND u.status='active'
    JOIN space_memberships m ON m.space_id=s.space_id AND m.user_id=u.id AND m.status='active'
    JOIN LATERAL (
      SELECT launch_id,status,cancel_requested_at FROM run_attempts
      WHERE run_id=r.id AND space_id=r.space_id ORDER BY attempt_number DESC LIMIT 1
    ) attempt ON attempt.status='running' AND attempt.cancel_requested_at IS NULL AND attempt.launch_id=$4
    WHERE r.id=$1 AND r.space_id=$2 AND r.instructed_by_user_id=$3
      AND r.status='running' AND r.trigger_origin='manual' AND r.run_type='agent' AND r.mode='live'
      AND r.delegation_id IS NULL AND r.instructed_by_agent_id IS NULL AND s.status='active'
      AND r.project_id IS NOT DISTINCT FROM s.project_id
      AND (s.project_id IS NULL OR ${projectReadAccessSql('s.space_id', 's.project_id', 'u.id')})
      AND (
        (s.room_id IS NULL AND s.user_id=u.id AND s.agent_id=r.agent_id AND r.owner_user_id=u.id
          AND r.parent_run_id IS NULL)
        OR (s.room_id IS NOT NULL AND ${roomSessionReadAccessSql('s.space_id', 's.room_id', 's.id', 'u.id')})
      )
      AND r.permission_snapshot_json->'tool_grants' @> jsonb_build_array(jsonb_build_object('action_id',$5::text))
  `, [run.runId, run.spaceId, run.userId, run.launchId, run.actionId])).rows[0];
  return row;
}
