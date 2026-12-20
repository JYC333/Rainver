import {goalPresentation} from './presentation.js';
import {assertPlanKeepsSourceChoices,excludedGoalSources} from './sourcePreferences.js';
import {clearSourceStopped} from './sourceFailureNotice.js';
import {goalTransaction,lockGoal} from './transaction.js';
import {goalCollectionReadableSql,goalItemReadableSql,goalVisibleSql} from './itemVisibility.js';
import {activateGoalVersion,markSupersededCollectionsIn,stopCancellingGoalRuns} from './activation.js';
import {activateAgentSourceAddition} from './agentSourceAddition.js';
import {goalFollowState} from './followState.js';
import {goalFollowFacts} from './followFacts.js';
import {ownerExclusion} from './topicJudgment.js';
import {bindNativeSource,NativeSearchPending} from './nativeSearch.js';
import {reconcileNativeSearch} from './nativeSearchResults.js';
import {preflightGoalSource} from './preflight.js';
import {actionPreviewsForViewer,loadProjectChatActionPreviews} from '../../agents/projectChatActionPreviews.js';
import {goalExecutionProgress,goalWithProgress} from './progress.js';
import {canWriteProject,writableProjectIds} from '../../projects/access.js';
import {sourceGoalError} from './dispatchError.js';
import {assertSafeGoalMessage} from './messageSafety.js';
import {setLegacyGoalPaused,legacyGoalView} from './compatibility.js';
import {retainGoalSample,cleanGoalSamples,retainedGoalCollection} from './samples.js';
import {selectGoalResult} from './selection.js';
import {publicGoalContribution,publicGoalValidation,publicGoalRunResult} from './privacy.js';
import {randomUUID} from 'node:crypto';
import {SourceGoalFeedbackRequestSchema,SourceGoalBindingSpecSchema,SourceGoalBudgetSchema,SourceGoalCreateSchema,SourceGoalFollowRequestSchema,SourceGoalVersionWriteSchema,SourceGoalPlanSchema,SourceGoalSaveSampleSchema,type SourceGoalBindingSpec,type SourceGoalFollow} from '@rainver/protocol';
import type {ServerConfig} from '../../../config.js';
import {HttpError,withQueryableTransaction,type Pool,type Queryable,type SpaceUserIdentity} from '../../routeUtils/common.js';
import {PgRunRepository} from '../../runs/repository.js';
import {resolveContentCreationContext} from '../../access/creationContext.js';
import {PgSchedulerTaskStore} from '../../scheduler/taskStore.js';
import {activeGoalIntent,readableGoalSources,requireGoal,requireLegacyGoalSource,requireGoalSource,requireAuthorRun,goalSourceFingerprint,type GoalSourceRow,type GoalRow} from './access.js';
import {validateGoalSample} from './validation.js';
import {approvedIntervalSeconds,elapsedIntervalSeconds,goalScheduleRule,nextGoalCollection,resumedGoalCollection,shortestGapSeconds} from './cadence.js';
import {InvalidScheduleError,normalizeScheduleSpec} from '../../scheduler/scheduleSpec.js';
export interface GoalExecutionResult {/** Already-persisted SourceItems in this bounded result (membership only, never rewritten). */memberItemIds?:string[];/** Collecting Agent's per-material topic signals (judgment, change evidence). */topicSignals?:import('./topicJudgment.js').TopicSignals|null;selection?:{observed_count:number;filtered_count:number;selected_count:number;remaining_count:number};output:unknown;fixture:unknown;source_kind:string;cursor:Record<string,unknown>;cleanup:()=>Promise<void>;filesRoot:string;envelope:unknown;}
export interface GoalExecutionPort {execute(identity:SpaceUserIdentity,g:GoalRow,spec:SourceGoalBindingSpec,cursor:Record<string,unknown>,signal:AbortSignal,fixture?:unknown,inspectOnly?:boolean):Promise<GoalExecutionResult>;}
export class SourceGoalService {
 constructor(readonly db:Pool,readonly config:ServerConfig,readonly executor:GoalExecutionPort){}
 async create(identity:SpaceUserIdentity,raw:unknown){
  const input=SourceGoalCreateSchema.parse(raw);assertSafeGoalMessage(input.intent);
  const scope=await resolveContentCreationContext(this.db,{userId:identity.userId,requestSpaceId:identity.spaceId,projectId:input.project_id});
  const profile=await this.db.query(`SELECT 1 FROM agents a JOIN agent_runtime_profiles p ON p.agent_id=a.id AND p.space_id=a.space_id WHERE a.id=$1 AND a.space_id=$2 AND a.owner_user_id=$3 AND a.status='active' AND p.id=$4 AND p.enabled=true`,[input.agent_id,scope.spaceId,identity.userId,input.runtime_profile_id]);
  if(!profile.rows[0])throw new HttpError(403,'Owned enabled Agent/Profile required');
  const r=await this.db.query(`INSERT INTO source_goals(id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,creation_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(space_id,owner_user_id,creation_key) DO NOTHING RETURNING *`,[randomUUID(),scope.spaceId,identity.userId,scope.projectId,input.agent_id,input.runtime_profile_id,{intent:input.intent,includes:input.includes,excludes:input.excludes},input.budget,input.creation_key??null]);if(r.rows[0])return r.rows[0];const existing=(await this.db.query('SELECT * FROM source_goals WHERE space_id=$1 AND owner_user_id=$2 AND creation_key=$3',[scope.spaceId,identity.userId,input.creation_key])).rows[0];if(!existing || existing.intent_json.intent!==input.intent || existing.project_id!==scope.projectId || existing.agent_id!==input.agent_id || existing.runtime_profile_id!==input.runtime_profile_id)throw new HttpError(409,'Goal creation key changed');return existing;
 }
 /** `options` serve in-process readers (the Information Center): a larger bound and each goal's Sources the viewer
  * may no longer read (ownership, Project or consent drift), so their material can be withheld the same way. */
 async list(identity: SpaceUserIdentity, projectId?: string | null, options?: { pageSize?: number; withUnavailable?: boolean }) {
  return withQueryableTransaction(this.db, async db => {
   await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
   const result = [];
   const pageSize = Math.min(Math.max(options?.pageSize ?? 50, 1), 500);
   // A legacy goal with a revoked Source must not consume one of the 50 slots.
   let cursor: { at: string; id: string } | null = null;
   while (result.length < pageSize) {
    type Candidate = GoalRow & { sort_at: string; versions: {id: string; plan_json: unknown}[]; specs: SourceGoalBindingSpec[] };
    const page: Candidate[] = (await db.query<Candidate>(`
     WITH candidates AS MATERIALIZED (
      SELECT g.* FROM source_goals g
      JOIN users owner ON owner.id=g.owner_user_id AND owner.status='active'
      JOIN space_memberships member ON member.space_id=g.space_id AND member.user_id=$2 AND member.status='active'
      WHERE g.space_id=$1 AND ${goalVisibleSql('g','$2')}
        AND (NOT $3::boolean OR g.project_id IS NOT DISTINCT FROM $4::varchar)
        AND ($5::timestamptz IS NULL OR (g.created_at,g.id)<($5::timestamptz,$6::varchar))
      ORDER BY g.created_at DESC,g.id DESC LIMIT $7
     )
     SELECT g.*,g.created_at::text AS sort_at,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id',v.id,'plan_json',v.plan_json))
                FROM source_goal_versions v WHERE v.goal_id=g.id AND v.space_id=g.space_id),'[]') AS versions,
      COALESCE((SELECT jsonb_agg(b.spec_json) FROM source_goal_bindings b
                WHERE b.goal_id=g.id AND b.space_id=g.space_id),'[]') AS specs
     FROM candidates g ORDER BY g.created_at DESC,g.id DESC`,
     [identity.spaceId,identity.userId,projectId !== undefined,projectId ?? null,cursor?.at ?? null,cursor?.id ?? null,pageSize])).rows;
    const candidates=page.map(({sort_at,versions,specs,...goal})=>({
     goal,sort_at,versions,sources:[...specs,...versions.flatMap(version=>SourceGoalPlanSchema.parse(version.plan_json).sources)],
    }));
    const channels=await readableGoalSources(db,identity,candidates.flatMap(({goal,sources})=>[
     ...sources.map(spec=>spec.source_channel_id),...(goal.legacy_channel_id?[goal.legacy_channel_id]:[]),
    ]));
    const offered=new Set((await db.query<{key:string}>(`SELECT subject_id||':'||resource_id AS key FROM project_resource_grant_uses WHERE subject_kind='source_goal' AND status='active' AND subject_id=ANY($1::varchar[])`,
     [candidates.map(({goal})=>goal.id)])).rows.map(row=>row.key));
    const visible = [];
    for (const { sort_at, versions, sources, goal } of candidates) {
     cursor = { at: sort_at, id: goal.id };
     // Another member's Source counts while the topic's use of it under their offer is active (ADR 0039 §2).
     const belongs=(row: GoalSourceRow|undefined)=>row&&row.project_id===goal.project_id&&(row.owner_user_id===goal.owner_user_id||offered.has(`${goal.id}:${row.id}`));
     if(goal.legacy_channel_id&&!belongs(channels.get(goal.legacy_channel_id))) continue;
     const unavailable=new Set<string>();
     for(const spec of sources) {
      const source=channels.get(spec.source_channel_id);
      if(!belongs(source)||source?.id!==spec.source_connection_id) unavailable.add(spec.source_connection_id);
     }
     visible.push({goal,versions,unavailable});
     if (visible.length + result.length === pageSize) break;
    }
    const progress = await goalExecutionProgress(db,identity.spaceId,visible.map(({goal}) => goal.id));
    const facts = await goalFollowFacts(db,identity.spaceId,visible.map(({goal,unavailable}) => ({id:goal.id,unavailable:[...unavailable]})),identity.userId);
    const writable = await writableProjectIds(db,identity.spaceId,identity.userId,visible.flatMap(({goal}) =>
     goal.project_id && goal.owner_user_id === identity.userId && goal.status === 'running' ? [goal.project_id] : []));
    for (const {goal,versions,unavailable} of visible) {
     const execution=progress.get(goal.id)??null;
     const follow=await goalFollowState(db,goal,execution,unavailable,identity.userId,{
      facts:facts.get(goal.id), sources:channels, canWrite:!goal.project_id||writable.has(goal.project_id),
     });
     result.push({...goalWithProgress(goal,execution),follow_state:follow,display:goalPresentation(goal,versions),
      ...(options?.withUnavailable?{unavailable_source_ids:[...unavailable].filter((id):id is string=>typeof id==='string')}:{})});
    }
    if (page.length < pageSize) break;
   }
   return {goals:result};
  });
 }
 async resume(identity:SpaceUserIdentity,id:string,versionId:string){
  const result=await this.resumeIn(this.db,identity,id,versionId);
  if('activated' in result&&result.activated)await reconcileNativeSearch(this.db,this.config,id);
  return result;
 }
 /** Resume inside the caller's transaction; native-search reconciliation follows the commit. */
 async resumeIn(outer:Queryable,identity:SpaceUserIdentity,id:string,versionId:string):Promise<{status:string;prepare?:boolean;activated?:boolean}>{
  return goalTransaction(outer,async db=>{
   await lockGoal(db,id);const g=await requireGoal(db,identity,id,true);
   // A topic retired by the one-time upgrade keeps its items readable but never collects again: follow it anew.
   if(g.compatibility_json?.retired_by_upgrade)throw sourceGoalError(409,'source_goal_stopped');
   if(g.compatibility_json?.execution_mode==='manual')throw sourceGoalError(409,'source_manual_requires_preview');
   if(await setLegacyGoalPaused(db,identity,id,false,this.config)){await db.query(`UPDATE source_goals SET status='running' WHERE id=$1`,[id]);return {status:'running'};}
   // A confirmed follow paused while still preparing (nothing active yet)
   // resumes the same confirmation: the current plan activates, otherwise the
   // existing bound planning Run is ensured (deduplicated, within the original
   // attempt budget and Profile/spend gates; refusals are recorded).
   const pending=g as GoalRow&{follow_json?:SourceGoalFollow|null};
   if(!g.active_version_id&&pending.follow_json&&g.status==='paused'){
    await db.query(`UPDATE source_goals SET status='draft',updated_at=now() WHERE id=$1`,[id]);
    if(g.current_version_id){const fresh=(await db.query<GoalRow>('SELECT * FROM source_goals WHERE id=$1',[id])).rows[0];const activated=await this.tryActivateInSavepoint(db,identity,fresh,g.current_version_id,pending.follow_json);return {status:activated?'running':'draft',prepare:false,activated:!!activated};}
    await this.ensurePreparation(db,identity,id);
    return {status:(await db.query<{status:string}>('SELECT status FROM source_goals WHERE id=$1',[id])).rows[0].status,prepare:true};
   }
   if(g.active_version_id!==versionId)throw new HttpError(409,'Exact active plan required');
   if(g.status==='running')return {status:'running'};
   if(g.status!=='paused')throw new HttpError(409,'Goal is not paused');
   const activeGoal=await activeGoalIntent(db,g);const activePlan=SourceGoalPlanSchema.parse((await db.query('SELECT plan_json FROM source_goal_versions WHERE id=$1',[versionId])).rows[0].plan_json);
   const bindings=await db.query<{spec_json:SourceGoalBindingSpec;fixture_json:{authority_sha256:string}}>('SELECT spec_json,fixture_json FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=ANY($2::varchar[])',[id,activePlan.sources.map(s=>s.source_connection_id)]);
   // An excluded Source is not collected for this follow, so it neither needs nor blocks re-authorization:
   // excluding a deleted or revoked Source (sourcePreferences.ts) is the safe way to resume without it.
   const excluded=await excludedGoalSources(db,id);
   for(const b of bindings.rows){if(excluded.has(b.spec_json.source_connection_id))continue;let c;try{c=await preflightGoalSource(db,this.config,identity,activeGoal,b.spec_json);}catch(error){if(isAccessRefusal(error))throw sourceGoalError(409,'source_goal_source_unavailable');throw error;}if(goalSourceFingerprint(c)!==b.fixture_json.authority_sha256)throw new HttpError(409,'Source scope changed; new preview required');}
   await db.query(`UPDATE source_goal_bindings SET status='active',retry_at=NULL,fixture_json=fixture_json-'collection_error' WHERE goal_id=$1 AND source_connection_id=ANY($2::varchar[]) AND fixture_json->>'collection_error' IN ('source_native_cancelled','source_native_deadline_exceeded')`,[id,activePlan.sources.map(s=>s.source_connection_id)]);
   await db.query(`UPDATE source_goals SET status='running',updated_at=now() WHERE id=$1`,[id]);
   // A resume collects within what was approved: the limit after the last collection, and a rule's own start and end.
   const store=new PgSchedulerTaskStore(db);const prior=await store.get('source_goal_tick',id);
   const last=prior?.last_run_at?new Date(prior.last_run_at as string|Date):null;
   await store.upsert({taskType:'source_goal_tick',taskKey:id,scopeType:'space',scopeId:g.space_id,spaceId:g.space_id,userId:g.owner_user_id,status:'active',nextRunAt:resumedGoalCollection(g as GoalRow&{follow_json?:SourceGoalFollow|null},last)?.toISOString()??null,...(last?{lastRunAt:last.toISOString()}:{}),metadataJson:{version_id:versionId}});
   // The owner resumed with what they know now: earlier stop notices are retired, and a failure that comes back notifies again.
   await clearSourceStopped(db,g.space_id,id);
   return {status:'running'};
  });
 }
 async read(identity:SpaceUserIdentity,id:string){
  const goal=await requireGoal(this.db,identity,id);await requireLegacyGoalSource(this.db,this.config,identity,goal);
  const bindings=await this.db.query('SELECT * FROM source_goal_bindings WHERE space_id=$1 AND goal_id=$2',[identity.spaceId,id]);
  // Project retention at release without changing stored calibration. The
  // existing maintenance/start/repair paths own durable scrubbing.
  for(const b of bindings.rows)if(b.fixture_json)b.fixture_json=await retainGoalSample(this.db,this.config,b.source_connection_id,b.fixture_json,goal.status==='deleted');
  const versions=await this.db.query('SELECT * FROM source_goal_versions WHERE space_id=$1 AND goal_id=$2 ORDER BY revision DESC',[identity.spaceId,id]);
  // The goal stays manageable; content of a Source the viewer can no longer
  // read (deleted, archived, consent narrowed) is redacted below.
  const unavailable=await this.unavailableSources(identity,goal,[...bindings.rows.map(b=>b.spec_json as SourceGoalBindingSpec),...versions.rows.flatMap(v=>SourceGoalPlanSchema.parse(v.plan_json).sources)]);
  const hidden=(connection:unknown)=>typeof connection==='string'&&unavailable.has(connection);
  const previews=await this.db.query('SELECT id,version_id,status,result_json,expires_at,created_at FROM source_goal_previews WHERE space_id=$1 AND goal_id=$2 ORDER BY created_at DESC LIMIT 10',[identity.spaceId,id]);
  for(const p of previews.rows)p.result_json={...p.result_json,contributions:await Promise.all((p.result_json.contributions??[]).map((c:Record<string,unknown>)=>retainGoalSample(this.db,this.config,String(c.source_connection_id),c,goal.status==='deleted')))};
  const runs=await this.db.query('SELECT * FROM source_goal_runs WHERE space_id=$1 AND goal_id=$2 ORDER BY started_at DESC LIMIT 50',[identity.spaceId,id]);
  for(const r of runs.rows){
   if(!r.result_json)continue;
   const connection=r.result_json.spec?.source_connection_id;
   const source=(await this.db.query('SELECT capture_policy,policy_json FROM source_connections WHERE space_id=$1 AND id=$2',[identity.spaceId,connection??''])).rows[0];
   r.result_json=retainedGoalCollection({...r,capture_policy:source?.capture_policy??'reference_only',policy_json:source?.policy_json??{}});
  }
  const repairs=await this.db.query('SELECT r.* FROM source_goal_repairs r JOIN source_goal_bindings b ON b.id=r.binding_id AND b.space_id=r.space_id WHERE b.space_id=$1 AND b.goal_id=$2 ORDER BY r.created_at DESC LIMIT 20',[identity.spaceId,id]);
  const nativeRuns=await this.db.query(`SELECT r.id,r.status,CASE WHEN s.status='failed' AND s.result_json->>'error'='source_native_cancelled' THEN 'cancelled' WHEN s.status IN ('failed','succeeded') THEN s.status WHEN s.status IN ('accepted','materializing') THEN 'validating' ELSE r.status END AS phase,r.created_at,s.version_id,s.binding_id,s.result_json->>'error' AS error FROM source_goal_runs s JOIN runs r ON r.id=s.result_json->>'native_run_id' AND r.space_id=s.space_id WHERE s.goal_id=$1 AND s.space_id=$2 AND NOT(s.result_json ? 'manual_preview_id') AND NOT(s.result_json ? 'bootstrap_preview_id') ORDER BY r.created_at DESC LIMIT 20`,[id,identity.spaceId]);
  const agentRuns=await this.db.query(`SELECT id,status,created_at,(NOT COALESCE(model_override_json ? 'chat_turn',false) OR EXISTS(SELECT 1 FROM run_events e WHERE e.space_id=runs.space_id AND e.run_id=runs.id AND e.event_type='chat_completed')) AS chat_completed FROM runs WHERE space_id=$1 AND owner_user_id=$3 AND agent_id=$4 AND contract_snapshot_json->'workflow_input_json'->'source_goal'->>'goal_id'=$2 AND COALESCE(contract_snapshot_json->'workflow_input_json'->'source_goal'->>'purpose','')<>'collect' ORDER BY created_at DESC LIMIT 10`,[identity.spaceId,id,goal.owner_user_id,goal.agent_id]);
  // A completed chat marker is committed after its message. Read history after
  // the marker snapshot so a successful Run cannot hide the final reply.
  const messages=goal.session_id?await new (await import('../../sessions/repository.js')).PgSessionRepository(this.db).listMessages(identity.spaceId,identity.userId,goal.session_id,200,0):[];
  // A submitted message whose dispatch is refused for as long as the current state lasts reads as that refusal, so
  // a reload shows the recovery again and never offers the resubmission that would only repeat it.
  const undispatched=(messages??[]).filter(m=>m.role==='user'&&!m.run_id&&(m.metadata_json as Record<string,unknown>|null|undefined)?.source_goal_dispatch_pending===true);
  if(goal.session_id&&undispatched.length&&goal.owner_user_id===identity.userId){
   const blocker=await (await import('./agent.js')).goalChatDispatchBlocker(this.db,goal,goal.session_id);
   if(blocker)for(const m of undispatched)m.metadata_json={...m.metadata_json,source_goal_dispatch_failed:true,source_goal_dispatch_error:blocker} as typeof m.metadata_json;
  }
  const actionPreviews=agentRuns.rows[0]?actionPreviewsForViewer(await loadProjectChatActionPreviews(this.db,identity.spaceId,agentRuns.rows[0].id),identity.userId).filter(p=>p.proposal_type==='source_channel_activation'&&p.status==='proposed'):[];
  const schedule=await new PgSchedulerTaskStore(this.db).get('source_goal_tick',id);
  // Recent cited changes per material (history for the topic view); changes of
  // Sources this viewer can no longer read are omitted.
  const changes=(await this.db.query<{id:string;source_item_id:string;change_kind:'release'|'update';evidence_url:string;delivery_kind:'baseline'|'evidenced_change';selection_status:'unjudged'|'important'|'not_selected'|'judgment_failed';selection_reason:string|null;judged_by:'topic_rules'|'collection_agent'|'owner'|null;goal_run_id:string;agent_run_id:string|null;detected_at:string;source_connection_id:string}>(`SELECT c.id,c.source_item_id,c.change_kind,c.evidence_url,c.delivery_kind,c.selection_status,c.selection_reason,c.judged_by,c.goal_run_id,c.agent_run_id,c.detected_at,gi.source_connection_id FROM source_goal_item_changes c JOIN source_goal_items gi ON gi.goal_id=c.goal_id AND gi.source_item_id=c.source_item_id JOIN source_items item ON item.id=c.source_item_id AND item.space_id=c.space_id WHERE c.goal_id=$1 AND c.space_id=$2 AND ${goalItemReadableSql('item','$3',true)} AND ${goalCollectionReadableSql('c','$3')} AND NOT(gi.source_connection_id=ANY($4::varchar[])) ORDER BY c.detected_at DESC,c.id LIMIT 50`,[id,identity.spaceId,identity.userId,[...unavailable]])).rows;
  const legacy=await legacyGoalView(this.db,goal);
  const can_manage=goal.owner_user_id===identity.userId&&(!goal.project_id||await canWriteProject(this.db,goal.space_id,goal.project_id,identity.userId));
  // A Project topic's timing (pause, resume, check, frequency within the approved limit) is every Project writer's (ADR 0039 §1).
  const can_manage_timing=can_manage||!!goal.project_id&&await canWriteProject(this.db,goal.space_id,goal.project_id,identity.userId);
  return {changes:changes.filter(c=>!hidden(c.source_connection_id)),goal:{...await goalWithFollowState(this.db,goal,unavailable,identity.userId),display:goalPresentation(goal,versions.rows)},can_manage,can_manage_timing,messages,action_previews:actionPreviews,legacy,agent_runs:agentRuns.rows,native_runs:nativeRuns.rows,schedule:goal.compatibility_json?.scheduler_owner==='legacy'?legacy?.schedule:schedule,repairs:repairs.rows.filter(r=>!hidden(bindings.rows.find(b=>b.id===r.binding_id)?.source_connection_id)).map(r=>({...r,validation_json:r.validation_json?{checks:r.validation_json.checks?.map(publicGoalValidation),scope_unchanged:r.validation_json.scope_unchanged,validated_at:r.validation_json.validated_at}:null})),versions:versions.rows.map(v=>{const plan=v.plan_json as {sources:{source_connection_id:string}[]};const removed=plan.sources.filter(x=>hidden(x.source_connection_id)).map(x=>x.source_connection_id);return removed.length?{...v,plan_json:{...plan,sources:plan.sources.filter(x=>!hidden(x.source_connection_id))},unavailable_sources:removed}:v;}),bindings:bindings.rows.map(b=>hidden(b.source_connection_id)?{id:b.id,goal_id:b.goal_id,source_connection_id:b.source_connection_id,status:b.status,revision:b.revision,unavailable:true,collection_error:'source_unavailable'}:({...b,gaps_json:b.gaps_json?.map((gap:Record<string,unknown>)=>{const {retired_cursor,...publicGap}=gap;return publicGap}),collection_error:b.fixture_json?.collection_error??null,repair_block_reason:b.fixture_json?.repair_block_reason??null,fixture_json:b.fixture_json?{authority_sha256:b.fixture_json.authority_sha256,validation:publicGoalValidation(b.fixture_json.validation),failure:b.fixture_json.failure?{code:b.fixture_json.failure.code,responses:b.fixture_json.failure.responses}:null}:null})),previews:previews.rows.map(p=>({...p,result_json:{...p.result_json,contributions:(p.result_json.contributions??[]).map((c:{source_connection_id:string})=>hidden(c.source_connection_id)?{source_connection_id:c.source_connection_id,status:'unavailable'}:publicGoalContribution(c as never))}})),runs:runs.rows.map(r=>({...r,result_json:r.result_json&&!hidden(bindings.rows.find(b=>b.id===r.binding_id)?.source_connection_id)?publicGoalRunResult(r.result_json):null}))};
 }
 /** Sources this viewer can no longer read for this goal. Only Source access
  * refusals count; unexpected errors propagate instead of masquerading as
  * revocation. */
 private async unavailableSources(identity:SpaceUserIdentity,g:GoalRow,specs:SourceGoalBindingSpec[]){
  const unavailable=new Set<string>();const seen=new Set<string>();
  for(const spec of specs){const key=spec.source_connection_id+':'+spec.source_channel_id;if(seen.has(key)||unavailable.has(spec.source_connection_id))continue;seen.add(key);
   try{await requireGoalSource(this.db,this.config,identity,g,spec,false);}catch(error){if(!isAccessRefusal(error))throw error;unavailable.add(spec.source_connection_id);}}
  return unavailable;
 }
 async writeVersion(identity:SpaceUserIdentity,raw:unknown,runId:string){
  const input=SourceGoalVersionWriteSchema.parse(raw);
  const written=await goalTransaction(this.db,async db=>{
   await lockGoal(db,input.goal_id);
   const g=await requireGoal(db,identity,input.goal_id,true);await requireAuthorRun(db,g,runId,'explore');
   if(g.revision!==input.expected_revision)throw new HttpError(409,'Goal revision changed or running');
   const sources:SourceGoalBindingSpec[]=[];for(const source of input.plan.sources){if(source.implementation.kind==='agent_search'){sources.push(await bindNativeSource(db,this.config,identity,g,{reason:source.reason,implementation:{kind:'agent_search',query:source.implementation.query},supports_history:false}));}else sources.push(SourceGoalBindingSpecSchema.parse(source));}
   const plan=SourceGoalPlanSchema.parse({...input.plan,sources,search_path_snapshot:g.compatibility_json?.search_path??(sources.some(x=>x.implementation.kind==='agent_search')?'agent':'api')});
   // The follow's Source choices outrank a plan the Agent writes (sourcePreferences.ts).
   await assertPlanKeepsSourceChoices(db,g,plan.sources.map(spec=>spec.source_connection_id));
   // Another member's Source beyond what they offered the Project can still be planned: following it asks them first (ADR 0039 §2).
   for(const spec of plan.sources)await preflightGoalSource(db,this.config,identity,g,spec,g.status==='paused').catch(error=>{if(!(error instanceof HttpError&&error.message==='source_grant_required'))throw error;});
   const count=await db.query('SELECT count(*)::int AS n FROM source_goal_versions WHERE goal_id=$1 AND adjustment_cycle=$2',[g.id,g.adjustment_cycle??0]);if(count.rows[0].n>=g.budget_json.agent_attempts)throw new HttpError(429,'source_goal_exploration_budget_exhausted');
   const id=randomUUID();await db.query('INSERT INTO source_goal_versions(id,space_id,goal_id,revision,plan_json,created_by_run_id,adjustment_cycle) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,g.space_id,g.id,g.revision+1,{...plan,intent_snapshot:{intent:g.intent_json.intent,includes:input.plan.filters?.includes??g.intent_json.includes,excludes:input.plan.filters?.excludes??g.intent_json.excludes}},runId,g.adjustment_cycle??0]);
   await db.query(`UPDATE source_goals SET revision=revision+1,current_version_id=$2,compatibility_json=COALESCE(compatibility_json,'{}'::jsonb)||$3::jsonb,status=CASE WHEN status='paused' OR active_version_id IS NOT NULL AND status='running' THEN status ELSE 'draft' END,updated_at=now() WHERE id=$1`,[g.id,id,plan.title?{display_title:plan.title}:{}]);
   await this.activateConfirmedFirstPlan(db,identity,g as GoalRow&{follow_json?:SourceGoalFollow|null},id);
   // Only adding owner-owned, credential-free, already-authorized Sources to a running follow takes effect at once.
   const addition=await activateAgentSourceAddition(db,this.config,identity,g.id,id,plan);
   return {id,revision:g.revision+1,...(addition?{activated:true,added_source_connection_ids:addition.added,undo:'The topic owner can exclude an added Source in Information Center → All Sources.'}:{})};
  });
  if('activated' in written)await stopCancellingGoalRuns(this.db,this.config,identity,input.goal_id,'A newly confirmed Source plan superseded this collection');
  return written;
 }
 /** A confirmed follow whose plan did not yet exist activates the first plan
  * the bound planning Run writes, inside that write's transaction. Later plans
  * stay drafts until the owner confirms them; activation refusals (scheduling
  * owner, authority, budget) are recorded and leave the plan write intact. */
 private async activateConfirmedFirstPlan(db:import('../../routeUtils/common.js').Queryable,identity:SpaceUserIdentity,g:GoalRow&{follow_json?:SourceGoalFollow|null},versionId:string){
  const follow=g.follow_json;if(!follow||g.active_version_id||g.status==='paused'||follow.version_id&&follow.version_id!==versionId||follow.confirmed_by_user_id!==g.owner_user_id)return;
  await db.query('SAVEPOINT source_goal_follow_activation');
  try{
   const fresh=(await db.query<GoalRow>('SELECT * FROM source_goals WHERE id=$1',[g.id])).rows[0];
   await activateGoalVersion(db,this.config,identity,fresh,{versionId,mode:'continuous',key:follow.idempotency_key,requirePreview:false,reusePreview:true});
   await db.query('RELEASE SAVEPOINT source_goal_follow_activation');
   await db.query(`UPDATE source_goals SET follow_json=follow_json||jsonb_build_object('activated_version_id',$2::text,'last_error',NULL) WHERE id=$1`,[g.id,versionId]);
  }catch(error){
   await db.query('ROLLBACK TO SAVEPOINT source_goal_follow_activation');
   const body=error instanceof HttpError?(error.responseBody as {error?:unknown}|undefined)?.error:undefined;
   const code=typeof body==='string'&&/^source_[a-z_]+$/.test(body)?body:error instanceof Error&&/^source_[a-z_]+$/.test(error.message)?error.message:'source_goal_activation_refused';
   await db.query(`UPDATE source_goals SET follow_json=follow_json||jsonb_build_object('last_error',$2::text) WHERE id=$1`,[g.id,code]);
  }
 }
 /** Preview admission in the caller's transaction: exact current version, one
  * in-flight preview per version and at most three per version. The provider
  * work is the single-attempt `goal_preview` Job (runPreview), never this transaction. */
 async admitPreview(outer:Queryable,identity:SpaceUserIdentity,id:string,versionId:string):Promise<string>{
  return goalTransaction(outer,async db=>{
   await lockGoal(db,id);const g=await requireGoal(db,identity,id,true);
   if(g.current_version_id!==versionId || g.status==='paused'&&g.compatibility_json?.execution_mode!=='manual')throw new HttpError(409,'Preview version/state changed');
   const versions=await db.query('SELECT plan_json FROM source_goal_versions WHERE id=$1 AND goal_id=$2 AND space_id=$3',[versionId,id,g.space_id]);if(!versions.rows[0])throw new HttpError(404,'Version not found');
   const pending=await db.query("SELECT 1 FROM source_goal_previews p WHERE version_id=$1 AND status='running' AND (expires_at>now() OR EXISTS(SELECT 1 FROM source_goal_runs s JOIN runs r ON r.id=s.result_json->>'native_run_id' AND r.space_id=s.space_id WHERE s.result_json->>'preview_id'=p.id AND s.status='queued' AND r.status IN ('queued','running','waiting_for_review','waiting_for_dependency','cancelling')))",[versionId]);if(pending.rows[0])throw sourceGoalError(409,'source_goal_preview_in_progress');
   const count=await db.query('SELECT count(*)::int AS n FROM source_goal_previews WHERE version_id=$1',[versionId]);if(count.rows[0].n>=3)throw new HttpError(429,'Preview budget exhausted');
   const previewId=randomUUID();await db.query(`INSERT INTO source_goal_previews(id,space_id,goal_id,version_id,status,result_json,expires_at) VALUES($1,$2,$3,$4,'running',$5,now()+interval '15 minutes')`,[previewId,g.space_id,id,versionId,{contributions:SourceGoalPlanSchema.parse(versions.rows[0].plan_json).sources.map(x=>({source_connection_id:x.source_connection_id,status:'queued'}))}]);
   return previewId;
  });
 }
 /** The preview Job body. Admission is repeated under the person's current
  * authority before any Source execution; after it the storage transaction
  * checks the goal again, so a stopped goal or a revoked caller stores nothing. */
 async runPreview(identity:SpaceUserIdentity,id:string,previewId:string,signal:AbortSignal){
  const admitted=await goalTransaction(this.db,async db=>{
   await lockGoal(db,id);const goal=await requireGoal(db,identity,id,true);
   const row=(await db.query<{version_id:string}>(`SELECT version_id FROM source_goal_previews WHERE id=$1 AND goal_id=$2 AND space_id=$3 AND status='running' FOR UPDATE`,[previewId,id,goal.space_id])).rows[0];
   if(!row)return null;
   if(goal.current_version_id!==row.version_id||goal.status==='paused'&&goal.compatibility_json?.execution_mode!=='manual'){await db.query(`UPDATE source_goal_previews SET status='stale' WHERE id=$1`,[previewId]);return null;}
   const version=(await db.query('SELECT plan_json FROM source_goal_versions WHERE id=$1 AND goal_id=$2 AND space_id=$3',[row.version_id,id,goal.space_id])).rows[0];
   return version?{goal,versionId:row.version_id,plan:SourceGoalPlanSchema.parse(version.plan_json)}:null;
  });
  if(!admitted)return {preview_id:previewId,status:'stale'};
  const {plan,versionId}=admitted;const g={...admitted.goal,intent_json:plan.intent_snapshot??admitted.goal.intent_json,execution_filters:plan.filters,execution_search_path:plan.search_path_snapshot??'api',execution_scope:previewId};const contributions:Record<string,unknown>[]=[];
  for(const spec of plan.sources){
   try{
    const source=await preflightGoalSource(this.db,this.config,identity,g,spec);const authority=goalSourceFingerprint(source);
    // Another member's offered Source: the preview's read takes one of the offer's daily runs (ADR 0039 §2).
    if(source.owner_user_id!==g.owner_user_id){const {reserveGrantedGoalRead}=await import('./grantedSources.js');await reserveGrantedGoalRead(this.db,g,source.id,'preview');}
    const rawRun=await this.executor.execute(identity,g,spec,{},signal);
    let run;try{run=await selectGoalResult(this.db,g,spec,{},rawRun);}catch(e){await rawRun.cleanup();throw e;}
    try{const check=validateGoalSample(run.output,{allowUndated:run.source_kind==='search',budget:g.budget_json,...g.intent_json});
     contributions.push(await retainGoalSample(this.db,this.config,spec.source_connection_id,{source_connection_id:spec.source_connection_id,source_kind:run.source_kind,status:check.ok?'succeeded':'insufficient',authority_sha256:authority,validation:publicGoalValidation(check),selection:run.selection,output:check.output,capture_policy:(run.envelope as {capture_policy?:string}).capture_policy,retention_policy:(run.envelope as {retention_policy?:string}).retention_policy,fixture:run.fixture,implementation:spec.implementation}));
    }finally{await run.cleanup();}
   }catch(error){if(error instanceof NativeSearchPending){contributions.push({source_connection_id:spec.source_connection_id,status:'queued',run_id:error.runId,usage:{physical_requests:null,provider_quota:null,cost:null}});continue;}contributions.push({source_connection_id:spec.source_connection_id,status:'failed',error:error instanceof Error && /^source_[a-z_]+$/.test(error.message)?error.message:'source_execution_refused'});}
  }
  return goalTransaction(this.db,async db=>{
   await requireGoal(db,identity,id,true);const latest=(await db.query('SELECT result_json FROM source_goal_previews WHERE id=$1 FOR UPDATE',[previewId])).rows[0];
   type CompletedContribution={source_connection_id:string;run_id?:string;status:string};
   const completedBySource=new Map<unknown,CompletedContribution>();
   const previous:CompletedContribution[]|undefined=latest.result_json.contributions;
   for(const entry of previous??[]){
    if(entry.run_id&&entry.status!=='queued'&&!completedBySource.has(entry.source_connection_id))completedBySource.set(entry.source_connection_id,entry);
   }
   const merged=contributions.map(entry=>completedBySource.get(entry.source_connection_id)??entry);
   const ready=merged.length===plan.sources.length&&merged.every(c=>c.status==='succeeded');const pending=merged.some(c=>c.status==='queued');
   const result={version_id:versionId,contributions:merged,limitations:plan.limitations,complete:ready,observed_at:new Date().toISOString()};
   const stored=await db.query(`UPDATE source_goal_previews SET status=$2,result_json=$3 WHERE id=$1 AND EXISTS(SELECT 1 FROM source_goals WHERE id=source_goal_previews.goal_id AND (status NOT IN ('paused','deleted') OR status='paused' AND compatibility_json->>'execution_mode'='manual')) RETURNING id`,[previewId,pending?'running':ready?'ready':'partial',result]);if(!stored.rows[0])throw new HttpError(409,'Goal stopped before preview storage');
   if(!pending)await db.query(`UPDATE source_goals SET status=$3,updated_at=now() WHERE id=$1 AND current_version_id=$2 AND status NOT IN ('paused','deleted','running')`,[id,versionId,ready?'preview_ready':'needs_information']);
   return {preview_id:previewId,status:pending?'running':ready?'ready':'partial'};
  });
 }
 /** Optional manual save of one fresh exact-version Agent-search preview as
  * reading material. It never starts continuous following (that is follow()). */
 async saveSample(identity:SpaceUserIdentity,id:string,raw:unknown){
  const result=await this.saveSampleIn(this.db,identity,id,raw);
  await this.afterActivation(identity,id,result._promoted);
  const {_promoted,...publicResult}=result;return publicResult;
 }
 /** The save in the caller's transaction. A promotion also writes the
  * cancellation intent of collections the new version supersedes. */
 async saveSampleIn(outer:Queryable,identity:SpaceUserIdentity,id:string,raw:unknown){
  const input=SourceGoalSaveSampleSchema.parse(raw);
  return goalTransaction(outer,async db=>{
   await lockGoal(db,id);const g=await requireGoal(db,identity,id,true);
   if(g.start_key===input.idempotency_key && g.active_version_id===input.version_id){if(g.compatibility_json?.execution_mode!=='manual')throw sourceGoalError(409,'source_native_stale_result');return {goal_id:id,version_id:g.active_version_id,status:g.status,_promoted:false};}
   if((g.status!=='preview_ready' && g.status!=='running' && !(g.status==='paused'&&g.compatibility_json?.execution_mode==='manual')) || g.current_version_id!==input.version_id)throw new HttpError(409,'Plan changed or already started');
   await activateGoalVersion(db,this.config,identity,g,{versionId:input.version_id,mode:'manual',key:input.idempotency_key,previewId:input.preview_id,requirePreview:true,reusePreview:false});
   await markSupersededCollectionsIn(db,identity,id,input.version_id);
   return {goal_id:id,version_id:input.version_id,status:'running',_promoted:true};
  });
 }
 /** Post-commit, rebuildable: settle native results and deliver the
  * cancellation intents already committed (the Run sweep also finishes them). */
 async afterActivation(identity:SpaceUserIdentity,id:string,activated:boolean){
  await reconcileNativeSearch(this.db,this.config,id);
  if(activated)await stopCancellingGoalRuns(this.db,this.config,identity,id,'A newly confirmed Source plan superseded this collection');
 }
 /** One owner confirmation of topic, frequency and budget starts continuous
  * following. No manual preview is required; an exact current plan activates
  * now (reusing a fresh preview's Agent-search results), otherwise the
  * confirmation persists and the first plan written by the bound planning Run
  * activates. Source preflight, scheduling ownership, CAS and spend admission
  * stay in the shared activation path; new permissions keep their own gates. */
 async follow(identity:SpaceUserIdentity,id:string,raw:unknown){
  const result=await this.followIn(this.db,identity,id,raw);
  await this.afterFollow(identity,id,result);
  return result;
 }
 /** The follow confirmation (and optional analysis consent) in the caller's transaction. */
 async followIn(outer:Queryable,identity:SpaceUserIdentity,id:string,raw:unknown,caller?:{runId:string|null;agentId:string|null}){
  const input=SourceGoalFollowRequestSchema.parse(raw);
  return goalTransaction(outer,async db=>{const result=await this.followLocked(db,identity,id,input,caller);if(input.theme_analysis){if(!input.version_id)throw new HttpError(422,'Analysis consent requires an exact prepared purpose version');await (await import('../../informationDigest/index.js')).configureThemeAnalysis(db,this.config,identity,id,{...input.theme_analysis,expected_version_id:input.version_id});}return result;});
 }
 /** Post-commit work of a follow that activated a version. */
 async afterFollow(identity:SpaceUserIdentity,id:string,result:{activated:boolean;follow:SourceGoalFollow|null}){
  if(result.activated&&result.follow?.activated_version_id)await this.afterActivation(identity,id,true);
 }
 /** The follow confirmation inside the caller's transaction (also used by
  * topic creation, so creating and confirming commit together). */
 async followLocked(db:import('../../routeUtils/common.js').Queryable,identity:SpaceUserIdentity,id:string,input:import('@rainver/protocol').SourceGoalFollowRequest,caller?:{runId:string|null;agentId:string|null}):Promise<{goal_id:string;status:string;follow:SourceGoalFollow;activated:boolean;prepare:boolean;source_requests?:{request_id:string;exceeded:string[]}[]}>{
  {
   await lockGoal(db,id);const g=await requireGoal(db,identity,id,true) as GoalRow&{follow_json?:SourceGoalFollow|null};
   // An active plan on another member's Source whose offer no longer covers it (narrowed, revoked, expired): confirming
   // it again asks that owner (below) rather than answering as already following or as a resume (ADR 0039 §2).
   const {grantedSourcesWithoutUse}=await import('./grantedSources.js');
   const regrant=!!g.active_version_id&&(input.version_id??g.current_version_id)===g.active_version_id&&g.compatibility_json?.execution_mode!=='manual'&&await grantedSourcesWithoutUse(db,g,g.active_version_id);
   // A manual-save goal rests paused; an ordinary paused follow resumes instead.
   if(g.status==='paused'&&g.compatibility_json?.execution_mode!=='manual'&&!regrant)throw sourceGoalError(409,'source_goal_paused_resume_required');
   const prior=g.follow_json??null;
   if(prior?.idempotency_key===input.idempotency_key){
    if(JSON.stringify(input.theme_analysis??null)!==JSON.stringify(prior.theme_analysis??null)||(input.version_id??null)!==prior.version_id||(input.interval_seconds??prior.interval_seconds)!==prior.interval_seconds||(input.requests_per_run??prior.requests_per_run)!==prior.requests_per_run||(input.items_per_source??prior.items_per_source)!==prior.items_per_source)throw sourceGoalError(409,'source_goal_follow_key_changed');
    // A replay ensures the confirmed bootstrap exists (crash after commit,
    // or a refusal since fixed). It never activates a later draft of an
    // already active goal; preparation is deduplicated and attempt-bounded.
    if(!g.active_version_id){
     if(g.current_version_id&&(!prior.version_id||prior.version_id===g.current_version_id)){const activated=await this.tryActivateInSavepoint(db,identity,g,g.current_version_id,prior);if(activated)return {goal_id:id,status:'running',follow:activated,activated:true,prepare:false};}
     else if(!g.current_version_id)await this.ensurePreparation(db,identity,id);
    }
    const current=(await db.query<{follow_json:SourceGoalFollow}>('SELECT follow_json FROM source_goals WHERE id=$1',[id])).rows[0].follow_json;
    return {goal_id:id,status:g.status,follow:current,activated:false,prepare:false};
   }
   if(input.version_id&&input.version_id!==g.current_version_id)throw new HttpError(409,'Plan changed; confirm the current plan');
   const budget=SourceGoalBudgetSchema.parse({...g.budget_json,...(input.interval_seconds?{interval_seconds:input.interval_seconds}:{}),...(input.requests_per_run?{requests_per_run:input.requests_per_run}:{}),...(input.items_per_source?{items_per_source:input.items_per_source}:{})});
   const follow:SourceGoalFollow={...(input.theme_analysis?{theme_analysis:input.theme_analysis}:{}),confirmed_at:new Date().toISOString(),confirmed_by_user_id:identity.userId,idempotency_key:input.idempotency_key,version_id:input.version_id??null,interval_seconds:budget.interval_seconds,requests_per_run:budget.requests_per_run,items_per_source:budget.items_per_source,activated_version_id:null,reused_preview_id:null,last_error:null};
   // The owner's confirmed frequency is the new approved limit and cadence; it replaces a rule set in a conversation.
   await db.query(`UPDATE source_goals SET budget_json=$2,follow_json=$3,compatibility_json=CASE WHEN compatibility_json ? 'schedule' THEN compatibility_json-'schedule' ELSE compatibility_json END,updated_at=now() WHERE id=$1`,[id,budget,follow]);
   const goal={...g,budget_json:budget,follow_json:follow};
   const target=input.version_id??g.current_version_id;
   // Intent and its preparation commit together: no window where a confirmed
   // follow exists without durable background work (or a recorded refusal).
   if(!target){await this.ensurePreparation(db,identity,id);const current=(await db.query<{follow_json:SourceGoalFollow}>('SELECT follow_json FROM source_goals WHERE id=$1',[id])).rows[0].follow_json;return {goal_id:id,status:g.status,follow:current,activated:false,prepare:true};}
   // Already continuously following this exact version; a manual-save goal still converts.
   if(target===g.active_version_id&&g.status==='running'&&g.compatibility_json?.execution_mode!=='manual'&&!regrant)return {goal_id:id,status:g.status,follow,activated:false,prepare:false};
   // Another member's Source beyond their offer: each is asked of its owner, and their approval continues this follow.
   const {requestGrantedSourcesBeyondScope}=await import('./grantedSources.js');
   const requested=await requestGrantedSourcesBeyondScope(db,goal,target,input.idempotency_key,{runId:caller?.runId??null,agentId:caller?.agentId??null});
   if(requested.length){
    follow.version_id=target;follow.last_error='source_grant_requested';
    await db.query('UPDATE source_goals SET follow_json=$2 WHERE id=$1',[id,follow]);
    return {goal_id:id,status:g.status,follow,activated:false,prepare:false,source_requests:requested};
   }
   const activation=await activateGoalVersion(db,this.config,identity,goal,{versionId:target,mode:'continuous',key:input.idempotency_key,requirePreview:false,reusePreview:true});
   follow.activated_version_id=target;follow.reused_preview_id=activation.reusedPreviewId;
   await db.query('UPDATE source_goals SET follow_json=$2 WHERE id=$1',[id,follow]);
   await markSupersededCollectionsIn(db,identity,id,target);
   return {goal_id:id,status:'running',follow,activated:true,prepare:false};
  }
 }
 /** Background preparation is the existing bound planning Run and its queued
  * job, written in the caller's transaction (deduplicated and attempt-bounded
  * by queueSourceGoalAgent). A refusal rolls back only this savepoint and is
  * recorded as the follow's stable reason; database faults propagate. */
 private async ensurePreparation(db:import('../../routeUtils/common.js').Queryable,identity:SpaceUserIdentity,id:string){
  const {queueSourceGoalAgent}=await import('./agent.js');
  await db.query('SAVEPOINT source_goal_follow_preparation');
  try{await queueSourceGoalAgent(db,this.config,identity,id,'explore');await db.query('RELEASE SAVEPOINT source_goal_follow_preparation');await db.query(`UPDATE source_goals SET follow_json=follow_json||jsonb_build_object('last_error',NULL) WHERE id=$1`,[id]);}
  catch(error){await db.query('ROLLBACK TO SAVEPOINT source_goal_follow_preparation');if(!(error instanceof HttpError))throw error;
   const body=(error.responseBody as {error?:unknown}|undefined)?.error;const code=typeof body==='string'&&/^source_[a-z_]+$/.test(body)?body:'source_goal_preparation_failed';
   await db.query(`UPDATE source_goals SET follow_json=follow_json||jsonb_build_object('last_error',$2::text) WHERE id=$1`,[id,code]);}
 }
 /**
  * A Source owner approved a request this follow made (ADR 0039 §2, `grantedSources.ts`): the same follow continues, as
  * its topic's owner — the exact plan version it confirmed is activated (a first activation, or a new plan of a topic
  * already following another), inside a savepoint. Anything that refuses it now is recorded on the follow, as a refused
  * activation always is. Nothing continues when the topic, its plan or its follow changed since the request.
  */
 async continueFollowAfterGrant(outer:Queryable,identity:SpaceUserIdentity,id:string,versionId:string,followKey:string):Promise<boolean>{
  return goalTransaction(outer,async db=>{
   await lockGoal(db,id);const g=await requireGoal(db,identity,id,true) as GoalRow&{follow_json?:SourceGoalFollow|null};
   const follow=g.follow_json;
   // A topic whose offered Source's bindings paused when the offer stopped covering it is re-activated by the approval.
   const regranted=g.active_version_id===versionId&&(await db.query(`SELECT 1 FROM source_goal_bindings WHERE goal_id=$1 AND status='paused' AND fixture_json->>'collection_error'='source_grant_ended' LIMIT 1`,[id])).rows.length>0;
   if(!follow||follow.idempotency_key!==followKey||g.current_version_id!==versionId||g.status==='paused'&&!regranted||g.status==='deleted')return false;
   if(g.active_version_id===versionId&&g.status==='running'&&!regranted)return true;
   const {requestGrantedSourcesBeyondScope}=await import('./grantedSources.js');
   // Another offered Source of the same plan still waits for its own owner.
   if((await requestGrantedSourcesBeyondScope(db,g,versionId,followKey,{runId:null,agentId:null})).length)return false;
   return !!await this.tryActivateInSavepoint(db,identity,g,versionId,follow);
  });
 }
 /** Retry a confirmed first activation (nothing active yet) inside a savepoint. */
 private async tryActivateInSavepoint(db:import('../../routeUtils/common.js').Queryable,identity:SpaceUserIdentity,g:GoalRow,versionId:string,follow:SourceGoalFollow):Promise<SourceGoalFollow|null>{
  await db.query('SAVEPOINT source_goal_follow_replay');
  try{const activation=await activateGoalVersion(db,this.config,identity,g,{versionId,mode:'continuous',key:follow.idempotency_key,requirePreview:false,reusePreview:true});await db.query('RELEASE SAVEPOINT source_goal_follow_replay');
   const next={...follow,activated_version_id:versionId,reused_preview_id:activation.reusedPreviewId,last_error:null};await db.query('UPDATE source_goals SET follow_json=$2 WHERE id=$1',[g.id,next]);await markSupersededCollectionsIn(db,identity,g.id,versionId);return next;}
  catch(error){await db.query('ROLLBACK TO SAVEPOINT source_goal_follow_replay');if(!(error instanceof HttpError)&&!(error instanceof Error&&/^source_[a-z_]+$/.test(error.message)))throw error;
   const body=error instanceof HttpError?(error.responseBody as {error?:unknown}|undefined)?.error:undefined;const code=typeof body==='string'&&/^source_[a-z_]+$/.test(body)?body:error instanceof Error&&/^source_[a-z_]+$/.test(error.message)?error.message:'source_goal_activation_refused';
   await db.query(`UPDATE source_goals SET follow_json=follow_json||jsonb_build_object('last_error',$2::text) WHERE id=$1`,[g.id,code]);return null;}
 }
 /** Owner feedback on a followed topic. Only tightening applies here: an
  * excluded origin/term or "not relevant" marks matching members not selected
  * (owner-judged, kept and still readable under "all") and governs later
  * judgments; slow_down lengthens the interval without an earlier check;
  * schedule sets when it collects within the usage limit its owner approved
  * (cadence.ts). Neither lowers that limit: collecting faster again up to it
  * needs no new confirmation. A faster rate, more budget or new Sources go
  * through follow and the existing Source/credential gates. Each key applies once. */
 async feedback(identity:SpaceUserIdentity,id:string,raw:unknown){return this.feedbackIn(this.db,identity,id,raw);}
 async feedbackIn(outer:Queryable,identity:SpaceUserIdentity,id:string,raw:unknown){
  const input=SourceGoalFeedbackRequestSchema.parse(raw);
  return goalTransaction(outer,async db=>{
   await lockGoal(db,id);const g=await requireGoal(db,identity,id,true) as GoalRow&{follow_json?:SourceGoalFollow|null};
   const follow=g.follow_json;if(!follow)throw sourceGoalError(409,'source_goal_feedback_requires_follow');
   // The key carries a hash of its payload: a replay is a no-op, a reuse with
   // a different payload is refused like follow's changed-key replay.
   const {createHash}=await import('node:crypto');const fingerprint=input.idempotency_key+'|'+createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0,24);
   const prior=(follow.feedback_keys??[]).find(k=>k===input.idempotency_key||k.startsWith(input.idempotency_key+'|'));
   if(prior){if(prior!==fingerprint)throw sourceGoalError(409,'source_goal_feedback_key_changed');return {applied:false,duplicate:true,kind:input.kind,affected:0};}
   const rules={excluded_origins:[...(follow.rules?.excluded_origins??[])],excluded_terms:[...(follow.rules?.excluded_terms??[])]};let affected=0;let budget=g.budget_json;
   const mark=async(ids:string[],reason:(row:{source_uri:string|null;title:string})=>string|null)=>{
    const rows=(await db.query<{source_item_id:string;source_uri:string|null;title:string}>(`SELECT gi.source_item_id,i.source_uri,i.title FROM source_goal_items gi JOIN source_items i ON i.id=gi.source_item_id AND i.space_id=gi.space_id WHERE gi.goal_id=$1 AND gi.space_id=$2 AND ($3::varchar[] IS NULL OR gi.source_item_id=ANY($3::varchar[]))`,[id,g.space_id,ids.length?ids:null])).rows;
    for(const row of rows){const why=reason(row);if(!why)continue;await db.query(`UPDATE source_goal_items SET selection_status='not_selected',selection_reason=$3,selection_source='owner_feedback',judged_by='owner',judged_at=now(),updated_at=now() WHERE goal_id=$1 AND source_item_id=$2`,[id,row.source_item_id,why]);affected++;}
   };
   if(input.kind==='exclude_origin'){const origin=new URL(input.origin).origin;if(!rules.excluded_origins.includes(origin)){if(rules.excluded_origins.length>=50)throw sourceGoalError(409,'source_goal_feedback_limit');rules.excluded_origins.push(origin);}await mark([],row=>ownerExclusion(row,{excluded_origins:[origin]}));}
   else if(input.kind==='exclude_term'){const term=input.term;if(!rules.excluded_terms.some(t=>t.toLowerCase()===term.toLowerCase())){if(rules.excluded_terms.length>=50)throw sourceGoalError(409,'source_goal_feedback_limit');rules.excluded_terms.push(term);}await mark([],row=>ownerExclusion(row,{excluded_terms:[term]}));}
   else if(input.kind==='not_relevant'){const member=(await db.query('SELECT 1 FROM source_goal_items WHERE goal_id=$1 AND space_id=$2 AND source_item_id=$3',[id,g.space_id,input.source_item_id])).rows[0];if(!member)throw new HttpError(404,'Material is not part of this topic');await mark([input.source_item_id],()=>'Marked not relevant by you');}
   else if(input.kind==='slow_down'){
    // Only slowing down is direct here. It changes the cadence (and replaces a rule), never the approved limit.
    if(input.interval_seconds<=g.budget_json.interval_seconds&&!goalScheduleRule(g))throw sourceGoalError(409,'source_goal_feedback_requires_confirmation');
    if(input.interval_seconds<approvedIntervalSeconds(g))throw sourceGoalError(409,'source_goal_feedback_requires_confirmation');
    budget=SourceGoalBudgetSchema.parse({...g.budget_json,interval_seconds:input.interval_seconds});
    await db.query(`UPDATE source_goals SET budget_json=$2,compatibility_json=COALESCE(compatibility_json,'{}'::jsonb)-'schedule',updated_at=now() WHERE id=$1`,[id,budget]);
    await db.query(`UPDATE scheduler_tasks SET next_run_at=GREATEST(next_run_at,COALESCE(last_run_at,now())+make_interval(secs=>$2::int)) WHERE task_type='source_goal_tick' AND task_key=$1 AND next_run_at IS NOT NULL`,[id,input.interval_seconds]);
   }
   else{
    // When it collects, within the approved limit (a faster one goes through follow, the owner's own confirmation).
    let spec;try{spec=normalizeScheduleSpec(input.schedule);}catch(error){if(error instanceof InvalidScheduleError)throw sourceGoalError(422,'source_goal_schedule_invalid');throw error;}
    if(shortestGapSeconds(spec)<approvedIntervalSeconds(g))throw sourceGoalError(409,'source_goal_feedback_requires_confirmation');
    const task=await new PgSchedulerTaskStore(db).get('source_goal_tick',id);
    const last=task?.last_run_at?new Date(task.last_run_at as string|Date):null;
    let next:Date|null;
    const elapsed=elapsedIntervalSeconds(spec,input.schedule);
    if(elapsed!==null){
     budget=SourceGoalBudgetSchema.parse({...g.budget_json,interval_seconds:elapsed});
     await db.query(`UPDATE source_goals SET budget_json=$2,compatibility_json=COALESCE(compatibility_json,'{}'::jsonb)-'schedule',updated_at=now() WHERE id=$1`,[id,budget]);
     next=new Date(Math.max(Date.now(),nextGoalCollection({...g,budget_json:budget,compatibility_json:null},last)!.getTime()));
    }else{
     next=nextGoalCollection({...g,compatibility_json:{...(g.compatibility_json??{}),schedule:spec}},last);
     // Every slot it has left would be delayed by the limit past its end: it would never collect, so it is not taken.
     if(!next)throw sourceGoalError(422,'source_goal_schedule_invalid');
     await db.query(`UPDATE source_goals SET compatibility_json=COALESCE(compatibility_json,'{}'::jsonb)||jsonb_build_object('schedule',$2::jsonb),updated_at=now() WHERE id=$1`,[id,JSON.stringify(spec)]);
    }
    // A paused or manual topic keeps its due state; its resume or check starts from the cadence.
    await db.query(`UPDATE scheduler_tasks SET next_run_at=$2,updated_at=now() WHERE task_type='source_goal_tick' AND task_key=$1 AND status='active'`,[id,next?.toISOString()??null]);
   }
   const next:SourceGoalFollow={...follow,rules,feedback_keys:[...(follow.feedback_keys??[]),fingerprint].slice(-50)};
   await db.query('UPDATE source_goals SET follow_json=$2 WHERE id=$1',[id,next]);
   return {applied:true,duplicate:false,kind:input.kind,affected};
  });
 }
 async stop(identity:SpaceUserIdentity,id:string,deleted=false){
  const result=await this.stopIn(this.db,identity,id,deleted);
  await stopCancellingGoalRuns(this.db,this.config,identity,id,'Source goal stopped');
  return result;
 }
 /** Pause or delete in the caller's transaction. Every live goal Run gets its
  * cancellation intent here; the process stop follows the commit
  * (stopCancellingGoalRuns), and the Run sweep finishes an interrupted one. */
 async stopIn(outer:Queryable,identity:SpaceUserIdentity,id:string,deleted=false){
  return goalTransaction(outer,async db=>{await lockGoal(db,id,'update',identity.spaceId);const goal=await requireGoal(db,identity,id,true);await setLegacyGoalPaused(db,identity,id,true,this.config);
   await db.query('UPDATE source_goals SET status=$2,updated_at=now() WHERE id=$1',[id,deleted?'deleted':'paused']);
   await db.query("UPDATE source_goal_runs SET result_json=result_json||'{\"goal_stopped\":true}'::jsonb WHERE goal_id=$1 AND status='queued' AND result_json ? 'native_run_id'",[id]);
   if (deleted) {
    await cleanGoalSamples(db,this.config,id,true);
    await db.query(
     `WITH archived_sources AS (
        UPDATE source_connections sc SET status='archived',updated_at=now()
         WHERE sc.space_id=$1 AND sc.owner_user_id=$2 AND sc.project_id IS NOT DISTINCT FROM $3
           AND sc.status='paused' AND sc.deleted_at IS NULL AND sc.config_json @> '{"native_draft":true}'::jsonb
           AND EXISTS (
             SELECT 1 FROM source_channels ch WHERE ch.source_connection_id=sc.id AND ch.space_id=sc.space_id
               AND ch.created_by_user_id=$2 AND ch.query_json->>'goal_id'=$4
           )
           AND NOT EXISTS (
             SELECT 1 FROM source_channels ch WHERE ch.source_connection_id=sc.id AND ch.space_id=sc.space_id
               AND (ch.created_by_user_id IS DISTINCT FROM $2 OR ch.query_json->>'goal_id' IS DISTINCT FROM $4)
           )
         RETURNING sc.id,sc.space_id
      ), archived_channels AS (
        UPDATE source_channels ch SET status='archived',updated_at=now() FROM archived_sources sc
         WHERE ch.source_connection_id=sc.id AND ch.space_id=sc.space_id
         RETURNING ch.id,ch.space_id
      )
      UPDATE scheduler_tasks task SET status='archived',next_run_at=NULL,updated_at=now()
        FROM archived_channels ch
       WHERE task.task_type='source_channel_scan' AND task.task_key=ch.id AND task.space_id=ch.space_id`,
     [identity.spaceId,goal.owner_user_id,goal.project_id,id],
    );
   }
   await db.query(`UPDATE scheduler_tasks SET status=$2,next_run_at=NULL WHERE task_type='source_goal_tick' AND task_key=$1`,[id,deleted?'archived':'paused']);
   const runs=await db.query<{id:string}>(`SELECT id FROM runs WHERE space_id=$1 AND contract_snapshot_json->'workflow_input_json'->'source_goal'->>'goal_id'=$2 AND status IN ('queued','running','waiting_for_review','waiting_for_dependency','cancelling') ORDER BY id`,[identity.spaceId,id]);
   const repository=new PgRunRepository(db);
   for(const run of runs.rows)await repository.markRunCancelling({run_id:run.id,space_id:identity.spaceId,requested_at:new Date().toISOString(),reason:'Source goal stopped',requested_by_user_id:identity.userId});
   return {status:deleted?'deleted':'paused'};
  });
 }
}

async function goalWithFollowState(db: Queryable, g: GoalRow, unavailable: ReadonlySet<string>, viewerId: string) {
 const execution = (await goalExecutionProgress(db,g.space_id,[g.id])).get(g.id) ?? null;
 return {...goalWithProgress(g,execution),follow_state:await goalFollowState(db,g,execution,unavailable,viewerId)};
}
function isAccessRefusal(error:unknown){return error instanceof HttpError&&[403,404].includes(error.statusCode);}
