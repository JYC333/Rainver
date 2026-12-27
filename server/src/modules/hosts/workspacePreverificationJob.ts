import {conversationPolicy} from '../projectFolders/conversationMerge.js';
import {randomUUID} from 'node:crypto';
import type {ServerConfig} from '../../config.js';
import {tryWithSessionBoundAdvisoryLock} from '../../db/advisoryLock.js';
import {bodyWithheld} from '../access/contentAccessTypes.js';
import {JobDeferredError,JobRetryError,type JobEnvelopeForHandler} from '../jobs/handlerRegistry.js';
import {canWriteProject} from '../projects/access.js';
import {completedWorkspaceRun,type ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {automaticVerificationReuse,workspaceVerificationRun} from '../projectFolders/workspaceAutomaticMerge.js';
import {workspaceContributorCtes,workspaceContributorsReadableSql} from '../projectFolders/workspaceContributors.js';
import {workspaceMergeBlockerSql} from '../projectFolders/workspaceIntegrationProgress.js';
import {workspaceHostFailureIsTemporary} from '../projectFolders/workspacePolicy.js';
import {lockedPreverificationOwner,patchPreverification,preverificationIsFresh,preverificationLock,preverifiedCandidateHeld,readPreverification,retirePreverification,schedulePreverifiedCleanup,writePreverification,type Preverification} from '../projectFolders/workspacePreverification.js';
import {workspacePublicationNeedsReview} from '../projectFolders/workspacePublication.js';
import {withQueryableTransaction,type Queryable} from '../routeUtils/common.js';
import {agentGitIdentity} from '../runs/agentGitIdentity.js';
import {PgRunRepository,type RunRecord} from '../runs/repository.js';
import {declaresWorkspaceCommand,PgVerificationEngine,workspaceVerificationPlan,type VerificationCommandExecutor} from '../runs/verification/engine.js';
import {HostCommandVerificationExecutor} from '../runs/verification/hostCommandExecutor.js';
import {PgVerificationRepository} from '../runs/verification/repository.js';
import type {HostConnectionRegistry,HostRequestPayload} from './connectionRegistry.js';
import {workspaceLocationFrame} from './workspaceLocation.js';
import {workspaceVerificationLayout} from './workspaceVerificationLayout.js';

/** Longer than a receipt is valid, so an expired candidate is never still the one a click would take. */
const CANDIDATE_MAX_AGE_MS=45*60_000;

interface Admission {
 w:ExecutionWorkspaceRow&{materialization_epoch:number};
 change:{source_commit:string;base_commit:string;summary:string|null};
 origin:RunRecord;run:RunRecord;plan:string;
}

/**
 * Whether this person's click on this batch would run these commands, asked
 * of current state and again before every command. Nobody has clicked yet, so
 * three conditions are stricter than the click's: every contributing Run was
 * the person's own, no attached workspace takes part, and the person has
 * already published a merge that passed exactly these declared checks on this
 * Location. A command another Project member just configured therefore waits
 * for a click.
 */
async function admitPreverification(db:Queryable,changeId:string,spaceId:string,userId:string):Promise<Admission|null>{
 const row=(await db.query<Admission['w']&{change_generation:number;change_source:string;change_base:string;change_summary:string|null;originating_run_id:string}>(`SELECT w.*,c.generation AS change_generation,c.source_commit AS change_source,
   c.base_commit AS change_base,c.summary AS change_summary,c.originating_run_id
  FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id JOIN hosts h ON h.id=w.execution_host_id
  WHERE c.id=$1 AND c.space_id=$2 AND c.state='open' AND c.base_commit IS NOT NULL AND c.source_commit<>c.base_commit AND c.generation=w.generation
   AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL AND w.target_ref IS NOT NULL AND w.state NOT IN ('blocked','retired')
   AND h.status<>'revoked' AND (h.kind<>'remote' OR h.owner_user_id=$3)
   AND (h.capabilities_json->>'native_workspace_integration')::boolean AND (h.capabilities_json->>'native_workspace_rebase')::boolean AND (h.capabilities_json->>'controlled_workspace_rebase')::boolean
   AND NOT EXISTS(SELECT 1 FROM task_merges m WHERE m.change_set_id=c.id)
   AND NOT EXISTS(SELECT 1 FROM execution_workspace_runs b WHERE b.change_set_id=c.id AND b.checkpoint_state='blocked')
   AND ${workspaceContributorsReadableSql('c','$3')}`,[changeId,spaceId,userId])).rows[0];
 if(!row||await conversationPolicy(db,row)||!await canWriteProject(db,spaceId,row.project_id,userId))return null;
 const foreign=(await db.query(`${workspaceContributorCtes('$1','$2')} SELECT 1 FROM contributor_ids ci LEFT JOIN runs r ON r.id=ci.id AND r.space_id=ci.space_id WHERE r.instructed_by_user_id IS DISTINCT FROM $3 LIMIT 1`,[changeId,spaceId,userId])).rowCount;
 if(foreign)return null;
 const visible=await new PgRunRepository(db).getVisibleRun(spaceId,userId,row.originating_run_id);
 if(!visible||bodyWithheld(visible.effective_access_level)||visible.session_id!==row.session_id)return null;
 const origin=await completedWorkspaceRun(db,changeId,spaceId,true);
 if(!origin||await workspacePublicationNeedsReview(db,{spaceId,changeSetId:changeId,requesterId:userId,repairRunId:null}))return null;
 const run=await workspaceVerificationRun(db,row,origin),plans=new PgVerificationRepository(db);
 if(!run||!await declaresWorkspaceCommand(plans,run))return null;
 const plan=await workspaceVerificationPlan(plans,run);
 const accepted=(await db.query(`SELECT 1 FROM task_merges m JOIN execution_workspaces mw ON mw.id=m.workspace_id WHERE m.space_id=$1 AND m.requested_by_user_id=$2
  AND m.status='merged' AND mw.workspace_location_id=$3 AND mw.execution_host_id=$4 AND m.detail_json->>'background_merge_auto'='true'
  AND m.detail_json->'verification'->>'status'='passed' AND m.detail_json->'verification'->>'plan'=$5 LIMIT 1`,[spaceId,userId,row.workspace_location_id,row.execution_host_id,plan])).rowCount;
 return accepted?{w:row,change:{source_commit:row.change_source,base_commit:row.change_base,summary:row.change_summary},origin,run,plan}:null;
}

/** Best effort: whatever goes wrong here, the click still verifies by itself. */
export async function advancePreverification(pool:Queryable,config:ServerConfig,job:JobEnvelopeForHandler,hosts:HostConnectionRegistry){
 const changeId=String(job.payload.change_set_id??''),userId=job.user_id;
 if(!userId)return {skipped:true};
 // Bound to the lock's own session: once that is lost, a merge may own the candidate and nothing here may write.
 const held=await tryWithSessionBoundAdvisoryLock(pool,preverificationLock(changeId),db=>preverify(db,config,job,changeId,userId,hosts));
 if(!held.acquired)throw new JobDeferredError('workspace_preverification_running',5000);
 return held.value;
}

async function preverify(db:Queryable,config:ServerConfig,job:JobEnvelopeForHandler,changeId:string,userId:string,hosts:HostConnectionRegistry){
 const spaceId=job.space_id;
 const busy=(await db.query<{blocker:string|null;saved:boolean}>(`SELECT ${workspaceMergeBlockerSql} AS blocker,NOT EXISTS(SELECT 1 FROM execution_workspace_runs b WHERE b.change_set_id=c.id AND b.checkpoint_state<>'saved') AS saved
  FROM workspace_change_sets c WHERE c.id=$1 AND c.space_id=$2 AND c.state='open'`,[changeId,spaceId])).rows[0];
 if(!busy||busy.blocker==='run_waiting_for_review')return {skipped:true};
 // The Run that saved is still settling, or the conversation went on: its next save is what a click would merge.
 if(busy.blocker)throw new JobDeferredError('workspace_preverification_run_active',busy.saved?1000:10_000);
 const admitted=await admitPreverification(db,changeId,spaceId,userId);
 if(!admitted||admitted.origin.status!=='succeeded'){await retirePreverification(db,changeId,true);return {skipped:true};}
 const {w,change,origin,run,plan}=admitted,author=agentGitIdentity(origin.agent_id,null);
 const expires=new Date(Date.now()+CANDIDATE_MAX_AGE_MS);
 const record=await withQueryableTransaction(db,async tx=>{
  const owner=await lockedPreverificationOwner(tx,changeId),prior=await readPreverification(tx,changeId);
  const current=(await tx.query<{source_commit:string}>("SELECT source_commit FROM workspace_change_sets WHERE id=$1 AND state='open' FOR UPDATE",[changeId])).rows[0];
  if(!owner||current?.source_commit!==change.source_commit)return null;
  if(prior&&prior.state==='settled'&&prior.source_commit===change.source_commit&&prior.base_commit===change.base_commit&&prior.user_id===userId&&preverificationIsFresh(prior)&&preverifiedCandidateHeld(owner,prior.attempt_id))return null;
  await retirePreverification(tx,changeId,true);
  const next:Preverification={attempt_id:randomUUID(),user_id:userId,source_commit:change.source_commit,base_commit:change.base_commit,target_ref:w.target_ref!,generation:owner.generation,
   materialization_epoch:owner.materialization_epoch,started_at:new Date().toISOString(),state:'running'};
  await writePreverification(tx,changeId,next);
  // Before the Host allocates anything, so a lost reply or a dead server leaves no orphan.
  await schedulePreverifiedCleanup(tx,owner,next,{capture_as:author},expires);
  return next;
 });
 if(!record)return {skipped:true};

 let unclear=false,stopped=false,failure:string|null=null,passed:string|null=null,commands=0;
 /** Same authority, content and checks as at the start; also false once the person clicked, whose merge goes on from here. */
 const wanted=async()=>{
  const now=await admitPreverification(db,changeId,spaceId,userId);
  return Boolean(now&&now.plan===plan&&now.change.source_commit===change.source_commit&&now.change.base_commit===change.base_commit&&now.w.materialization_epoch===record.materialization_epoch);
 };
 try{
  const ref={id:w.id,generation:record.generation,integration_id:record.attempt_id,materialization_epoch:record.materialization_epoch};
  const frame:Omit<HostRequestPayload<'workspace_integration'>,'action'>={workspace:{...await workspaceLocationFrame(db,w,ref,config.workspaceRoot,userId),execution_workspace:ref},
   source_commit:record.source_commit,base_commit:record.base_commit,target_ref:record.target_ref,author,message:change.summary??'Integrated workspace change'};
  const layout=await workspaceVerificationLayout(db,hosts,{w,origin,ref,attemptId:record.attempt_id,requesterId:userId,mergeId:null,workspaceRoot:config.workspaceRoot});
  if('error' in layout)failure=layout.error!;
  else if(!await wanted())stopped=true;
  else{
   const prepared=await hosts.requestTaskBranch(w.execution_host_id,'workspace_integration',{...frame,action:'prepare',publication_strategy:'rebase'});
   if(!prepared.ok)throw new Error(prepared.error??'integration_prepare_failed');
   // A conflict, or content the target already has, has no candidate to check; the click reports it.
   if(prepared.outcome!=='rebased'||!prepared.onto_commit||!prepared.candidate_commit)failure=`candidate_${prepared.outcome}`;
   else{
    const reuse=await automaticVerificationReuse(db,hosts,{id:changeId,space_id:spaceId,generation:record.generation,attempt_id:record.attempt_id,source_commit:record.source_commit,base_commit:record.base_commit,
     target_ref:record.target_ref,onto_commit:prepared.onto_commit,task_commit:prepared.candidate_commit,requested_by_user_id:userId,detail_json:{}},w,origin.id,layout.attached,config.workspaceRoot,
     receipt=>patchPreverification(db,changeId,record.attempt_id,{receipt}));
    if(!reuse)throw new Error('workspace_verification_subject_unavailable');
    const host=new HostCommandVerificationExecutor();
    const executor:VerificationCommandExecutor={async run(input){
     if(!await wanted()){stopped=true;throw new Error('workspace_preverification_stopped');}
     commands++;
     // Assume the worst until an answer arrives.
     unclear=true;
     const result=await host.run(input);
     unclear=result.failure_code!==undefined;
     return result;
    }};
    const outcome=await new PgVerificationEngine(db,undefined,executor).verifyTaskWorkspace({run,target:{host_id:w.execution_host_id,workspace:layout.candidateFrame,workspace_access:layout.mounts},
     base_commit_sha:prepared.onto_commit,unattended:true,reuse,approved_plan:plan});
    // Read again by the engine and no longer what was admitted: nothing ran.
    if(outcome.status==='plan_changed')stopped=true;
    if(unclear)failure='host_unavailable';
    else if(!stopped&&outcome.status!=='passed')failure='checks_not_passed';
    else if(!stopped){
     // Commands that changed tracked files would be refused at publication; do not offer their result.
     const sealed=await hosts.requestTaskBranch(w.execution_host_id,'workspace_integration',{...frame,action:'seal',candidate_commit:prepared.candidate_commit});
     if(sealed.ok)passed=prepared.candidate_commit;else failure=sealed.error??'integration_candidate_changed';
    }
   }
  }
 }catch(error){failure=error instanceof Error?error.message:String(error);}

 await withQueryableTransaction(db,async tx=>{
  const owner=await lockedPreverificationOwner(tx,changeId);
  // A click withdrew the cleanup: the candidate belongs to that merge, which continues in it only
  // when all that ran there passed. Anything else is replaced; its files could turn the failure into a pass.
  const adopted=Boolean(owner&&!owner.cleanup_json[record.attempt_id]);
  await patchPreverification(tx,changeId,record.attempt_id,{state:unclear?'unclear':!failure&&(passed||adopted)?'settled':'failed'});
  if(owner&&preverifiedCandidateHeld(owner,record.attempt_id))await (passed?schedulePreverifiedCleanup(tx,owner,record,{candidate_commit:passed},expires):schedulePreverifiedCleanup(tx,owner,record,{capture_as:author}));
 });
 if(failure&&workspaceHostFailureIsTemporary(failure==='host_unavailable'?'host_offline':failure)&&job.attempts<job.max_attempts)throw new JobRetryError(failure,30_000);
 return {verified:Boolean(passed),commands,...(stopped?{stopped:true}:{}),...(failure?{reason:failure}:{})};
}
