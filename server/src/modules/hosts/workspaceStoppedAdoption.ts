import type { Queryable } from '../routeUtils/common.js';
import type { ExecutionWorkspaceRow } from '../projectFolders/executionWorkspaces.js';
import { workspaceContributorsReadableSql } from '../projectFolders/workspaceContributors.js';
import { workspaceContinuationActiveSql, workspaceMergeBlockerSql } from '../projectFolders/workspaceIntegrationProgress.js';
import { recordWorkspaceLanding, refreshWorkspaceLifecycle } from './workspaceLifecycle.js';

// A background preparation can be saved on a later turn. Only the original
// frozen batch is settled here. An unrelated checkpoint keeps its own state.
const stoppedSql = `
 SELECT c.id,c.revision,c.base_commit,c.source_commit,c.originating_run_id,
        m.id AS integration_id,m.attempt_id,m.revision AS merge_revision
 FROM workspace_change_sets c
 JOIN task_merges m ON m.change_set_id=c.id AND m.workspace_id=c.workspace_id AND m.space_id=c.space_id
 JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
 JOIN hosts h ON h.id=w.execution_host_id
 WHERE w.id=$1 AND w.space_id=$2 AND w.generation=$3 AND w.target_ref=$4
   AND w.workspace_location_id=$5 AND w.execution_host_id=$6 AND w.project_id=$7
   AND w.state='ready' AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL
   AND COALESCE(w.inventory_json->>'quarantined_whole','0')='0'
   AND h.status<>'revoked' AND (h.kind<>'remote' OR h.owner_user_id=$8) AND m.requested_by_user_id=$8
   AND c.generation=w.generation AND m.generation=w.generation AND m.target_ref=w.target_ref
   AND m.workspace_location_id=w.workspace_location_id AND m.merged_commit IS NULL
   AND c.state='blocked' AND m.status IN ('failed','verification_failed','conflict')
   AND (m.detail_json->>'reconcile_only'='true' OR m.detail_json->>'background_merge_auto'='true'
        OR m.detail_json ? 'background_merge_run_id')
   AND c.source_commit=m.source_commit AND c.base_commit=m.base_commit AND c.base_commit<>c.source_commit
   AND NOT (c.verification_json ? 'submitted_commit')
   AND (c.verification_json->>'slot_use_id') IS NOT DISTINCT FROM (w.retention_json->>'slot_use_id')
   AND COALESCE(c.verification_json->'native_progress'->>'status','') NOT IN ('pending','waiting_for_target')
   AND NOT (${workspaceContinuationActiveSql}) AND ${workspaceMergeBlockerSql} IS NULL
   AND NOT EXISTS (SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id AND r.space_id=b.space_id
     WHERE b.workspace_id=w.id AND (r.status IN ('queued','running','cancelling','waiting_for_dependency','waiting_for_review')
       OR b.checkpoint_state<>'saved' AND (c.verification_json->'contributor_run_ids') ? b.run_id))
   AND ${workspaceContributorsReadableSql('c','$8')}
 ORDER BY c.sequence DESC LIMIT 1`;

export interface StoppedBatch {
 id:string; revision:number; base_commit:string; source_commit:string; originating_run_id:string;
 integration_id:string; attempt_id:string; merge_revision:number;
}

export async function stoppedBatch(db:Queryable,w:ExecutionWorkspaceRow,userId:string,lock=false) {
 if(w.parent_workspace_id || w.state!=='ready' || !w.target_ref?.startsWith('refs/heads/')) return;
 return (await db.query<StoppedBatch>(stoppedSql+(lock?' FOR UPDATE OF c,m':''),
  [w.id,w.space_id,w.generation,w.target_ref,w.workspace_location_id,w.execution_host_id,w.project_id,userId])).rows[0];
}

/** Caller holds the workspace lock. Keep the failed attempt for diagnostics
 * without claiming Rainver passed checks or published a new commit. */
export async function settleStoppedBatch(tx:Queryable,w:ExecutionWorkspaceRow,userId:string,before:StoppedBatch,evidence:{already_present_at:string}) {
 const current=await stoppedBatch(tx,w,userId,true);
 if(!current || Object.keys(before).some(key=>current[key as keyof StoppedBatch]!==before[key as keyof StoppedBatch])) return false;
 await tx.query(`UPDATE task_merges SET status='no_changes',revision=revision+1,onto_commit=$2::text,
   completed_at=COALESCE(completed_at,now()),updated_at=now(),
   detail_json=jsonb_build_object('previous_detail',detail_json,'already_present_at',$2::text)
   WHERE id=$1`,[before.integration_id,evidence.already_present_at]);
 await tx.query(`UPDATE workspace_change_sets SET state='no_changes',revision=revision+1,updated_at=now(),
   verification_json=(verification_json-'error'-'native_progress')||$2::jsonb WHERE id=$1`,
   [before.id,JSON.stringify(evidence)]);
 await recordWorkspaceLanding(tx,before.integration_id);
 await refreshWorkspaceLifecycle(tx,w.id);
 return true;
}
