import type {SourceGoalExecutionProgress} from '@rainver/protocol';
import type {Queryable} from '../../routeUtils/common.js';
import type {GoalRow} from './access.js';

interface ProgressRow {
 goal_id: string;
 id: string;
 status: string;
 time_limit: boolean;
 created_at: string;
 ended_at: string | null;
 last_action: string | null;
 last_action_at: string | null;
 failure: string | null;
 approvals: number;
 has_plan: boolean;
}

/** Collect the latest planning Run and its display facts once for a page of goals. */
export async function goalExecutionProgress(db: Queryable, spaceId: string, ids: string[]) {
 const progress = new Map<string, SourceGoalExecutionProgress>();
 if (!ids.length) return progress;
 const { rows } = await db.query<ProgressRow>(`
  SELECT g.id AS goal_id,r.id,r.status,r.created_at,r.ended_at,
    COALESCE(r.error_message LIKE 'The Run reached its time limit%',false) AS time_limit,
    a.action AS last_action,a.created_at AS last_action_at,
    CASE WHEN c.status='failed' THEN c.error_message END AS failure,
    (SELECT count(*)::int FROM proposals p WHERE p.space_id=g.space_id AND p.created_by_run_id=r.id AND p.status='pending') AS approvals,
    EXISTS(SELECT 1 FROM source_goal_versions v WHERE v.goal_id=g.id AND v.space_id=g.space_id AND v.created_by_run_id=r.id) AS has_plan
  FROM source_goals g
  CROSS JOIN LATERAL (
    SELECT id,status,created_at,ended_at,error_message FROM runs
    WHERE space_id=g.space_id AND owner_user_id=g.owner_user_id AND agent_id=g.agent_id
      AND contract_snapshot_json->'workflow_input_json'->'source_goal'->>'goal_id'=g.id
      AND contract_snapshot_json->'workflow_input_json'->'source_goal'->>'purpose'='explore'
      AND COALESCE((contract_snapshot_json->'workflow_input_json'->'source_goal'->>'adjustment_cycle')::int,0)=COALESCE(g.adjustment_cycle,0)
    ORDER BY created_at DESC,id DESC LIMIT 1
  ) r
  LEFT JOIN LATERAL (SELECT metadata_json->>'action_id' AS action,created_at FROM run_events
    WHERE space_id=g.space_id AND run_id=r.id AND event_type='action_invoked' ORDER BY event_index DESC LIMIT 1) a ON true
  LEFT JOIN LATERAL (SELECT status,error_message FROM run_events
    WHERE space_id=g.space_id AND run_id=r.id AND event_type='action_completed' ORDER BY event_index DESC LIMIT 1) c ON true
  WHERE g.space_id=$1 AND g.id=ANY($2::varchar[])`,[spaceId,ids]);
 for (const row of rows) {
  const blockReason=row.failure?(/Source connection not found|Source channel not found/.test(row.failure)?'plan_source_unavailable':/endpoint_url/.test(row.failure)?'source_setup_incomplete':'tool_failed'):null;
  const phase=row.status==='queued'?'queued':['running','waiting_for_dependency','cancelling'].includes(row.status)?'working':row.status==='waiting_for_review'?'waiting_for_approval':row.status==='cancelled'?'cancelled':['failed','orphaned'].includes(row.status)?'failed':row.has_plan?'plan_ready':row.approvals?'waiting_for_approval':'needs_information';
  progress.set(row.goal_id,{run_id:row.id,status:row.status,phase,last_action:row.last_action?.startsWith('source.')?row.last_action:null,pending_approvals:row.approvals,block_reason:blockReason,failure_reason:row.time_limit?'time_limit':phase==='failed'?'run_failed':null,updated_at:new Date(row.ended_at??row.last_action_at??row.created_at).toISOString()});
 }
 return progress;
}
export function goalWithProgress(g:GoalRow,execution:SourceGoalExecutionProgress|null){return {...g,status:g.status==='exploring'&&execution&&['failed','cancelled','needs_information','waiting_for_approval'].includes(execution.phase)?'needs_information':g.status,execution};}
