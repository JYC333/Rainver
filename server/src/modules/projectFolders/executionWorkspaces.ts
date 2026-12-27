import { workspaceReference, type ExecutionWorkspaceRow } from "./workspaceContract.js";
export { isolatedWorkspaceContract, workspaceReference, type ExecutionWorkspaceRow } from "./workspaceContract.js";
import {WorkspaceSlotDeferred,clearSlotWait} from './delegatedWorkspaceSlots.js';
import {checkpointRecoveryPayload} from './workspaceCheckpointState.js';
import {reconcileCheckpointObligations} from './workspaceCheckpointRecovery.js';
import {JobDeferredError} from '../jobs/handlerRegistry.js';
import {randomUUID} from 'node:crypto';
import type {ExecutionWorkspaceRef,HostWorkspaceLaunchReport} from '@rainver/protocol';
import {HttpError,withQueryableTransaction,type Queryable} from '../routeUtils/common.js';
import type {RunRecord} from '../runs/runRepositoryTypes.js';
import {assertProjectWriterForMutation} from '../projects/access.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {refuseSourceFenceWithoutWaiting,retryOutsideSourceFence} from '../hosts/workspaceSourceFence.js';
import {enqueueMergeCheck} from './workspaceMergeCheck.js';
import {delegatedWorkspacePlacement} from './delegatedWorkspacePlacement.js';
import {freezeReview,frozenReview,reviewReference} from './delegatedWorkspaceReview.js';

export type ExecutionWorkspaceBinding={workspace:ExecutionWorkspaceRow;changeSetId:string;changeRevision:number;ref:ExecutionWorkspaceRef;retainedWorkspaceId?:string;sharedWithCoordinator?:true;review?:undefined};
export type DelegatedReviewBinding={workspace:ExecutionWorkspaceRow;changeSetId:null;changeRevision:null;ref:ExecutionWorkspaceRef;review:{commit:string};retainedWorkspaceId?:undefined;sharedWithCoordinator?:undefined};
/** Bind a Run to its workspace; attachments and other callers never use delegated placement. */
export function ensureExecutionWorkspace(db:Queryable,run:RunRecord,hostId:string,locationId:string,accessMode?:"read"|"write"):Promise<ExecutionWorkspaceBinding>{
 return bindExecutionWorkspace(db,run,hostId,locationId,accessMode,false) as Promise<ExecutionWorkspaceBinding>;
}
/**
 * Whether a review still owes the launch of a fork beside it. Its own Location
 * is attached under the same grant by its other names and as directories of it,
 * and all of these are the reviewed worktree (ADR 0029), so nothing binds them.
 * An earlier dispatch did, once for the Location, as for any attachment. A fork
 * the Host launched is saved by its own Job; one it did not could never be, and
 * is launched with the review's next dispatch.
 */
export async function bindsUnlaunchedFork(db:Queryable,run:RunRecord,locationId:string):Promise<boolean>{
 return Boolean((await db.query(`SELECT 1 FROM execution_workspace_runs b JOIN execution_workspaces w ON w.id=b.workspace_id AND w.space_id=b.space_id JOIN workspace_change_sets c ON c.id=b.change_set_id
   WHERE b.run_id=$1 AND b.space_id=$2 AND w.workspace_location_id=$3 AND b.checkpoint_state='pending' AND b.start_commit IS NULL
    AND w.state NOT IN ('blocked','retired') AND c.state NOT IN ('integrated','no_changes','abandoned') LIMIT 1`,[run.id,run.space_id,locationId])).rowCount);
}
/** The Run's primary Location: a delegated child may continue in, or review, its coordinator's workspace. */
export function ensurePrimaryExecutionWorkspace(db:Queryable,run:RunRecord,hostId:string,locationId:string):Promise<ExecutionWorkspaceBinding|DelegatedReviewBinding>{
 return bindExecutionWorkspace(db,run,hostId,locationId,undefined,true);
}
async function bindExecutionWorkspace(db:Queryable,run:RunRecord,hostId:string,locationId:string,accessMode:"read"|"write"|undefined,placementEnabled:boolean):Promise<ExecutionWorkspaceBinding|DelegatedReviewBinding>{
 if(!run.project_id||!run.session_id)throw new HttpError(409,'Isolated execution requires a Project conversation');
 const user=run.instructed_by_user_id??run.owner_user_id;
 if(!user)throw new HttpError(403,'Execution has no responsible user');
 // The Run start holds this workspace's row lock, which the confirmation of a
 // shared-source deletion of the same workspace also takes: the fence trigger
 // must refuse at once here (never wait inside), and the whole start is retried
 // outside the transaction until that deletion ended (hosts/workspaceSourceFence).
 return retryOutsideSourceFence(async()=>{
 const result=await withQueryableTransaction(db,async tx=>{
  await refuseSourceFenceWithoutWaiting(tx);
  const source=(await tx.query<{branch:string|null;kind:string;owner_user_id:string|null;capabilities_json:{execution_workspaces?:{version:number;reclaim?:number;shared_review?:number};workspace_read_only?:{supported?:boolean}};workspace_baseline?:"committed"|"snapshot"|null}>(`SELECT wl.branch,h.kind,h.owner_user_id,h.capabilities_json,cx.workspace_baseline FROM workspace_locations wl JOIN project_folders f ON f.id=wl.project_folder_id JOIN hosts h ON h.id=wl.execution_host_id LEFT JOIN conversation_execution_contexts cx ON cx.session_id=$5 AND cx.space_id=wl.space_id WHERE wl.id=$1 AND wl.space_id=$2 AND f.project_id=$3 AND wl.execution_host_id=$4 AND wl.status IN ('active','stale') AND wl.execution_ready=true
    AND (wl.status='active' OR (cx.state='initialized' AND cx.primary_workspace_location_id=wl.id)
      OR EXISTS(SELECT 1 FROM conversation_folder_access_grants g WHERE g.space_id=wl.space_id AND g.session_id=$5 AND g.workspace_location_id=wl.id AND g.status='active')
      OR EXISTS(SELECT 1 FROM execution_workspace_runs b JOIN execution_workspaces w ON w.id=b.workspace_id WHERE b.run_id=$6 AND b.space_id=wl.space_id AND w.workspace_location_id=wl.id))`,[locationId,run.space_id,run.project_id,hostId,run.session_id,run.id])).rows[0];
  if(!source||source.kind==='remote'&&source.owner_user_id!==user)throw new HttpError(404,'Workspace unavailable');
  if(source.capabilities_json?.execution_workspaces?.version!==2)throw new HttpError(409,'execution_workspace_host_upgrade_required');
  await assertProjectWriterForMutation(tx,run.space_id,run.project_id!,user);
  const kind=run.delegation_id?'delegation':'conversation',owner=run.delegation_id??run.session_id!;
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`execution-workspace:${kind}:${owner}:${locationId}`]);
  // A serial delegated writer continues in its coordinator's workspace; a
  // read-only child may read it at the saved checkpoint (delegatedWorkspacePlacement).
  // Attachments (an explicit accessMode) keep their own forks.
  const placing=placementEnabled&&kind==='delegation'&&accessMode===undefined;
  // A replay of a placed review reuses its frozen basis verbatim: never
  // re-placed (no fork, no other version) even after the coordinator moved. Nor
  // is it any workspace this Run is bound to: a review is placed once and binds
  // none, so a binding at its Location is one an earlier dispatch made for an
  // attachment (bindsUnlaunchedFork), which answers for its own checkpoint.
  const frozen=placing?await frozenReview(tx,run.id,run.space_id):null;
  if(frozen){
   if(source.kind!=='remote'||source.capabilities_json?.execution_workspaces?.shared_review!==1||source.capabilities_json?.workspace_read_only?.supported!==true)throw new HttpError(409,'execution_workspace_review_unavailable');
   const w=(await tx.query<ExecutionWorkspaceRow>('SELECT * FROM execution_workspaces WHERE id=$1 AND space_id=$2',[frozen.workspace_id,run.space_id])).rows[0];
   if(!w||w.generation!==frozen.generation||w.workspace_location_id!==locationId||w.execution_host_id!==hostId)throw new HttpError(409,'execution_workspace_review_unavailable');
   return {workspace:w,changeSetId:null,changeRevision:null,ref:reviewReference(frozen,{target_ref:w.target_ref,baseline_mode:source.workspace_baseline??null}),review:{commit:frozen.expected_commit}};
  }
  const old=(await tx.query<ExecutionWorkspaceRow & {change_set_id:string;change_revision:number;launch_reference_json:ExecutionWorkspaceRef|null;change_state:string;retained_workspace_id:string|null}>(`SELECT w.*,b.change_set_id,b.launch_reference_json,c.revision AS change_revision,c.state AS change_state,c.verification_json->>'continuation_from_workspace_id' AS retained_workspace_id FROM execution_workspace_runs b JOIN execution_workspaces w ON w.id=b.workspace_id JOIN workspace_change_sets c ON c.id=b.change_set_id WHERE b.run_id=$1 AND b.space_id=$2 AND w.workspace_location_id=$3`,[run.id,run.space_id,locationId])).rows[0];
  if(old?.state==='blocked')throw new HttpError(409,'workspace_permission_violation_needs_review');
  if(old?.state==='retired')throw new HttpError(409,'execution_workspace_generation_retired');
  if(old&&['integrated','no_changes','abandoned'].includes(old.change_state))throw new HttpError(409,'workspace_change_already_closed');
  if(old)return {workspace:old,changeSetId:old.change_set_id,changeRevision:old.change_revision,ref:old.launch_reference_json??workspaceReference(old),...(old.retained_workspace_id?{retainedWorkspaceId:old.retained_workspace_id}:{}),...(run.delegation_id&&old.owner_kind==='conversation'?{sharedWithCoordinator:true as const}:{})};
  let placement;
  try{placement=placing?await delegatedWorkspacePlacement(tx,run,{locationId,hostId,host:source}):null;}
  catch(error){if(error instanceof WorkspaceSlotDeferred)return error;throw error;}
  if(placing)await clearSlotWait(tx,run.id);
  if(placement?.mode==='review')return reviewPlacement(tx,run,placement.workspace,placement.commit,source.workspace_baseline??null);
  const shared=placement?.mode==='shared';
  let workspace=placement?.mode==='slot'||placement?.mode==='shared'?placement.workspace:(await tx.query<ExecutionWorkspaceRow>(`SELECT * FROM execution_workspaces WHERE space_id=$1 AND workspace_location_id=$2 AND owner_kind=$3 AND ${kind==='delegation'?'delegation_id':'session_id'}=$4 ORDER BY generation DESC LIMIT 1 FOR UPDATE`,[run.space_id,locationId,kind,owner])).rows[0];
  if(!shared&&placement?.mode!=='slot'&&workspace&&workspace.state!=='retired'){
   if(workspace.state==='blocked')throw new HttpError(409,'workspace_checkpoint_recovery_required');
   const checkpoint=await reconcileCheckpointObligations(tx,workspace,user,true);
   if(checkpoint.blocked)throw new HttpError(409,'workspace_checkpoint_recovery_required');
   // Commit recovery intent before parking this Run. The existing worker will
   // resume it after the Host proves the previous writer's saved outcome.
   if(checkpoint.pending)return new JobDeferredError('workspace_checkpoint_recovering',1000);
  }
  const retainedWorkspaceId=null;
  if(!workspace||workspace.state==='retired'){
   const generation=(workspace?.generation??0)+1;
   const parent=run.parent_run_id?(await tx.query<{workspace_id:string;checkpoint_commit:string|null;checkpoint_state:string}>(`SELECT b.workspace_id,b.checkpoint_commit,b.checkpoint_state FROM execution_workspace_runs b JOIN execution_workspaces w ON w.id=b.workspace_id WHERE b.run_id=$1 AND b.space_id=$2 AND w.workspace_location_id=$3 AND w.project_id=$4 AND w.execution_host_id=$5 ORDER BY b.created_at LIMIT 1`,[run.parent_run_id,run.space_id,locationId,run.project_id,hostId])).rows[0]:null;
   if(run.delegation_id && (!parent?.checkpoint_commit || parent.checkpoint_state!=='saved'))throw new HttpError(409,'workspace_parent_checkpoint_required');
   workspace=(await tx.query<ExecutionWorkspaceRow>(`INSERT INTO execution_workspaces(id,space_id,project_id,workspace_location_id,execution_host_id,owner_kind,session_id,delegation_id,parent_workspace_id,target_ref,base_commit,generation) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,[randomUUID(),run.space_id,run.project_id,locationId,hostId,kind,kind==='conversation'?run.session_id:null,run.delegation_id??null,parent?.workspace_id??null,parent?`refs/heads/rainver/workspace-${parent.workspace_id}-g${(await tx.query<{generation:number}>('SELECT generation FROM execution_workspaces WHERE id=$1',[parent.workspace_id])).rows[0]!.generation}`:source.branch?`refs/heads/${source.branch}`:null,parent?.checkpoint_commit??null,generation])).rows[0]!;
  }
  if(workspace.state==='blocked')throw new HttpError(409,'workspace_permission_violation_needs_review');
  const outstanding=Boolean((await tx.query("SELECT 1 FROM workspace_change_sets WHERE workspace_id=$1 AND state IN ('open','ready','integrating','blocked') LIMIT 1",[workspace.id])).rowCount);
  // A shared child continues exactly where its coordinator saved: never synced to the target.
  const ref:ExecutionWorkspaceRef={...workspaceReference(workspace),...(source.workspace_baseline?{baseline_mode:source.workspace_baseline}:{}),...(!shared&&!outstanding&&!workspace.parent_workspace_id&&workspace.head_commit?{sync_to_target:true}:{})};
  const identity=(await tx.query<{epoch:number;floor:number;released:boolean}>(`SELECT w.materialization_epoch AS epoch,GREATEST(w.head_sequence,COALESCE((SELECT MAX(b.launch_sequence) FROM execution_workspace_runs b WHERE b.workspace_id=w.id),0)) AS floor,
    COALESCE(w.retention_json->>'state','') IN ('reclaimed','reclaiming') AND NOT EXISTS(SELECT 1 FROM workspace_change_sets c WHERE c.workspace_id=w.id AND c.state IN ('open','ready','integrating','blocked')
     AND (c.source_commit IS NOT NULL OR EXISTS(SELECT 1 FROM execution_workspace_runs b WHERE b.change_set_id=c.id AND b.start_commit IS NOT NULL))) AS released FROM execution_workspaces w WHERE w.id=$1`,[workspace.id])).rows[0]!;
  const supportsReclaim=(source.capabilities_json?.execution_workspaces?.reclaim??0)>=1;
  if(identity.floor||supportsReclaim)ref.launch_sequence_floor=Math.min(identity.floor,2147483646);
  if(supportsReclaim)ref.materialization_epoch=identity.epoch;
  // A release in flight may already have removed the branch. Rebuild from the
  // target (or sync a still-present branch), fencing the earlier release.
  const rebuilding=supportsReclaim&&identity.released&&!workspace.parent_workspace_id;
  if(rebuilding){delete ref.base_commit;ref.sync_to_target=true;}
  let change=(await tx.query<{id:string;revision:number;retained_workspace_id:string|null}>(`SELECT id,revision,verification_json->>'continuation_from_workspace_id' AS retained_workspace_id FROM workspace_change_sets WHERE workspace_id=$1 AND state='open' FOR UPDATE`,[workspace.id])).rows[0];
  if(!change)change=(await tx.query<{id:string;revision:number;retained_workspace_id:string|null}>(`INSERT INTO workspace_change_sets(id,workspace_id,space_id,generation,sequence,originating_run_id,root_run_id,base_commit,verification_json) SELECT $1::varchar,$2::varchar,$3::varchar,$4::integer,COALESCE(max(sequence),0)+1,$5::varchar,$6::varchar,$7::varchar,$8::jsonb FROM workspace_change_sets WHERE workspace_id=$2 RETURNING id,revision,verification_json->>'continuation_from_workspace_id' AS retained_workspace_id`,[randomUUID(),workspace.id,run.space_id,workspace.generation,run.id,run.root_run_id??run.id,
   // A rebuild never registers the released tip as a base (it is no dependent
   // and may already be pruned); the launch records the rebuilt start.
   rebuilding?null:workspace.head_commit??workspace.base_commit,JSON.stringify({slot_use_id:(workspace as ExecutionWorkspaceRow&{retention_json?:{slot_use_id?:string}}).retention_json?.slot_use_id??null,adopted_child_change_ids:[],...(retainedWorkspaceId?{continuation_from_workspace_id:retainedWorkspaceId}:{})})])).rows[0];
  await tx.query('INSERT INTO execution_workspace_runs(run_id,workspace_id,space_id,change_set_id,launch_reference_json,access_mode) VALUES($1,$2,$3,$4,$5::jsonb,$6)',[run.id,workspace.id,run.space_id,change!.id,JSON.stringify(ref),accessMode??((run.contract_snapshot_json as {workspace_access?:string})?.workspace_access==='read'?'read':'write')]);
  await new PgJobQueueRepository(tx).enqueue({job_type:'execution_workspace_checkpoint',space_id:run.space_id,user_id:user,payload:checkpointRecoveryPayload(run.id,workspace.id,0)});
  return {workspace,changeSetId:change!.id,changeRevision:change!.revision,ref,...(change!.retained_workspace_id?{retainedWorkspaceId:change!.retained_workspace_id}:{}),...(shared?{sharedWithCoordinator:true as const}:{})};
 });
 if(result instanceof WorkspaceSlotDeferred||result instanceof JobDeferredError)throw result;
 return result;
 });
}
/**
 * A read-only delegated review of the coordinator's workspace at its saved
 * checkpoint: no binding, batch or checkpoint Job. The frozen version and
 * workspace identity are stored once (delegatedWorkspaceReview) and only as
 * the *expected* basis; the Host refuses the launch unless that worktree is
 * clean at exactly this commit, under a shared lease no writer can hold beside
 * it, in a verified read-only namespace, and only its report of what it read
 * marks the review verified.
 */
async function reviewPlacement(tx:Queryable,run:RunRecord,workspace:ExecutionWorkspaceRow,commit:string,baseline:'committed'|'snapshot'|null):Promise<DelegatedReviewBinding>{
 const frozen=await freezeReview(tx,{runId:run.id,spaceId:run.space_id,workspaceId:workspace.id,generation:workspace.generation,locationId:workspace.workspace_location_id,commit});
 return {workspace,changeSetId:null,changeRevision:null,ref:reviewReference(frozen,{target_ref:workspace.target_ref,baseline_mode:baseline}),review:{commit:frozen.expected_commit}};
}
export async function recordWorkspaceLaunch(db:Queryable,run:RunRecord,info:Omit<HostWorkspaceLaunchReport,'branch'>){
 await withQueryableTransaction(db,async tx=>{
  const w=(await tx.query<ExecutionWorkspaceRow>('SELECT * FROM execution_workspaces WHERE id=$1 AND space_id=$2 AND generation=$3 FOR UPDATE',[info.id,run.space_id,info.generation])).rows[0];
  if(!w)throw new HttpError(409,'execution_workspace_generation_mismatch');
  if(w.state==='blocked')throw new HttpError(409,'workspace_permission_violation_needs_review');
  if(w.state==='retired')throw new HttpError(409,'execution_workspace_generation_retired');
  const sequence=info.launch_sequence??1;
  const binding=(await tx.query<{launch_sequence:number;floor:number|null;change_set_id:string;state:string;base_commit:string|null;source_commit:string|null;launched:boolean}>(`
   SELECT b.launch_sequence,(b.launch_reference_json->>'launch_sequence_floor')::int AS floor,c.id AS change_set_id,c.state,c.base_commit,c.source_commit,
     EXISTS(SELECT 1 FROM execution_workspace_runs prior WHERE prior.change_set_id=c.id AND prior.start_commit IS NOT NULL) AS launched
   FROM execution_workspace_runs b JOIN workspace_change_sets c ON c.id=b.change_set_id
   WHERE b.run_id=$1 AND b.space_id=$2 AND b.workspace_id=$3 FOR UPDATE OF b,c`,[run.id,run.space_id,w.id])).rows[0];
  if(!binding||info.workspace_location_id!==undefined&&info.workspace_location_id!==w.workspace_location_id)throw new HttpError(409,'execution_workspace_run_mismatch');
  if(sequence<=binding.launch_sequence)return; // Older evidence cannot reopen a saved checkpoint.

  // The per-launch start is for checkpointing that launch. Takeover can put
  // earlier edits behind it, so it is never itself proof of the batch base.
  const first=info.first_launch;
  const floor=binding.floor??0;
  let batchStart=binding.base_commit;
  if(['open','integrating','blocked'].includes(binding.state)&&binding.source_commit===null&&!binding.launched){
   if(first&&info.workspace_location_id===w.workspace_location_id&&first.sequence>floor&&first.sequence<=sequence
    &&(first.sequence<sequence||first.start_commit===info.start_commit)){
    batchStart=first.start_commit;
   }else if(first===undefined&&sequence===floor+1){
    // An older Host can still prove the first possible launch after binding.
    batchStart=info.start_commit;
   }else throw new HttpError(409,'workspace_first_launch_identity_missing');
  }
  if(!batchStart)throw new HttpError(409,'workspace_first_launch_identity_missing');
  await tx.query(`UPDATE execution_workspace_runs SET start_commit=$4,checkpoint_state='pending',checkpoint_commit=NULL,checkpoint_recovery_json='{}'::jsonb,launch_sequence=$5 WHERE run_id=$1 AND space_id=$2 AND workspace_id=$3`,[run.id,run.space_id,w.id,info.start_commit,sequence]);
  // A rebuilt materialization is active again; its earlier reclaim stays as
  // history. Its start is the new base and tip: a released tip must not stay
  // recorded as head/base, or a later cleanup would expect (and a rebuild
  // would start from) a commit the Host no longer has. A late reply of the
  // older release sees `active` and leaves this state alone.
  const rebuilt=(await tx.query<{released:boolean}>(`SELECT COALESCE(retention_json->>'state','') IN ('reclaimed','reclaiming') AS released FROM execution_workspaces WHERE id=$1`,[w.id])).rows[0]?.released;
  if(rebuilt){
   await tx.query('UPDATE execution_workspaces SET base_commit=$2,head_commit=$2 WHERE id=$1',[w.id,batchStart]);
   // Every unlaunched batch opened since the release (however many Runs joined
   // it before one launched) now starts at the rebuilt base, not the released tip.
   await tx.query("UPDATE workspace_change_sets SET base_commit=$2 WHERE workspace_id=$1 AND state='open' AND source_commit IS NULL",[w.id,batchStart]);
  }
  await tx.query(`UPDATE execution_workspaces SET retention_json=retention_json||jsonb_build_object('state','active','reason','run_active','assessed_at',now()) WHERE id=$1 AND retention_json->>'state' IS DISTINCT FROM 'active'`,[w.id]);
  // This launch report is the Host's own, newer observation that the branch and
  // worktree exist: an earlier inventory that found neither is stale and must not
  // turn this generation's new work back into "missing" when its Run ends.
  await tx.query(`UPDATE execution_workspaces SET inventory_json=inventory_json||jsonb_build_object('branch',true,'worktree',true,'observed_by_launch_at',now()) WHERE id=$1 AND (inventory_json->>'branch'='false' OR inventory_json->>'worktree'='false')`,[w.id]);
  await tx.query(`UPDATE execution_workspaces SET state='ready',base_commit=COALESCE(base_commit,$3),target_ref=COALESCE(target_ref,$4),baseline_mode=COALESCE($5,baseline_mode),snapshot_head=COALESCE($6,snapshot_head),base_tree=COALESCE($7,base_tree),updated_at=now() WHERE id=$1 AND space_id=$2`,[w.id,run.space_id,batchStart,info.target_ref,info.baseline_kind??null,info.snapshot_head??null,info.baseline_tree??null]);
  if(batchStart!==binding.base_commit)await tx.query('UPDATE workspace_change_sets SET base_commit=$2 WHERE id=$1',[binding.change_set_id,batchStart]);
  // The target may have moved since the batch was saved, also outside Rainver: a developing turn learns of it early.
  const developing=(await tx.query<{change_set_id:string}>("SELECT change_set_id FROM execution_workspace_runs WHERE run_id=$1 AND workspace_id=$2 AND access_mode='write'",[run.id,w.id])).rows[0];
  if(developing)await enqueueMergeCheck(tx,developing.change_set_id,run.id);
  const jobs=new PgJobQueueRepository(tx);
  const queued=(await tx.query("SELECT 1 FROM jobs WHERE job_type='execution_workspace_checkpoint' AND status IN ('pending','claimed','running') AND payload_json->>'run_id'=$1 AND payload_json->>'workspace_id'=$2 AND (payload_json->>'launch_sequence')::int=$3 LIMIT 1",[run.id,w.id,sequence])).rowCount;
  if(!queued)await jobs.enqueue({job_type:'execution_workspace_checkpoint',space_id:run.space_id,user_id:run.instructed_by_user_id??run.owner_user_id??null,payload:checkpointRecoveryPayload(run.id,w.id,sequence)});
 });
}

/** Resolution Runs bind only to the current server-created integration attempt. */
export async function integrationWorkspaceForRun(db:Queryable,run:RunRecord,hostId:string,locationId:string,inline?:{id:string;attempt:string}){
 const contract=run.contract_snapshot_json as {workspace_integration_id?:string;workspace_integration_attempt_id?:string};
 const row=(await db.query<{workspace_id:string;generation:number;attempt_id:string;change_set_id:string;change_revision:number;attempt_epoch:number|null}>(`SELECT (m.detail_json->>'materialization_epoch')::int AS attempt_epoch,m.workspace_id,m.generation,m.attempt_id,m.change_set_id,c.revision AS change_revision FROM task_merges m JOIN workspace_change_sets c ON c.id=m.change_set_id
   WHERE m.id=$1 AND m.space_id=$2 AND (m.resolution_run_id=$3 OR (m.detail_json->>'reply_owner_run_id'=$3 AND m.detail_json->>'inline_phase_state'='running')) AND m.status='resolving' AND m.attempt_id=$4`,[inline?.id??contract.workspace_integration_id,run.space_id,run.id,inline?.attempt??contract.workspace_integration_attempt_id])).rows[0];
 if(!row)throw new HttpError(409,'workspace_integration_attempt_changed');
 const workspace=(await db.query<ExecutionWorkspaceRow & {materialization_epoch:number}>('SELECT * FROM execution_workspaces WHERE id=$1 AND space_id=$2 AND execution_host_id=$3 AND workspace_location_id=$4 AND project_id=$5',[row.workspace_id,run.space_id,hostId,locationId,run.project_id])).rows[0];
 if(!workspace)throw new HttpError(404,'Workspace unavailable');
 const host=(await db.query<{capabilities_json:{execution_workspaces?:{version:number}}}>('SELECT capabilities_json FROM hosts WHERE id=$1',[hostId])).rows[0];
 if(host?.capabilities_json?.execution_workspaces?.version!==2)throw new HttpError(409,'execution_workspace_host_upgrade_required');
 const user=run.instructed_by_user_id??run.owner_user_id;
 if(!user)throw new HttpError(403,'Execution has no responsible user');
 await assertProjectWriterForMutation(db,run.space_id,workspace.project_id,user);
 return {workspace,changeSetId:row.change_set_id,changeRevision:row.change_revision,ref:{id:workspace.id,generation:row.generation,...(row.attempt_epoch!==null?{materialization_epoch:row.attempt_epoch}:{}),integration_id:row.attempt_id} as ExecutionWorkspaceRef};
}


export async function completedWorkspaceRun(db:Queryable,changeId:string,spaceId:string,/** The Run a click would complete the open batch with. */ beforeClick=false){
 const binding=(await db.query<{run_id:string}>(`SELECT b.run_id FROM execution_workspace_runs b JOIN workspace_change_sets c ON c.id=b.change_set_id
  WHERE c.id=$1 AND c.space_id=$2 AND ($3::boolean OR c.completion_basis LIKE 'user:%' OR b.run_id=c.completion_basis)
  ORDER BY b.created_at DESC,b.run_id DESC LIMIT 1`,[changeId,spaceId,beforeClick])).rows[0];
 return binding?new (await import('../runs/repository.js')).PgRunRepository(db).getRun(spaceId,binding.run_id):null;
}
