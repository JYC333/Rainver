import {recordWorkspaceLanding,refreshWorkspaceLifecycle} from './workspaceLifecycle.js';
import {enqueueWorkspaceCleanup,replaceableSourceCleanup,type WorkspaceCleanupResource} from './workspaceCleanup.js';
import {deferIfSourceReleasePending} from './workspaceSourceFence.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {runActor,assertOperationGrant} from '../systemActions/operations/actor.js';
import {redactEvidenceText} from '../runs/evidenceRedaction.js';
import {randomUUID} from 'node:crypto';
import type {WorkspaceAgentVerificationSchema} from '@rainver/protocol';
import type {z} from 'zod';
import type {Pool} from '../../db/pool.js';
import type {ServerConfig} from '../../config.js';
import {withQueryableTransaction} from '../routeUtils/common.js';
import {tryWithJobAdvisoryLock} from '../jobs/jobLock.js';
import {assertProjectWriterForMutation} from '../projects/access.js';
import {PgRunRepository} from '../runs/repository.js';
import {bodyWithheld} from '../access/contentAccessTypes.js';
import {keptMergeSteps} from '../projectFolders/workspaceMergeProgress.js';
import {recordWorkspaceLaunch,type ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {hostLocationGit,pinRegisteredSource} from '../projectFolders/workspaceCommitSubmission.js';
import {workspacePublicationNeedsReview} from '../projectFolders/workspacePublication.js';
import {enqueueMergeCheck,enqueueMergeChecksAfterPublication} from '../projectFolders/workspaceMergeCheck.js';
import {JobDeferredError} from '../jobs/handlerRegistry.js';
import {sharedHostConnectionRegistry,type HostConnectionRegistry} from './connectionRegistry.js';
import {workspaceLocationFrame} from './workspaceLocation.js';
import {appendContributorSql,assertWorkspaceContributorsReadable} from '../projectFolders/workspaceContributors.js';
import {workspaceHostFailureIsTemporary} from '../projectFolders/workspacePolicy.js';
import {agentGitIdentity} from '../runs/agentGitIdentity.js';
import {postWorkspaceIntegrationNotice} from '../projectFolders/workspaceIntegrationNotices.js';
import {recordNativeChildAdoption} from './workspaceNativeAdoption.js';
import {PgVerificationRepository} from '../runs/verification/repository.js';
import {frozenPublicationDetail,frozenPublicationPlan,requiresNativePublication,type PublicationPlan} from '../projectFolders/workspacePublicationPlan.js';

interface Request {id:string;saved_replay_id?:string;action:'prepare'|'checkpoint'|'publish'|'reconcile';run_id:string;user_id:string;verification:z.infer<typeof WorkspaceAgentVerificationSchema>|null;action_id?:string;submitted_commit?:string|null;publication?:PublicationPlan}
/** A Git operation requested by the still-running native Agent. No repair Run,
 * fresh profile, command executor or final-summary model call is created. */
export async function processNativeWorkspaceRequest(pool:Pool,config:ServerConfig,changeId:string,spaceId:string,requestId:string,hosts:HostConnectionRegistry=sharedHostConnectionRegistry){
 const lock=await tryWithJobAdvisoryLock(pool,`workspace-native:${changeId}`,async()=>{
  const c=(await pool.query<{workspace_id:string;state:string;base_commit:string|null;source_commit:string|null;summary:string;originating_run_id:string;verification_json:{native_request?:Request;native_progress?:{status:string}}}>('SELECT * FROM workspace_change_sets WHERE id=$1 AND space_id=$2',[changeId,spaceId])).rows[0];
  const request=c?.verification_json.native_request;
  if(!c||!request||request.id!==requestId||c.verification_json.native_progress?.status!=='pending')return;
  let hostRetryMs=1000;
  if(request.action==='publish'){
   // The original Job's creation time survives deferrals, worker restarts, and replacement Jobs.
   const {age_ms}=(await pool.query<{age_ms:number}>(`SELECT COALESCE(EXTRACT(EPOCH FROM (clock_timestamp()-min(created_at)))*1000,0)::double precision AS age_ms
     FROM jobs WHERE space_id=$1 AND job_type='execution_workspace_native_integrate'
       AND payload_json->>'change_set_id'=$2 AND payload_json->>'request_id'=$3`,[spaceId,changeId,requestId])).rows[0]!;
   hostRetryMs=age_ms>=120_000?30_000:age_ms>=30_000?10_000:age_ms>=5_000?3_000:1000;
  }
  const w=(await pool.query<ExecutionWorkspaceRow&{materialization_epoch:number}>('SELECT * FROM execution_workspaces WHERE id=$1 AND space_id=$2',[c.workspace_id,spaceId])).rows[0];
  const runs=new PgRunRepository(pool),run=await runs.getVisibleRun(spaceId,request.user_id,request.run_id);
  let merge=(await pool.query<{id:string;source_commit:string;base_commit:string;attempt_id:string;target_ref:string|null;detail_json:Record<string,unknown>}>('SELECT * FROM task_merges WHERE change_set_id=$1 AND space_id=$2',[changeId,spaceId])).rows[0];
  async function save(status:string,commit:string|null,onto:string|null,files:string[],error:string|null){
   await withQueryableTransaction(pool,async tx=>{
    const binding=status==='waiting_for_target'?(await tx.query<{launch_sequence:number}>(`SELECT b.launch_sequence FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id AND r.space_id=b.space_id
     WHERE b.run_id=$1 AND b.workspace_id=$2 AND r.status='running' FOR UPDATE OF r`,[request!.run_id,w!.id])).rows[0]:null;
    if(status==='waiting_for_target'&&!binding){status='failed';error='integration_current_run_ended';}
    const progress={request_id:requestId,action:request!.action,status,commit,onto_commit:onto,conflicted_files:files,error};
    // A terminated background Agent can leave a durable Host request in
    // flight. After that request settles, let the merge Job own recovery.
    const backgroundEnded=status==='failed'&&error==='integration_current_run_ended'&&merge?.detail_json.background_merge_run_id===request!.run_id;
    const failed=status==='failed'&&!backgroundEnded;
    const state=!merge&&request?.action==='checkpoint'?'open':status==='merged'?'integrated':status==='no_changes'?'no_changes':failed?'blocked':'integrating';
    const saved=await tx.query(`UPDATE workspace_change_sets SET state=$3,revision=revision+1,verification_json=verification_json||jsonb_build_object('native_progress',$4::jsonb),updated_at=now() WHERE id=$1 AND space_id=$2 AND verification_json->'native_request'->>'id'=$5 AND verification_json->'native_progress'->>'status'='pending'`,[changeId,spaceId,state,JSON.stringify(progress),requestId]);
    if(!saved.rowCount)return;
    // The requesting Run produced this version: it is a recorded contributor (workspaceContributors).
    if(commit&&['prepared','conflict','checkpointed'].includes(status))await tx.query(`UPDATE workspace_change_sets SET source_commit=$2,verification_json=${appendContributorSql('$3')} WHERE id=$1`,[changeId,commit,request!.run_id]);
    if(status==='checkpointed'&&!merge)await enqueueMergeCheck(tx,changeId,request!.run_id);
    if(merge){
     const mStatus=status==='merged'?'merged':status==='no_changes'?'no_changes':failed?'failed':status==='conflict'?'resolving':'verifying';
     const verification=request!.verification?{status:'passed',level:request!.verification.checks.length?'project':'basic',execution:'agent_native',candidate_commit:commit,checked_commit:request!.verification.commit,note:redactEvidenceText(request!.verification.note),checks:request!.verification.checks.map(check=>({verifier_type:'agent',key:redactEvidenceText(check.command),status:'passed',summary:redactEvidenceText(check.summary)}))}:null;
     if(binding){
      const detail={...frozenPublicationDetail(merge.detail_json),materialization_epoch:w!.materialization_epoch,
       slot_use_id:w!.retention_json?.slot_use_id??null,native_progress:progress,
       ...(merge.detail_json.native_target_retry_used?{native_target_retry_used:true}:{}),
       ...(merge.detail_json.background_merge_run_id?{background_merge_run_id:merge.detail_json.background_merge_run_id,background_merge_retries:merge.detail_json.background_merge_retries}:{}),
       ...(merge.detail_json.background_merge_run_id===request!.run_id?keptMergeSteps(merge.detail_json):{}),
       native_publication_handoff:{run_id:request!.run_id,launch_sequence:binding.launch_sequence,candidate_commit:commit,onto_commit:onto,
        source_commit:merge.source_commit,base_commit:merge.base_commit},
       previous_attempt:merge.attempt_id,previous_detail:{native_integration:true,native_progress:progress,verification}};
      // The Host already pinned this commit. Keep it as the durable merge
      // source so the existing source-release fence protects it while waiting.
      await tx.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,onto_commit=$5,task_commit=$6,
       source_commit=$6,base_commit=$5,resolution_run_id=NULL,merged_commit=NULL,completed_at=NULL,requested_by_user_id=$3,detail_json=$4::jsonb,updated_at=now() WHERE id=$1`,
      [merge.id,randomUUID(),request!.user_id,JSON.stringify(detail),onto,commit]);
      await new PgJobQueueRepository(tx).enqueue({job_type:'task_merge',space_id:spaceId,user_id:request!.user_id,payload:{merge_id:merge.id,workspace_id:w!.id}});
      return;
     }
     await tx.query(`UPDATE task_merges SET status=$2::varchar,revision=revision+1,onto_commit=COALESCE($3,onto_commit),task_commit=COALESCE($4,task_commit),merged_commit=CASE WHEN $2::varchar='merged' THEN $4::varchar ELSE merged_commit END,detail_json=detail_json||$5::jsonb,completed_at=CASE WHEN $2::varchar IN ('merged','no_changes','failed') THEN now() ELSE completed_at END,updated_at=now() WHERE id=$1`,[merge.id,mStatus,onto,commit,JSON.stringify({native_integration:true,native_progress:progress,error,conflicted_files:files,...(verification?{verification}:{})})]);
     if(status==='merged'&&commit){
      // A blocked batch of this workspace whose recorded delta this publication
      // carried is adopted: close it without another Git operation.
      const superseded=(await tx.query<{id:string;attempt_id:string;change_set_id:string}>(`UPDATE task_merges s SET status='no_changes',revision=s.revision+1,detail_json=s.detail_json||jsonb_build_object('already_present_at',$2::text,'adopted_by_integration_id',$1::text),completed_at=now(),updated_at=now()
       FROM task_merges p,workspace_change_sets c WHERE p.id=$1 AND s.workspace_id=p.workspace_id AND s.id<>p.id AND s.change_set_id=c.id AND c.state='blocked' AND s.status IN ('failed','conflict','verification_failed') AND s.target_ref=p.target_ref AND (s.base_commit=p.base_commit AND s.source_commit=p.source_commit OR s.base_commit=p.detail_json->'replayed_from'->>'base' AND s.source_commit=p.detail_json->'replayed_from'->>'source')
       RETURNING s.id,s.attempt_id,s.change_set_id`,[merge.id,commit])).rows;
      for(const s of superseded){
       await tx.query(`UPDATE workspace_change_sets SET state='no_changes',revision=revision+1,verification_json=verification_json||$2::jsonb,updated_at=now() WHERE id=$1`,[s.change_set_id,JSON.stringify({native_progress:{request_id:requestId,action:'reconcile',status:'no_changes',commit,onto_commit:onto,conflicted_files:[],error:null},adopted_by_change_id:changeId})]);
       await postWorkspaceIntegrationNotice(tx,s.id,s.attempt_id,'no_changes');
      }
     }
     if(status==='merged'&&w?.parent_workspace_id&&commit){
      const updated=await tx.query(`UPDATE execution_workspaces SET retention_json=CASE WHEN head_commit IS DISTINCT FROM $2 THEN retention_json||jsonb_build_object('content_changed_at',now()) ELSE retention_json END,head_commit=$2,revision=revision+1,updated_at=now() WHERE id=$1 AND (head_commit=$3 OR head_commit=$2) RETURNING id`,[w.parent_workspace_id,commit,onto]);
      if(updated.rowCount)await tx.query("UPDATE workspace_change_sets SET source_commit=$2,verification_json=CASE WHEN jsonb_typeof(verification_json->'adopted_child_change_ids')='array' THEN jsonb_set(verification_json,'{adopted_child_change_ids}',(verification_json->'adopted_child_change_ids')||to_jsonb($3::text)) ELSE verification_json END WHERE workspace_id=$1 AND state IN ('open','ready')",[w.parent_workspace_id,commit,changeId]);
      await recordNativeChildAdoption(tx,w.id);
     }
     if(status==='no_changes')await tx.query('UPDATE workspace_change_sets c SET source_commit=COALESCE(c.source_commit,m.source_commit) FROM task_merges m WHERE m.id=$1 AND c.id=m.change_set_id',[merge.id]);
     if(w?.parent_workspace_id&&status==='no_changes')await recordNativeChildAdoption(tx,w.id);
     if(w?.parent_workspace_id&&['merged','no_changes','failed'].includes(status)){
      const parents=(await tx.query<{run_id:string}>("SELECT DISTINCT b.run_id FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=$1 AND r.status='waiting_for_dependency'",[w.parent_workspace_id])).rows;
      for(const parent of parents)await new PgJobQueueRepository(tx).enqueue({job_type:'execution_workspace_parent_reconcile',space_id:spaceId,user_id:request!.user_id,payload:{run_id:parent.run_id}});
     }
     if(w&&['merged','no_changes'].includes(status)){
      await recordWorkspaceLanding(tx,merge.id);
      const owner=(await tx.query<ExecutionWorkspaceRow&{cleanup_json:Record<string,WorkspaceCleanupResource>}>('SELECT * FROM execution_workspaces WHERE id=$1 FOR UPDATE',[w.id])).rows[0]!;
      // Publication hands off responsibility before its receipt. A live cwd is
      // waited for by cleanup, never by the publishing Agent's request.
      const cleanup=owner.cleanup_json[`source-g${w.generation}`];
      if(owner.head_commit&&replaceableSourceCleanup(cleanup))await enqueueWorkspaceCleanup(tx,owner,{id:w.id,generation:w.generation},owner.head_commit,true,request!.user_id,merge.id);
      await refreshWorkspaceLifecycle(tx,w.id);
     }
     if(status==='merged'||status==='no_changes'||failed)await postWorkspaceIntegrationNotice(tx,merge.id,merge.attempt_id,status==='merged'?'integrated':status as 'no_changes'|'failed');
     if(status==='merged')await enqueueMergeChecksAfterPublication(tx,merge.id);
     if(status==='merged'&&verification){
      const at=new Date().toISOString();
      await new PgVerificationRepository(tx).upsertResults(spaceId,request!.run_id,[{verifier_type:'workspace_native',verifier_version:'agent_attested.v1',status:'passed',summary:'Agent checks in the original runtime environment; published tree matches checked version',evidence_refs_json:{integration_id:merge.id,candidate_commit:commit,checked_commit:request!.verification!.commit},details_json:{verification},started_at:at,completed_at:at}]);
     }
    }
   });
  }
  async function withPublicationFolderLock<T>(workspace:ExecutionWorkspaceRow,effect:()=>Promise<T>):Promise<T>{
   if(workspace.parent_workspace_id)return effect();
   const folder=(await pool.query<{project_folder_id:string}>('SELECT project_folder_id FROM workspace_locations WHERE id=$1 AND space_id=$2',[workspace.workspace_location_id,spaceId])).rows[0];
   if(!folder)throw new Error('integration_source_folder_unavailable');
   const gate=await tryWithJobAdvisoryLock(pool,`code-patch-folder:${folder.project_folder_id}`,effect);
   if(!gate.acquired)throw new JobDeferredError('integration_source_folder_busy',1000);
   return gate.value;
  }
  // The Host can finish a journaled checkout write while recovering a lost receipt.
  async function landedPublication(){
   const m=merge,target=m?.target_ref??w?.target_ref;
   if(!w||!run||!m||!target)return false;
   const sourceFrame=await workspaceLocationFrame(pool,w,{id:w.id,generation:w.generation},config.workspaceRoot,request!.user_id);
   const evidence=await withPublicationFolderLock(w,()=>hosts.requestTaskBranch(w.execution_host_id,'workspace_integration',{workspace:{...sourceFrame,execution_workspace:{id:w.id,generation:w.generation,integration_id:request!.saved_replay_id??m.id}},action:'native_inspect',run_id:run.id,operation_id:requestId,source_commit:m.source_commit,base_commit:m.base_commit,target_ref:target,author:agentGitIdentity(run.agent_id,null),message:c!.summary}));
   if(evidence.ok&&(evidence.outcome==='merged'||evidence.outcome==='no_changes')){await save(evidence.outcome==='merged'?'merged':'no_changes',evidence.candidate_commit,evidence.onto_commit,[],null);return true;}
   if(!evidence.ok&&workspaceHostFailureIsTemporary(evidence.error))throw new JobDeferredError(evidence.error!,hostRetryMs);
   return false;
  }
  let dispatched=false;
  try{
   if(!w||!run||bodyWithheld(run.effective_access_level))throw new Error('integration_current_run_ended');
   if(['blocked','retired'].includes(w.state))throw new Error('execution_workspace_unavailable');
   await assertProjectWriterForMutation(pool,spaceId,w.project_id,request.user_id);
   const binding=(await pool.query<{change_set_id:string}>("SELECT change_set_id FROM execution_workspace_runs WHERE run_id=$1 AND workspace_id=$2 AND space_id=$3 AND access_mode='write'",[run.id,w.id,spaceId])).rows[0];
   if(!binding)throw new Error('integration_current_workspace_changed');
   const host=(await pool.query<{kind:string;owner_user_id:string|null}>('SELECT kind,owner_user_id FROM hosts WHERE id=$1',[w.execution_host_id])).rows[0];
   if(!host||host.kind==='remote'&&host.owner_user_id!==request.user_id)throw new Error('integration_host_authority_changed');
   const capability=(await pool.query<{native:boolean|null;rebase:boolean|null}>("SELECT (capabilities_json->>'native_workspace_integration')::boolean AS native,(capabilities_json->>'native_workspace_rebase')::boolean AS rebase FROM hosts WHERE id=$1",[w.execution_host_id])).rows[0];
   if(!capability?.native)throw new Error('execution_host_native_integration_update_required');
   await assertWorkspaceContributorsReadable(pool,spaceId,request.user_id,changeId);
   if(await workspacePublicationNeedsReview(pool,{spaceId,changeSetId:changeId,requesterId:request.user_id,repairRunId:null,instructionRunId:run.id}))throw new Error('workspace_egress_review_required');
   const origin=await runs.getVisibleRun(spaceId,request.user_id,c.originating_run_id);
   if(!origin||bodyWithheld(origin.effective_access_level))throw new Error('integration_origin_no_longer_visible');
   const sourceFrame=await workspaceLocationFrame(pool,w,{id:w.id,generation:w.generation},config.workspaceRoot,request.user_id);
   if(run.status!=='running'){
    if(request.action==='publish'&&await landedPublication())return;
    throw new Error('integration_current_run_ended');
   }
   await assertOperationGrant(pool,await runActor(pool,run),request.action_id??'workspace.change.complete');
   const inspected=await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{workspace:sourceFrame,action:'inspect',operation_id:randomUUID(),run_id:run.id,retain_branch:true});
   if(request.action==='publish'&&!inspected.ok&&workspaceHostFailureIsTemporary(inspected.error))throw new JobDeferredError(inspected.error!,hostRetryMs);
   if(!inspected.ok||!inspected.launch_info)throw new Error(inspected.error??'workspace_launch_identity_missing');
   await recordWorkspaceLaunch(pool,run,inspected.launch_info);
   const current=(await pool.query<{base_commit:string;source_commit:string|null;target_ref:string|null}>(`SELECT c.base_commit,c.source_commit,w.target_ref FROM workspace_change_sets c
    JOIN execution_workspaces w ON w.id=c.workspace_id WHERE c.id=$1`,[changeId])).rows[0]!;
   const base=merge?.base_commit??current.base_commit,source=merge?.source_commit??current.source_commit??inspected.commit??inspected.launch_info.start_commit;
   if(!base||!current.target_ref&&request.action!=='checkpoint')throw new Error('workspace_publish_basis_unavailable');
   // The worktree holds the batch bound to this Run. Any other batch of the
   // workspace is historical: it is prepared from its recorded commits, and
   // only while the bound batch has no unsubmitted changes of its own.
   let explicit:{submitted_commit:string;submitted_base?:string}|null=request.submitted_commit?{submitted_commit:request.submitted_commit}:null,worktreeBase=base;
   if(binding.change_set_id!==changeId&&request.action==='prepare'){
    const bound=(await pool.query<{base_commit:string|null}>('SELECT base_commit FROM workspace_change_sets WHERE id=$1',[binding.change_set_id])).rows[0];
    if(!merge?.source_commit||!merge.base_commit||!bound?.base_commit)throw new Error('workspace_publish_basis_unavailable');
    explicit={submitted_commit:merge.source_commit,submitted_base:merge.base_commit};worktreeBase=bound.base_commit;
   }
   if(!merge&&request.action!=='checkpoint'){
    const id=randomUUID(),attempt=randomUUID();
    // Durable dependency first, Host step after; the source-release fence
    // trigger admits it only while no unconfirmed deletion of its commits exists.
    await withQueryableTransaction(pool,async tx=>{
     await tx.query(`INSERT INTO task_merges(id,space_id,workspace_id,change_set_id,workspace_location_id,basis,generation,attempt_id,source_commit,base_commit,target_ref,status,requested_by_user_id,detail_json,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$4,$6,$7,$8,$9,$10,'verifying',$11,$12::jsonb,now(),now()) ON CONFLICT(change_set_id) DO NOTHING`,[id,spaceId,w.id,changeId,w.workspace_location_id,w.generation,attempt,source,base,request.publication?.target_ref??current.target_ref,request.user_id,JSON.stringify({slot_use_id:w.retention_json?.slot_use_id??null,native_integration:true,reply_owner_run_id:run.id,...(request.publication?{publication_plan:{...request.publication,requested_by_user_id:request.user_id,requested_by_run_id:run.id}}:{})})]);
    });
    merge=(await pool.query('SELECT * FROM task_merges WHERE change_set_id=$1',[changeId])).rows[0];
   }
   const m=merge!;
   // The plan frozen with this integration (or admitted now with its first prepare).
   const plan=frozenPublicationPlan(m?.detail_json)??request.publication??null;
   // An older Host cannot replay commits; the plan is never silently downgraded to squash.
   if(plan?.strategy==='rebase'&&!capability.rebase)throw new Error('execution_host_native_rebase_update_required');
   if(request.publication&&m&&(frozenPublicationPlan(m.detail_json)?.strategy??'squash')!==request.publication.strategy)throw new Error('native_publication_plan_changed');
   // A chain publication names the chain recorded at prepare.
   const recordedTip=(m?.detail_json?.publication as {chain_tip?:unknown}|undefined)?.chain_tip;
   if(requiresNativePublication(plan)&&request.action==='publish'&&typeof recordedTip!=='string')throw new Error('native_publication_chain_unrecorded');
   const targetRef=m?.target_ref??plan?.target_ref??current.target_ref;
   const frame={workspace:{...sourceFrame,execution_workspace:{id:w.id,generation:w.generation,integration_id:request.saved_replay_id??m?.id??changeId}},action:`native_${request.action}` as 'native_prepare'|'native_checkpoint'|'native_publish'|'native_reconcile',run_id:run.id,operation_id:requestId,source_commit:source,base_commit:worktreeBase,target_ref:targetRef??`refs/heads/rainver/workspace-${w.id}-g${w.generation}`,author:agentGitIdentity(run.agent_id,null),message:c.summary,...(plan&&plan.strategy!=='squash'?{publication_strategy:plan.strategy,...(request.action==='publish'?{publication_chain_tip:recordedTip as string}:{})}:{}),...(request.verification?{verified_commit:request.verification.commit}:{}),...explicit};
   if(w.parent_workspace_id){
    const parent=(await pool.query<ExecutionWorkspaceRow>('SELECT * FROM execution_workspaces WHERE id=$1 AND space_id=$2',[w.parent_workspace_id,spaceId])).rows[0];
    if(!parent||parent.project_id!==w.project_id||parent.execution_host_id!==w.execution_host_id||parent.workspace_location_id!==w.workspace_location_id)throw new Error('native_parent_target_mismatch');
    Object.assign(frame,{target_workspace:{id:parent.id,generation:parent.generation}});
    if(m){
     const recorded=await pool.query(`UPDATE task_merges SET detail_json=detail_json||jsonb_build_object('native_parent',$2::jsonb) WHERE id=$1
      AND (NOT detail_json ? 'native_parent' OR detail_json->'native_parent'=$2::jsonb)`,[m.id,JSON.stringify({id:parent.id,generation:parent.generation})]);
     if(!recorded.rowCount)throw new Error('native_parent_target_mismatch');
    }
   }
   // An explicit commit (an Agent-submitted one, or a historical batch's
   // recorded source) is used by the Host below. Its dependent (the native
   // request, or the integration) passed the source-release fence, so it is
   // pinned now and proven present before it is used; a pruned one is refused.
   if(explicit)await pinRegisteredSource(await hostLocationGit(pool,w,run.id,hosts,config.workspaceRoot,request.user_id),explicit.submitted_commit);
   const effect=async()=>{
    const live=await runs.getRun(spaceId,run.id);
    if(live?.status!=='running')throw new Error('integration_current_run_ended');
    await assertProjectWriterForMutation(pool,spaceId,w.project_id,request.user_id);
    await assertOperationGrant(pool,await runActor(pool,live),request.action_id??'workspace.change.complete');
    await assertWorkspaceContributorsReadable(pool,spaceId,request.user_id,changeId);
   if(await workspacePublicationNeedsReview(pool,{spaceId,changeSetId:changeId,requesterId:request.user_id,repairRunId:null,instructionRunId:run.id}))throw new Error('workspace_egress_review_required');
    if(request.saved_replay_id){
     if(binding.change_set_id===changeId||m.detail_json.background_merge_run_id!==run.id)throw new Error('workspace_publish_basis_unavailable');
     if(request.action==='prepare'&&(!explicit||explicit.submitted_commit!==m.source_commit||explicit.submitted_base!==m.base_commit))
      throw new Error('workspace_publish_basis_unavailable');
    }
    dispatched=true;
    return hosts.requestTaskBranch(w.execution_host_id,'workspace_integration',frame);
   };
   const reply=request.action==='publish'?await withPublicationFolderLock(w,effect):await effect();
   // Transfer only the Host-validated publication. A new preparatory request
   // still belongs to the live Agent.
   if(!reply.ok&&request.action==='publish'&&request.verification&&reply.error==='location_busy'&&reply.candidate_commit&&reply.onto_commit){
    if(!await landedPublication())await save('waiting_for_target',reply.candidate_commit,reply.onto_commit,[],'location_busy');
    return;
   }
   if(!reply.ok&&workspaceHostFailureIsTemporary(reply.error))throw new JobDeferredError(reply.error!,hostRetryMs);
   // A refused or anomalous publish receipt is checked against the Host journal before it is failed.
   if(!reply.ok&&request.action==='publish'&&await landedPublication())return;
   // A completed rebase reports its replayed chain (target..tip); the delta it replaced is kept once as
   // `replayed_from`, so a blocked batch recording that same delta is still adopted on publication.
   const replayedNow=plan?.strategy==='rebase'&&reply.ok&&reply.outcome==='rebased';
   if(m&&reply.source_commit&&reply.base_commit)await pool.query(`UPDATE task_merges SET source_commit=$2::varchar,base_commit=$3::varchar,detail_json=CASE WHEN $4::boolean AND NOT detail_json ? 'replayed_from' AND (source_commit<>$2::varchar OR base_commit<>$3::varchar)
    THEN detail_json||jsonb_build_object('replayed_from',jsonb_build_object('base',base_commit,'source',source_commit)) ELSE detail_json END WHERE id=$1`,[m.id,reply.source_commit,reply.base_commit,replayedNow]);
   if(m&&reply.publication)await pool.query("UPDATE task_merges SET detail_json=detail_json||jsonb_build_object('publication',$2::jsonb) WHERE id=$1",[m.id,JSON.stringify(reply.publication)]);
   if(replayedNow&&reply.candidate_commit&&reply.base_commit){
    // The worktree branch was rewritten: this batch is now its replayed commits on
    // the target, and an empty batch bound at the replaced source moves with it.
    await withQueryableTransaction(pool,async tx=>{
     await tx.query('UPDATE workspace_change_sets SET base_commit=$3 WHERE id=$1 AND space_id=$2',[changeId,spaceId,reply.base_commit]);
     if(binding.change_set_id!==changeId&&m?.source_commit)await tx.query("UPDATE workspace_change_sets SET base_commit=$3,source_commit=$3,revision=revision+1,updated_at=now() WHERE id=$1 AND space_id=$2 AND workspace_id=$4 AND state='open' AND base_commit=$5",[binding.change_set_id,spaceId,reply.candidate_commit,w.id,m.source_commit]);
    });
   }
   const status=!reply.ok?'failed':reply.outcome==='merged'?'merged':reply.outcome==='no_changes'?'no_changes':reply.outcome==='main_moved'?'target_moved':reply.outcome==='conflict'||reply.outcome==='unresolved'?'conflict':reply.outcome==='sealed'?'checkpointed':reply.outcome==='waiting_local_changes'?'failed':'prepared';
   await save(status,reply.candidate_commit,reply.onto_commit,reply.conflicted_files,reply.error??(reply.outcome==='waiting_local_changes'?'integration_waiting_local_changes':null));
  }catch(error){
   if(error instanceof JobDeferredError)throw error;
   deferIfSourceReleasePending(error);
   // Recording a dispatched publish failed: it may have landed before its receipt was recorded.
   if(dispatched&&request.action==='publish'&&await landedPublication())return;
   await save('failed',null,null,[],error instanceof Error?error.message:'native_integration_failed');
  }
 });
 if(!lock.acquired)throw new JobDeferredError('integration_already_advancing',1000);
}

/** A stopped Agent cannot leave a manager waiting on a prepared batch forever.
 * Pending Host receipts are reconciled by their durable Job before closure. */
export async function closeEndedNativeWorkspaceRequests(db:import('../routeUtils/common.js').Queryable,workspaceId:string){
 return withQueryableTransaction(db,async tx=>{
  const ended=(await tx.query<{id:string;space_id:string;parent_workspace_id:string|null;requested_by_user_id:string;merge_id:string;attempt_id:string}>(`UPDATE workspace_change_sets c SET state='blocked',revision=c.revision+1,verification_json=jsonb_set(c.verification_json,'{native_progress}',(c.verification_json->'native_progress')||'{"status":"failed","error":"integration_current_run_ended"}'::jsonb),updated_at=now()
   FROM runs r,execution_workspaces w,task_merges m WHERE c.workspace_id=$1 AND w.id=c.workspace_id AND r.id=c.completion_basis AND r.space_id=c.space_id AND m.change_set_id=c.id AND m.space_id=c.space_id
    AND c.state='integrating' AND c.verification_json->'native_progress'->>'status' IN ('prepared','conflict','checkpointed','target_moved') AND r.status IN ('succeeded','failed','degraded','cancelled','orphaned')
    AND m.detail_json->>'background_merge_run_id' IS DISTINCT FROM r.id
   RETURNING c.id,c.space_id,w.parent_workspace_id,m.requested_by_user_id,m.id AS merge_id,m.attempt_id`,[workspaceId])).rows;
  for(const c of ended){
   await tx.query("UPDATE task_merges SET status='failed',revision=revision+1,detail_json=detail_json||'{\"error\":\"integration_current_run_ended\"}'::jsonb,updated_at=now(),completed_at=now() WHERE id=$1",[c.merge_id]);
   await postWorkspaceIntegrationNotice(tx,c.merge_id,c.attempt_id,'failed');
   if(c.parent_workspace_id){
    const parents=(await tx.query<{run_id:string}>("SELECT DISTINCT b.run_id FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id WHERE b.workspace_id=$1 AND r.status='waiting_for_dependency'",[c.parent_workspace_id])).rows;
    for(const parent of parents)await new PgJobQueueRepository(tx).enqueue({job_type:'execution_workspace_parent_reconcile',space_id:c.space_id,user_id:c.requested_by_user_id,payload:{run_id:parent.run_id}});
   }
  }
  return ended.length;
 });
}
