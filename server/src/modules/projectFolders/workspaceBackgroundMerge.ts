import {randomUUID} from 'node:crypto';
import type {OperationActor} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {enqueueWorkspaceIntegration,type WorkspaceIntegrationRow} from '../hosts/workspaceIntegrations.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {JobDeferredError} from '../jobs/handlerRegistry.js';
import {objectValue,withQueryableTransaction,type Queryable} from '../routeUtils/common.js';
import {PgRunRepository} from '../runs/repository.js';
import {HARD_TERMINAL_RUN_STATUSES} from '../runs/orchestrationResults.js';
import {isRetryableRunErrorCode} from '../runs/retryPolicy.js';
import {canWriteProject} from '../projects/access.js';
import {bodyWithheld} from '../access/contentAccessTypes.js';
import {OperationRefusal,hidden} from '../systemActions/operations/errors.js';
import type {ExecutionWorkspaceRow} from './executionWorkspaces.js';
import {retryAdmissionBlocker,workspaceStateRefusal} from './workspaceActionRules.js';
import type {authorizedWorkspaceChange} from './workspaceOperations.js';
import {DEFAULT_PUBLICATION_PLAN,frozenPublicationDetail,frozenPublicationPlan} from './workspacePublicationPlan.js';
import {dispatchWorkspaceRepair} from './workspaceRepair.js';
import {WORKSPACE_INTEGRATION_LIMITS as limits} from './workspacePolicy.js';
import {postWorkspaceIntegrationNotice} from './workspaceIntegrationNotices.js';
import {workspaceContributorsReadableSql} from './workspaceContributors.js';
import {workspaceMergeBlockerSql} from './workspaceIntegrationProgress.js';

export function backgroundMergeOwnsAttempt(merge:WorkspaceIntegrationRow){
 const {detail_json:detail,status}=merge;
 return typeof detail.background_merge_run_id==='string'&&!detail.native_publication_handoff&&
  (status==='queued'||(['verifying','resolving'].includes(status)&&detail.reply_owner_run_id===detail.background_merge_run_id));
}

// Worker failure and a moved target after a busy checkout both resume
// the original click. Retain its chain, but never carry a publish receipt,
// live handoff or verification into the next preparation.
export async function restartBackgroundMerge(db:Queryable,m:WorkspaceIntegrationRow,runId:string,cause:'worker'|'target'){
 const attemptId=randomUUID();
 const detail={...frozenPublicationDetail(m.detail_json),background_merge_run_id:runId,
  previous_attempt:m.attempt_id,materialization_epoch:m.detail_json.materialization_epoch,slot_use_id:m.detail_json.slot_use_id,
  background_merge_retries:Number(m.detail_json.background_merge_retries??0)+(cause==='worker'?1:0),
  native_target_retry_used:cause==='target'||m.detail_json.native_target_retry_used===true};
 await db.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,resolution_run_id=NULL,
  completed_at=NULL,onto_commit=NULL,task_commit=NULL,merged_commit=NULL,detail_json=$3::jsonb,updated_at=now() WHERE id=$1`,
  [m.id,attemptId,JSON.stringify(detail)]);
 await db.query(`UPDATE workspace_change_sets SET state='integrating',revision=revision+1,completion_basis=$2,
  verification_json=verification_json-'native_progress'-'native_request',updated_at=now() WHERE id=$1`,[m.change_set_id,runId]);
 await postWorkspaceIntegrationNotice(db,m.id,attemptId,'repair_started');
}

/** The original button's durable authorization owns recovery of this exact batch. */
export async function advanceBackgroundWorkspaceMerge(db:Queryable,config:ServerConfig,snapshot:WorkspaceIntegrationRow,dispatch=dispatchWorkspaceRepair){
 const outcome=await withQueryableTransaction(db,async tx=>{
  const w=(await tx.query<ExecutionWorkspaceRow & {host_owner:string|null;host_kind:string;native:boolean;rebase:boolean}>(`SELECT w.*,h.owner_user_id AS host_owner,h.kind AS host_kind,
   (h.capabilities_json->>'native_workspace_integration')::boolean AS native,(h.capabilities_json->>'native_workspace_rebase')::boolean AS rebase
   FROM execution_workspaces w JOIN hosts h ON h.id=w.execution_host_id WHERE w.id=$1 AND w.space_id=$2 FOR UPDATE OF w`,[snapshot.workspace_id,snapshot.space_id])).rows[0];
  const change=(await tx.query<{state:string;originating_run_id:string;progress:{status:string}|null}>(`SELECT state,originating_run_id,verification_json->'native_progress' AS progress
   FROM workspace_change_sets WHERE id=$1 AND space_id=$2 FOR UPDATE`,[snapshot.change_set_id,snapshot.space_id])).rows[0];
  const m=(await tx.query<WorkspaceIntegrationRow>('SELECT * FROM task_merges WHERE id=$1 AND space_id=$2 FOR UPDATE',[snapshot.id,snapshot.space_id])).rows[0];
  if(!w||change?.state!=='integrating'||!m||!backgroundMergeOwnsAttempt(m))return 'settled';
  if(change.progress?.status==='pending')return 'waiting';
  const runId=m.detail_json.background_merge_run_id as string;
  const previous=(await tx.query<{status:string;ended_at:string|null;error_json:unknown;attempt_id:string|null;attempt_ended:string|null;held_from:string|null;locked:boolean}>(`SELECT r.status,r.ended_at,r.error_json,a.id AS attempt_id,a.ended_at AS attempt_ended,
   CASE WHEN a.status='waiting_for_review' THEN a.error_json->>'held_from_status' END AS held_from,
   EXISTS(SELECT 1 FROM run_execution_locks WHERE run_id=r.id) AS locked
   FROM runs r LEFT JOIN LATERAL (SELECT id,status,ended_at,error_json FROM run_attempts WHERE run_id=r.id AND space_id=r.space_id ORDER BY attempt_number DESC LIMIT 1) a ON true
   WHERE r.id=$1 AND r.space_id=$2 AND r.instructed_by_user_id=$3 AND r.contract_snapshot_json->>'workspace_merge_change_set_id'=$4 FOR UPDATE OF r NOWAIT`,[runId,m.space_id,m.requested_by_user_id,m.change_set_id])).rows[0];
  const error=objectValue(previous?.error_json);
  const held=previous?.status==='waiting_for_review'&&error.supervisor_review===true&&previous.ended_at&&previous.attempt_ended&&
   ['failed','degraded','orphaned'].includes(previous.held_from??'');
  if(previous&&(previous.locked||!held&&!(HARD_TERMINAL_RUN_STATUSES as readonly string[]).includes(previous.status)))return 'waiting';
  const checkpoint=(await tx.query<{pending:boolean;blocked:boolean}>(`SELECT
   COALESCE(bool_or(checkpoint_state='pending' AND checkpoint_recovery_json->>'state' IS DISTINCT FROM 'exhausted'),false) AS pending,
   COALESCE(bool_or(checkpoint_state='blocked' OR checkpoint_recovery_json->>'state'='exhausted'),false) AS blocked
   FROM execution_workspace_runs WHERE run_id=$1 AND space_id=$2`,[runId,m.space_id])).rows[0]!;
  const originalError=held?objectValue(error.supervisor_failure):error;
  if(held){
   // Legacy builds turned a proven terminal attempt into a generic review.
   // Release that synthetic hold without recording a person approval.
   await tx.query(`UPDATE run_attempts SET status=$2,error_json=error_json->'supervisor_failure',updated_at=now() WHERE id=$1`,[previous.attempt_id,previous.held_from]);
   await tx.query(`UPDATE runs SET status=$3,error_json=$4::jsonb,updated_at=now() WHERE id=$1 AND space_id=$2`,[runId,m.space_id,previous.held_from,JSON.stringify(originalError)]);
  }
  if(checkpoint.pending)return 'waiting';
  const reason=originalError.error_code;
  const recoverable=typeof reason==='string'&&(isRetryableRunErrorCode(reason)||['run_timed_out','run_orchestration_failed','workspace_integration_failed'].includes(reason));
  const retries=Number(m.detail_json.background_merge_retries??0);
  const eligible=previous&&(held||['failed','degraded','orphaned'].includes(previous.status))&&recoverable&&retries<limits.automaticRepairs&&!checkpoint.blocked&&w.native&&
   (frozenPublicationPlan(m.detail_json)?.strategy!=='rebase'||w.rebase)&&w.generation===m.generation&&w.owner_kind==='conversation'&&
   !w.parent_workspace_id&&!['blocked','retired'].includes(w.state)&&(w.host_kind!=='remote'||w.host_owner===m.requested_by_user_id)&&
   await canWriteProject(tx,m.space_id,w.project_id,m.requested_by_user_id);
  if(eligible){
   const origin=await new PgRunRepository(tx).getVisibleRun(m.space_id,m.requested_by_user_id,change.originating_run_id);
   const {remaining}=(await tx.query<{remaining:number}>(`SELECT (COALESCE((r.contract_snapshot_json->>'max_cost')::numeric,$2::numeric)-
    COALESCE((SELECT sum(estimated_cost_usd) FROM token_usage_events WHERE run_id=r.id AND space_id=r.space_id),0))::double precision AS remaining
    FROM runs r WHERE r.id=$1`,[runId,limits.repairMaxCost])).rows[0]!;
   const readable=(await tx.query(`SELECT 1 FROM workspace_change_sets c WHERE c.id=$1 AND c.space_id=$2 AND ${workspaceContributorsReadableSql('c','$3')}`,[m.change_set_id,m.space_id,m.requested_by_user_id])).rowCount;
   const next=remaining>0&&readable&&origin&&origin.session_id===w.session_id&&!bodyWithheld(origin.effective_access_level)
    ?await dispatch(tx,null,config,m,w,origin,[],'start',{reason,maxCost:remaining}):null;
   if(next){
    await restartBackgroundMerge(tx,m,next,'worker');
    return 'waiting';
   }
  }
  const failure=checkpoint.blocked?'workspace_checkpoint_blocked':recoverable&&retries>=limits.automaticRepairs?'integration_retry_exhausted':'integration_current_run_ended';
  await tx.query(`UPDATE task_merges SET status='failed',revision=revision+1,completed_at=now(),updated_at=now(),
   detail_json=detail_json||jsonb_build_object('error',$2::text) WHERE id=$1`,[m.id,failure]);
  await tx.query(`UPDATE workspace_change_sets SET state='blocked',revision=revision+1,updated_at=now(), verification_json=
   CASE WHEN verification_json ? 'native_progress' THEN jsonb_set(verification_json,'{native_progress}',
    (verification_json->'native_progress')||jsonb_build_object('status','failed','error',$2::text)) ELSE verification_json END WHERE id=$1`,[m.change_set_id,failure]);
  await postWorkspaceIntegrationNotice(tx,m.id,m.attempt_id,'failed');
  return 'settled';
 }).catch((error:unknown)=>{
  // Native Agent operations take their Run pin before opening the workspace.
  if((error as {code?:string})?.code==='55P03')throw new JobDeferredError('integration_background_agent_running',10_000);
  throw error;
 });
 if(outcome==='waiting')throw new JobDeferredError('integration_background_agent_running',10_000);
 return {skipped:true};
}

/** The button authorizes this saved batch only. The Run and its durable
 * integration are admitted atomically without creating a conversation turn. */
export async function queueWorkspaceBackgroundMerge(db:Queryable,config:ServerConfig,actor:OperationActor,
 change:Awaited<ReturnType<typeof authorizedWorkspaceChange>>,input:{expected_revision:number;summary:string}){
 if(actor.run_id||actor.principal.kind!=='user')throw hidden();
 if(change.revision!==input.expected_revision)throw workspaceStateRefusal('revision_moved');
 const w=(await db.query<ExecutionWorkspaceRow & {native:boolean;rebase:boolean}>(`SELECT w.*,
  (h.capabilities_json->>'native_workspace_integration')::boolean AS native,
  (h.capabilities_json->>'native_workspace_rebase')::boolean AS rebase
  FROM execution_workspaces w JOIN hosts h ON h.id=w.execution_host_id WHERE w.id=$1`,[change.workspace_id])).rows[0];
 if(!w||w.owner_kind!=='conversation'||w.parent_workspace_id||!w.target_ref)throw workspaceStateRefusal('action_not_authorized');
 if(w.generation!==change.generation||['blocked','retired'].includes(w.state))throw workspaceStateRefusal('workspace_blocked');
 const userId=actor.on_behalf_of_user_id!;
 const old=(await db.query<WorkspaceIntegrationRow>('SELECT * FROM task_merges WHERE change_set_id=$1 FOR UPDATE',[change.id])).rows[0];
 const plan=old?frozenPublicationPlan(old.detail_json):DEFAULT_PUBLICATION_PLAN;
 if(!w.native||plan?.strategy==='rebase'&&!w.rebase)throw new OperationRefusal(409,'workspaces','Update the execution Host to use background merging.',{code:'execution_host_native_integration_update_required'});
 if(old&&old.requested_by_user_id!==userId)throw hidden();
 const attempts=[old?.detail_json.background_merge_run_id,old?.detail_json.native_target_retry_run_id].filter((id):id is string=>typeof id==='string');
 if(attempts.length&&(await db.query(`SELECT 1 FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[])
  AND status<>ALL($3::varchar[])`,[actor.space_id,attempts,HARD_TERMINAL_RUN_STATUSES])).rowCount)throw workspaceStateRefusal('integration_active');
 const {blocker}=(await db.query<{blocker:string|null}>(`SELECT ${workspaceMergeBlockerSql} AS blocker
  FROM workspace_change_sets c WHERE c.id=$1 AND c.space_id=$2`,[change.id,actor.space_id])).rows[0]!;
 if(blocker)throw workspaceStateRefusal(blocker);
 if(old){
  const blocker=retryAdmissionBlocker(change.state,old.status,w.state,false);
  if(blocker)throw workspaceStateRefusal(blocker);
 }else {
  if(!['open','blocked'].includes(change.state))throw workspaceStateRefusal('integration_active');
  if(!change.source_commit||!change.base_commit||change.source_commit===change.base_commit)
   throw new OperationRefusal(409,'workspaces','There are no saved changes to merge.',{code:'workspace_no_saved_changes'});
 }
 // Do not redirect, or replace a previously authorized publication strategy.
 const origin=await new PgRunRepository(db).getVisibleRun(actor.space_id,userId,change.originating_run_id);
 if(!origin||origin.session_id!==w.session_id)throw hidden();
 await db.query(`UPDATE workspace_change_sets SET state=$2,revision=revision+1,completion_basis=$3,
  summary=COALESCE(summary,$4),verification_json=verification_json-'native_progress'-'native_request'-'error',updated_at=now() WHERE id=$1`,
 [change.id,old?'integrating':'ready',`user:${userId}`,input.summary]);
 const id=old?.id??await enqueueWorkspaceIntegration(db,change.id,actor.space_id,userId);
 if(!id)throw workspaceStateRefusal('integration_active');
 const merge=(await db.query<WorkspaceIntegrationRow>('SELECT * FROM task_merges WHERE id=$1',[id])).rows[0]!;
 // Operation Core owns the transaction. Use its quota reading, as other
 // in-transaction Agent admissions do, without an independent Host probe.
 const runId=await dispatchWorkspaceRepair(db,null,config,merge,w,origin,[],'start');
 if(!runId)throw new OperationRefusal(409,'workspaces','The original conversation Agent is unavailable for background merging.',{code:'workspace_background_agent_unavailable'});
 const detail={...frozenPublicationDetail(merge.detail_json),background_merge_run_id:runId,
  ...(old?{previous_attempt:old.attempt_id,previous_detail:old.detail_json}
   :{publication_plan:{...DEFAULT_PUBLICATION_PLAN,requested_by_user_id:userId,requested_by_run_id:null}}),
  ...(merge.detail_json.materialization_epoch===undefined?{}:{materialization_epoch:merge.detail_json.materialization_epoch}),
  slot_use_id:w.retention_json?.slot_use_id??null};
 await db.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,resolution_run_id=NULL,
  completed_at=NULL,onto_commit=NULL,task_commit=NULL,merged_commit=NULL,detail_json=$3::jsonb,updated_at=now() WHERE id=$1`,[id,randomUUID(),JSON.stringify(detail)]);
 if(old)await new PgJobQueueRepository(db).enqueue({job_type:'task_merge',space_id:actor.space_id,user_id:userId,payload:{merge_id:id,workspace_id:w.id}});
 return {change_set_id:change.id,revision:change.revision+(old?1:2),state:'integrating',integration_id:id};
}
