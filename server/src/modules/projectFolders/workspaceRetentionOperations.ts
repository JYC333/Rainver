import {requestQuarantineReview} from '../hosts/workspaceQuarantine.js';
import { workspaceStateRefusal } from "./workspaceStateRefusal.js";
import {reconcileCheckpointObligations} from './workspaceCheckpointRecovery.js';
import {workspaceRecoveryBlocker} from './workspaceRecoveryDiagnostics.js';
import {wakeJobWorkers} from '../jobs/wakeSignal.js';
import {wakeSlotHoldWaiters} from './delegatedWorkspaceSlots.js';
import {randomUUID} from 'node:crypto';
import {WorkspaceRetentionUpdateInputSchema,WorkspaceRetentionSchema,type RegisteredSystemActionDefinition} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import type {OperationRegistration} from '../systemActions/operations/types.js';
import {OperationBusinessError,OperationPreparationNeeded,OperationRefusal,hidden} from '../systemActions/operations/errors.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import { authorizedWorkspaceChange } from "./workspaceChangeAuthority.js";
import type {ExecutionWorkspaceRow} from './executionWorkspaces.js';
import { enqueueWorkspaceCleanup, replaceableSourceCleanup, type WorkspaceCleanupResource } from "../hosts/workspaceCleanup.js";
import { refreshCleanupSummary } from "../hosts/workspaceCleanupSummary.js";
import type {WorkspaceSourceCheck} from '../hosts/workspaceSourceCheck.js';
import {assessWorkspaceRetention,hostReleasesRefs,recordRetention} from '../hosts/workspaceRetention.js';

const conflict=()=>new OperationBusinessError('operation_conflict',409,'workspaces');
type Row=ExecutionWorkspaceRow&{materialization_epoch:number;cleanup_json:Record<string,WorkspaceCleanupResource>;retention_json:Record<string,unknown>;inventory_json:Record<string,unknown>|null;host_reclaim:number|null};

/**
 * People manage source retention through the existing Run/conversation card.
 * The command only records intent and a durable cleanup Job in the core
 * transaction; Host Git work happens in that Job, which re-proves everything.
 * It can never release unmerged, blocked or kept-without-merging work.
 */
export function workspaceRetentionRegistration(definitions:ReadonlyMap<string,RegisteredSystemActionDefinition>,
 confirmSource:(changeSetId:string)=>Promise<WorkspaceSourceCheck|undefined>=async()=>undefined):OperationRegistration{
 async function subject(db:Queryable,raw:unknown,actor:Parameters<OperationRegistration['execute']>[2],lock=false){
  const input=WorkspaceRetentionUpdateInputSchema.parse(raw);
  if((actor.run_id||actor.principal.kind!=='user')&&!['recover','retry'].includes(input.action))throw hidden();
  const cleanup=['recover','retry'].includes(input.action);
  return {input,c:await authorizedWorkspaceChange(db,input.change_set_id,actor,lock,cleanup,false,cleanup)};
 }
 return {
  definition:definitions.get('workspace.retention.update')!,
  async afterCommit(){wakeJobWorkers();},
  /** Only `acknowledge_missing` asks: the Host looks for the branch now, outside the command's transaction. */
  async prepare(raw){return confirmSource((raw as {change_set_id:string}).change_set_id);},
  async resolve(db,raw,actor){const {c}=await subject(db,raw,actor);return {authority:`workspace:${c.workspace_id}`,targets:{workspace_id:c.workspace_id,change_set_id:c.id},resourceType:'project',resourceId:c.project_id};},
  async authorize(db,raw,actor){await subject(db,raw,actor,true);},
  async authorizeResult(db,raw,actor){
   const exact=(raw as {change_set_id?:string}).change_set_id;
   if(exact){await authorizedWorkspaceChange(db,exact,actor,false,true,true,true);return;}
   const workspaceId=(raw as {workspace_id?:string}).workspace_id;
   const change=(await db.query<{id:string}>('SELECT id FROM workspace_change_sets WHERE workspace_id=$1 AND space_id=$2 ORDER BY sequence DESC LIMIT 1',[workspaceId,actor.space_id])).rows[0];
   if(!change)throw hidden();
   await authorizedWorkspaceChange(db,change.id,actor,false,true,true,true);
  },
  async execute(db,raw,actor,invocation){
   const {input,c}=await subject(db,raw,actor,true);
   const w=(await db.query<Row>(`SELECT w.*,(h.capabilities_json->'execution_workspaces'->>'reclaim')::int AS host_reclaim FROM execution_workspaces w JOIN hosts h ON h.id=w.execution_host_id WHERE w.id=$1 FOR UPDATE OF w`,[c.workspace_id])).rows[0];
   if(!w)throw hidden();
   const agentRetry=input.action==='retry'&&(Boolean(actor.run_id)||actor.principal.kind!=='user');
   if(agentRetry){
    if(c.generation!==w.generation)throw workspaceStateRefusal('workspace_discard_source_moved');
    if(input.expected_revision!==c.revision)throw workspaceStateRefusal('revision_moved');
    const blocker=await workspaceRecoveryBlocker(db,w.id,'retry');
    if(blocker)throw workspaceStateRefusal(blocker);
   }
   const state=typeof w.retention_json.state==='string'?w.retention_json.state:null;
   const source=w.cleanup_json[`source-g${w.generation}`];
   const user=actor.on_behalf_of_user_id!;
   if(input.action==='restore_quarantine'||input.action==='cleanup_quarantine'){
    if(c.generation!==w.generation||c.revision!==input.expected_revision||!input.quarantine_token||
      !await requestQuarantineReview(db,w,user,c.id,c.revision,input.action,input.quarantine_token))throw conflict();
   }else if(input.action==='recover'){
    if(c.generation!==w.generation)throw workspaceStateRefusal('workspace_discard_source_moved');
    // Recovery does not mint a discard, publication, new launch or arbitrary
    // checkpoint grant. Retired owners can prove only terminal unlaunched debt.
    if(input.expected_revision!==c.revision)throw workspaceStateRefusal('revision_moved');
    const blocker=await workspaceRecoveryBlocker(db,w.id);
    if(blocker)throw workspaceStateRefusal(blocker);
    await reconcileCheckpointObligations(db,w,user,true,c.id);
    for(const [key,r] of Object.entries(w.cleanup_json)){
     if(r.state==='cleaned'||r.workspace.generation!==w.generation)continue;
     // A permanent refusal needs its own evidence resolution, not a generic
     // state reset. Waiting/running requests retain their full journal identity.
     if(r.state==='blocked')continue;
     const payload={workspace_id:w.id,resource_key:key,operation_id:r.operation_id};
     if(!(await db.query("SELECT 1 FROM jobs WHERE job_type='execution_workspace_cleanup' AND status IN ('pending','claimed','running') AND payload_json @> $1::jsonb",[JSON.stringify(payload)])).rowCount)
      await new PgJobQueueRepository(db).enqueue({job_type:'execution_workspace_cleanup',space_id:w.space_id,user_id:user,payload,scheduled_at:r.next_retry_at?new Date(r.next_retry_at):undefined});
    }
   }else if(input.action==='hold'){
    if(state==='reclaimed'||state==='reclaiming')throw conflict();
    const until=new Date(Date.now()+input.hold_days!*24*60*60_000).toISOString();
    await recordRetention(db,w.id,{hold_until:until,reclaim_requested_at:null});
    if(typeof w.retention_json.hold_until==='string'&&Date.parse(until)<Date.parse(w.retention_json.hold_until))await wakeSlotHoldWaiters(db,w.id);
    // The hold only postpones an otherwise eligible release. Active or retained
    // work keeps showing its own (stronger) reason; the hold applies later.
    const assessment=await assessWorkspaceRetention(db,w.id);
    await recordRetention(db,w.id,{state:assessment.state,reason:assessment.reason,reclaim_after:assessment.reclaim_after});
   }else if(input.action==='release_hold'){
    if(typeof w.retention_json.hold_until!=='string')throw conflict();
    await recordRetention(db,w.id,{hold_until:null});
    await wakeSlotHoldWaiters(db,w.id);
    await offer(db,w,source,user);
   }else if(input.action==='reclaim_now'){
    if(!hostReleasesRefs(w.host_reclaim)||source?.state==='running'||source?.release_epoch!==undefined&&source.state!=='cleaned')throw conflict();
    // Skips only the short grace, a hold the person lifts by asking, and a
    // remembered proof refusal (the Host proves the tip again against Git).
    await recordRetention(db,w.id,{hold_until:null,reclaim_requested_at:new Date().toISOString(),proof_refused_tip:null,proof_refused_reason:null,proof_refused_at:null});
    await wakeSlotHoldWaiters(db,w.id);
    const assessment=await assessWorkspaceRetention(db,w.id);
    if(assessment.state!=='reclaimable')throw conflict();
    await recordRetention(db,w.id,{state:'reclaimable',reason:assessment.reason,reclaim_after:null});
    const tip=w.head_commit??w.base_commit;
    if(!tip)throw conflict();
    // Immediately: replacing the resource fences any Job still waiting on the old grace/idle timer.
    await enqueueWorkspaceCleanup(db,w,{id:w.id,generation:w.generation},tip,true,user,undefined,undefined,'now');
   }else if(input.action==='acknowledge_missing'){
    // The branch was removed outside Rainver and no exact adoption proof exists.
    // Close the unfinished records explicitly as kept-without-merging: never
    // merged/no_changes, evidence and audit kept, nothing deleted on the Host.
    // The record alone never closes unmerged work: the Host confirms it first.
    const seen=invocation?.prepared as WorkspaceSourceCheck|undefined;
    if(seen?.present)throw new OperationRefusal(409,'workspaces','The branch is still there, so nothing was closed. The workspace status was refreshed.',{code:'workspace_branch_present',recovery_action:'workspace.change.get'});
    const assessment=await assessWorkspaceRetention(db,w.id);
    if(assessment.state!=='missing'||assessment.reason!=='branch_missing')throw conflict();
    if(invocation?.mayPrepare)throw new OperationPreparationNeeded();
    if(!seen||seen.workspace_id!==w.id||seen.generation!==w.generation||seen.materialization_epoch!==w.materialization_epoch)
     throw new OperationRefusal(409,'workspaces','The Host could not confirm that the branch is gone, so nothing was closed. Try again when the Host is online.',{code:'workspace_branch_unconfirmed',recovery_action:'workspace.change.get'});
    const closed=(await db.query<{id:string}>(`UPDATE workspace_change_sets c SET state='abandoned',revision=revision+1,
      verification_json=verification_json||jsonb_build_object('abandon_reason','branch_missing_acknowledged','missing_acknowledged',true,'missing_acknowledged_by',$2::text,'blocked_bindings_retained',true),updated_at=now()
     WHERE c.workspace_id=$1 AND c.state IN ('open','ready','blocked')
      AND NOT EXISTS(SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id AND r.space_id=b.space_id WHERE b.change_set_id=c.id AND r.status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency'))
      AND NOT EXISTS(SELECT 1 FROM task_merges m WHERE m.change_set_id=c.id AND m.status NOT IN ('conflict','verification_failed','failed','superseded'))
     RETURNING c.id`,[w.id,user])).rows;
    if(closed.length)await db.query("UPDATE task_merges SET status='superseded',completed_at=now(),updated_at=now() WHERE change_set_id=ANY($1::varchar[]) AND status IN ('conflict','verification_failed','failed')",[closed.map(r=>r.id)]);
    await recordRetention(db,w.id,{missing_acknowledged_at:new Date().toISOString(),missing_acknowledged_by:user});
    const after=await assessWorkspaceRetention(db,w.id);
    await recordRetention(db,w.id,{state:after.state,reason:after.reason,reclaim_after:after.reclaim_after});
   }else{
    // Retry re-delivers blocked cleanup; a sent request keeps its journal
    // identity and plan. The Job still rechecks generation, leases and proof.
    const blocked=Object.entries(w.cleanup_json).filter(([,r])=>r.state==='blocked'&&(!agentRetry||r.workspace.id===w.id&&r.workspace.generation===w.generation));
    if(!blocked.length&&(agentRetry||!w.inventory_json?.reconciliation_error))throw new OperationRefusal(409,'workspaces',
     Number(w.inventory_json?.quarantined_whole)>0?'A preserved workspace directory needs inspection; there is no failed cleanup task to retry. Rebuildable dependency remnants are handled by Host maintenance. Other files must be reviewed before removal.':'There is no failed cleanup task to retry. Refresh the workspace status.',
     {code:Number(w.inventory_json?.quarantined_whole)>0?'workspace_quarantined':'cleanup_not_retryable',recovery_action:'workspace.change.get'});
    for(const [key,r] of blocked){
     // A release keeps its epoch and plan: the Host resumes that exact release
     // (journal keyed by identity and epoch) instead of losing its remaining work.
     const restored={...r,state:'pending' as const,attempts:0,error:null,next_retry_at:null,operation_id:r.cleanup_sent||!r.kind&&r.release_epoch!==undefined?r.operation_id:randomUUID()};
     await db.query("UPDATE execution_workspaces SET cleanup_json=jsonb_set(cleanup_json,ARRAY[$2],$3::jsonb,true) WHERE id=$1 AND cleanup_json->$2->>'operation_id'=$4",[w.id,key,JSON.stringify(restored),r.operation_id]);
     await new PgJobQueueRepository(db).enqueue({job_type:'execution_workspace_cleanup',space_id:w.space_id,user_id:user,payload:{workspace_id:w.id,resource_key:key,operation_id:restored.operation_id}});
    }
    // Retrying cleanup is no evidence that a blocked checkpoint was saved.
    // Only the reconciliation checkpoint fence may clear that diagnostic.
    if(!agentRetry)await db.query("UPDATE execution_workspaces SET inventory_json=inventory_json-'reconciliation_error'-'reconciliation_failed_at' WHERE id=$1 AND inventory_json->>'reconciliation_error' IS DISTINCT FROM 'workspace_checkpoint_blocked'",[w.id]);
    await refreshCleanupSummary(db,w.id);
   }
   return {change_set_id:c.id,workspace_id:w.id,retention:await currentRetention(db,w.id)};
  },
 };
}

async function offer(db:Queryable,w:Row,source:WorkspaceCleanupResource|undefined,user:string){
 const assessment=await assessWorkspaceRetention(db,w.id);
 await recordRetention(db,w.id,{state:assessment.state,reason:assessment.reason,reclaim_after:assessment.reclaim_after});
 if(!hostReleasesRefs(w.host_reclaim)||!replaceableSourceCleanup(source))return;
 const tip=w.head_commit??w.base_commit;
 // A Job parked on the hold (or the 24-hour idle timer) is replaced and so
 // fenced by operation id; the new one looks when the release is due.
 if(tip&&(assessment.state==='reclaimable'||assessment.state==='grace'))
  await enqueueWorkspaceCleanup(db,w,{id:w.id,generation:w.generation},tip,true,user,undefined,undefined,assessment.state==='grace'&&assessment.reclaim_after?new Date(assessment.reclaim_after):'now');
}
async function currentRetention(db:Queryable,workspaceId:string){
 const r=(await db.query<{retention_json:Record<string,unknown>}>('SELECT retention_json FROM execution_workspaces WHERE id=$1',[workspaceId])).rows[0]?.retention_json??{};
 const text=(v:unknown)=>typeof v==='string'?v:null,count=(v:unknown)=>typeof v==='number'&&v>=0?v:0;
 return WorkspaceRetentionSchema.parse({state:typeof r.state==='string'?r.state:'active',reason:typeof r.reason==='string'?r.reason:'unknown',reclaim_after:text(r.reclaim_after),hold_until:text(r.hold_until),reclaimed_at:text(r.reclaimed_at),assessed_at:text(r.assessed_at),retained_refs:count(r.retained_refs),unclaimed_refs:count(r.unclaimed_refs)});
}
