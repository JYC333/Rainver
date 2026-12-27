import {archiveRetiredWorkspaceThreads} from '../hosts/workspaceProfileRetirement.js';
import {publishedWorkspaceState,cleanupPublicationStatus,settleLegacyCleanupPublication} from './workspacePublicationState.js';
import {recordWorkspaceLanding,refreshWorkspaceLifecycle} from '../hosts/workspaceLifecycle.js';
import {wakeJobWorkers} from '../jobs/wakeSignal.js';
import {wakeSlotHoldWaiters} from './delegatedWorkspaceSlots.js';
import {allPendingCheckpointsExhaustedSql,checkpointRecoveryPayload,unlaunchedCheckpointSql} from './workspaceCheckpointState.js';
import { retryAdmissionBlocker, closeAdmissionBlocker } from "./workspaceActionRules.js";
import { workspaceStateRefusal } from "./workspaceStateRefusal.js";
import {admitWorkspaceDiscard} from './workspaceDiscard.js';
import {workspaceClosureRequest} from './workspaceClosureRequest.js';
import {workspaceRetentionRegistration} from './workspaceRetentionOperations.js';
import {confirmWorkspaceSource} from '../hosts/workspaceSourceCheck.js';
import {getDbPool} from '../../db/pool.js';
import {workspaceBranchAlignRegistration} from './workspaceBranchAlign.js';
import {workspaceChangeListRegistration} from './workspaceChangeList.js';
import {queueWorkspaceBackgroundMerge} from './workspaceBackgroundMerge.js';
import {automaticMerge,automaticMergeDetail} from './workspaceAutomaticMerge.js';
import {mergeStepsOfClick} from './workspaceMergeProgress.js';
import {nativeWorkspaceRegistration,workspaceChangeGetRegistration} from './workspaceNativeOperations.js';
import type {ServerConfig} from '../../config.js';
import {workspaceVerificationRegistrations} from './workspaceVerificationOperations.js';
import {workspaceCheckpointRunSettledSql} from './workspacePolicy.js';
import {admitPublicationPlan,frozenPublicationDetail,frozenPublicationPlan,isPlanSwitch,publicationConflict,requiresNativePublication,switchedPlanDetail} from './workspacePublicationPlan.js';
import {bodyWithheld} from '../access/contentAccessTypes.js';
import {randomUUID} from 'node:crypto';
import {assessWorkspaceRetention,recordRetention} from '../hosts/workspaceRetention.js';
import {enqueueWorkspaceCleanup} from '../hosts/workspaceCleanup.js';
import {retirePreverification} from './workspacePreverification.js';
import type {ExecutionWorkspaceRow} from './executionWorkspaces.js';
import type {OperationActor,RegisteredSystemActionDefinition} from '@rainver/protocol';
import {WorkspaceChangeCompleteInputSchema,WorkspaceIntegrationRetryInputSchema,WorkspaceChangeAbandonInputSchema} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import {PgRunRepository} from '../runs/repository.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import type {OperationRegistration} from '../systemActions/operations/types.js';
import {OperationBusinessError,OperationRefusal,hidden} from '../systemActions/operations/errors.js';
import { authorizedWorkspaceChange, refuseSharedDelegatedPublication } from "./workspaceChangeAuthority.js";

export function workspaceOperationRegistrations(definitions:ReadonlyMap<string,RegisteredSystemActionDefinition>,config?:ServerConfig):OperationRegistration[]{
 const native=config?nativeWorkspaceRegistration(definitions,config):null;
 return [workspaceChangeGetRegistration(definitions),workspaceChangeListRegistration(definitions),workspaceBranchAlignRegistration(definitions),workspaceRetentionRegistration(definitions,config?id=>confirmWorkspaceSource(getDbPool(config.databaseUrl!),id,config.workspaceRoot):undefined),...workspaceVerificationRegistrations(definitions),{
  definition:definitions.get('workspace.change.complete')!,
  ...(native?{async afterCommit(output,actor){wakeJobWorkers();await native.afterCommit?.(output,actor);}}:{}),
  async resolve(db,raw,actor){const input=WorkspaceChangeCompleteInputSchema.parse(raw),c=await authorizedWorkspaceChange(db,input.change_set_id,actor,false,true);return {authority:`workspace:${c.workspace_id}`,targets:{workspace_id:c.workspace_id,change_set_id:c.id},resourceType:'project',resourceId:c.project_id};},
  async authorize(db,raw,actor){
   const input=WorkspaceChangeCompleteInputSchema.parse(raw),c=await authorizedWorkspaceChange(db,input.change_set_id,actor,true,true);
   if(input.background&&(actor.run_id||actor.principal.kind!=='user'))throw hidden();
   await refuseSharedDelegatedPublication(db,actor,c,input.action);
  },
  async authorizeResult(db,raw,actor){await authorizedWorkspaceChange(db,(raw as {change_set_id:string}).change_set_id,actor,false,true);},
  async execute(db,raw,actor,invocation){
   const input=WorkspaceChangeCompleteInputSchema.parse(raw),c=await authorizedWorkspaceChange(db,input.change_set_id,actor,true,true);
   if(input.background&&config)return queueWorkspaceBackgroundMerge(db,config,actor,c,input);
   if(input.background)throw workspaceStateRefusal('action_not_authorized');
   await refuseSharedDelegatedPublication(db,actor,c,input.action);
   if(actor.run_id&&native){
    const capability=(await db.query<{native:boolean|null}>("SELECT (capabilities_json->>'native_workspace_integration')::boolean AS native FROM hosts WHERE id=$1",[c.execution_host_id])).rows[0]?.native;
    if(input.action||capability)return native.execute(db,raw,actor,invocation);
   }
   if((await db.query("SELECT 1 FROM execution_workspace_runs WHERE change_set_id=$1 AND checkpoint_state='blocked' LIMIT 1",[c.id])).rowCount)throw new OperationBusinessError('operation_conflict',409,'workspaces');
   const owner=(await db.query<{state:string;exhausted:boolean}>(`SELECT w.state,${allPendingCheckpointsExhaustedSql('c')} AS exhausted FROM execution_workspaces w JOIN workspace_change_sets c ON c.workspace_id=w.id WHERE c.id=$1`,[c.id])).rows[0];
   if(!owner||['blocked','retired'].includes(owner.state))throw new OperationBusinessError('operation_conflict',409,'workspaces');
   const blockedWithoutIntegration=c.state==='blocked'&&!(await db.query('SELECT 1 FROM task_merges WHERE change_set_id=$1',[c.id])).rowCount;
   if(c.revision!==input.expected_revision||c.state!=='open'&&!blockedWithoutIntegration&&!(input.commit&&c.state==='no_changes'))throw new OperationBusinessError('operation_conflict',409,'workspaces');
   if(input.commit){
    if((await db.query('SELECT 1 FROM execution_workspaces WHERE id=$1 AND parent_workspace_id IS NOT NULL',[c.workspace_id])).rowCount)throw new OperationBusinessError('operation_conflict',409,'workspaces');
    if((await db.query('SELECT 1 FROM task_merges WHERE change_set_id=$1',[c.id])).rowCount)throw new OperationBusinessError('operation_conflict',409,'workspaces');
    await db.query("UPDATE workspace_change_sets SET verification_json=jsonb_set(verification_json,'{submitted_commit}',$2::jsonb) WHERE id=$1",[c.id,JSON.stringify({source_commit:input.commit,user_id:actor.on_behalf_of_user_id,run_id:actor.run_id})]);
   }
   let recoveryOnly=false;
   if(owner.exhausted){
    const pending=(await db.query<{run_id:string;status:string;settled:boolean;launch_sequence:number}>(`SELECT b.run_id,b.launch_sequence,r.status,${workspaceCheckpointRunSettledSql('r')} AS settled FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.change_set_id=$1 AND b.checkpoint_state='pending' FOR SHARE OF r`,[c.id])).rows;
    const recoveryId=randomUUID();
    for(const binding of pending){
     if(!binding.settled)throw new OperationBusinessError('operation_conflict',409,'workspaces');
     if(binding.status==='waiting_for_dependency')recoveryOnly=true;
     const visible=await new PgRunRepository(db).getVisibleRun(actor.space_id,actor.on_behalf_of_user_id!,binding.run_id);
     if(!visible||bodyWithheld(visible.effective_access_level))throw hidden();
     await db.query("UPDATE execution_workspace_runs SET checkpoint_recovery_json=$3::jsonb WHERE run_id=$1 AND workspace_id=$2",[binding.run_id,c.workspace_id,JSON.stringify({state:'requested',request_id:recoveryId,launch_sequence:binding.launch_sequence})]);
     await new PgJobQueueRepository(db).enqueue({job_type:'execution_workspace_checkpoint',space_id:actor.space_id,user_id:actor.on_behalf_of_user_id,payload:checkpointRecoveryPayload(binding.run_id,c.workspace_id,binding.launch_sequence,{request_id:recoveryId})});
    }
   }
   if(recoveryOnly){
    // A yielded manager still owns an unfinished turn. Recover its frozen
    // checkpoint without turning a repair request into publication intent.
    await db.query("UPDATE workspace_change_sets SET state='open',completion_basis=NULL,revision=revision+1,updated_at=now() WHERE id=$1",[c.id]);
    return {change_set_id:c.id,revision:c.revision+1,state:'open',integration_id:null};
   }
   await db.query(`UPDATE workspace_change_sets SET state='ready',revision=revision+1,summary=$2,completion_basis=$3,verification_json=(verification_json-'error'-'slot_recovery')||$4::jsonb,updated_at=now() WHERE id=$1`,[c.id,input.summary,actor.run_id??`user:${actor.principal.id}`,JSON.stringify(actor.run_id?{reply_owner_run_id:actor.run_id}:{})]);
   await new PgJobQueueRepository(db).enqueue({job_type:'execution_workspace_complete',space_id:actor.space_id,user_id:actor.on_behalf_of_user_id,payload:{change_set_id:c.id}});
   return {change_set_id:c.id,revision:c.revision+1,state:'ready',integration_id:null};
  },
 },
 ...(['workspace.integration.retry','workspace.change.abandon'] as const).map(id=>{
  const retry=id==='workspace.integration.retry';
  async function subject(db:Queryable,raw:unknown,actor:OperationActor,lock=false){
   const input=retry?WorkspaceIntegrationRetryInputSchema.parse(raw):WorkspaceChangeAbandonInputSchema.parse(raw);
   const integration=retry?(await db.query<{change_set_id:string}>('SELECT change_set_id FROM task_merges WHERE id=$1 AND space_id=$2 AND workspace_id IS NOT NULL',[(input as {integration_id:string}).integration_id,actor.space_id])).rows[0]:null;
   const changeId=retry?integration?.change_set_id:(input as {change_set_id:string}).change_set_id;
   if(!changeId)throw hidden();
   const c=await authorizedWorkspaceChange(db,changeId,actor,lock,true,false,!retry);
   await refuseSharedDelegatedPublication(db,actor,c,undefined);
   return {c,input};
  }
  return {
   definition:definitions.get(id)!,
   ...(retry&&native?{afterCommit:native.afterCommit}:!retry?{async afterCommit(){wakeJobWorkers();}}:{}),
   async resolve(db,raw,actor){const {c}=await subject(db,raw,actor);return {authority:`workspace:${c.workspace_id}`,targets:{workspace_id:c.workspace_id,change_set_id:c.id},resourceType:'project',resourceId:c.project_id};},
   async authorize(db,raw,actor){await subject(db,raw,actor,true);},
   async authorizeResult(db,raw,actor){await authorizedWorkspaceChange(db,(raw as {change_set_id:string}).change_set_id,actor,false,true,false,!retry);},
   async execute(db,raw,actor){
    const {c,input}=await subject(db,raw,actor,true);
    const m=(await db.query<{id:string;revision:number;status:string;attempt_id:string;requested_by_user_id:string;detail_json:Record<string,unknown>}>('SELECT id,revision,status,attempt_id,requested_by_user_id,detail_json FROM task_merges WHERE change_set_id=$1 AND space_id=$2 FOR UPDATE',[c.id,actor.space_id])).rows[0];
    if(retry){
     const workspaceState=(await db.query<{state:string}>('SELECT state FROM execution_workspaces WHERE id=$1',[c.workspace_id])).rows[0]?.state??'blocked';
     const checkpointBlocked=Boolean((await db.query("SELECT 1 FROM execution_workspace_runs WHERE change_set_id=$1 AND checkpoint_state='blocked' LIMIT 1",[c.id])).rowCount);
     const blocker=retryAdmissionBlocker(c.state,m?.status??null,workspaceState,checkpointBlocked);
     if(blocker)throw workspaceStateRefusal(blocker);
     if(!m||m.revision!==input.expected_revision)throw workspaceStateRefusal('revision_moved');
     const {resolution,repair_instruction,reconcile_only,publication}=WorkspaceIntegrationRetryInputSchema.parse(input);
     if(resolution&&(actor.principal.kind!=='user'||actor.run_id||actor.on_behalf_of_user_id!==m.requested_by_user_id))throw hidden();
     if(repair_instruction&&(actor.principal.kind!=='agent'||!actor.run_id||actor.on_behalf_of_user_id!==m.requested_by_user_id))throw hidden();
     const capable=actor.run_id&&native&&(await db.query<{native:boolean|null}>("SELECT (capabilities_json->>'native_workspace_integration')::boolean AS native FROM hosts WHERE id=$1",[c.execution_host_id])).rows[0]?.native;
     if(capable&&!resolution){
      const summary=(await db.query<{summary:string|null}>('SELECT summary FROM workspace_change_sets WHERE id=$1',[c.id])).rows[0]?.summary??'Recover saved integration';
      return native!.retry(db,{change_set_id:c.id,expected_revision:c.revision,summary,action:reconcile_only?'reconcile':'prepare',...(publication?{publication}:{})},actor);
     }
     // A frozen fast-forward/merge plan keeps its strategy on this route too:
     // the person's retry (with or without a content resolution) goes through the
     // controlled integration Job, whose Host finish publishes the recorded chain.
     // Never downgrade it to a squash silently; only an explicit switch of a
     // chain the Host never held is admitted. A rebase is replayed only in an
     // Agent session or an automatic merge, so otherwise it publishes a recorded chain or is refused.
     const admitted=publication?await admitPublicationPlan(db,c,publication,m,actor):null;
     const switched=isPlanSwitch(m,admitted);
     // An automatic merge replays its batch again; it does not depend on the chain of the attempt that stopped.
     const automatic=!actor.run_id&&!switched&&!resolution&&!reconcile_only&&automaticMerge(m.detail_json);
     if(!reconcile_only&&!automatic&&requiresNativePublication(switched?admitted:frozenPublicationPlan(m.detail_json))){
      const chain=switched?undefined:m.detail_json.publication as {chain_tip?:unknown}|undefined;
      if(typeof chain?.chain_tip!=='string')throw publicationConflict('native_publication_chain_unrecorded');
     }
     const paths=m.detail_json.conflicted_files;
     if((resolution||repair_instruction)&&(m.status!=='conflict'||!Array.isArray(paths)||paths.length===0||paths.length>500||!paths.every(p=>typeof p==='string')))throw new OperationBusinessError('operation_conflict',409,'workspaces');
     // An inconclusive check must not take away the next click's automatic
     // rebase option. Only a publication retry can use it to run commands.
     const detail=reconcile_only?{reconcile_only:true,...(automaticMerge(m.detail_json)?{background_merge_auto:true}:{})}:resolution?{human_resolution:{instruction:resolution,user_id:actor.on_behalf_of_user_id,paths}}
      :repair_instruction?{agent_repair:{instruction:repair_instruction,user_id:actor.on_behalf_of_user_id,run_id:actor.run_id,paths}}:{};
     await db.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,onto_commit=NULL,task_commit=NULL,resolution_run_id=NULL,detail_json=jsonb_build_object('previous_attempt',attempt_id,'previous_detail',detail_json)||$3::jsonb,updated_at=now() WHERE id=$1`,[m.id,randomUUID(),JSON.stringify({...(switched?switchedPlanDetail(m.detail_json,admitted!,{user_id:actor.on_behalf_of_user_id!,run_id:actor.run_id??null}):automatic?{...automaticMergeDetail(m.detail_json),...mergeStepsOfClick('system')}:frozenPublicationDetail(m.detail_json)),materialization_epoch:(await db.query<{materialization_epoch:number}>('SELECT materialization_epoch FROM execution_workspaces WHERE id=$1',[c.workspace_id])).rows[0]!.materialization_epoch,...detail,...(actor.run_id?{reply_owner_run_id:actor.run_id,verification_request:{run_id:actor.run_id,user_id:actor.on_behalf_of_user_id}}:{})})]);
     // A person retrying publication completes the batch as on the original
     // click. The repair Run may have a binding only to its own later turn.
     const personalRetry=!actor.run_id&&!reconcile_only&&actor.principal.kind==='user'&&actor.on_behalf_of_user_id===m.requested_by_user_id;
     await db.query(`UPDATE workspace_change_sets c SET state='integrating',revision=revision+1,
      completion_basis=CASE WHEN $2::boolean AND EXISTS(SELECT 1 FROM runs preparer
       WHERE preparer.id=c.completion_basis AND preparer.space_id=c.space_id AND preparer.contract_snapshot_json->>'workspace_merge_change_set_id'=c.id)
       AND NOT EXISTS(SELECT 1 FROM execution_workspace_runs b WHERE b.change_set_id=c.id AND b.run_id=c.completion_basis)
       THEN $3::varchar ELSE completion_basis END,updated_at=now() WHERE c.id=$1`,[c.id,personalRetry,`user:${m.requested_by_user_id}`]);
     await new PgJobQueueRepository(db).enqueue({job_type:'task_merge',space_id:actor.space_id,user_id:actor.on_behalf_of_user_id,payload:{merge_id:m.id,workspace_id:c.workspace_id}});
     return {change_set_id:c.id,revision:c.revision+1,state:'integrating',integration_id:m.id};
    }
    const abandon=WorkspaceChangeAbandonInputSchema.parse(input);
    const reclaim=abandon.reclaim===true;
    if(c.revision!==input.expected_revision)throw new OperationRefusal(409,'workspaces','The change revision moved. Read workspace.change.get and retry with its current revision.',{code:'workspace_revision_moved',current_revision:c.revision});
    const publication=await cleanupPublicationStatus(db,c.id);
    if(closeAdmissionBlocker(c.state,publication.status,false,false,false,reclaim))throw new OperationRefusal(409,'workspaces','This change is closed or its integration is still active. Read workspace.change.get before retrying.',{code:'workspace_change_not_closable',state:c.state,integration_status:m?.status??null});
    const saved=(c as {source_commit?:string|null;base_commit?:string|null});
    const closure=abandon.review;
    if(c.access==='project_cleanup'&&!closure)throw workspaceStateRefusal('review_required');
    if(reclaim&&!closure)throw new OperationRefusal(409,'workspaces','Reclamation requires a review of the exact saved source and the person\'s explicit discard instruction.',{code:'workspace_discard_review_required'});
    const discard=reclaim?await admitWorkspaceDiscard(db,c,closure!.source_commit,actor):null;
    const savedDifference=Boolean(saved.source_commit&&saved.source_commit!==saved.base_commit);
    if(closure&&closure.source_commit!==saved.source_commit)throw new OperationRefusal(409,'workspaces','The saved source changed. Read workspace.change.get and review its exact source_commit before retrying.',{code:'workspace_review_source_moved'});
    const requestSource=actor.run_id&&closure?await workspaceClosureRequest(db,actor,closure.user_request_quote,true):null;
    if(actor.run_id&&(closure||c.state==='open'&&savedDifference)&&(!closure||!requestSource))
     throw new OperationRefusal(409,'workspaces','Quote the actual discard or closure instruction from this person\'s current message or an earlier message on this conversation branch. Assistant text, attachments and other branches cannot authorize closure.',{code:'workspace_closure_request_not_found'});
    if((await db.query(`SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.change_set_id=$1 AND r.status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency') LIMIT 1`,[c.id])).rowCount)throw new OperationRefusal(409,'workspaces','A Run still uses this change. Wait for it to finish or confirm cancellation before retrying.',{code:'workspace_run_active'});
    const pendingCheckpoint=Boolean((await db.query("SELECT 1 FROM execution_workspace_runs WHERE change_set_id=$1 AND checkpoint_state NOT IN ('saved','blocked') LIMIT 1",[c.id])).rowCount);
    const deferredProof=Boolean(closure&&pendingCheckpoint&&!(await db.query(`SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id AND r.space_id=b.space_id
     WHERE b.change_set_id=$1 AND b.checkpoint_state='pending' AND NOT ${unlaunchedCheckpointSql('b','r')} LIMIT 1`,[c.id])).rowCount);
    if(closure&&pendingCheckpoint&&!deferredProof)throw new OperationRefusal(409,'workspaces','A workspace checkpoint is still pending. A missing launch receipt is recovered only after the Host confirms exit and a clean unchanged saved tree. If that proof is unavailable, preserve the files and repair the checkpoint before reclamation.',{code:'workspace_checkpoint_pending',recovery_action:'workspace.change.complete'});
    if(pendingCheckpoint&&!deferredProof&&!(await db.query(`SELECT 1 FROM workspace_change_sets c WHERE c.id=$1 AND ${allPendingCheckpointsExhaustedSql('c')}`,[c.id])).rowCount)throw new OperationRefusal(409,'workspaces','Checkpoint recovery is still in progress. Retry after it settles.',{code:'workspace_checkpoint_pending'});
    if(publication.settleLegacy)await settleLegacyCleanupPublication(db,c.id);
    const resultState=reclaim&&publishedWorkspaceState(c.state)?c.state:'abandoned';
    await db.query(`UPDATE workspace_change_sets SET state=$3,revision=revision+1,verification_json=verification_json||$2::jsonb,updated_at=now() WHERE id=$1`,[c.id,JSON.stringify({abandon_reason:(input as {reason:string}).reason,blocked_bindings_retained:true,pending_checkpoint_retained:pendingCheckpoint,...(closure?{closure_review:{...closure,request_source:requestSource,reviewed_by_run_id:actor.run_id,user_id:actor.on_behalf_of_user_id,disposition:reclaim?'discard_requested':'withdrawn_retaining_source'}}:{})}),resultState]);
    if(m&&!['merged','no_changes'].includes(publication.status??''))await db.query("UPDATE task_merges SET status='superseded',completed_at=COALESCE(completed_at,now()),updated_at=now() WHERE id=$1 AND status<>'superseded'",[m.id]);
    const w=(await db.query<ExecutionWorkspaceRow & {retention_json:Record<string,unknown>}>('SELECT * FROM execution_workspaces WHERE id=$1',[c.workspace_id])).rows[0]!;
    if(discard){
     await recordRetention(db,w.id,{discard_intent:{...discard,review:closure,request_source:requestSource},reclaim_requested_at:discard.requested_at,hold_until:null});
     await wakeSlotHoldWaiters(db,w.id);
     // New turns must allocate a fresh generation, never revive this deletion grant.
     await db.query("UPDATE execution_workspaces SET state='retired',updated_at=now() WHERE id=$1",[w.id]);
     await archiveRetiredWorkspaceThreads(db,w);
    }
    // Permission/receipt violations cannot be cleared by relabelling a checkpoint.
    // Retire the old identity only after its last unfinished change is withdrawn;
    // a later conversation turn gets a fresh generation and keeps this evidence.
    if((w.state==='blocked'||pendingCheckpoint)&&!(await db.query("SELECT 1 FROM workspace_change_sets WHERE workspace_id=$1 AND state IN ('open','ready','integrating','blocked') LIMIT 1",[w.id])).rowCount)
     await db.query("UPDATE execution_workspaces SET state='retired',updated_at=now() WHERE id=$1",[w.id]);
    // An explicitly reviewed missing source stays missing in history, but no
    // longer counts as unresolved after the last owed batch was withdrawn.
    if(closure&&w.retention_json?.state==='missing'&&w.retention_json?.reason==='branch_missing'
     &&!(await db.query("SELECT 1 FROM workspace_change_sets WHERE workspace_id=$1 AND state IN ('open','ready','integrating','blocked') LIMIT 1",[w.id])).rowCount){
     await recordRetention(db,w.id,{missing_acknowledged_at:new Date().toISOString(),missing_acknowledged_by:actor.on_behalf_of_user_id});
     await recordRetention(db,w.id,{...await assessWorkspaceRetention(db,w.id)});
    }
    if(m&&publishedWorkspaceState(resultState))await recordWorkspaceLanding(db,m.id);
    await retirePreverification(db,c.id);
    if(w.head_commit&&(!pendingCheckpoint||deferredProof))await enqueueWorkspaceCleanup(db,w,{id:w.id,generation:w.generation},w.head_commit,true,actor.on_behalf_of_user_id!,undefined,undefined,discard?'now':undefined);
    await refreshWorkspaceLifecycle(db,w.id);
    return {change_set_id:c.id,revision:c.revision+1,state:resultState,integration_id:m?.id??null};
   },
  } satisfies OperationRegistration;
 })];}
