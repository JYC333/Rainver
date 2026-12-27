import {recordNativeChildAdoption} from './workspaceNativeAdoption.js';
import {recordWorkspaceLanding,refreshWorkspaceLifecycle} from './workspaceLifecycle.js';
import {assertWorkspaceContributorsReadable} from '../projectFolders/workspaceContributors.js';
import {deferIfSourceReleasePending} from './workspaceSourceFence.js';
import {verifyBasicWorkspaceCandidate} from './workspaceBasicVerification.js';
import {bodyWithheld} from '../access/contentAccessTypes.js';
import {HARD_TERMINAL_RUN_STATUSES} from '../runs/orchestrationResults.js';
import {workspaceVerificationLayout} from './workspaceVerificationLayout.js';
import {tryWithJobAdvisoryLock} from '../jobs/jobLock.js';
import {workspaceLocationFrame} from './workspaceLocation.js';
import {postWorkspaceIntegrationNotice} from '../projectFolders/workspaceIntegrationNotices.js';
import {randomUUID} from 'node:crypto';
import type {ExecutionWorkspaceRef} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import type {Pool} from '../../db/pool.js';
import {withQueryableTransaction,type Queryable} from '../routeUtils/common.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {JobDeferredError} from '../jobs/handlerRegistry.js';
import {PgRunRepository,type RunRecord} from '../runs/repository.js';
import {conversationPlanReader,mergeTargetLock} from '../projectFolders/conversationMerge.js';
import {PgVerificationEngine,workspaceVerificationCommands,type WorkspaceVerificationOutcome,type WorkspaceVerificationReuse} from '../runs/verification/engine.js';
import {HostCommandVerificationExecutor} from '../runs/verification/hostCommandExecutor.js';
import {agentGitIdentity} from '../runs/agentGitIdentity.js';
import {assertProjectWriterForMutation} from '../projects/access.js';
import {sharedHostConnectionRegistry,type HostConnectionRegistry,type HostRequestPayload} from './connectionRegistry.js';
import {enqueueWorkspaceCleanup} from './workspaceCleanup.js';
import {workspaceHostFailureIsTemporary,WORKSPACE_INTEGRATION_LIMITS as limits} from '../projectFolders/workspacePolicy.js';
import {completedWorkspaceRun,type ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {dispatchWorkspaceRepair,requestedWorkspaceRepairOrigin} from '../projectFolders/workspaceRepair.js';
import {workspacePublicationNeedsReview} from '../projectFolders/workspacePublication.js';
import {hostLocationGit} from '../projectFolders/workspaceCommitSubmission.js';
import {automaticMerge,automaticMergeDetail,systemVerifies,conflictHandoff,mergeAllowance,mergeCostLeft,automaticMergeNeedsAgent,automaticVerificationReuse,candidateFitsCommands,candidateWasInterrupted,verifiedPlanStands,workspaceVerificationRun,TAKEN_OVER} from '../projectFolders/workspaceAutomaticMerge.js';
import {atMergeCheck,atMergeStep,mergeWaits,nextMergeRound} from '../projectFolders/workspaceMergeProgress.js';
import {enqueueMergeChecksAfterPublication} from '../projectFolders/workspaceMergeCheck.js';
import {adoptedPreverification,settleAdoptedPreverification,verificationCoverage,withoutVerifiedCandidate} from '../projectFolders/workspacePreverification.js';
import {advanceBackgroundWorkspaceMerge,backgroundMergeOwnsAttempt,restartBackgroundMerge} from '../projectFolders/workspaceBackgroundMerge.js';

export interface WorkspaceIntegrationRow {
 id:string;space_id:string;workspace_id:string;change_set_id:string;workspace_location_id:string;
 generation:number;revision:number;attempt_id:string;status:string;source_commit:string;base_commit:string;target_ref:string;
 onto_commit:string|null;task_commit:string|null;resolution_run_id:string|null;requested_by_user_id:string;
 detail_json:Record<string,unknown>;
}
import {frozenPublicationDetail,frozenPublicationPlan,requiresNativePublication} from '../projectFolders/workspacePublicationPlan.js';
export const integrationWorkspaceReference=(m:WorkspaceIntegrationRow):ExecutionWorkspaceRef=>({id:m.workspace_id,generation:m.generation,integration_id:m.attempt_id,...(m.detail_json.materialization_epoch!==undefined?{materialization_epoch:Number(m.detail_json.materialization_epoch)}:{})});
export interface WorkspaceIntegrationDeps {
 hosts?:HostConnectionRegistry;
 verify?:(input:{run:RunRecord;target:Parameters<PgVerificationEngine['verifyTaskWorkspace']>[0]['target'];base_commit_sha:string;unattended?:boolean;reuse?:WorkspaceVerificationReuse;approved_plan?:string})=>Promise<WorkspaceVerificationOutcome>;
 repair?:typeof dispatchWorkspaceRepair;
}
/** The existing task_merge Job dispatches generic owners here; one merge queue. */
export async function advanceWorkspaceIntegration(pool:Pool,config:ServerConfig,id:string,spaceId:string,deps:WorkspaceIntegrationDeps={}){
 const client=await pool.connect(),hosts=deps.hosts??sharedHostConnectionRegistry;
 const key=`workspace-integration:${id}`;
 let targetLock:string|undefined;
 let locked=false,note:((next:Record<string,unknown>|null)=>Promise<void>)|undefined,waiting:((code:string)=>Record<string,unknown>|null)|undefined;
 try{
  locked=(await client.query<{ok:boolean}>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok',[key])).rows[0]?.ok===true;
  if(!locked)throw new JobDeferredError('integration_already_advancing',5000);
  const m=(await client.query<WorkspaceIntegrationRow>('SELECT * FROM task_merges WHERE id=$1 AND space_id=$2 AND workspace_id IS NOT NULL',[id,spaceId])).rows[0];
  if(!m)return {skipped:true};
  if(backgroundMergeOwnsAttempt(m))return await advanceBackgroundWorkspaceMerge(pool,config,m,deps.repair);
  if(m.detail_json.native_integration===true)return {skipped:true};
  if(['merged','no_changes','superseded','failed','verification_failed','conflict'].includes(m.status)){
   const continuationId=m.status==='failed'||m.status==='conflict'?m.detail_json.native_target_retry_run_id:null;
   if(typeof continuationId==='string'){
    const continuation=await new PgRunRepository(client).getRun(spaceId,continuationId);
    if(continuation&&!HARD_TERMINAL_RUN_STATUSES.some(status=>status===continuation.status)){
     throw new JobDeferredError('integration_native_retry_running',60000);
    }
   }
   if(m.status!=='superseded')await postWorkspaceIntegrationNotice(client,m.id,m.attempt_id,m.status==='merged'?'integrated':m.status as 'no_changes'|'failed'|'verification_failed'|'conflict');
   return {skipped:true};
  }
  const w=(await client.query<ExecutionWorkspaceRow & {host_owner:string|null;host_kind:string}>(`SELECT w.*,h.owner_user_id AS host_owner,h.kind AS host_kind FROM execution_workspaces w JOIN hosts h ON h.id=w.execution_host_id WHERE w.id=$1 AND w.space_id=$2`,[m.workspace_id,spaceId])).rows[0];
  if(!w||w.generation!==m.generation)throw new Error('integration_workspace_generation_changed');
  if(w.host_kind==='remote'&&w.host_owner!==m.requested_by_user_id)throw new Error('integration_host_authority_changed');
  await assertProjectWriterForMutation(client,spaceId,w.project_id,m.requested_by_user_id);
  const change=(await client.query<{state:string;summary:string|null;originating_run_id:string}>('SELECT state,summary,originating_run_id FROM workspace_change_sets WHERE id=$1 AND space_id=$2',[m.change_set_id,spaceId])).rows[0];
  if(!change||change.state==='abandoned')return {skipped:true};
  const handoff=m.detail_json.native_publication_handoff as {run_id:string;launch_sequence:number;onto_commit:string;candidate_commit:string;source_commit:string;base_commit:string}|undefined;
  const reconcileOnly=m.detail_json.reconcile_only===true;
  const automatic=!reconcileOnly&&automaticMerge(m.detail_json);
  // What the person sees of this merge. It is written beside the attempt and never decides anything.
  note=async next=>{
   if(!next)return;
   Object.assign(m.detail_json,next);
   await client.query('UPDATE task_merges SET detail_json=detail_json||$2::jsonb WHERE id=$1 AND attempt_id=$3',[m.id,JSON.stringify(next),m.attempt_id]);
  };
  waiting=code=>automatic||handoff?mergeWaits(m.detail_json,code):null;
  // One session owns this attempt through prepare/check/finish. Contenders
  // return their worker immediately, and conflict resolution runs outside it.
  if(!w.parent_workspace_id){
   const target=mergeTargetLock(m);
   if(!(await client.query<{ok:boolean}>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok',[target])).rows[0]?.ok)
    throw new JobDeferredError('integration_target_busy',1500);
   targetLock=target;
  }
  const runs=new PgRunRepository(client);
  const visibleOrigin=await runs.getVisibleRun(spaceId,m.requested_by_user_id,change.originating_run_id);
  const instruction=handoff?await runs.getVisibleRun(spaceId,m.requested_by_user_id,handoff.run_id):null;
  // A preparation Run can checkpoint into the next batch. A person's adoption
  // check needs the readable origin and contributors, never a publication Run.
  if(!visibleOrigin||bodyWithheld(visibleOrigin.effective_access_level)||instruction&&bodyWithheld(instruction.effective_access_level))throw new Error('integration_origin_no_longer_visible');
  const origin=handoff?instruction:reconcileOnly?visibleOrigin:await completedWorkspaceRun(client,m.change_set_id,spaceId);
  if(!origin)throw new Error('integration_completion_no_longer_visible');
  await assertWorkspaceContributorsReadable(client,spaceId,m.requested_by_user_id,m.change_set_id);
  const originRunId=origin.id;
  const completedRepairs=()=>Array.isArray(m.detail_json.completed_repair_runs)?(m.detail_json.completed_repair_runs as unknown[]).filter((id):id is string=>typeof id==='string').slice(0,20):[];
  if(w.parent_workspace_id&&m.target_ref.startsWith('refs/heads/rainver/workspace-')){
   const parent=(await client.query<ExecutionWorkspaceRow>('SELECT * FROM execution_workspaces WHERE id=$1',[w.parent_workspace_id])).rows[0];
   if(!parent||parent.space_id!==w.space_id||parent.execution_host_id!==w.execution_host_id||parent.workspace_location_id!==w.workspace_location_id||m.target_ref!==`refs/heads/rainver/workspace-${parent.id}-g${parent.generation}`)throw new Error('integration_parent_target_mismatch');
   const frozen=await client.query(`UPDATE task_merges SET detail_json=detail_json||jsonb_build_object('native_parent',$2::jsonb) WHERE id=$1 AND (NOT detail_json ? 'native_parent' OR detail_json->'native_parent'=$2::jsonb)`,[m.id,JSON.stringify({id:parent.id,generation:parent.generation})]);
   if(!frozen.rowCount)throw new Error('integration_parent_target_mismatch');
  }
  const ref=integrationWorkspaceReference(m),author=agentGitIdentity(origin.agent_id,null);
  const frame:Omit<HostRequestPayload<'workspace_integration'>,'action'>={workspace:{...await workspaceLocationFrame(client,w,ref,config.workspaceRoot),execution_workspace:{...ref,integration_id:m.attempt_id}},source_commit:m.source_commit,base_commit:m.base_commit,target_ref:m.target_ref,author,message:change.summary??'Integrated workspace change'};
  const request=(action:HostRequestPayload<'workspace_integration'>['action'],extra:Partial<HostRequestPayload<'workspace_integration'>>={})=>hosts.requestTaskBranch(w.execution_host_id,'workspace_integration',{...frame,...extra,action});
  async function save(status:string,detail:Record<string,unknown>={},extra:{onto?:string|null;candidate?:string|null;resolution?:string|null}={}){
   await client.query(`UPDATE task_merges SET status=$2,revision=revision+1,detail_json=detail_json||$3::jsonb,onto_commit=COALESCE($4,onto_commit),task_commit=COALESCE($5,task_commit),resolution_run_id=COALESCE($6,resolution_run_id),updated_at=now() WHERE id=$1 AND attempt_id=$7`,[m.id,status,JSON.stringify(detail),extra.onto??null,extra.candidate??null,extra.resolution??null,m.attempt_id]);
  }
  async function enqueueCandidateCleanup(commit:string|null|undefined,retainBranch:boolean){
   // A missing Host receipt is still an owned resource. Persist recovery before
   // closing/replacing this attempt; cleanup captures its tip before removal.
   await enqueueWorkspaceCleanup(client,w,ref,commit??m.task_commit??m.source_commit,retainBranch,m.requested_by_user_id,undefined,commit?undefined:{source_commit:m.source_commit,base_commit:m.base_commit,target_ref:m.target_ref,author});
  }
  function handoffProgress(status:string,error:unknown,commit?:string|null){
   if(!handoff)return {};
   return {native_progress:{...m.detail_json.native_progress as object,status,error,commit:commit??handoff.candidate_commit}};
  }
  async function block(status:'failed'|'conflict'|'verification_failed',detail:Record<string,unknown>,preserve=true){
   // Freeze failed resolution/verification output before any future cleanup.
   const evidence=preserve?await request('preserve'):null;
   // The Agent already spent its verification window. Preserve the Job's
   // failing check instead of sending the same click back for another window.
   const exhaustedChecks=status==='verification_failed'&&m.detail_json[TAKEN_OVER]===true;
   if(automatic&&evidence&&!exhaustedChecks&&(!m.detail_json.conversation_checks||status==='conflict')&&automaticMergeNeedsAgent(detail.error)&&await handToAgent(status,detail,evidence)==='needs_review'){
    status='failed';detail={error:'workspace_egress_review_required'};
   }
   const retryNative=handoff&&detail.error==='native_publication_fast_forward_target_moved'
     &&frozenPublicationPlan(m.detail_json)?.strategy==='rebase'
     &&!m.detail_json.native_target_retry_used;
   const continuation=await transaction(async()=>{
    const progress=handoffProgress('failed',detail.error??null);
    await save(status,{...detail,...progress,...(evidence?{evidence_commit:evidence.candidate_commit,evidence_error:evidence.error}:{})});
    await client.query("UPDATE workspace_change_sets SET state='blocked',revision=revision+1,verification_json=verification_json||$2::jsonb,updated_at=now() WHERE id=$1 AND state<>'abandoned'",[m.change_set_id,JSON.stringify(progress)]);
    if(evidence)await enqueueCandidateCleanup(evidence.ok?evidence.candidate_commit:null,true);
    const background=handoff&&m.detail_json.background_merge_run_id===handoff.run_id;
    const continuation=retryNative&&origin
      ?await (deps.repair??dispatchWorkspaceRepair)(client,pool,config,m,w,origin,[],background?'start':true)
      :null;
    if(continuation&&background){
     await restartBackgroundMerge(client,m,continuation,'target');
     return continuation;
    }
    if(continuation){
     await client.query("UPDATE task_merges SET detail_json=detail_json||jsonb_build_object('native_target_retry_used',true,'native_target_retry_run_id',$2::text) WHERE id=$1",[m.id,continuation]);
    }
    await postWorkspaceIntegrationNotice(client,m.id,m.attempt_id,continuation?'repair_started':status);
    return continuation;
   });
   if(continuation)throw new JobDeferredError('integration_native_retry_running',60000);
   await notifyParent();return {status};
  }
  /** The original conversation Agent takes over an automatic merge that needs
   * one, with a fresh attempt of the same click. Returns only when none may or can.
   * Verification and Host I/O came before this: a Run gets the output only if
   * the person may still publish and the content still needs no review. */
  async function handToAgent(status:string,detail:Record<string,unknown>,evidence:Awaited<ReturnType<typeof request>>):Promise<'needs_review'|'unavailable'>{
   if(!evidence.ok&&workspaceHostFailureIsTemporary(evidence.error))throw new JobDeferredError(evidence.error!,30000);
   await assertPublicationAuthority();
   if(await publicationTainted())return 'needs_review';
   const stop={error:detail.error,conflicted_files:detail.conflicted_files,checks:detail.checks,diagnostics:m!.detail_json.verification_diagnostics};
   const handoff=status==='conflict'?conflictHandoff(m!.detail_json):{},maxCost=mergeCostLeft(m!.detail_json);
   if(m!.detail_json.conversation_checks&&!systemVerifies(handoff))return 'unavailable';
   if(maxCost!==undefined&&maxCost<=0)return 'unavailable';
   const runId=await transaction(async()=>{
    // Like the click itself, on the recorded quota: a Host probe here would age the check above.
    const id=await (deps.repair??dispatchWorkspaceRepair)(client,null,config,{...m!,detail_json:{...handoff,automatic_merge_stop:stop}},w!,visibleOrigin!,[],'start',maxCost===undefined?undefined:{maxCost});
    if(!id)return null;
    await enqueueCandidateCleanup(evidence.ok?evidence.candidate_commit:null,true);
    await restartBackgroundMerge(client,m!,id,'intervention',handoff,status==='conflict'?'conflict':status==='verification_failed'?'checks':undefined);
    return id;
   }).catch((error:unknown)=>{deferIfSourceReleasePending(error);return null;});
   if(runId)throw new JobDeferredError('integration_background_agent_running',10_000);
   return 'unavailable';
  }
  async function notifyParent(){
   if(!w.parent_workspace_id)return;
   const parents=(await client.query<{run_id:string}>(`SELECT DISTINCT b.run_id FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=$1 AND r.status='waiting_for_dependency'`,[w.parent_workspace_id])).rows;
   for(const parent of parents)await new PgJobQueueRepository(client).enqueue({job_type:'execution_workspace_parent_reconcile',space_id:spaceId,user_id:m.requested_by_user_id,payload:{run_id:parent.run_id}});
  }
  async function finish(state:'integrated'|'no_changes',landedCommit:string|null){
   // Publishing a verified tree can leave the candidate and target at different commits.
   const verifiedCandidate=state==='integrated'?m.task_commit:null;
   const inspected=verifiedCandidate?null:await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{workspace:await workspaceLocationFrame(client,w,ref,config.workspaceRoot),action:'inspect',operation_id:randomUUID(),retain_branch:true});
   await transaction(async()=>{
    const status=state==='integrated'?'merged':'no_changes',progress=handoffProgress(status,null,landedCommit??m.onto_commit);
    await save(status,progress);
    // The temporary attempt uses the pinned, checked commit. The landing
    // belongs to the original batch and keeps its source/adoption basis.
    await client.query('UPDATE task_merges SET merged_commit=$2,completed_at=now(),source_commit=$3,base_commit=$4 WHERE id=$1',
     [m.id,landedCommit,handoff?.source_commit??m.source_commit,handoff?.base_commit??m.base_commit]);
    await client.query("UPDATE workspace_change_sets SET state=$2,revision=revision+1,verification_json=(verification_json-'error')||$3::jsonb,updated_at=now() WHERE id=$1",[m.change_set_id,state,JSON.stringify({...m.detail_json.verification as object|undefined,...progress})]);
    if(w.parent_workspace_id&&landedCommit){
     const parent=(await client.query(`UPDATE execution_workspaces SET retention_json=CASE WHEN head_commit IS DISTINCT FROM $2 THEN retention_json||jsonb_build_object('content_changed_at',now()) ELSE retention_json END,head_commit=$2,revision=revision+1,updated_at=now() WHERE id=$1 AND (head_commit IS NULL OR head_commit=$3 OR head_commit=$2) RETURNING id`,[w.parent_workspace_id,landedCommit,m.onto_commit])).rowCount;
     if(parent)await client.query("UPDATE workspace_change_sets SET source_commit=$2,verification_json=CASE WHEN jsonb_typeof(verification_json->'adopted_child_change_ids')='array' THEN jsonb_set(verification_json,'{adopted_child_change_ids}',(verification_json->'adopted_child_change_ids')||to_jsonb($3::text),true) ELSE verification_json END,updated_at=now() WHERE workspace_id=$1 AND state IN ('open','ready')",[w.parent_workspace_id,landedCommit,m.change_set_id]);
     // A moved parent has uncertain adoption order. Keep legacy/concurrent
     // provenance conservative instead of claiming an exhaustive child list.
     else await client.query("UPDATE workspace_change_sets SET verification_json=verification_json-'adopted_child_change_ids',updated_at=now() WHERE workspace_id=$1 AND state IN ('open','ready')",[w.parent_workspace_id]);
    }
    if(w.parent_workspace_id)await recordNativeChildAdoption(client,w.id);
    const candidateTip=verifiedCandidate??(inspected?.ok?inspected.commit:null);
    await enqueueCandidateCleanup(candidateTip,false);
    await recordWorkspaceLanding(client,m.id);
    if(state==='integrated')await enqueueMergeChecksAfterPublication(client,m.id);
    if(w.head_commit)await enqueueWorkspaceCleanup(client,w,{id:w.id,generation:w.generation},w.head_commit,true,m.requested_by_user_id,m.id);
    await refreshWorkspaceLifecycle(client,w.id);
    await postWorkspaceIntegrationNotice(client,m.id,m.attempt_id,state);
   });
   await notifyParent();return {status:state};
  }
  async function transaction<T>(fn:()=>Promise<T>):Promise<T>{
   await client.query('BEGIN');try{const result=await fn();await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');throw error;}
  }
  let repairOrigin:RunRecord|null=null;
  async function assertPublicationAuthority(){
   await assertWorkspaceContributorsReadable(client,spaceId,m.requested_by_user_id,m.change_set_id);
   if((await client.query("SELECT 1 FROM execution_workspaces w WHERE w.id=$1 AND (w.state IN ('blocked','retired') OR EXISTS(SELECT 1 FROM execution_workspace_runs b WHERE b.change_set_id=$2 AND b.checkpoint_state<>'saved'))",[w.id,m.change_set_id])).rowCount)throw new Error('workspace_checkpoint_blocked');
   await assertProjectWriterForMutation(client,spaceId,w.project_id,m.requested_by_user_id);
   const host=(await client.query<{kind:string;owner_user_id:string|null}>('SELECT kind,owner_user_id FROM hosts WHERE id=$1',[w.execution_host_id])).rows[0];
   if(!host||host.kind==='remote'&&host.owner_user_id!==m.requested_by_user_id)throw new Error('integration_host_authority_changed');
   for(const [runId,reason] of [[change!.originating_run_id,'integration_origin_no_longer_visible'],[originRunId,'integration_completion_no_longer_visible'],...(m.resolution_run_id?[[m.resolution_run_id,'integration_repair_no_longer_visible']]:[]),...completedRepairs().map(id=>[id,'integration_repair_no_longer_visible'])] as Array<[string,string]>){
    const visible=await runs.getVisibleRun(spaceId,m.requested_by_user_id,runId);
    if(!visible||bodyWithheld(visible.effective_access_level))throw new Error(reason);
   }
   if(handoff&&!(await client.query(`SELECT 1 FROM runs r JOIN execution_workspace_runs b ON b.run_id=r.id AND b.space_id=r.space_id
    WHERE r.id=$1 AND r.space_id=$2 AND r.status='succeeded' AND b.workspace_id=$3 AND b.launch_sequence=$4 AND b.checkpoint_state='saved'`,
   [handoff.run_id,spaceId,w.id,handoff.launch_sequence])).rowCount)throw new Error('integration_current_run_ended');
   repairOrigin=m.detail_json.agent_repair||m.detail_json.verification_request?await requestedWorkspaceRepairOrigin(client,m):null;
  }
  async function publicationTainted(){
   return workspacePublicationNeedsReview(client,{spaceId,changeSetId:m.change_set_id,requesterId:m.requested_by_user_id,repairRunId:m.resolution_run_id,instructionRunId:handoff?.run_id??repairOrigin?.id,verificationRunIds:completedRepairs()});
  }
  if(handoff){
   if(['queued','running','waiting_for_review','waiting_for_dependency'].includes(origin.status))throw new JobDeferredError('integration_waiting_for_current_run',5000);
   if(origin.status!=='succeeded')return await block('failed',{error:'integration_current_run_ended'},false);
   const checkpoints=(await client.query<{run_id:string;launch_sequence:number;checkpoint_state:string}>(`SELECT run_id,launch_sequence,checkpoint_state FROM execution_workspace_runs
    WHERE space_id=$1 AND (change_set_id=$2 OR (workspace_id=$3 AND run_id=$4))`,[spaceId,m.change_set_id,w.id,handoff.run_id])).rows;
   if(!checkpoints.some(row=>row.run_id===handoff.run_id&&row.launch_sequence===handoff.launch_sequence))return await block('failed',{error:'integration_current_run_ended'},false);
   if(checkpoints.some(row=>row.checkpoint_state==='blocked'))return await block('failed',{error:'workspace_checkpoint_blocked'},false);
   if(checkpoints.some(row=>row.checkpoint_state!=='saved'))throw new JobDeferredError('workspace_checkpoint_pending',5000);
  }
  // A frozen fast-forward/merge plan is never published here as a squash
  // (hosts.md, "Controlled Git publication"): the Host's finish publishes the
  // recorded chain itself, or the batch stays blocked with its evidence when
  // the chain was never recorded.
  const plan=frozenPublicationPlan(m.detail_json),chain=m.detail_json.publication as {chain_tip?:unknown;chain_length?:unknown}|undefined;
  let chainPublication:Partial<HostRequestPayload<'workspace_integration'>>={};
  // An automatic attempt records its chain with its own prepare below.
  if(!reconcileOnly&&requiresNativePublication(plan)&&!(automatic&&m.status!=='verifying')){
   if(typeof chain?.chain_tip!=='string'||typeof chain.chain_length!=='number'||chain.chain_length<1)return await block('failed',{error:'native_publication_chain_unrecorded'});
   chainPublication={publication_strategy:plan!.strategy,publication_chain_tip:chain.chain_tip,publication_chain_length:chain.chain_length};
  }
  const replyOwner=m.detail_json.reply_owner_run_id;
  if(typeof replyOwner==='string'){
   const owner=await new PgRunRepository(client).getRun(spaceId,replyOwner);
   if(owner&&['queued','running','cancelling','waiting_for_review','waiting_for_dependency'].includes(owner.status))throw new JobDeferredError('integration_owned_by_current_run',10000);
   return await block('failed',{error:'integration_current_run_ended'});
  }
  await assertPublicationAuthority();
  if(await publicationTainted())return await block('failed',{error:'workspace_egress_review_required'});
  if(m.status==='resolving'){
   const r=m.resolution_run_id?await new PgRunRepository(client).getRun(spaceId,m.resolution_run_id):null;
   if(r&&['queued','running','cancelling','waiting_for_review','waiting_for_dependency'].includes(r.status))throw new JobDeferredError('integration_repair_running',10000);
   if(!r||r.status!=='succeeded')return await block(m.detail_json.repair_kind==='verification_setup'?'verification_failed':'conflict',{error:m.detail_json.repair_kind==='verification_setup'?'integration_agent_verification_failed':'integration_repair_failed'});
  }
  // A candidate this server began checking before the click (workspacePreverification).
  const adopted=automatic&&adoptedPreverification(m);
  /** This click goes on in a new, clean candidate; the present one is captured and removed. */
  async function replaceCandidate(why:Record<string,unknown>={},delayMs=1,recovery?:Parameters<typeof nextMergeRound>[1]):Promise<never>{
   await transaction(async()=>{
    await enqueueCandidateCleanup(null,false);
    await client.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,onto_commit=NULL,task_commit=NULL,detail_json=$3::jsonb,updated_at=now() WHERE id=$1 AND attempt_id=$4`,
     [m.id,randomUUID(),JSON.stringify({...withoutVerifiedCandidate(m.detail_json,m.attempt_id),...why,...nextMergeRound(m.detail_json,recovery)}),m.attempt_id]);
   });
   throw new JobDeferredError('integration_candidate_replaced',delayMs);
  }
  /**
   * How a command ended cannot be learned, so nothing that ran in this candidate counts and it may still be
   * written to. The checks start over in a clean one: a stopped Host is no reason to have an Agent repeat them.
   */
  async function verificationInterrupted(){
   const interruptions=Number(m.detail_json.verification_interruptions??0)+1;
   if(interruptions>=limits.verificationInterruptions)return await block('failed',{error:'integration_verification_interrupted'});
   return await replaceCandidate({verification_interruptions:interruptions},1,{recovery:{reason:'interrupted',times:interruptions}});
  }
  if(adopted&&m.status==='queued'&&!await settleAdoptedPreverification(client,m))return await replaceCandidate();
  /** The declared checks are no longer those this candidate was verified, or about to be verified, against. */
  async function verificationPlanChanged(){
   const changes=Number(m.detail_json.verification_plan_changes??0)+1;
   delete m.detail_json.verification;
   await client.query("UPDATE task_merges SET detail_json=detail_json-'verification' WHERE id=$1 AND attempt_id=$2",[m.id,m.attempt_id]);
   await save('verifying',{verification_plan_changes:changes,...nextMergeRound(m.detail_json,{recovery:{reason:'checks_changed',times:changes}})});
   if(changes>=limits.verificationPlanChanges)return await block('failed',{error:'integration_verification_keeps_changing'});
   throw new JobDeferredError('integration_verification_plan_changed',1000);
  }
  if(reconcileOnly||m.status!=='verifying'&&m.status!=='waiting_local_changes'){
   if(automatic)await note(atMergeStep(m.detail_json,'prepare'));
   const reply=m.status==='resolving'?await request('continue'):await request('prepare',automatic?{publication_strategy:plan!.strategy}:{});
   if(!reply.ok){
    if(['host_offline','host_disconnected','task_busy','location_busy'].some(s=>reply.error?.includes(s))||automatic&&workspaceHostFailureIsTemporary(reply.error))throw new JobDeferredError(reply.error!,30000);
    return await block('failed',{error:reply.error});
   }
   if(handoff&&reply.onto_commit!==handoff.onto_commit)return await block('failed',{error:'native_publication_fast_forward_target_moved'});
   if(reply.outcome==='no_changes'){
    if(reply.onto_commit){m.onto_commit=reply.onto_commit;await save('rebasing',{already_present_at:m.onto_commit},{onto:m.onto_commit});}
    return await finish('no_changes',null);
   }
   if(reconcileOnly)return await block(reply.outcome==='conflict'||reply.outcome==='unresolved'?'conflict':'failed',{error:'integration_not_yet_adopted',conflicted_files:reply.conflicted_files});
   if(reply.outcome==='conflict'||reply.outcome==='unresolved'){
    await save('rebasing',{conflicted_files:reply.conflicted_files},{onto:reply.onto_commit});
    if(automatic)return await block('conflict',{error:'integration_repair_unavailable',conflicted_files:reply.conflicted_files});
    // A fast-forward (and a rebase chain, fast-forwarded) publishes the recorded chain unchanged:
    // no repair here can make it apply to a moved target; a rebase is replayed again only in an Agent session.
    if(handoff||plan?.strategy==='fast_forward'||plan?.strategy==='rebase')return await block('conflict',{error:'native_publication_fast_forward_target_moved',conflicted_files:reply.conflicted_files});
    const resolution=(m.detail_json.human_resolution??m.detail_json.agent_repair) as {instruction?:unknown;user_id?:unknown;paths?:unknown}|undefined;
    if(resolution){
     if(typeof resolution.instruction!=='string'||resolution.user_id!==m.requested_by_user_id||!Array.isArray(resolution.paths)||JSON.stringify([...resolution.paths].sort())!==JSON.stringify([...reply.conflicted_files].sort()))return await block('conflict',{error:'integration_resolution_scope_changed',conflicted_files:reply.conflicted_files});
     const prepared=await request('repair',{repair_mode:repairOrigin?'agent_resolution':'user_resolution'});
     if(!prepared.ok&&workspaceHostFailureIsTemporary(prepared.error))throw new JobDeferredError(prepared.error??'host_unavailable',30000);
     if(!prepared.ok||JSON.stringify([...prepared.conflicted_files].sort())!==JSON.stringify([...reply.conflicted_files].sort()))return await block('conflict',{error:'integration_resolution_unavailable',conflicted_files:reply.conflicted_files});
    }else {
     // Integration authorization includes Agent conflict repair. The Host still
     // freezes the exact conflicting paths and enforces capture/marker guards.
     const prepared=await request('repair',{repair_mode:'agent_resolution'});
     if(!prepared.ok&&workspaceHostFailureIsTemporary(prepared.error))throw new JobDeferredError(prepared.error!,30000);
     if(!prepared.ok||JSON.stringify([...prepared.conflicted_files].sort())!==JSON.stringify([...reply.conflicted_files].sort()))return await block('conflict',{error:'integration_resolution_unavailable',conflicted_files:reply.conflicted_files});
    }
    if(m.resolution_run_id)return await block('conflict',{error:'integration_repair_incomplete',conflicted_files:reply.conflicted_files});
    const repair=deps.repair??dispatchWorkspaceRepair;
    await client.query('BEGIN');
    try{
     const runId=await repair(client,pool,config,m,w,repairOrigin??origin,reply.conflicted_files);
     if(!runId){await client.query('ROLLBACK');return await block('conflict',{error:'integration_repair_unavailable',conflicted_files:reply.conflicted_files});}
     await save('resolving',{conflicted_files:reply.conflicted_files,automatic_repairs:Number(m.detail_json.automatic_repairs??0)+1},{resolution:runId});
     await postWorkspaceIntegrationNotice(client,m.id,m.attempt_id,'repair_started');
     await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK');deferIfSourceReleasePending(error);return await block('conflict',{error:String(error),conflicted_files:reply.conflicted_files});}
    throw new JobDeferredError('integration_repair_dispatched',10000);
   }
   if(reply.outcome!=='rebased'||!reply.onto_commit||!reply.candidate_commit)return await block('failed',{error:'integration_unexpected_prepare_answer'});
   const replayed=automatic?reply.publication:undefined;
   if(automatic&&(replayed?.strategy!==plan!.strategy||!replayed.chain_tip||replayed.chain_length<1))return await block('failed',{error:'native_publication_chain_unrecorded'});
   if(replayed){
    m.detail_json.publication=replayed;
    chainPublication={publication_strategy:replayed.strategy,publication_chain_tip:replayed.chain_tip!,publication_chain_length:replayed.chain_length};
   }
   m.onto_commit=reply.onto_commit;m.task_commit=reply.candidate_commit;
   await save('verifying',replayed?{publication:replayed}:{}, {onto:m.onto_commit,candidate:m.task_commit});
   if(m.resolution_run_id){
    const completed=[...new Set([...completedRepairs(),m.resolution_run_id])];
    await client.query("UPDATE task_merges SET resolution_run_id=NULL,detail_json=detail_json||$2::jsonb WHERE id=$1 AND attempt_id=$3",[m.id,JSON.stringify({completed_repair_runs:completed}),m.attempt_id]);
    m.detail_json.completed_repair_runs=completed;m.resolution_run_id=null;
   }

  }
  if(!m.onto_commit||!m.task_commit)return await block('failed',{error:'integration_candidate_missing'});
  async function priorNativeVerification(onto:string,candidate:string){
   const previous=m.detail_json.previous_detail as {native_integration?:boolean;native_progress?:{action?:string;status?:string;error?:string;commit?:string;onto_commit?:string};verification?:{status?:string;execution?:string;candidate_commit?:string}}|undefined;
   const progress=previous?.native_progress,verification=previous?.verification;
   const commit=progress?.commit;
   if(previous?.native_integration!==true||progress?.action!=='publish'||progress.status!==(handoff?'waiting_for_target':'failed')||progress.error!=='location_busy'||
      handoff&&(handoff.candidate_commit!==commit||handoff.onto_commit!==onto)||
      progress.onto_commit!==onto||verification?.status!=='passed'||verification.execution!=='agent_native'||!commit||verification.candidate_commit!==commit)return null;
   if(commit!==candidate){
    const oid=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
    if(!oid.test(commit)||!oid.test(candidate))return null;
    const git=await hostLocationGit(client,w,originRunId,hosts,config.workspaceRoot,m.requested_by_user_id);
    const trees=(await git(['rev-parse',`${commit}^{tree}`,`${candidate}^{tree}`]))?.trim().split('\n');
    if(trees?.length!==2||!oid.test(trees[0]!)||trees[0]!==trees[1])return null;
   }
   return {...verification,source_commit:m.source_commit,candidate_commit:candidate,target_commit:onto};
  }
  let verifiedPlan:string|undefined;
  const priorVerification=m.status==='waiting_local_changes'?null:await priorNativeVerification(m.onto_commit,m.task_commit);
  if(handoff&&!priorVerification)return await block('verification_failed',{error:'native_publication_checked_tree_changed'});
  if(priorVerification){
   m.detail_json.verification=priorVerification;
   await save('verifying',{verification:priorVerification});
  }else if(m.status!=='waiting_local_changes'){

   const layout=await workspaceVerificationLayout(client,hosts,{w,origin,ref,attemptId:m.attempt_id,requesterId:m.requested_by_user_id,mergeId:m.id,workspaceRoot:config.workspaceRoot});
   if('error' in layout)return await block('verification_failed',{error:layout.error});
   const {candidateFrame,mounts:verificationMounts}=layout;
   const verificationRun=await workspaceVerificationRun(client,w,origin);
   if(!verificationRun)return await block('verification_failed',{error:'integration_source_folder_unavailable'});
   const reader=await conversationPlanReader(client,m,verificationRun.project_folder_id);
   if(!reader)return await block('verification_failed',{error:'integration_verification_plan_changed'});
   const engine=new PgVerificationEngine(client,reader,new HostCommandVerificationExecutor());
   const reuse=automatic?await automaticVerificationReuse(client,hosts,m,w,originRunId,layout.attached,config.workspaceRoot):undefined;
   // Commands may only run where the receipt can say so: what they leave behind would
   // otherwise be invisible to the next round. None has started, so asking again is safe.
   if(automatic&&!reuse){
    const reads=Number(m.detail_json.unidentified_candidate_reads??0)+1;
    if(reads>=limits.candidateReads)return await block('failed',{error:'integration_candidate_unidentified'});
    await save('verifying',{unidentified_candidate_reads:reads});
    throw new JobDeferredError('integration_candidate_unidentified',5000);
   }
   // Commands already ran in this worktree, before the click or under an earlier
   // configuration. What they left there could mask a failure of other commands.
   // The engine must then read the same declarations this was decided on.
   const declared=automatic?await workspaceVerificationCommands(reader,verificationRun):null;
   if(declared&&!candidateFitsCommands(m,declared.commands,reuse))return await(candidateWasInterrupted(m)?verificationInterrupted():replaceCandidate());
   if(automatic)await note(atMergeStep(m.detail_json,'verify',declared!.kinds));
   if(reuse?.begin){const begin=reuse.begin;reuse.begin=async(passed,command)=>{await note!(atMergeCheck(m.detail_json,passed.length));await begin(passed,command);};}
   let outcome=await (deps.verify??(i=>engine.verifyTaskWorkspace({...i,include_diagnostics:true})))({run:verificationRun,target:{host_id:w.execution_host_id,workspace:candidateFrame,workspace_access:verificationMounts},base_commit_sha:m.onto_commit,...(declared?{unattended:true,approved_plan:declared.plan}:{}),...(reuse?{reuse}:{})});
   if(outcome.status==='plan_changed')return await verificationPlanChanged();
   if(automatic&&outcome.unanswered==='waiting'){
    // The result exists or will exist on the Host. Ask again for that one; what passed before it stays recorded.
    const waits=Number(m.detail_json.verification_waits??0)+1;
    if(waits<limits.verificationWaits||!hosts.isOnline(w.execution_host_id)){
     await save('verifying',{verification_waits:waits});
     throw new JobDeferredError('integration_verification_unanswered',30_000);
    }
   }
   if(automatic&&outcome.unanswered)return await verificationInterrupted();
   if(automatic&&outcome.timed_out){
    // Nobody can say whether the code or a busy machine was slow. Once more in a clean candidate, then it counts as failed.
    const timeouts=Number(m.detail_json.verification_timeouts??0);
    if(timeouts<limits.verificationTimeouts)return await replaceCandidate({verification_timeouts:timeouts+1},30_000,{recovery:{reason:'timed_out',times:timeouts+1}});
   }
   if(outcome.status==='not_required'){
    // Without a declared check there is no evidence to publish on; an Agent inspects the project.
    if(automatic)return await block('verification_failed',{error:'verification_unconfigured'});
    const basic=m.detail_json.agent_verification_basic as {attempt_id?:string;run_id?:string}|undefined;
    if(basic?.attempt_id===m.attempt_id&&basic.run_id&&completedRepairs().includes(basic.run_id)){
     outcome=await verifyBasicWorkspaceCandidate(hosts,{hostId:w.execution_host_id,runId:origin.id,workspace:candidateFrame,mounts:verificationMounts,onto:m.onto_commit,candidate:m.task_commit});
    }else if(m.detail_json.verification_setup_attempt!==m.attempt_id){
     const scope=await request('repair');
     if(!scope.ok&&workspaceHostFailureIsTemporary(scope.error))throw new JobDeferredError(scope.error!,30000);
     if(scope.ok&&scope.conflicted_files.length){
      const setup={...m,detail_json:{...m.detail_json,repair_kind:'verification_setup'}};
      await client.query('BEGIN');
      try{
       const runId=await (deps.repair??dispatchWorkspaceRepair)(client,pool,config,setup,w,repairOrigin??origin,scope.conflicted_files);
       if(runId){await save('resolving',{repair_kind:'verification_setup',verification_setup_attempt:m.attempt_id,completed_repair_runs:completedRepairs()},{resolution:runId});await postWorkspaceIntegrationNotice(client,m.id,m.attempt_id,'repair_started');await client.query('COMMIT');throw new JobDeferredError('integration_agent_verification_dispatched',10000);}
       await client.query('ROLLBACK');
      }catch(error){if(error instanceof JobDeferredError)throw error;await client.query('ROLLBACK');}
     }
     return await block('verification_failed',{error:'integration_agent_verification_unavailable'});
    }else return await block('verification_failed',{error:'integration_agent_verification_incomplete'});
   }
   verifiedPlan=outcome.plan;
   const diagnostics=outcome.checks.flatMap(check=>check.diagnostics?[{key:check.key,output:check.diagnostics}]:[]);
   outcome={...outcome,checks:outcome.checks.map(({diagnostics:_,...check})=>check)};
   // Full output belongs only to the assigned repair, never shared progress.
   m.detail_json.verification_diagnostics=diagnostics;
   await save('verifying',{verification_diagnostics:diagnostics});
   if(outcome.status!=='passed'){
    if(!automatic&&outcome.status==='failed'&&!m.resolution_run_id&&Number(m.detail_json.verification_repairs??0)<limits.automaticRepairs){
     const scope=await request('repair');
     if(scope.ok&&scope.automatic_repair_allowed&&scope.conflicted_files.length){
      m.detail_json.checks=outcome.checks;
      await client.query('BEGIN');
      try{
       const runId=await (deps.repair??dispatchWorkspaceRepair)(client,pool,config,{...m,detail_json:{...m.detail_json,repair_kind:'verification'}},w,repairOrigin??origin,scope.conflicted_files);
       if(runId){await save('resolving',{checks:outcome.checks,conflicted_files:scope.conflicted_files,repair_kind:'verification',verification_repairs:Number(m.detail_json.verification_repairs??0)+1,completed_repair_runs:completedRepairs()},{resolution:runId});await postWorkspaceIntegrationNotice(client,m.id,m.attempt_id,'repair_started');await client.query('COMMIT');throw new JobDeferredError('integration_verification_repair_dispatched',10000);}
       await client.query('ROLLBACK');
      }catch(error){
       if(error instanceof JobDeferredError)throw error;
       await client.query('ROLLBACK');
      }
     }
    }
    return await block('verification_failed',{error:'integration_verification_failed',checks:outcome.checks});
   }
   if((m.detail_json.conversation_checks as {mode?:string}|undefined)?.mode==='quick')outcome.level='basic';
   m.detail_json.verification={...outcome,...(automatic?{coverage:verificationCoverage(outcome.checks,m.detail_json)}:{}),source_commit:m.source_commit,candidate_commit:m.task_commit,target_commit:m.onto_commit};
   await save('verifying',{verification:m.detail_json.verification});
  }
  await assertPublicationAuthority();
  if(await publicationTainted())return await block('failed',{error:'workspace_egress_review_required'});
  if(automatic||handoff)await note(atMergeStep(m.detail_json,'publish'));
  const sealed=await request('seal',{candidate_commit:m.task_commit});
  if((handoff||automatic)&&!sealed.ok&&workspaceHostFailureIsTemporary(sealed.error))throw new JobDeferredError(sealed.error!,30000);
  if(!sealed.ok)return await block('verification_failed',{error:sealed.error});
  const publish=async()=>{
   // Folder acquisition and Host I/O may follow long-running verification.
   // Recheck the actual completion/repair and its taint immediately at publish.
   await assertPublicationAuthority();
   const refused=(error:string)=>({ok:false,outcome:null,main_branch:null,onto_commit:null,candidate_commit:null,conflicted_files:[],error});
   if(await publicationTainted())return refused('workspace_egress_review_required');
   // The checks that passed must still be the ones declared. Nothing else is evidence for an unattended publish.
   if(automatic&&!await verifiedPlanStands(client,w,origin,verifiedPlan,m))return refused('integration_verification_plan_changed');
   return request('finish',{onto_commit:m.onto_commit!,candidate_commit:m.task_commit!,...chainPublication});
  };
  let reply:Awaited<ReturnType<typeof publish>>;
  if(!w.parent_workspace_id){
   const folder=(await client.query<{project_folder_id:string}>('SELECT project_folder_id FROM workspace_locations WHERE id=$1 AND space_id=$2',[w.workspace_location_id,spaceId])).rows[0];
   if(!folder)throw new Error('integration_source_folder_unavailable');
   // Share the established source-file critical section with durable code_patch
   // apply/compensation. Candidate construction and verification stay parallel.
   const gate=await tryWithJobAdvisoryLock(pool,`code-patch-folder:${folder.project_folder_id}`,publish);
   if(!gate.acquired)throw new JobDeferredError('integration_source_folder_busy',1000);
   reply=gate.value;
  }else reply=await publish();
  if(reply.ok&&reply.outcome==='merged')return await finish('integrated',reply.candidate_commit??m.task_commit);
  if(reply.error==='integration_verification_plan_changed'){
   // Asked again under the current declarations: in this candidate, counting its
   // commands, when more were only appended, else in a clean one.
   return await verificationPlanChanged();
  }
  if(reply.outcome==='main_moved'){
   if(handoff)return await block('failed',{error:'native_publication_fast_forward_target_moved'});
   const moves=Number(m.detail_json.target_moves??0)+1;
   if(moves>=limits.targetMoves)return await block('failed',{error:'integration_target_keeps_moving',target_moves:moves});
   const evidence=await request('preserve');
   await transaction(async()=>{
    await enqueueCandidateCleanup(evidence.ok?evidence.candidate_commit:null,false);
    await client.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,onto_commit=NULL,task_commit=NULL,resolution_run_id=NULL,detail_json=$3::jsonb,updated_at=now() WHERE id=$1`,[m.id,randomUUID(),JSON.stringify({materialization_epoch:(await client.query<{materialization_epoch:number}>('SELECT materialization_epoch FROM execution_workspaces WHERE id=$1',[w.id])).rows[0]!.materialization_epoch,...(automatic?{...automaticMergeDetail(m.detail_json),...mergeAllowance(m.detail_json)}:frozenPublicationDetail(m.detail_json)),...nextMergeRound(m.detail_json,{recovery:{reason:'target_moved',times:moves}}),previous_attempt:m.attempt_id,target_moves:moves,...(m.detail_json.verification_plan_changes?{verification_plan_changes:m.detail_json.verification_plan_changes}:{}),...(m.detail_json.verification_interruptions?{verification_interruptions:m.detail_json.verification_interruptions}:{}),...(m.detail_json.verification_timeouts?{verification_timeouts:m.detail_json.verification_timeouts}:{}),automatic_repairs:Number(m.detail_json.automatic_repairs??0),...(m.detail_json.human_resolution?{human_resolution:m.detail_json.human_resolution}:{}),...(m.detail_json.agent_repair?{agent_repair:m.detail_json.agent_repair}:{}),...(m.detail_json.verification_request?{verification_request:m.detail_json.verification_request}:{}),...(m.detail_json.reply_owner_run_id?{reply_owner_run_id:m.detail_json.reply_owner_run_id}:{}),completed_repair_runs:completedRepairs(),verification_repairs:Number(m.detail_json.verification_repairs??0)})]);
   });
   throw new JobDeferredError('integration_target_moved',1000);
  }
  if(reply.outcome==='waiting_local_changes'){
   return await block('failed',{error:'integration_waiting_local_changes',overlapping_files:reply.conflicted_files});
  }
  if(!reply.ok&&['busy','host_offline','host_disconnected','timeout','main_checked_out_elsewhere'].some(s=>reply.error?.includes(s)))throw new JobDeferredError(reply.error!,30000);
  return await block('failed',{error:reply.error??'integration_unexpected_finish_answer'});
 }catch(error){
  if(error instanceof JobDeferredError&&waiting&&note)await note(waiting(error.message)).catch(()=>{});
  throw error;
 }finally{
  let discard=false;
  for(const held of [targetLock,locked?key:undefined])if(held){
   try{await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[held]);}catch{discard=true;}
  }
  client.release(discard);
 }
}

/** Exhausted failures may have allocated a candidate before authority was lost.
 * Record capture intent without performing Host I/O under revoked authority. */
export async function failWorkspaceIntegration(db:Queryable,id:string,spaceId:string,error:string){
 await withQueryableTransaction(db,async tx=>{
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`workspace-integration:${id}`]);
  const m=(await tx.query<WorkspaceIntegrationRow>('SELECT * FROM task_merges WHERE id=$1 AND space_id=$2 AND workspace_id IS NOT NULL FOR UPDATE',[id,spaceId])).rows[0];
  if(!m||['merged','no_changes','superseded','failed','conflict','verification_failed'].includes(m.status))return;
  const w=(await tx.query<ExecutionWorkspaceRow>('SELECT * FROM execution_workspaces WHERE id=$1',[m.workspace_id])).rows[0];
  if(w){
   // enqueueWorkspaceCleanup freezes repair profile ownership on this attempt.
   await enqueueWorkspaceCleanup(tx,w,integrationWorkspaceReference(m),m.task_commit??m.source_commit,true,m.requested_by_user_id,undefined,
    {source_commit:m.source_commit,base_commit:m.base_commit,target_ref:m.target_ref,author:agentGitIdentity(null,null)});
  }
  const progress=m.detail_json.native_publication_handoff?{native_progress:{...m.detail_json.native_progress as object,status:'failed',error}}:{};
  await tx.query("UPDATE workspace_change_sets SET state='blocked',revision=revision+1,verification_json=verification_json||$3::jsonb WHERE id=$1 AND space_id=$2 AND state<>'abandoned'",[m.change_set_id,spaceId,JSON.stringify({error:'integration_retry_exhausted',...progress})]);
  await tx.query("UPDATE task_merges SET status='failed',revision=revision+1,detail_json=detail_json||$2::jsonb,updated_at=now() WHERE id=$1",[id,JSON.stringify({error,evidence_error:'workspace_candidate_capture_pending',...progress})]);
  await postWorkspaceIntegrationNotice(tx,m.id,m.attempt_id,'failed');
 });
}
