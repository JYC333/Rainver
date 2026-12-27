import {randomUUID} from 'node:crypto';
import {WorkspaceQuarantineReviewSchema} from '@rainver/protocol';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {authorizedWorkspaceChange} from '../projectFolders/workspaceChangeAuthority.js';
import {reconcileCheckpointObligations} from '../projectFolders/workspaceCheckpointRecovery.js';
import {workspaceReference,type ExecutionWorkspaceRow} from '../projectFolders/workspaceContract.js';
import {withQueryableTransaction,type Queryable} from '../routeUtils/common.js';
import {sessionActor,assertCurrentActor} from '../systemActions/operations/actor.js';
import type {HostConnectionRegistry} from './connectionRegistry.js';
import {workspaceLocationFrame} from './workspaceLocation.js';
import {refreshCleanupSummary} from './workspaceCleanupSummary.js';
import {recordRetention} from './workspaceRetention.js';

type Action='cleanup_quarantine'|'restore_quarantine';
type Request={operation_id:string;action:Action;token:string;change:string;revision:number;generation:number;epoch:number;tip:string;state:'pending'|'failed'|'done'};
type Owner=ExecutionWorkspaceRow&{materialization_epoch:number;inventory_json:Record<string,unknown>|null;retention_json:{quarantine_request?:Request}};

export async function requestQuarantineReview(db:Queryable,w:Owner,user:string,change:string,revision:number,action:Action,token:string){
 const item=WorkspaceQuarantineReviewSchema.safeParse(w.inventory_json?.quarantine_review);
 const tip=w.head_commit??w.base_commit;
 if(!tip||!item.success||item.data.token!==token||!Number(w.inventory_json?.quarantined_whole)
    ||(action==='cleanup_quarantine'&&item.data.status!=='duplicate'))return false;
 const request:Request={operation_id:randomUUID(),action,token,change,revision,generation:w.generation,epoch:w.materialization_epoch,tip,state:'pending'};
 await recordRetention(db,w.id,{quarantine_request:request});
 await new PgJobQueueRepository(db).enqueue({job_type:'execution_workspace_cleanup',space_id:w.space_id,user_id:user,
  payload:{workspace_id:w.id,resource_key:'quarantine_review',operation_id:request.operation_id}});
 return true;
}

/** A person selects one observed directory, never a path. The worker rechecks
 * current authority and sends the exact review to the owning Host outside SQL locks. */
export async function advanceQuarantineReview(db:Queryable,id:string,operation:string,userId:string,hosts:HostConnectionRegistry,root?:string){
 const w=(await db.query<Owner>('SELECT * FROM execution_workspaces WHERE id=$1',[id])).rows[0];
 const r=w?.retention_json.quarantine_request;
 if(!w||!r||r.state!=='pending'||r.operation_id!==operation)return {superseded:true};
 const actor=sessionActor({userId,spaceId:w.space_id});
 const current=(owner:Owner)=>owner.generation===r.generation&&owner.materialization_epoch===r.epoch
  &&(owner.head_commit??owner.base_commit)===r.tip&&owner.retention_json.quarantine_request?.operation_id===operation;
 try{
  await assertCurrentActor(db,actor);
  const c=await authorizedWorkspaceChange(db,r.change,actor);
  if(!current(w)||c.workspace_id!==id||c.revision!==r.revision||c.generation!==r.generation
    ||!['cleanup_quarantine','restore_quarantine'].includes(r.action))throw new Error('workspace_quarantine_changed');
  const workspace=await workspaceLocationFrame(db,w,workspaceReference(w),root,userId);
  const reply=await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{
   action:r.action,workspace,operation_id:operation,expected_commit:r.tip,quarantine_token:r.token,retain_branch:true});
  // Re-inspect even after a lost reply. Never retry against a replacement.
  const refreshed=await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{
   action:'inspect',workspace,operation_id:randomUUID(),retain_branch:true});
  if(!refreshed.ok||!refreshed.inventory||refreshed.commit!==r.tip)throw new Error('workspace_quarantine_unconfirmed');
  return await withQueryableTransaction(db,async tx=>{
   const owner=(await tx.query<Owner>('SELECT * FROM execution_workspaces WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!owner||!current(owner))return {superseded:true};
   const inventory=refreshed.inventory!;
   await tx.query(`UPDATE execution_workspaces SET inventory_json=(COALESCE(inventory_json,'{}'::jsonb)-'quarantine_review')||$2::jsonb WHERE id=$1`,
    [id,JSON.stringify({quarantined_whole:inventory.quarantined_whole,quarantine_review:inventory.quarantine_review})]);
   await recordRetention(tx,id,{quarantine_request:{...r,state:reply.ok?'done':'failed'}});
   await refreshCleanupSummary(tx,id);
   if(reply.ok&&!inventory.quarantined_whole)
    await reconcileCheckpointObligations(tx,owner,userId,true,r.change);
   return {resolved:reply.ok};
  });
 }catch(error){
  await db.query(`UPDATE execution_workspaces SET retention_json=jsonb_set(retention_json,'{quarantine_request,state}','"failed"')
   WHERE id=$1 AND retention_json->'quarantine_request'->>'operation_id'=$2 AND retention_json->'quarantine_request'->>'state'='pending'`,[id,operation]);
  throw error;
 }
}
