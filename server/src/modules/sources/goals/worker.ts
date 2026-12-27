import {readingDayForRun} from './readingDay.js';
import {bindingIncludedSql,bindingPinnedOrderSql} from './sourcePreferences.js';
import {clearSourceStopped,notifySourceStopped,notifyStoppedBindings} from './sourceFailureNotice.js';
import {nextGoalCollection} from './cadence.js';
import {projectReadingDay} from '../../informationDigest/index.js';
import type {EditionDay} from '../../informationDigest/index.js';
import {createHash} from 'node:crypto';
import {JobDeferredError} from '../../jobs/handlerRegistry.js';
import {enqueueGoalCollection} from './collectionQueue.js';
import {dispatchChannelTopic} from './channelTopics.js';
import {channelTopicSql,isChannelTopic} from '../sourceConnectionScheduler.js';
import {recoverGoalWatermark} from './watermark.js';
import {MaterialItemProcessingService} from '../materialProcessing/items.js';
import {NativeSearchPending} from './nativeSearch.js';
import {reconcileNativeSearch} from './nativeSearchResults.js';
import {runFinalizationReconcilerRegistry} from '../../runs/finalizationReconcilerRegistry.js';
import {checkRepairCalibration} from './calibration.js';
import {GOAL_CURSOR_RESET_SQL} from './selection.js';
import {retainGoalSample,cleanGoalSamples} from './samples.js';
import {selectGoalResult} from './selection.js';
import {publicGoalValidation} from './privacy.js';
import {SourceGoalRepairService} from './repair.js';
import {queueSourceGoalAgent} from './agent.js';
import {materializeGoalBatch} from './materialization.js';
import {recoverGoalGap} from './recovery.js';
import {randomUUID} from 'node:crypto';
import {type SourceGoalBindingSpec} from '@rainver/protocol';
import {HttpError,withDbTransaction,type Pool} from '../../routeUtils/common.js';
import type {ServerConfig} from '../../../config.js';
import {throwIfAnyFailed} from '../../scheduler/registry.js';
import {PgSchedulerTaskStore} from '../../scheduler/taskStore.js';
import type {JobHandlerRegistry} from '../../jobs/handlerRegistry.js';
import {getDbPool} from '../../../db/pool.js';
import {SourceGoalExecutor} from './execution.js';
import {activeGoalIntent,requireGoal,requireGoalSource,goalSourceFingerprint,type GoalRow} from './access.js';
import {validateGoalSample} from './validation.js';
import type {GoalExecutionPort} from './service.js';
/** A running topic, or a channel topic its owner has not paused (one still in setup keeps collecting on its Channel's rule). */
const DUE_GOAL_SQL=`(g.status='running' OR (${channelTopicSql('g')} AND g.status NOT IN ('paused','deleted')))`;
export interface GoalBindingRow {id:string;space_id:string;goal_id:string;spec_json:SourceGoalBindingSpec;fixture_json?:{authority_sha256?:string};previous_spec_json:SourceGoalBindingSpec|null;revision:number;cursor_json:Record<string,unknown>;gaps_json:unknown[];failures:number;lease_token:string|null;lease_until?:string|null;last_success_at?:string|null;}
export async function enqueueDueSourceGoals(db:Pool,config:ServerConfig){
 // Recovery belongs to this existing scheduler lifecycle, including manual
 // previews and stopped goals which have no due collection task. Run finalizers
 // still settle their own completion immediately; this pass recovers crashes,
 // expired deadlines and interrupted materialization without a page read.
 const recoveryFailures:unknown[]=[];
 const pending=await db.query<{goal_id:string}>(`SELECT goal_id FROM source_goal_runs WHERE status IN ('queued','accepted','materializing') AND result_json ? 'native_run_id' GROUP BY goal_id ORDER BY min(started_at),goal_id LIMIT 25`);
 for(const {goal_id} of pending.rows)try{await reconcileNativeSearch(db,config,goal_id);}catch(error){recoveryFailures.push(error);}

 const tasks=await new PgSchedulerTaskStore(db).listDue('source_goal_tick',new Date().toISOString(),25);
 const goals=(await db.query<GoalRow>(`SELECT * FROM source_goals g WHERE id=ANY($1::varchar[]) AND ${DUE_GOAL_SQL}`,[tasks.map(t=>t.task_key)])).rows;
 const groups=new Map<string,string[]>();
 for(const g of goals){
  const key=g.project_id?`${g.space_id}:${g.project_id}`:g.id;
  const ids=groups.get(key);
  if(ids)ids.push(g.id);
  else groups.set(key,[g.id]);
 }
 const failures:unknown[]=[...recoveryFailures];
 for(const ids of groups.values())try{await withDbTransaction(db,async tx=>{
  // One logical scheduler cohort is frozen under the same sorted goal locks
  // used by canonical manual/version admission, never by arrival proximity.
  // Canonical closure order (`lockGoal`): the cohort's Project row before its goals.
  const project=goals.find(g=>g.id===ids[0])?.project_id??null,space=goals.find(g=>g.id===ids[0])!.space_id;
  if(project)await tx.query('SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR UPDATE',[project,space]);
  const locked=(await tx.query<GoalRow>(`SELECT * FROM source_goals g WHERE id=ANY($1::varchar[]) AND ${DUE_GOAL_SQL} AND project_id IS NOT DISTINCT FROM $2::varchar ORDER BY id FOR UPDATE`,[ids,project])).rows;
  const due=[];
  for(const g of locked){const task=await new PgSchedulerTaskStore(tx).get('source_goal_tick',g.id);if(task?.next_run_at&&Date.parse(String(task.next_run_at))<=Date.now())due.push({g,task});}
  const cohorts=new Map<string,typeof due>();
  for(const entry of due){
   const day=entry.g.project_id&&!isChannelTopic(entry.g)?await projectReadingDay(tx,entry.g.space_id,entry.g.project_id,String(entry.task.next_run_at)):null;
   const key=day?`${day.timezone}:${day.date}`:entry.g.id;
   const cohort=cohorts.get(key);
   if(cohort)cohort.push(entry);
   else cohorts.set(key,[entry]);
  }
  for(const cohort of cohorts.values()){
  const enabled=cohort.filter(({g})=>g.project_id&&(g.compatibility_json?.theme_analysis as {enabled?:boolean;version_id?:string}|undefined)?.enabled===true&&(g.compatibility_json?.theme_analysis as {version_id?:string}).version_id===g.active_version_id);
  const slot='scheduled:'+createHash('sha256').update(JSON.stringify(enabled.map(({g,task})=>[g.id,task.next_run_at,g.active_version_id]))).digest('hex');
  const admitted:Array<{goal_id:string;version_id:string|null;round_id:string}>=[];
  for(const {g,task} of cohort){
   if(isChannelTopic(g)){
    // One channel topic's unexpected failure is reported, never rolls back the rest of its cohort.
    await tx.query('SAVEPOINT channel_topic_slot');
    try{await dispatchChannelTopic(tx,config,g,task);await tx.query('RELEASE SAVEPOINT channel_topic_slot');}
    catch(error){await tx.query('ROLLBACK TO SAVEPOINT channel_topic_slot');await tx.query('RELEASE SAVEPOINT channel_topic_slot');failures.push(error);}
    continue;
   }
   const queued=await enqueueGoalCollection(tx,g,enabled.some(e=>e.g.id===g.id)?slot:`scheduled:${task.next_run_at}`,undefined,String(task.next_run_at));
   if(queued.status==='queued'&&queued.job_id){const row=(await tx.query<{id:string}>('SELECT id FROM project_reading_rounds WHERE space_id=$1 AND goal_id=$2 AND slot_key=$3',[g.space_id,g.id,slot])).rows[0];if(row)admitted.push({goal_id:g.id,version_id:g.active_version_id,round_id:row.id});}
   // The cadence counts from the slot admitted (its due time), not from when this sweep ran (`cadence.ts`).
   await new PgSchedulerTaskStore(tx).upsert({taskType:'source_goal_tick',taskKey:g.id,scopeType:'space',scopeId:g.space_id,spaceId:g.space_id,userId:g.owner_user_id,nextRunAt:nextGoalCollection(g,new Date(String(task.next_run_at)),new Date())?.toISOString()??null,lastRunAt:new Date(String(task.next_run_at)).toISOString(),metadataJson:task.metadata_json});
  }
  // An already-running collector is reused, not admitted into a second
  // cohort. All new members carry exactly the same durable target versions.
  if(admitted.length)await tx.query("UPDATE project_reading_rounds SET execution_json=jsonb_set(execution_json,'{project_targets}',$2::jsonb) WHERE id=ANY($1::varchar[])",[admitted.map(a=>a.round_id),JSON.stringify(admitted.map(({goal_id,version_id})=>({goal_id,version_id})))]);
  }
 });}catch(error){failures.push(error);}
 // Use the existing scheduler aggregate reporting after every independent
 // cohort had its chance; unexpected failures remain failures, not success.
 throwIfAnyFailed(failures,'Source goal collection admission');
}
export async function runSourceGoalTick(db:Pool,config:ServerConfig,goalId:string,spaceId:string,executor:GoalExecutionPort=new SourceGoalExecutor(db,config),expectedVersionId?:string,roundId?:string,readingDay?:EditionDay){
 const gr=await db.query<GoalRow>('SELECT * FROM source_goals WHERE id=$1 AND space_id=$2',[goalId,spaceId]);let g=gr.rows[0];if(!g || g.status!=='running')return {status:'stopped'};
 // The work decision as the work itself (ADR 0040): its status, its Project and its owner's live standing, read now.
 const {workCapabilityRefusal,workRefusalCode}=await import('../../access/workSubjects.js');const {WorkAuthorityRefusal}=await import('../../access/workAuthority.js');
 const refusedAtStart=await workCapabilityRefusal(db,'source_goal',spaceId,goalId,'execute');if(refusedAtStart)return {status:'refused',error:workRefusalCode(refusedAtStart)};
 if(expectedVersionId!==undefined&&g.active_version_id!==expectedVersionId)return {status:'superseded'};
 readingDay??=await readingDayForRun(db,g,roundId);
 await reconcileNativeSearch(db,config,goalId);
 g=await activeGoalIntent(db,g);
 const identity={spaceId:g.space_id,userId:g.owner_user_id};await requireGoal(db,identity,g.id,true);await cleanGoalSamples(db,config,g.id);
 await new SourceGoalRepairService(db,config,executor).retryPending(identity,g.id);
 // Reconcile terminal existing Agent Runs after worker/daemon restart. An Agent
 // finishing without publishing a validated candidate never means success.
 const unpublished=await db.query<{source_connection_id:string;status:string}>(`UPDATE source_goal_bindings b SET status=CASE WHEN repair_attempts<$2 THEN 'repair_required' ELSE 'paused' END,retry_at=now()+interval '60 seconds' WHERE b.goal_id=$1 AND b.status='repairing' AND EXISTS (SELECT 1 FROM runs r WHERE r.space_id=b.space_id AND r.contract_snapshot_json->'workflow_input_json'->'source_goal'->>'binding_id'=b.id AND r.contract_snapshot_json->'workflow_input_json'->'source_goal'->>'purpose'='repair') AND NOT EXISTS (SELECT 1 FROM source_goal_repairs c WHERE c.binding_id=b.id AND c.base_revision=b.revision AND (c.status='pending' OR c.status='candidate' AND c.validation_json ? 'validation_lease_until')) AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.space_id=b.space_id AND r.status IN ('queued','running','waiting_for_review','waiting_for_dependency','cancelling') AND r.contract_snapshot_json->'workflow_input_json'->'source_goal'->>'binding_id'=b.id AND r.contract_snapshot_json->'workflow_input_json'->'source_goal'->>'purpose'='repair') RETURNING b.source_connection_id,b.status`,[goalId,g.budget_json.repair_attempts]);
 // A repair Run that ended without a candidate and no attempt left stops the Source for the follow: say so.
 await notifyStoppedBindings(db,g,unpublished.rows.filter(r=>r.status==='paused'),'source_repair_exhausted');
  // The follow's own Source choices (sourcePreferences.ts): an excluded Source is never collected for it, a pinned one goes first.
 const rows=await db.query<GoalBindingRow>(`SELECT * FROM source_goal_bindings WHERE goal_id=$1 AND status IN ('active','cooldown') AND (retry_at IS NULL OR retry_at<=now()) AND ${bindingIncludedSql('source_goal_bindings')} ORDER BY ${bindingPinnedOrderSql('source_goal_bindings')},last_success_at NULLS FIRST,id`,[goalId]);
 const {themeCollectionTargets,retryThemeCollectionTarget,wakeThemeRounds}=await import('../../informationDigest/index.js');
 const targets=roundId?await themeCollectionTargets(db,roundId,spaceId,goalId):undefined;
 if(roundId&&!targets)return {status:'superseded'};
 let waitingRecovery=false;
 const results=[];
 // What started this collection (ADR 0040 run records): a person's check now opens a `manual:` round; any other is its schedule.
 const slot=roundId?(await db.query<{slot_key:string}>('SELECT slot_key FROM project_reading_rounds WHERE id=$1 AND space_id=$2',[roundId,spaceId])).rows[0]?.slot_key:null;
 const trigger=slot?.startsWith('manual:')?'manual' as const:'scheduled' as const;
 const {recordWorkRunStarted,recordWorkRunFinished}=await import('../../access/workRuns.js');
 const goalVersion=String(g.active_version_id??g.current_version_id??g.id);
 const finishRun=(runId:string,outcome:'wrote'|'no_match'|'failed'|'unverified',code:string|null)=>recordWorkRunFinished(db,{spaceId,category:'source_goal',itemId:goalId,configVersion:goalVersion,trigger,runKey:`source_goal_run:${runId}`,outcome,failureCode:code});
 for(const b of rows.rows){
  const target=targets?.find(t=>t.binding_id===b.id&&t.revision===b.revision);if(targets&&!target)continue;
  const old=target?(await db.query<{status:string}>("SELECT status FROM source_goal_runs WHERE id=$1",[target.audit_id])).rows[0]:null;
  if(old&&old.status!=='running')continue;
  if(old&&b.lease_until&&Date.parse(String(b.lease_until))>Date.now()){waitingRecovery=true;continue;}
  const token=randomUUID();let runId=target?.audit_id??randomUUID();
  // The claim re-reads the choice: a Source excluded after this tick selected it is not collected.
  const claim=await db.query(`UPDATE source_goal_bindings SET lease_token=$2,lease_until=now()+interval '5 minutes' WHERE id=$1 AND revision=$3 AND (lease_until IS NULL OR lease_until<now()) AND ${bindingIncludedSql('source_goal_bindings')} AND EXISTS(SELECT 1 FROM source_goals WHERE id=$4 AND status='running' AND active_version_id=$5) RETURNING id`,[b.id,token,b.revision,g.id,g.active_version_id]);if(!claim.rows[0])continue;
  if(old&&roundId&&target){const next=await withDbTransaction(db,tx=>retryThemeCollectionTarget(tx,roundId,b.id,target.audit_id));if(!next){await db.query("UPDATE source_goal_runs SET status='interrupted',ended_at=now(),result_json=COALESCE(result_json,'{}'::jsonb)||'{\"error\":\"source_collection_recovery_exhausted\"}'::jsonb WHERE id=$1 AND status='running'",[target.audit_id]);await db.query('UPDATE source_goal_bindings SET lease_token=NULL,lease_until=NULL WHERE id=$1 AND lease_token=$2',[b.id,token]);continue;}runId=next;}
  await db.query(`UPDATE source_goal_runs SET status='interrupted',ended_at=now() WHERE binding_id=$1 AND status='running'`,[b.id]);
  await db.query(`INSERT INTO source_goal_runs(id,space_id,goal_id,binding_id,version_id,status,reading_date,reading_timezone) VALUES($1,$2,$3,$4,$5,'running',$6::date,$7)`,[runId,spaceId,goalId,b.id,g.active_version_id,readingDay?.date??null,readingDay?.timezone??null]);
  await recordWorkRunStarted(db,{spaceId,category:'source_goal',itemId:goalId,configVersion:goalVersion,trigger,runKey:`source_goal_run:${runId}`,runId:null});
  let committed=false;
  let phase:'authorization'|'execution'|'materialization'='authorization';
  try{
   // Each binding is independent; bounded work ends before its DB lease can expire.
   const live=await requireGoalSource(db,config,identity,g,b.spec_json);
   if(b.fixture_json?.authority_sha256 && b.fixture_json.authority_sha256!==goalSourceFingerprint(live))throw new Error('source_authority_revoked');
   await recoverGoalWatermark(db,g.id,b,token);
   // Another member's offered Source: one of its grant's daily runs, taken only now that this collection reads it.
   if(live.owner_user_id!==g.owner_user_id){const {reserveGrantedGoalCollection}=await import('./grantedSources.js');await reserveGrantedGoalCollection(db,g,live.id);}
   phase='execution';const rawRun=await executor.execute(identity,{...g,execution_scope:runId,execution_authority:b.fixture_json?.authority_sha256},b.spec_json,{...b.cursor_json,__goal_history:false},AbortSignal.timeout(120000));
   let run;try{run=await selectGoalResult(db,g,b.spec_json,{...b.cursor_json,__goal_history:false},rawRun);}catch(e){await rawRun.cleanup();throw e;}
   try{
    const valid=validateGoalSample(run.output,{allowUndated:run.source_kind==='search',budget:g.budget_json,...g.intent_json,allowEmpty:true});if(!valid.ok)throw new Error('source_parser_validation_failed');
    // Before its write the decision is taken again inside the shared commit (`materializeGoalBatch`, under its locks), so a
    // handover, pause, archive or revocation during the collection writes nothing; its refusal is handled below.
    phase='materialization';const materialized=await materializeGoalBatch(db,config,g,b,token,runId,{...run,output:valid.output});committed=true;
    await db.query(`UPDATE source_goal_runs SET status=$3,result_json=$2,ended_at=now() WHERE id=$1`,[runId,{validation:publicGoalValidation(valid),selection:run.selection,...materialized,cursor:materialized.cursor},valid.count?'succeeded':'insufficient']);
    // New items it kept are what it wrote; a collection that found nothing valid to keep is a real "no match".
    await finishRun(runId,Number((materialized as {goal_items_new?:unknown}).goal_items_new??valid.count)>0?'wrote':'no_match',null);
    try{await recoverGoalGap(db,config,g,{...b,cursor_json:materialized.cursor},token,runId,executor);}catch{results.push({binding_id:b.id,status:valid.count?'succeeded':'insufficient',history_error:'source_backfill_failed'});continue;}
    results.push({binding_id:b.id,status:'succeeded'});
    await clearSourceStopped(db,spaceId,goalId,b.spec_json.source_connection_id);
   }finally{await run.cleanup();}
  }catch(error){
   if(error instanceof NativeSearchPending){results.push({binding_id:b.id,status:'queued',run_id:error.runId});continue;}
   // A refused decision is a wait on the work's basis, not a fault of the Source: the binding keeps its state.
   if(error instanceof WorkAuthorityRefusal){const code=workRefusalCode(error);const stop=(await import('../../access/workSubjects.js')).workRefusalIsStop(error);await db.query(`UPDATE source_goal_runs SET status='failed',result_json=$2,ended_at=now() WHERE id=$1`,[runId,{error:code}]);await finishRun(runId,stop?'unverified':'failed',stop?null:code);results.push({binding_id:b.id,status:'failed',error:code});continue;}
   // An offer's daily cap only defers the collection (below), for an Agent search too; its other refusals pause it.
   if(b.spec_json.implementation.kind==='agent_search'&&!(error instanceof Error&&error.message==='source_grant_daily_limit')){const code=nativeRefusalCode(error);await db.query(`UPDATE source_goal_runs SET status='failed',result_json=$2,ended_at=now() WHERE id=$1`,[runId,{error:code}]);await finishRun(runId,'failed',code);await db.query(`UPDATE source_goal_bindings SET status='paused',retry_at=NULL,fixture_json=fixture_json||$2::jsonb WHERE id=$1 AND lease_token=$3`,[b.id,{collection_error:code},token]);results.push({binding_id:b.id,status:'failed',error:code});await notifySourceStopped(db,g,b.spec_json.source_connection_id,code);continue;}
   if(committed){results.push({binding_id:b.id,status:'succeeded',history_error:'source_backfill_failed'});continue;}
   const code=error instanceof HttpError?[403,404,409].includes(error.statusCode)?'source_authority_revoked':error.statusCode===429?'source_quota_exhausted':'source_contract_refused':error instanceof Error && /^source_[a-z_]+$/.test(error.message)?error.message:phase==='execution'?'source_execution_failed':phase==='authorization'?'source_authority_revoked':'source_materialization_failed';
   const retryAt=(error as {retryAt?:string}).retryAt;
   const temporary=['source_quota_exhausted','source_grant_daily_limit','source_network_failed','source_timeout','source_host_unavailable','source_isolation_unavailable'].includes(code);
   const repairable=code==='source_parser_validation_failed' || code==='source_parser_failed' || code==='source_execution_failed';
   const rolledBack=repairable && !!b.previous_spec_json;
   const diagnostic=(error as {sourceDiagnostic?:unknown}).sourceDiagnostic;if(repairable && diagnostic)await db.query(`UPDATE source_goal_bindings SET fixture_json=jsonb_set(COALESCE(fixture_json,'{}'::jsonb),'{failure}',$3::jsonb) WHERE id=$1 AND lease_token=$2 AND EXISTS(SELECT 1 FROM source_goals WHERE id=source_goal_bindings.goal_id AND status='running')`,[b.id,token,JSON.stringify(await retainGoalSample(db,config,b.spec_json.source_connection_id,diagnostic as Record<string,unknown>))]);
   if(rolledBack)await db.query(`UPDATE source_goal_bindings SET spec_json=previous_spec_json,previous_spec_json=NULL,${GOAL_CURSOR_RESET_SQL},fixture_json=COALESCE(fixture_json->'previous',fixture_json),revision=revision+1 WHERE id=$1 AND lease_token=$2 AND revision=$3`,[b.id,token,b.revision]);
   const nextStatus=b.gaps_json.filter(x=>!['covered','unrecoverable'].includes((x as {status?:string}).status??'')).length>=63?'paused':temporary||rolledBack?'cooldown':repairable?'repair_required':'paused';
   await db.query(`UPDATE source_goal_bindings SET failures=failures+1,status=$3,retry_at=$4,gaps_json=CASE WHEN (SELECT count(*) FROM jsonb_array_elements(gaps_json) x WHERE COALESCE(x->>'status','') NOT IN ('covered','unrecoverable'))<64 THEN gaps_json || $5::jsonb ELSE gaps_json END,updated_at=now() WHERE id=$1 AND lease_token=$2`,[b.id,token,nextStatus,retryAt??new Date(Date.now()+60000).toISOString(),JSON.stringify([{from:rolledBack?{watermark:b.cursor_json.watermark??null}:b.cursor_json,at:new Date().toISOString(),reason:code,recoverable:b.spec_json.supports_history}])]);
   await db.query(`UPDATE source_goal_runs SET status='failed',result_json=$2,ended_at=now() WHERE id=$1`,[runId,{error:code,retry_at:retryAt??null,rolled_back:rolledBack}]);await finishRun(runId,'failed',code);results.push({binding_id:b.id,status:'failed',error:code});
   // Only a real stop notifies: a back-off retries and a repair_required binding's automatic repair is queued below.
   if(nextStatus==='paused')await notifySourceStopped(db,g,b.spec_json.source_connection_id,code);
  }finally{await db.query('UPDATE source_goal_bindings SET lease_token=NULL,lease_until=NULL WHERE id=$1 AND lease_token=$2',[b.id,token]);}
 }
 await checkRepairCalibration(db,config,identity,g,undefined,true);
 const repairs=await db.query<{id:string}>(`SELECT id FROM source_goal_bindings WHERE goal_id=$1 AND status='repair_required' AND repair_attempts<$2 AND lease_token IS NULL AND (retry_at IS NULL OR retry_at<=now()) AND ${bindingIncludedSql('source_goal_bindings')}`,[goalId,g.budget_json.repair_attempts]);
 // A repair that cannot be queued, or no repair attempt left, is where the Source really stops for the follow: notify then.
 const stopped=async(sql:string,params:unknown[])=>{for(const r of (await db.query<{source_connection_id:string;error:string|null}>(sql,params)).rows)await notifySourceStopped(db,g,r.source_connection_id,r.error??'source_repair_unavailable');};
 for(const repair of repairs.rows)await queueSourceGoalAgent(db,config,identity,g.id,'repair',repair.id).catch(async()=>{await stopped(`UPDATE source_goal_bindings SET status='paused' WHERE id=$1 AND status='repair_required' RETURNING source_connection_id,COALESCE((SELECT r.result_json->>'error' FROM source_goal_runs r WHERE r.binding_id=source_goal_bindings.id AND r.status='failed' ORDER BY r.started_at DESC LIMIT 1),'source_repair_unavailable') AS error`,[repair.id]);});
 await stopped(`UPDATE source_goal_bindings SET status='paused' WHERE goal_id=$1 AND status='repair_required' AND repair_attempts>=$2 RETURNING source_connection_id,COALESCE((SELECT r.result_json->>'error' FROM source_goal_runs r WHERE r.binding_id=source_goal_bindings.id AND r.status='failed' ORDER BY r.started_at DESC LIMIT 1),'source_repair_exhausted') AS error`,[goalId,g.budget_json.repair_attempts]);
 await wakeThemeRounds(db,spaceId,goalId);
 if(waitingRecovery)throw new JobDeferredError('Existing collection lease has not expired',60000);
 return {results};
}
export function registerSourceGoalJob(registry:JobHandlerRegistry,config:ServerConfig){
 registry.registerWorkerSetup(() => runFinalizationReconcilerRegistry.register('source_material_processing',{
  async reconcile(_db,run){
   const db=getDbPool(config.databaseUrl!);
   const ctx=(run.contract_snapshot_json as {workflow_input_json?:{source_goal?:{purpose?:string;goal_id?:string}}})?.workflow_input_json?.source_goal;
   if(ctx?.purpose==='collect'&&ctx.goal_id)await reconcileNativeSearch(db,config,ctx.goal_id,run.id);
   await new MaterialItemProcessingService(db,config).reconcileTerminal(run.id);
   if(ctx?.goal_id){
    const {wakeThemeRounds}=await import('../../informationDigest/index.js');
    await wakeThemeRounds(db,run.space_id,ctx.goal_id);
   }
  }
 },'sources'));
 registry.register('source_goal_tick',async job=>runSourceGoalTick(getDbPool(config.databaseUrl!),config,String(job.payload.goal_id),job.space_id,undefined,typeof job.payload.version_id==='string'?job.payload.version_id:undefined,typeof job.payload.round_id==='string'?job.payload.round_id:undefined,job.payload.edition as EditionDay|undefined));
}

/** Keep a determinate authorization/configuration refusal's stable code (so the
 * follow projection can ask for the right decision); budget refusals keep
 * their own code; anything else stays a generic execution refusal and is never
 * reclassified as a permission problem. */
function nativeRefusalCode(error:unknown){
 const body=error instanceof HttpError?(error.responseBody as {error?:unknown}|undefined)?.error:undefined;
 if(typeof body==='string'&&/^source_[a-z_]+$/.test(body))return body;
 if(error instanceof Error&&/^source_[a-z_]+$/.test(error.message))return error.message;
 return error instanceof Error&&/budget/i.test(error.name+' '+error.message)?'source_native_budget_exhausted':'source_native_execution_refused';
}
