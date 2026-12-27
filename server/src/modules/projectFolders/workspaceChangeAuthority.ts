import { workspaceStateRefusal } from "./workspaceStateRefusal.js";
import { projectWorkspaceCleanupAccess } from "./workspaceProjectCleanup.js";
import { sharedDelegatedBinding, sharedDelegatedRun } from "./delegatedWorkspacePlacement.js";
import { assertWorkspaceContributorsReadable } from "./workspaceContributors.js";
import { bodyWithheld } from "../access/contentAccessTypes.js";
import type { OperationActor } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { assertProjectWriter, assertProjectWriterForMutation } from "../projects/access.js";
import { PgRunRepository } from "../runs/repository.js";
import { hidden } from "../systemActions/operations/errors.js";

export async function authorizedWorkspaceChange(db:Queryable,id:string,actor:OperationActor,lock=false,conversationRecovery=false,readOnly=false,retainedClosure=false,candidateRecovery?:'verification'){
 if(!actor.on_behalf_of_user_id)throw hidden();
 const row=(await db.query<{id:string;workspace_id:string;project_id:string;originating_run_id:string;revision:number;state:string;generation:number;source_commit:string|null;base_commit:string|null;execution_host_id:string;host_owner:string|null;host_kind:string;owner_kind:string;workspace_location_id:string}>(`SELECT c.*,w.project_id,w.execution_host_id,w.owner_kind,w.workspace_location_id,h.owner_user_id AS host_owner,h.kind AS host_kind FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id JOIN hosts h ON h.id=w.execution_host_id WHERE c.id=$1 AND c.space_id=$2 `,[id,actor.space_id])).rows[0];
 if(!row||row.host_kind==='remote'&&row.host_owner!==actor.on_behalf_of_user_id)throw hidden();
 const origin=await new PgRunRepository(db).getVisibleRun(actor.space_id,actor.on_behalf_of_user_id,row.originating_run_id);
 if(!origin||bodyWithheld(origin.effective_access_level))throw hidden();
 // Every Run whose work is in this batch, not only its origin (workspaceContributors).
 await assertWorkspaceContributorsReadable(db,actor.space_id,actor.on_behalf_of_user_id,id,hidden);
 /** `delegated` and `project_cleanup` are inspection/closure-only. */
 let access:'person'|'own'|'recovery'|'candidate'|'delegated'|'project_cleanup'='person';
 if(actor.run_id){
  const own=(await db.query("SELECT 1 FROM execution_workspace_runs WHERE run_id=$1 AND workspace_id=$2 AND change_set_id=$3 AND space_id=$4 AND access_mode='write'",[actor.run_id,row.workspace_id,id,actor.space_id])).rowCount;
  const recovery=!own&&conversationRecovery&&(await db.query(`SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id AND r.space_id=b.space_id
   JOIN execution_workspaces w ON w.id=b.workspace_id AND w.space_id=b.space_id
   WHERE b.run_id=$1 AND (b.workspace_id=$2 OR ($7::boolean AND w.workspace_location_id=$8)) AND b.space_id=$3 AND b.access_mode='write' AND w.owner_kind='conversation'
    AND r.session_id=w.session_id AND r.session_id=$4 AND r.project_id=$5 AND r.instructed_by_user_id=$6`,[actor.run_id,row.workspace_id,actor.space_id,origin.session_id,row.project_id,actor.on_behalf_of_user_id,retainedClosure&&row.owner_kind==='conversation',row.workspace_location_id])).rowCount;
  const candidate=!own&&!recovery&&candidateRecovery==='verification'&&(await db.query(`SELECT 1 FROM task_merges m JOIN runs r ON r.id=$3 AND r.space_id=m.space_id
   WHERE m.change_set_id=$1 AND m.space_id=$2 AND (m.resolution_run_id=$3 OR (m.detail_json->>'reply_owner_run_id'=$3 AND m.detail_json->>'inline_phase_state'='running')) AND m.status='resolving'
    AND m.detail_json->>'repair_kind' IN ('verification_setup','verification')
    AND ((r.contract_snapshot_json->>'workspace_integration_id'=m.id AND r.contract_snapshot_json->>'workspace_integration_attempt_id'=m.attempt_id) OR (m.detail_json->>'reply_owner_run_id'=r.id AND m.detail_json->>'inline_phase_state'='running'))`,[id,actor.space_id,actor.run_id])).rowCount;
  // Closing (abandon) also reaches a delegated workspace forked, at any depth,
  // below a conversation workspace of the caller's own conversation, when the
  // caller is that conversation's writer for the same person and Project. It
  // reaches nothing outside that tree; abandon's own checks still apply.
  const delegated=!own&&!recovery&&!candidate&&retainedClosure&&row.owner_kind==='delegation'&&(await db.query(`WITH RECURSIVE up AS (
    SELECT p.id,p.parent_workspace_id,p.owner_kind,p.session_id,p.project_id FROM execution_workspaces p JOIN execution_workspaces child ON child.parent_workspace_id=p.id AND child.space_id=p.space_id WHERE child.id=$2 AND child.space_id=$3
    UNION SELECT q.id,q.parent_workspace_id,q.owner_kind,q.session_id,q.project_id FROM execution_workspaces q JOIN up ON q.id=up.parent_workspace_id WHERE q.space_id=$3)
   SELECT 1 FROM up JOIN runs r ON r.id=$1 AND r.space_id=$3 AND r.session_id=up.session_id AND r.project_id=up.project_id AND r.project_id=$4 AND r.instructed_by_user_id=$5
   WHERE up.owner_kind='conversation' AND EXISTS(SELECT 1 FROM execution_workspace_runs b JOIN execution_workspaces cw ON cw.id=b.workspace_id AND cw.space_id=b.space_id
     WHERE b.run_id=r.id AND b.space_id=$3 AND b.access_mode='write' AND cw.owner_kind='conversation' AND cw.session_id=r.session_id AND cw.project_id=r.project_id) LIMIT 1`,[actor.run_id,row.workspace_id,actor.space_id,row.project_id,actor.on_behalf_of_user_id])).rowCount;
  const projectCleanup=!own&&!recovery&&!candidate&&!delegated&&retainedClosure
   &&await projectWorkspaceCleanupAccess(db,actor,row,origin.instructed_by_user_id??null);
  if(!own&&!recovery&&!candidate&&!delegated&&!projectCleanup)throw hidden();
  access=own?'own':recovery?'recovery':candidate?'candidate':delegated?'delegated':'project_cleanup';
  // A delegated child in its coordinator's workspace acts only on the batch it
  // is bound to (and only to save it); conversation recovery stays the coordinator's.
  if((access==='recovery'||access==='delegated')&&await sharedDelegatedRun(db,actor.run_id,actor.space_id))throw hidden();
 }
 if(readOnly)await assertProjectWriter(db,actor.space_id,row.project_id,actor.on_behalf_of_user_id);
 else await assertProjectWriterForMutation(db,actor.space_id,row.project_id,actor.on_behalf_of_user_id);
 if(lock){
  if(actor.run_id&&(await db.query(`SELECT 1 FROM runs WHERE id=$1 AND space_id=$2
     AND contract_snapshot_json->>'workspace_merge_change_set_id'<>$3`,[actor.run_id,actor.space_id,id])).rowCount)throw hidden();
  await db.query('SELECT id FROM execution_workspaces WHERE id=$1 AND space_id=$2 FOR UPDATE',[row.workspace_id,actor.space_id]);
  const current=(await db.query<{revision:number;generation:number;state:string;source_commit:string|null;base_commit:string|null}>('SELECT revision,generation,state,source_commit,base_commit FROM workspace_change_sets WHERE id=$1 AND space_id=$2 FOR UPDATE',[id,actor.space_id])).rows[0];
  if(!current)throw hidden();
  return {...row,...current,access};
 }
 return {...row,access};
}

/** A delegated child working in its coordinator's workspace saves (checkpoint)
 * but never prepares, publishes or reconciles the coordinator's batch. */
export async function refuseSharedDelegatedPublication(db:Queryable,actor:OperationActor,c:{access:string;workspace_id:string},action:string|undefined){
 if(!actor.run_id||c.access!=='own'||action==='checkpoint')return;
 if(await sharedDelegatedBinding(db,actor.run_id,actor.space_id,c.workspace_id))throw workspaceStateRefusal('coordinator_required');
}
