import {randomUUID} from 'node:crypto';
import type {ServerConfig} from '../../config.js';
import {JobDeferredError,JobRetryError,type JobEnvelopeForHandler} from '../jobs/handlerRegistry.js';
import {tryWithSessionBoundJobLock} from '../jobs/jobLock.js';
import {PgJobQueueRepository} from '../jobs/repository.js';
import {OperationalAlertService} from '../notifications/operationalAlerts.js';
import {conversationPolicy} from '../projectFolders/conversationMerge.js';
import type {ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {hostLocationGit} from './workspaceLocationGit.js';
import {workspaceContributorsReadableSql} from '../projectFolders/workspaceContributors.js';
import {workspacePublicationNeedsReview} from '../projectFolders/workspacePublication.js';
import {workspaceHostFailureIsTemporary} from '../projectFolders/workspacePolicy.js';
import {canWriteProject} from '../projects/access.js';
import {withQueryableTransaction,type Queryable} from '../routeUtils/common.js';
import {verificationCommandArgv} from '../runs/verification/commandArgv.js';
import {HostCommandVerificationExecutor} from '../runs/verification/hostCommandExecutor.js';
import type {HostConnectionRegistry} from './connectionRegistry.js';
import {enqueueWorkspaceCleanup} from './workspaceCleanup.js';
import {workspaceLocationFrame} from './workspaceLocation.js';

export const REGRESSION_JOB='execution_workspace_regression';
const QUIET_MS=120_000;
type Landing=ExecutionWorkspaceRow&{materialization_epoch:number;merged_commit:string;change_set_id:string;originating_run_id:string;requested_by_user_id:string;mode:string|null};
async function landing(db:Queryable,id:string){
 return (await db.query<Landing>(`SELECT w.*,m.merged_commit,m.change_set_id,c.originating_run_id,m.requested_by_user_id,
  m.detail_json->'conversation_checks'->>'mode' AS mode
  FROM task_merges m JOIN execution_workspaces w ON w.id=m.workspace_id AND w.space_id=m.space_id AND w.generation=m.generation
  JOIN workspace_change_sets c ON c.id=m.change_set_id AND c.workspace_id=w.id
  WHERE m.id=$1 AND m.status='merged' AND m.merged_commit IS NOT NULL AND m.target_ref=w.target_ref
   AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL`,[id])).rows[0];
}

/** Called in the landing transaction. A running Job keeps its snapshot. Only pending checks coalesce. */
export async function enqueueRegression(tx:Queryable,id:string){
 const w=await landing(tx,id);
 if(!w||w.mode==='full')return;
 const policy=await conversationPolicy(tx,w);
 if(!policy?.config.after_merge||w.requested_by_user_id!==policy.user_id)return;
 const scope={space_id:w.space_id,user_id:policy.user_id,job_type:REGRESSION_JOB};
 const queue=new PgJobQueueRepository(tx),scheduled_at=new Date(Date.now()+QUIET_MS);
 const matchPayload={location:w.workspace_location_id,branch:w.target_ref,version:policy.version,host:w.execution_host_id};
 const payload={merge_id:id,...matchPayload};
 const joined=await queue.joinPending({...scope,matchPayload},job=>{
  const p=job.payload_json;
  const previous=Array.isArray(p.merges)?p.merges:[];
  return {scheduled_at,payload:{...payload,merges:[...new Set([...previous,p.merge_id,id])].slice(-100)}};
 });
 if(!joined)await queue.enqueue({...scope,payload:{...payload,merges:[id]},scheduled_at});
}

export async function advanceRegression(pool:Queryable,config:ServerConfig,job:JobEnvelopeForHandler,hosts:HostConnectionRegistry,signal:AbortSignal){
 const p=job.payload,user=job.user_id,id=String(p.merge_id);
 if(!user)return {skipped:true};
 const lock=await tryWithSessionBoundJobLock(pool,`workspace-regression:${p.host}`,async (db,lockSignal)=>{
  const w=await landing(db,id);
  if(!w||w.space_id!==job.space_id||w.execution_host_id!==p.host||w.workspace_location_id!==p.location||w.target_ref!==p.branch||
    !w.target_ref||w.requested_by_user_id!==user)return {skipped:true};
  const allowed=async(subject:Landing)=>{
   signal.throwIfAborted();
   lockSignal.throwIfAborted();
   const current=await conversationPolicy(db,subject);
   if(!current?.config.after_merge||current.version!==p.version||current.user_id!==user||
      !await canWriteProject(db,subject.space_id,subject.project_id,user))return null;
   const valid=await db.query(`SELECT 1 FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id
    JOIN hosts h ON h.id=w.execution_host_id JOIN workspace_locations l ON l.id=w.workspace_location_id
    JOIN project_folders f ON f.id=l.project_folder_id AND f.project_id=w.project_id AND f.space_id=w.space_id
    WHERE c.id=$1 AND c.space_id=$2 AND c.state='integrated' AND w.state NOT IN ('retired','blocked')
     AND w.materialization_epoch=$4 AND l.status='active' AND f.status='active' AND h.status<>'revoked'
     AND (h.kind<>'remote' OR h.owner_user_id=$3) AND ${workspaceContributorsReadableSql('c','$3')}`,
    [subject.change_set_id,job.space_id,user,subject.materialization_epoch]);
   if(!valid.rowCount||await workspacePublicationNeedsReview(db,{spaceId:w.space_id,changeSetId:subject.change_set_id,requesterId:user,repairRunId:null}))return null;
   return current.config;
  };
  const recipe=await allowed(w);
  if(!recipe)return {skipped:true};
  const git=await hostLocationGit(db,w,w.originating_run_id,hosts,config.workspaceRoot,user);
  const tip=await git(['rev-parse','--verify',w.target_ref]);
  if(!tip)throw new JobRetryError('regression_target_unavailable',30_000);
  if(tip.trim()!==w.merged_commit)return {superseded:true};
  const ref={id:w.id,generation:w.generation,integration_id:randomUUID(),materialization_epoch:w.materialization_epoch};
  const workspace=await workspaceLocationFrame(db,w,ref,config.workspaceRoot,user);
  // Register disposal before allocating a mirror, including recovery after worker loss.
  const due=new Date(Date.now()+(recipe.full_commands.length+1)*330_000);
  await withQueryableTransaction(db,async tx=>{
   await enqueueWorkspaceCleanup(tx,w,ref,w.merged_commit,false,user,undefined,undefined,due);
   await tx.query("UPDATE execution_workspaces SET cleanup_json=jsonb_set(cleanup_json,ARRAY[$2,'regression'],'true'::jsonb,true) WHERE id=$1",[w.id,ref.integration_id]);
  });
  let failed=0;
  try{
   const mirror=await hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{workspace,action:'mirror',expected_commit:w.merged_commit,operation_id:randomUUID(),retain_branch:true});
   if(!mirror.ok&&workspaceHostFailureIsTemporary(mirror.error))throw new JobRetryError('regression_mirror_busy',30_000);
   if(!mirror.ok||mirror.commit!==w.merged_commit)throw new Error('regression_mirror_unavailable');
   const executor=new HostCommandVerificationExecutor();
   for(const [index,raw] of recipe.full_commands.entries()){
    if(!await allowed(w))return {stopped:true};
    const command=verificationCommandArgv(raw);
    if(!command)throw new Error('invalid_regression_command');
    const answer=await executor.run({runId:w.originating_run_id,target:{host_id:w.execution_host_id,workspace},command,timeoutSeconds:300});
    if(answer.failure_code||answer.timed_out||answer.returncode!==0){failed=index+1;break;}
   }
  }finally{
   await db.query(`UPDATE jobs SET scheduled_at=now(),updated_at=now() WHERE job_type='execution_workspace_cleanup'
    AND status='pending' AND space_id=$1 AND payload_json->>'resource_key'=$2`,[w.space_id,ref.integration_id]);
  }
  if(!await allowed(w))return {stopped:true};
  const result={commit:w.merged_commit,passed:failed===0,failed_command:failed||null};
  const notified=new Set<string>();
  for(const merge of Array.isArray(p.merges)?p.merges:[id]){
   const subject=await landing(db,String(merge));
   if(!subject||subject.space_id!==w.space_id||subject.workspace_location_id!==w.workspace_location_id||
      subject.target_ref!==w.target_ref||subject.requested_by_user_id!==user||!await allowed(subject))continue;
   await db.query("UPDATE task_merges SET detail_json=jsonb_set(detail_json,'{regression}',$2::jsonb) WHERE id=$1 AND status='merged'",[merge,JSON.stringify(result)]);
   if(failed&&subject.session_id&&!notified.has(subject.session_id)){
    await new OperationalAlertService(db).emit({kind:'work_failure',spaceId:w.space_id,userId:user,sourceRunId:subject.originating_run_id,
     title:'Post-merge checks failed',message:`Command ${failed} failed on ${w.merged_commit.slice(0,12)}. The merge remains in place.`,
     dedupeKey:`regression:${job.job_id}:${subject.session_id}`,resurface:'changed'});
    notified.add(subject.session_id);
   }
  }
  return result;
 });
 if(!lock.acquired)throw new JobDeferredError('regression_host_busy',15_000);
 return lock.value;
}
