import { randomUUID } from "node:crypto";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";

/** Queue an integration with its saved change and lock the workspace before the change set. */
export async function enqueueWorkspaceIntegration(db:Queryable,changeId:string,spaceId:string,userId:string,replyOwnerRunId?:string){
 return withQueryableTransaction(db,async tx=>{
  const owner=(await tx.query<{state:string}>(`SELECT w.state FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id WHERE c.id=$1 AND c.space_id=$2 FOR UPDATE OF w`,[changeId,spaceId])).rows[0];
  if(!owner||['blocked','retired'].includes(owner.state))return null;
  if((await tx.query("SELECT 1 FROM execution_workspace_runs WHERE change_set_id=$1 AND checkpoint_state<>'saved' LIMIT 1",[changeId])).rowCount)return null;
  const c=(await tx.query<{workspace_id:string;generation:number;state:string;base_commit:string;source_commit:string;target_ref:string;workspace_location_id:string;execution_host_id:string}>(`SELECT c.*,w.target_ref,w.workspace_location_id,w.execution_host_id FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id WHERE c.id=$1 AND c.space_id=$2 FOR UPDATE OF c`,[changeId,spaceId])).rows[0];
  if(!c||c.state!=='ready'||!c.source_commit||!c.base_commit||!c.target_ref)return null;
  // This insert is a dependent of its source/candidate commits: the
  // workspace_source_release_fence trigger admits it only while no unconfirmed
  // deletion of that shared source ref exists on this Host (workspaceSourceFence).
  const id=randomUUID();
  const inserted=await tx.query<{id:string}>(`INSERT INTO task_merges(id,space_id,workspace_id,change_set_id,workspace_location_id,basis,generation,attempt_id,source_commit,base_commit,target_ref,status,requested_by_user_id,created_at,updated_at)
   VALUES($1,$2,$3,$4,$5,$4,$6,$7,$8,$9,$10,'queued',$11,now(),now()) ON CONFLICT(change_set_id) DO NOTHING RETURNING id`,
   [id,spaceId,c.workspace_id,changeId,c.workspace_location_id,c.generation,randomUUID(),c.source_commit,c.base_commit,c.target_ref,userId]);
  if(!inserted.rowCount)return null;
  await tx.query("UPDATE task_merges SET detail_json=detail_json||jsonb_build_object('materialization_epoch',(SELECT materialization_epoch FROM execution_workspaces WHERE id=workspace_id),'slot_use_id',(SELECT retention_json->'slot_use_id' FROM execution_workspaces WHERE id=workspace_id)) WHERE id=$1",[id]);
  if(replyOwnerRunId)await tx.query("UPDATE task_merges SET detail_json=detail_json||$2::jsonb WHERE id=$1",[id,JSON.stringify({reply_owner_run_id:replyOwnerRunId})]);
  await tx.query("UPDATE workspace_change_sets SET state='integrating',revision=revision+1,updated_at=now() WHERE id=$1",[changeId]);
  await new PgJobQueueRepository(tx).enqueue({job_type:'task_merge',space_id:spaceId,user_id:userId,payload:{merge_id:id,workspace_id:c.workspace_id}});
  return id;
 });
}
