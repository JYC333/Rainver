import {withRunTerminalOwner} from '../systemActions/operations/proposalTransitions.js';
import type {ServerConfig} from '../../config.js';
import {dbPool,withQueryableTransaction,HttpError,type Queryable} from '../routeUtils/common.js';
import type {JobHandlerRegistry} from '../jobs/handlerRegistry.js';
import {JobEffectLeaseLost,lockCurrentJobClaim,withJobEffectAuthority} from '../jobs/effectAuthority.js';
import {PgJobQueueRepository,type RunJobSettlement} from '../jobs/repository.js';
import {failBoundedProviderTaskRun} from '../runs/boundedProviderTaskRun.js';
import {PgRunRepository} from '../runs/repository.js';
import {canonicalRunOutput} from '../runs/orchestrationResults.js';
import {enforce} from '../policy/service.js';
import {loadActionRegistry} from '../policy/actionRegistry.js';
import type {ProviderTaskAttemptRefs} from '../providers/commands/types.js';
import {DailyCaptureReportService,type DailyReportResult} from './service.js';
import {authorizeDailyReport,reportFingerprint,type DailyReportSnapshot} from './authority.js';
import {DAILY_REPORT_JOB} from './runOperation.js';

export function registerDailyCaptureReportHandler(registry:JobHandlerRegistry,config:ServerConfig,settleRun:RunJobSettlement):void{
 if(!config.databaseUrl)return;
 registry.register(DAILY_REPORT_JOB,async job=>{
  const db=dbPool(config),stored=await new PgJobQueueRepository(db).getJob(job.job_id);
  if(!stored||stored.space_id!==job.space_id||stored.user_id!==job.user_id||stored.job_type!==DAILY_REPORT_JOB||stored.payload_json.version!==1)throw new JobEffectLeaseLost('Daily report intent is unavailable');
  const snapshot=stored.payload_json.snapshot as DailyReportSnapshot,runId=stored.payload_json.run_id;
  if(typeof runId!=='string'||!snapshot||snapshot.spaceId!==job.space_id||snapshot.userId!==job.user_id||reportFingerprint(snapshot)!==stored.payload_json.input_hash)throw new JobEffectLeaseLost();
  let attempt:ProviderTaskAttemptRefs|undefined,startedHere=false;
  try {
  const gate=async(tx:Queryable)=>{
   await authorizeDailyReport(tx,snapshot,attempt?.provider_id,attempt?.model);
   // Its schedule's run asks the work decision as the report itself at every step (ADR 0040): still on, its owner still
   // in the Space. A person's own report now is decided as that person by its route.
   if(snapshot.triggerOrigin==='automation'){const {assertWorkCapability}=await import('../access/workSubjects.js');await assertWorkCapability(tx,'daily_capture_report',snapshot.spaceId,snapshot.setting.id,'execute',snapshot.userId);}
   // Authority closure first, then Run -> Job claim: the order queue cancel,
   // final failure and reclaim take (lockBackingRun before the Job row).
   const run=(await tx.query<{status:string;owner_user_id:string;execution_kind:string;provider_task_control_id:string|null;provider_task_delivery_id:string|null;provider_task_snapshot_id:string|null}>('SELECT status,owner_user_id,execution_kind,provider_task_control_id,provider_task_delivery_id,provider_task_snapshot_id FROM runs WHERE space_id=$1 AND id=$2 FOR UPDATE',[job.space_id,runId])).rows[0];
   await lockCurrentJobClaim(tx,job);
   const current=await new PgJobQueueRepository(tx).getJob(job.job_id);
   if(!current||current.payload_json.version!==1||reportFingerprint(current.payload_json.snapshot as DailyReportSnapshot)!==stored.payload_json.input_hash||current.payload_json.input_hash!==stored.payload_json.input_hash||current.payload_json.run_id!==runId||!run||run.owner_user_id!==job.user_id||run.execution_kind!=='provider_task'||!['queued','running'].includes(run.status))throw new JobEffectLeaseLost();
   if(attempt&&run.status==='running'&&(run.provider_task_control_id!==attempt.control_id||run.provider_task_delivery_id!==attempt.delivery_id||run.provider_task_snapshot_id!==attempt.invocation_snapshot_id))throw new JobEffectLeaseLost('Daily report attempt changed');
  };
  const audit=async(tx:Queryable)=>{
   const decision=await enforce({...config,auditTransaction:tx},await loadActionRegistry(config),{action:'daily_capture.run',force_record:true,actor_type:'user',actor_id:snapshot.userId,space_id:snapshot.spaceId,resource_space_id:snapshot.spaceId,resource_type:'space',resource_id:snapshot.spaceId});
   if(decision.status!=='allow'||!decision.policy_decision_record_id)throw new HttpError(403,'Daily report execution refused');
  };
  const settle=async(work:(tx:Queryable)=>Promise<DailyReportResult>)=>withRunTerminalOwner(db,async()=>[{space_id:job.space_id,id:runId}],async tx=>{
   await gate(tx);await audit(tx);const output=await work(tx);
   if(output.status!=='succeeded')await new PgRunRepository(tx).markRunTerminal({space_id:job.space_id,run_id:runId,status:'cancelled',output_json:canonicalRunOutput({success:true,outputText:output.summary_preview,outputJson:output}),completed_at:new Date().toISOString()});
   await authorizeDailyReport(tx,snapshot,attempt?.provider_id,attempt?.model);
   await lockCurrentJobClaim(tx,job);
   const result={...output,run_id:runId};
   if(!await new PgJobQueueRepository(tx).completeJob(job.job_id,result,job.worker_id))throw new JobEffectLeaseLost();
   // ADR 0040 run record: a report artifact is what it wrote; a day with no captures is a real no match.
   await reportRunFinished(tx,snapshot,job.job_id,runId,output.status==='succeeded'&&output.artifact_id?'wrote':output.capture_count===0&&output.status!=='failed'?'no_match':'unverified');
   return result;
  });
  // Admission cannot be replayed after an unknown external effect. Reclaim's
  // existing source_dispatch fence preserves this marker and refuses retry.
  await withQueryableTransaction(db,async tx=>{
   await gate(tx);await audit(tx);
   const started=await tx.query("UPDATE jobs SET result_json=COALESCE(result_json,'{}'::jsonb)||'{\"source_dispatch\":\"started\"}'::jsonb WHERE id=$1 AND result_json->>'source_dispatch' IS DISTINCT FROM 'started' RETURNING id",[job.job_id]);
   if(!started.rows.length)throw new JobEffectLeaseLost('Daily report outcome unknown; do not repeat');
   // ADR 0040 run record: started here, with the configuration it runs (a change meanwhile does not count it).
   const {workRunStarted}=await import('../access/workRuns.js');
   await workRunStarted(tx,{spaceId:snapshot.spaceId,category:'daily_capture_report',itemId:snapshot.setting.id,trigger:snapshot.triggerOrigin==='automation'?'scheduled':'manual',
    runKey:`daily_report_job:${job.job_id}`,runId});
  });
  // Set only once this claim's own marker committed; an earlier claim's marker never sets it.
  startedHere=true;
  const result=await withJobEffectAuthority(db,job,()=>new DailyCaptureReportService(db,config).generateForDate({spaceId:snapshot.spaceId,userId:snapshot.userId,setting:snapshot.setting,localDate:snapshot.localDate,triggerOrigin:snapshot.triggerOrigin,createExperienceProposalsOverride:snapshot.input.create_experience_proposals,createMemoryProposalsOverride:snapshot.input.create_memory_proposals},{runId,snapshot,settle,authorizeAttempt:async(tx,refs)=>{if(attempt)throw new JobEffectLeaseLost('Daily report has already attempted its provider call; outcome may be unknown');attempt=refs;await gate(tx);await audit(tx);}}),async()=>{
   if(!attempt)throw new JobEffectLeaseLost('Daily report attempt missing');
   await withQueryableTransaction(db,async tx=>{
    await gate(tx);await audit(tx);
    // The single-send intent linearizes under the same Source/claim locks.
    // The shared effect authority still performs the immediate claim fence.
    const send=await tx.query(`UPDATE jobs SET result_json=result_json||'{"daily_report_send_admitted":true,"effect_started":true}'::jsonb WHERE id=$1 AND space_id=$2 AND status='running' AND claimed_by=$3 AND attempts=$4 AND result_json->>'daily_report_send_admitted' IS DISTINCT FROM 'true' RETURNING id`,[job.job_id,job.space_id,job.worker_id,job.attempts]);
    if(!send.rows.length)throw new JobEffectLeaseLost('Daily report send outcome unknown; do not repeat');
   });
  });
  if(result.status==='failed')throw new Error(result.summary_preview);
  if(result.status==='skipped')return settle(async()=>result);
  return {...result};
  } catch(error) {
   // Failure can only end this still-current Job and Run, never publish output.
   await withRunTerminalOwner(db,async()=>[{space_id:job.space_id,id:runId}],async tx=>{
    // Run, then Job claim, as in the gate: a canceller holding the Run never waits on this Job.
    const held=(await tx.query<{provider_task_snapshot_id:string|null}>('SELECT provider_task_snapshot_id FROM runs WHERE space_id=$1 AND id=$2 FOR UPDATE',[job.space_id,runId])).rows[0];
    await lockCurrentJobClaim(tx,job);
    if(attempt&&held?.provider_task_snapshot_id!==attempt.invocation_snapshot_id)throw new JobEffectLeaseLost('Daily report failure no longer owns its attempt');
    const current=await new PgJobQueueRepository(tx).getJob(job.job_id);
    if(current?.payload_json.run_id!==runId||current.payload_json.input_hash!==stored.payload_json.input_hash)throw new JobEffectLeaseLost();
    const decision=await enforce({...config,auditTransaction:tx},await loadActionRegistry(config),{action:'daily_capture.run',force_record:true,actor_type:'user',actor_id:snapshot.userId,space_id:snapshot.spaceId,resource_space_id:snapshot.spaceId,resource_type:'space',resource_id:snapshot.spaceId});
    if(!decision.policy_decision_record_id)throw new Error('Daily report failure audit unavailable');
    // A committed run.stop still owned by its canceller settles the Run `cancelled`;
    // this writer and failJob's Run ending leave it, while this claim still ends the Job.
    await failBoundedProviderTaskRun(tx,job.space_id,runId,{code:'daily_report_failed',message:error instanceof Error?error.message:String(error)});
    // Only this owned failure path, and only for the start this claim itself
    // committed, can prove it never reached the durable send admission. A start
    // left by an earlier claim (refused at this claim's gate) or of unknown
    // commit outcome stays fenced; with no start there is nothing to mark.
    if(startedHere)await tx.query(`UPDATE jobs SET result_json=COALESCE(result_json,'{}'::jsonb)||'{"daily_report_retry_safe":true}'::jsonb WHERE id=$1 AND result_json->>'daily_report_send_admitted' IS DISTINCT FROM 'true' AND result_json->>'effect_started' IS DISTINCT FROM 'true'`,[job.job_id]);
    if(await new PgJobQueueRepository(tx,settleRun).failJob(job.job_id,'Daily report failed; external work will not be repeated',job.worker_id)!=='failed')throw new JobEffectLeaseLost();
    await reportRunFinished(tx,snapshot,job.job_id,runId,'failed');
   });
   throw error;
  }
 });
}

/** The report's run record (ADR 0040 `access/workRuns.ts`), in the settling transaction; never undoes it. */
async function reportRunFinished(tx:Queryable,snapshot:DailyReportSnapshot,jobId:string,runId:string,outcome:'wrote'|'no_match'|'unverified'|'failed'):Promise<void>{
 const {workRunFinished}=await import('../access/workRuns.js');
 await workRunFinished(tx,{spaceId:snapshot.spaceId,category:'daily_capture_report',itemId:snapshot.setting.id,trigger:snapshot.triggerOrigin==='automation'?'scheduled':'manual',
  runKey:`daily_report_job:${jobId}`,runId,outcome,failureCode:outcome==='failed'?'daily_report_failed':null});
}
