import {randomUUID} from 'node:crypto';
import type {OperationActor} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {enqueueWorkspaceIntegration} from '../hosts/workspaceIntegrationQueue.js';
import type {WorkspaceIntegrationRow} from '../hosts/workspaceIntegrations.js';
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
import { retryAdmissionBlocker } from "./workspaceActionRules.js";
import { workspaceStateRefusal } from "./workspaceStateRefusal.js";
import type { authorizedWorkspaceChange } from "./workspaceChangeAuthority.js";
import {DEFAULT_PUBLICATION_PLAN,frozenPublicationDetail,frozenPublicationPlan} from './workspacePublicationPlan.js';
import {dispatchWorkspaceRepair} from './workspaceRepair.js';
import {WORKSPACE_INTEGRATION_LIMITS as limits} from './workspacePolicy.js';
import {postWorkspaceIntegrationNotice} from './workspaceIntegrationNotices.js';
import {workspaceContributorsReadableSql} from './workspaceContributors.js';
import {preparedResolutionSql,workspaceMergeBlockerSql} from './workspaceIntegrationProgress.js';
import {mergeStepsOfClick,nextMergeRound} from './workspaceMergeProgress.js';
import {conversationPolicy,modeCommands} from './conversationMerge.js';
import type {ConversationMergeMode} from '@rainver/protocol';
import {adoptPreverification} from './workspacePreverification.js';
import {automaticMergeAdmitted,automaticMergeDetail,declaresMergeCommand,mergeAllowance,preparedResolution,SYSTEM_VERIFIES,TAKEN_OVER,systemVerifies} from './workspaceAutomaticMerge.js';

export function backgroundMergeOwnsAttempt(merge:WorkspaceIntegrationRow){
 const {detail_json:detail,status}=merge;
 return typeof detail.background_merge_run_id==='string'&&!detail.native_publication_handoff&&
  (status==='queued'||(['verifying','resolving'].includes(status)&&detail.reply_owner_run_id===detail.background_merge_run_id));
}

// Worker failure, a moved target after a busy checkout and an automatic
// attempt that needs an Agent all resume the original click. Retain its chain, but never carry a publish receipt,
// live handoff or verification into the next preparation.
export async function restartBackgroundMerge(db:Queryable,m:WorkspaceIntegrationRow,runId:string,cause:'worker'|'target'|'intervention',handoff:Record<string,unknown>={},
 /** Why the Agent has it, for the person watching. */ reason?:'conflict'|'checks'){
 const attemptId=randomUUID();
 const {publication,...frozen}=frozenPublicationDetail(m.detail_json);
 // An automatic attempt's chain lives in its own candidate; the Agent's worktree replays its own.
 const detail={...frozen,...(publication===undefined||cause==='intervention'?{}:{publication}),background_merge_run_id:runId,
  ...mergeAllowance(m.detail_json),...(cause==='worker'&&systemVerifies(m.detail_json)?{[SYSTEM_VERIFIES]:true}:{}),...handoff,
  ...nextMergeRound(m.detail_json,{carrier:'agent',...(reason?{agent_reason:reason}:{}),...(cause==='worker'?{recovery:{reason:'agent_restarted',times:Number(m.detail_json.background_merge_retries??0)+1}}:cause==='target'?{recovery:{reason:'target_moved',times:1}}:{})}),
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

/** What the click's Agent Runs may still cost, by the usage recorded so far. */
async function remainingMergeCost(db:Queryable,spaceId:string,runId:string){
 return (await db.query<{remaining:number}>(`SELECT (COALESCE((r.contract_snapshot_json->>'max_cost')::numeric,$2::numeric)-
    COALESCE((SELECT sum(estimated_cost_usd) FROM token_usage_events WHERE run_id=r.id AND space_id=$3),0))::double precision AS remaining
    FROM runs r WHERE r.id=$1`,[runId,limits.repairMaxCost,spaceId])).rows[0]!.remaining;
}

/**
 * The Agent's prepared resolution returns to the Job, which replays it into a
 * clean candidate and does everything any automatic attempt does. Nothing the
 * Agent reported counts as evidence: receipts, progress and its recorded chain
 * are dropped, only the saved commits and the frozen plan stay.
 */
async function resumeAutomaticMerge(db:Queryable,m:WorkspaceIntegrationRow,w:ExecutionWorkspaceRow&{materialization_epoch:number},costLeft:number,timedOut:boolean){
 const detail={...automaticMergeDetail(m.detail_json),...mergeAllowance(m.detail_json),background_merge_cost_left:Math.max(0,costLeft),previous_attempt:m.attempt_id,
  ...nextMergeRound(m.detail_json,{recovery:{reason:timedOut?'agent_timed_out':'agent_resolved',times:1}}),
  materialization_epoch:w.materialization_epoch,slot_use_id:w.retention_json?.slot_use_id??null};
 await db.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,resolution_run_id=NULL,completed_at=NULL,onto_commit=NULL,task_commit=NULL,merged_commit=NULL,
  detail_json=$3::jsonb,updated_at=now() WHERE id=$1`,[m.id,randomUUID(),JSON.stringify(detail)]);
 await db.query(`UPDATE workspace_change_sets SET revision=revision+1,completion_basis=$2,verification_json=verification_json-'native_progress'-'native_request',updated_at=now() WHERE id=$1`,
  [m.change_set_id,`user:${m.requested_by_user_id}`]);
}

/** The original button's durable authorization owns recovery of this exact batch. */
export async function advanceBackgroundWorkspaceMerge(db:Queryable,config:ServerConfig,snapshot:WorkspaceIntegrationRow,dispatch=dispatchWorkspaceRepair){
 const outcome=await withQueryableTransaction(db,async tx=>{
  const w=(await tx.query<ExecutionWorkspaceRow & {materialization_epoch:number;host_owner:string|null;host_kind:string;native:boolean;rebase:boolean;controlled:boolean}>(`SELECT w.*,h.owner_user_id AS host_owner,h.kind AS host_kind,(h.capabilities_json->>'controlled_workspace_rebase')::boolean AS controlled,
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
  const succeeded=previous?.status==='succeeded',ownsVerification=systemVerifies(m.detail_json);
  const completed=await preparedResolution(tx,m),runEnded=previous&&(held||['failed','degraded','orphaned'].includes(previous.status));
  // An Agent that was to verify by itself ran out of time after it had prepared everything. Once per click the
  // Job runs the declared commands on that preparation, instead of another Agent repeating them.
  const takeOver=!ownsVerification&&completed&&Boolean(runEnded)&&originalError.error_code==='run_timed_out'&&m.detail_json[TAKEN_OVER]!==true&&w.controlled&&await declaresMergeCommand(tx,w,m.change_set_id,true);
  const prepared=ownsVerification&&completed||takeOver;
  // Edits after the preparation are saved apart from the batch: whether they belong to it is the Agent's to settle.
  const editedSince=succeeded&&ownsVerification&&!prepared&&typeof (m.detail_json.publication as {chain_tip?:unknown}|undefined)?.chain_tip==='string';
  const reason=editedSince?'workspace_edited_after_prepare':originalError.error_code;
  const recoverable=editedSince||typeof reason==='string'&&(isRetryableRunErrorCode(reason)||['run_timed_out','run_orchestration_failed','workspace_integration_failed'].includes(reason));
  const retries=Number(m.detail_json.background_merge_retries??0);
  const ended=(runEnded||previous&&editedSince)&&recoverable;
  const permitted=(ended||succeeded&&prepared)&&!checkpoint.blocked&&w.native&&
   (frozenPublicationPlan(m.detail_json)?.strategy!=='rebase'||w.rebase)&&w.generation===m.generation&&w.owner_kind==='conversation'&&
   !w.parent_workspace_id&&!['blocked','retired'].includes(w.state)&&(w.host_kind!=='remote'||w.host_owner===m.requested_by_user_id)&&
   await canWriteProject(tx,m.space_id,w.project_id,m.requested_by_user_id);
  if(permitted&&(prepared?w.controlled:retries<limits.automaticRepairs)){
   const origin=await new PgRunRepository(tx).getVisibleRun(m.space_id,m.requested_by_user_id,change.originating_run_id);
   const remaining=await remainingMergeCost(tx,m.space_id,runId);
   const readable=(await tx.query(`SELECT 1 FROM workspace_change_sets c WHERE c.id=$1 AND c.space_id=$2 AND ${workspaceContributorsReadableSql('c','$3')}`,[m.change_set_id,m.space_id,m.requested_by_user_id])).rowCount;
   const visible=readable&&origin&&origin.session_id===w.session_id&&!bodyWithheld(origin.effective_access_level);
   if(visible&&prepared){
    if(takeOver)Object.assign(m.detail_json,{[TAKEN_OVER]:true,background_merge_retries:retries+1});
    await resumeAutomaticMerge(tx,m,w,remaining,takeOver);return 'resumed';
   }
   const next=remaining>0&&visible?await dispatch(tx,null,config,m,w,origin,[],'start',{reason:String(reason),maxCost:remaining}):null;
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
 if(outcome==='resumed')throw new JobDeferredError('integration_resolution_prepared',1);
 if(outcome==='waiting')throw new JobDeferredError('integration_background_agent_running',10_000);
 return {skipped:true};
}

/** The button authorizes this saved batch only. The Run and its durable
 * integration are admitted atomically without creating a conversation turn. */
export async function queueWorkspaceBackgroundMerge(db:Queryable,config:ServerConfig,actor:OperationActor,
 change:Awaited<ReturnType<typeof authorizedWorkspaceChange>>,input:{expected_revision:number;summary:string;merge_mode?:ConversationMergeMode}){
 if(actor.run_id||actor.principal.kind!=='user')throw hidden();
 if(change.revision!==input.expected_revision)throw workspaceStateRefusal('revision_moved');
 const w=(await db.query<ExecutionWorkspaceRow & {native:boolean;rebase:boolean}>(`SELECT w.*,
  (h.capabilities_json->>'native_workspace_integration')::boolean AS native,
  (h.capabilities_json->>'native_workspace_rebase')::boolean AS rebase
  FROM execution_workspaces w JOIN hosts h ON h.id=w.execution_host_id WHERE w.id=$1`,[change.workspace_id])).rows[0];
 if(!w||w.owner_kind!=='conversation'||w.parent_workspace_id||!w.target_ref)throw workspaceStateRefusal('action_not_authorized');
 if(w.generation!==change.generation||['blocked','retired'].includes(w.state))throw workspaceStateRefusal('workspace_blocked');
 const userId=actor.on_behalf_of_user_id!;
 const old=(await db.query<WorkspaceIntegrationRow & {prepared:boolean}>(`SELECT m.*,${preparedResolutionSql} AS prepared
  FROM task_merges m JOIN workspace_change_sets c ON c.id=m.change_set_id AND c.space_id=m.space_id
  WHERE c.id=$1 FOR UPDATE OF m`,[change.id])).rows[0];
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
 // The Job merges what it can prepare and verify by itself. Without that
 // ability on the Host or in the Folder's configuration an Agent starts now.
 const policy=await conversationPolicy(db,merge,input.merge_mode==='quick'?userId:undefined);
 const mode=input.merge_mode??policy?.config.default_mode;
 if(mode&&(!policy||mode!=='quick'&&!modeCommands(policy,mode).length))throw workspaceStateRefusal('action_not_authorized');
 const automatic=await automaticMergeAdmitted(db,w,change.id,plan,old,Boolean(policy));
 if(policy&&!automatic)throw new OperationRefusal(409,'workspaces','This check mode requires a controlled rebase.',{code:'workspace_controlled_rebase_required'});
 // Only a new click can bind a new policy. Recovery keeps the previous click's choice.
 delete merge.detail_json.conversation_checks;
 if(policy)merge.detail_json.conversation_checks={version:policy.version,mode};
 // Operation Core owns the transaction. Use its quota reading, as other
 // in-transaction Agent admissions do, without an independent Host probe.
 const runId=automatic?null:await dispatchWorkspaceRepair(db,null,config,merge,w,origin,[],'start');
 if(!automatic&&!runId)throw new OperationRefusal(409,'workspaces','The original conversation Agent is unavailable for background merging.',{code:'workspace_background_agent_unavailable'});
 // Checks of this exact batch may have run, or be running, since it was saved:
 // the Job then continues in that candidate instead of building another.
 const adopted=automatic&&!old&&!policy?await adoptPreverification(db,change,userId):null;
 const detail={...(automatic?automaticMergeDetail(merge.detail_json):{...frozenPublicationDetail(merge.detail_json),background_merge_run_id:runId}),
  ...(old?{previous_attempt:old.attempt_id,previous_detail:old.detail_json}
   :{publication_plan:{...DEFAULT_PUBLICATION_PLAN,requested_by_user_id:userId,requested_by_run_id:null}}),
  ...(merge.detail_json.materialization_epoch===undefined?{}:{materialization_epoch:merge.detail_json.materialization_epoch}),
  slot_use_id:w.retention_json?.slot_use_id??null,...mergeStepsOfClick(automatic?'system':'agent'),...(adopted?{preverified_attempt:adopted}:{})};
 await db.query(`UPDATE task_merges SET status='queued',revision=revision+1,attempt_id=$2,resolution_run_id=NULL,
  completed_at=NULL,onto_commit=NULL,task_commit=NULL,merged_commit=NULL,detail_json=$3::jsonb,updated_at=now() WHERE id=$1`,[id,adopted??randomUUID(),JSON.stringify(detail)]);
 // The Job replays recorded commits, not a live worktree: take what is saved now.
 if(automatic&&old)await db.query('UPDATE task_merges SET source_commit=$2,base_commit=$3 WHERE id=$1',[id,change.source_commit,change.base_commit]);
 if(old)await new PgJobQueueRepository(db).enqueue({job_type:'task_merge',space_id:actor.space_id,user_id:userId,payload:{merge_id:id,workspace_id:w.id}});
 return {change_set_id:change.id,revision:change.revision+(old?1:2),state:'integrating',integration_id:id};
}
