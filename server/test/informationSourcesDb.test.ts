import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {InformationSourceList,SourceGoalBindingSpec,SourceGoalPlan} from '@rainver/protocol';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedCustomSourceWorld,upsertCustomSourceSpacePolicy} from './support/customSourceWorld.js';
import {seedProjectMainlineRoom,seedRun,seedSpaceMember} from './support/domainSeeds.js';
import {sourcePolicyEnvelope} from './support/customSourceFixtures.js';
import {buildModuleServer} from './support/moduleServer.js';
import {startMockUpstream} from './support/mockUpstream.js';
import {fixtureServerGuard} from './support/outboundGuard.js';
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import {SourceRecipeCreateService} from '../src/modules/sources/sourceRecipes/recipeCreateService.js';
import {SourceRecipeDryRunService} from '../src/modules/sources/sourceRecipes/recipeDryRunService.js';
import {SourceGoalService,type GoalExecutionPort} from '../src/modules/sources/goals/service.js';
import {runSourceGoalTick,enqueueDueSourceGoals} from '../src/modules/sources/goals/worker.js';
import {registerSourceGoalActions} from '../src/modules/sources/goals/actions.js';
import {goalSourceChoices} from '../src/modules/sources/goals/sourcePreferences.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import type {SystemActionExecutor} from '../src/modules/systemActions/gateway.js';
import type {SystemActionId} from '@rainver/protocol';
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import {informationCenterModule} from '../src/modules/informationCenter/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';

/**
 * Real-PostgreSQL coverage of "All Sources" in the Information Center and a follow's own Source choices:
 * every readable Source listed (used, unused, paused) with stats, follows, problems and privacy; a person's
 * exclusion stopping only that follow's collection at the next check, undo without overwriting a later change,
 * plan writes keeping the choices; the Agent's bounded exclude/restore (a person's choice wins, out-of-topic
 * refused, reasons recorded); failure notices; stop/delete ending scheduling while history stays; and the real
 * follow → collection → automatically queued extraction → Information Library path (no hand-made job).
 */
const db=useTestDatabase(import.meta.filename,{max:8});
const identity={spaceId:'sources-space',userId:'sources-owner'};
const MEMBER='sources-member';
let config:ServerConfig,root:string,runId:string,service:SourceGoalService,goalId:string,profile:string,app:ReturnType<typeof buildModuleServer>;
let specs:SourceGoalBindingSpec[];let data:Record<string,unknown[]>;let failWith:Record<string,string>;let envelope:{retention_policy:string;capture_policy:string;origins?:string[]};
let spare='';
const item=(id:string,uri=`https://fixture.test/${id}`)=>({external_id:id,title:'Robotics '+id,source_uri:uri,published_at:'2026-10-26T00:00:00Z',snapshots:[],evidence:[]});
let beforeExecute:((connection:string)=>Promise<void>)|null=null;
const executor:GoalExecutionPort={async execute(_identity,_goal,spec,cursor){
 if(beforeExecute)await beforeExecute(spec.source_connection_id);
 const failure=failWith[spec.source_connection_id];if(failure)throw new Error(failure);
 return {output:{contract_version:'custom_source.handler_output.v1',items:data[spec.source_connection_id]},fixture:{responses:[]},source_kind:spec.reason,cursor:{...cursor,watermark:'2026-10-26T00:00:00Z'},filesRoot:root,
  envelope:sourcePolicyEnvelope({allowed_network_origins:['https://fixture.test',...(envelope.origins??[])],retention_policy:envelope.retention_policy,capture_policy:envelope.capture_policy}),cleanup:async()=>{}};}};
const rows=async(sql:string,params:unknown[]=[])=>(await db.pool.query(sql,params)).rows;
const post=(url:string,payload:object,key=randomUUID())=>app.inject({method:'POST',url,payload,headers:{'idempotency-key':key}});
const sources=async()=>{const r=await app.inject({method:'GET',url:'/api/v1/me/information-center/sources'});expect(r.statusCode,r.body).toBe(200);return r.json() as InformationSourceList;};
const plan=(list=specs):SourceGoalPlan=>({title:'Robotics',summary:'Research and industry coverage',sources:list,limitations:[]});
const runsFor=async(connection:string)=>(await rows(`SELECT count(*)::int AS n FROM source_goal_runs r JOIN source_goal_bindings b ON b.id=r.binding_id WHERE r.goal_id=$1 AND b.source_connection_id=$2`,[goalId,connection]))[0].n as number;

async function makeSource(name:string){
 const creator=new SourceRecipeCreateService(db.pool,config);
 const made=await creator.createSource(identity,{name,endpoint_url:`https://fixture.test/${name}`,fetch_frequency:'manual',source_type:'rss',capture_policy:'reference_only',retention_policy:'metadata_only'});
 await new SourceRecipeDryRunService(db.pool,config).dryRunRecipeVersion(identity,made.connection.id,{recipe_version_id:made.recipe_version.id,fixture_content:`<rss><channel><item><title>Robotics ${name}</title><guid>${name}</guid><link>https://fixture.test/${name}</link><pubDate>Mon, 26 Oct 2026 00:00:00 GMT</pubDate></item></channel></rss>`});
 await creator.activateRecipe(identity,made.connection.id,{recipe_version_id:made.recipe_version.id});
 return {source_connection_id:made.connection.id,source_channel_id:made.connection.source_channel_id,reason:name,supports_history:true,implementation:{kind:'connector'}} as SourceGoalBindingSpec;
}
async function follow(list=specs){
 const v=await service.writeVersion(identity,{goal_id:goalId,expected_revision:0,plan:plan(list)},runId);
 await service.follow(identity,goalId,{version_id:v.id,idempotency_key:'first'});
 return v;
}
const agentActions=()=>{const executors=new Map<SystemActionId,SystemActionExecutor>();return (async()=>{const run=await new PgRunRepository(db.pool).getRun(identity.spaceId,runId);registerSourceGoalActions(executors,config,run!);return async(name:SystemActionId,input:unknown)=>(await executors.get(name)!(input as Record<string,unknown>,{} as Parameters<SystemActionExecutor>[1])) as {modelResult:unknown};})();};

beforeEach(async()=>{
 if(!db.available)return;
 await resetTables(db.pool,['source_request_quota_state','spaces','users','source_provider_connectors','source_providers','source_connectors'],{cascade:true});
 await seedCustomSourceWorld(db.pool,identity);
 await db.pool.query(`UPDATE spaces SET type='personal' WHERE id=$1`,[identity.spaceId]);
 root=await mkdtemp(join(tmpdir(),'information-sources-'));
 config={...loadConfig({}),databaseUrl:db.connectionUri,rainverHome:root,artifactStorageRoot:join(root,'artifacts')};
 await upsertCustomSourceSpacePolicy(db.pool,identity.spaceId,{default_capture_policy:'reference_only',default_retention_policy:'metadata_only',same_envelope_repair_auto_apply:true});
 runId=randomUUID();await seedRun(db.pool,{id:runId,space:identity.spaceId,owner:identity.userId,agent:'goal-agent',version:'goal-agent-version'});
 profile=(await rows(`SELECT id FROM agent_runtime_profiles WHERE agent_id='goal-agent'`))[0].id;
 service=new SourceGoalService(db.pool,config,executor);
 goalId=(await service.create(identity,{intent:'Follow robotics research and industry updates',includes:['robotics'],agent_id:'goal-agent',runtime_profile_id:profile})).id;
 await db.pool.query(`UPDATE runs SET instructed_by_user_id=$2,contract_snapshot_json=$3 WHERE id=$1`,[runId,identity.userId,{workflow_input_json:{source_goal:{goal_id:goalId,purpose:'explore'}}}]);
 data={};failWith={};beforeExecute=null;envelope={retention_policy:'metadata_only',capture_policy:'reference_only'};specs=[];
 for(const name of ['feed','api']){const spec=await makeSource(name);specs.push(spec);data[spec.source_connection_id]=[item(name)];}
 spare=(await makeSource('spare')).source_connection_id;
 app=buildModuleServer(config,[sourcesModule,informationCenterModule,systemActionsModule]);
 __setAuthIdentityForTests(identity);
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app?.close();if(root)await rm(root,{recursive:true,force:true});});

describe('All Sources and follow Source choices (real PG)',()=>{
 it('lists used, unused and paused Sources with stats and follows, only to people who read them',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  let list=await sources();
  expect(list.counts).toMatchObject({total:3,used:2,unused:1});
  const feed=list.sources.find(s=>s.source_connection_id===specs[0]!.source_connection_id)!;
  expect(feed).toMatchObject({used:true,state:'healthy',scope:'personal',owner:{kind:'you'},account:'none',manage_path:`/sources/${feed.source_connection_id}`,problem:null});
  expect(feed.stats).toMatchObject({items:1,channels:1,failures:0});
  expect(feed.stats.last_success_at).not.toBeNull();
  expect(feed.follows).toEqual([expect.objectContaining({goal_id:goalId,title:'Robotics',can_manage:true,binding_status:'active',health:'ok',preference:'none',latest_change_id:null})]);
  expect(list.sources.find(s=>s.source_connection_id===spare)).toMatchObject({used:false,state:'unused',follows:[]});

  // A paused Source is listed with why and where it is resolved.
  await db.pool.query(`UPDATE source_connections SET status='paused' WHERE id=$1`,[spare]);
  list=await sources();
  expect(list.sources.find(s=>s.source_connection_id===spare)).toMatchObject({state:'paused',problem:{kind:'paused',resolvable_by:'you',repair_path:`/sources/${spare}`}});

  // Another member of the Space reads none of these private Sources and never sees the owner's follow.
  await seedSpaceMember(db.pool,{space:identity.spaceId,user:MEMBER});
  __setAuthIdentityForTests({spaceId:identity.spaceId,userId:MEMBER});
  list=await sources();
  expect(list.sources).toEqual([]);
  // And cannot choose a Source for the owner's follow.
  const refused=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:specs[0]!.source_connection_id,preference:'excluded',expected_change_id:null});
  expect(refused.statusCode).toBeGreaterThanOrEqual(400);
  expect(await rows('SELECT * FROM source_goal_source_changes')).toEqual([]);
 });

 it('excludes a Source for one follow from the next check, keeps plans to the choice, and undoes without overwriting',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  const set=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'excluded',reason:'Too noisy',expected_change_id:null});
  expect(set.statusCode,set.body).toBe(200);
  const change=set.json().data as {change_id:string;status:string;previous_preference:string};
  expect(change).toMatchObject({status:'applied',previous_preference:'none'});
  // A page that still shows the earlier state cannot overwrite this change.
  const stale=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'pinned',expected_change_id:null});
  expect(stale.statusCode).toBe(409);
  expect(stale.body).toContain('source_goal_source_change_superseded');

  const before={feed:await runsFor(feed),api:await runsFor(api)};
  await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL WHERE goal_id=$1`,[goalId]);
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  expect(await runsFor(feed)).toBe(before.feed);
  expect(await runsFor(api)).toBe(before.api+1);
  const state=(await service.read(identity,goalId)).goal.follow_state;
  expect(state?.sources.find(s=>s.source_connection_id===feed)).toMatchObject({health:'stopped',error:'source_goal_source_excluded'});
  expect(state?.health).toBe('ok');
  // What it collected stays.
  expect((await rows(`SELECT count(*)::int AS n FROM source_goal_items WHERE goal_id=$1 AND source_connection_id=$2`,[goalId,feed]))[0].n).toBe(1);

  // All Sources shows the choice and its history.
  let list=await sources();
  let shown=list.sources.find(s=>s.source_connection_id===feed)!;
  expect(shown.used).toBe(false);
  expect(shown.follows[0]).toMatchObject({preference:'excluded',preference_by:'person',latest_change_id:change.change_id});
  expect(shown.changes).toEqual([expect.objectContaining({id:change.change_id,actor:'you',reason:'Too noisy',can_undo:true,undone:false})]);

  // A plan the Agent writes cannot bring the excluded Source back.
  await db.pool.query(`UPDATE source_goals SET revision=0 WHERE id=$1`,[goalId]);
  await expect(service.writeVersion(identity,{goal_id:goalId,expected_revision:0,plan:plan()},runId)).rejects.toMatchObject({statusCode:409,message:'source_goal_source_excluded'});

  // Undo restores collection; the reversed change cannot be undone twice.
  const undo=await post(`/api/v1/sources/goals/${goalId}/source-changes/${change.change_id}/undo`,{});
  expect(undo.statusCode,undo.body).toBe(200);
  expect(undo.json().data).toMatchObject({status:'undone',preference:'none',previous_preference:'excluded'});
  const again=await post(`/api/v1/sources/goals/${goalId}/source-changes/${change.change_id}/undo`,{});
  expect(again.statusCode).toBe(409);
  await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL WHERE goal_id=$1`,[goalId]);
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  expect(await runsFor(feed)).toBe(before.feed+1);
  list=await sources();
  shown=list.sources.find(s=>s.source_connection_id===feed)!;
  expect(shown.changes.map(c=>[c.preference,c.undone,c.can_undo])).toEqual([['none',false,true],['excluded',true,false]]);
  // Pinning a Source outside the follow's scope is refused; the owner's own unused Source may be chosen.
  const pinned=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:spare,preference:'pinned',expected_change_id:null});
  expect(pinned.statusCode,pinned.body).toBe(200);
  list=await sources();
  expect(list.sources.find(s=>s.source_connection_id===spare)!.follows[0]).toMatchObject({goal_id:goalId,preference:'pinned',binding_status:null});
 });

 it('lets the Agent exclude and restore a public Source within its scope, never against a person’s choice',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  const call=await agentActions();
  const out=await call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:api,action:'exclude',reason:'Duplicates the feed'});
  expect(out.modelResult).toMatchObject({ok:true,result:{status:'applied',preference:'excluded'}});
  const change=(await rows(`SELECT * FROM source_goal_source_changes WHERE goal_id=$1`,[goalId]))[0];
  expect(change).toMatchObject({actor_kind:'agent',run_id:runId,reason:'Duplicates the feed',source_connection_id:api});
  // The planning Agent's goal read carries the choice it must keep (source_choices).
  expect([...(await goalSourceChoices(db.pool,goalId)).values()].map(c=>[c.source_connection_id,c.preference,c.actor_kind])).toEqual([[api,'excluded','agent']]);
  // Never the last Source that still collects, never a Source the follow does not use.
  await expect(call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:feed,action:'exclude',reason:'x'})).rejects.toMatchObject({message:'source_goal_source_last_included'});
  await expect(call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:spare,action:'exclude',reason:'x'})).rejects.toMatchObject({message:'source_goal_source_not_in_topic'});
  // A person's choice wins over the Agent.
  const pin=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'pinned',expected_change_id:null});
  expect(pin.statusCode,pin.body).toBe(200);
  await expect(call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:feed,action:'exclude',reason:'x'})).rejects.toMatchObject({message:'source_goal_source_person_choice'});
  // A Source using an account is the person's decision.
  await db.pool.query(`INSERT INTO credentials(id,space_id,owner_user_id,name,kind,status,secret_ref,created_at,updated_at) VALUES('cred-1',$1,$2,'k','api_key','active','ref',now(),now())`,[identity.spaceId,identity.userId]).catch(()=>undefined);
  const credentialed=(await rows(`SELECT 1 FROM credentials WHERE id='cred-1'`)).length>0;
  if(credentialed){
   await db.pool.query(`UPDATE source_connections SET credential_id='cred-1' WHERE id=$1`,[api]);
   await expect(call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:api,action:'restore',reason:'x'})).rejects.toMatchObject({message:'source_goal_source_change_requires_confirmation'});
   await db.pool.query(`UPDATE source_connections SET credential_id=NULL WHERE id=$1`,[api]);
  }
  // The person undoes the Agent's exclusion; the Agent may restore only its own choice.
  const list=await sources();
  const shown=list.sources.find(s=>s.source_connection_id===api)!;
  expect(shown.changes[0]).toMatchObject({actor:'agent',reason:'Duplicates the feed',can_undo:true});
  const undo=await post(`/api/v1/sources/goals/${goalId}/source-changes/${shown.changes[0]!.id}/undo`,{});
  expect(undo.statusCode,undo.body).toBe(200);
  expect((await call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:api,action:'restore',reason:'x'})).modelResult).toMatchObject({result:{status:'unchanged'}});
 });

 it('notifies once when a Source stops for a follow, and a paused or deleted follow is no longer scheduled while history stays',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  const feed=specs[0]!.source_connection_id;
  failWith[feed]='source_contract_refused';
  await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL WHERE goal_id=$1`,[goalId]);
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  const notices=await rows(`SELECT payload_json FROM activity_records WHERE activity_type='operational_alert' AND payload_json->>'pointer_type'='following_source_failed'`);
  expect(notices).toHaveLength(1);
  expect(notices[0].payload_json).toMatchObject({goal_id:goalId,source_connection_id:feed,error:'source_contract_refused'});
  let list=await sources();
  expect(list.sources.find(s=>s.source_connection_id===feed)).toMatchObject({state:'failing',problem:{kind:'failing',resolvable_by:'you',repair_path:`/library/reading/goals/${goalId}`}});

  // Pause: the scheduler no longer admits it, a tick does nothing, nothing new is notified.
  const paused=await post(`/api/v1/sources/goals/${goalId}/pause`,{});
  expect(paused.statusCode,paused.body).toBe(200);
  await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute' WHERE task_type='source_goal_tick' AND task_key=$1`,[goalId]);
  const runsBefore=(await rows('SELECT count(*)::int AS n FROM source_goal_runs WHERE goal_id=$1',[goalId]))[0].n;
  await enqueueDueSourceGoals(db.pool,config);
  expect(await rows(`SELECT id FROM jobs WHERE job_type='source_goal_tick' AND payload_json->>'goal_id'=$1 AND status='pending'`,[goalId])).toEqual([]);
  expect(await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor)).toEqual({status:'stopped'});
  expect((await rows('SELECT count(*)::int AS n FROM source_goal_runs WHERE goal_id=$1',[goalId]))[0].n).toBe(runsBefore);

  // Delete: history stays, the Source stays listed (no longer used), choices are refused.
  const deleted=await post(`/api/v1/sources/goals/${goalId}/delete`,{});
  expect(deleted.statusCode,deleted.body).toBe(200);
  expect((await rows('SELECT count(*)::int AS n FROM source_goal_items WHERE goal_id=$1',[goalId]))[0].n).toBe(2);
  list=await sources();
  expect(list.sources.find(s=>s.source_connection_id===feed)).toMatchObject({used:false,follows:[]});
  const refused=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'excluded',expected_change_id:null});
  expect(refused.statusCode).toBeGreaterThanOrEqual(400);
  expect((await rows(`SELECT count(*)::int AS n FROM activity_records WHERE payload_json->>'pointer_type'='following_source_failed'`))[0].n).toBe(1);
 });

 it.for(['archived','project','summary'] as const)('releases a pin on a Source the follow can no longer collect (%s): read, a new plan and clearing stay possible',async(mode,ctx)=>{
  if(!db.available)return ctx.skip();
  await follow();
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  const pin=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'pinned',expected_change_id:null});
  expect(pin.statusCode,pin.body).toBe(200);
  const pinId=(pin.json().data as {change_id:string}).change_id;
  // While the pinned Source is still collectable, a plan dropping it is refused.
  let revision=(await rows('SELECT revision FROM source_goals WHERE id=$1',[goalId]))[0].revision as number;
  await expect(service.writeVersion(identity,{goal_id:goalId,expected_revision:revision,plan:plan([specs[1]!])},runId)).rejects.toMatchObject({message:'source_goal_source_pinned'});
  if(mode==='archived')await db.pool.query(`UPDATE source_connections SET status='archived' WHERE id=$1`,[feed]);
  if(mode==='project'){
   const other=randomUUID();
   await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Elsewhere','active',now(),now())`,[other,identity.spaceId,identity.userId]);
   await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`,[feed,other]);
  }
  if(mode==='summary'){
   // Handed to another member and shared with the Space in summary only: the topic owner no longer reads it in full.
   await seedSpaceMember(db.pool,{space:identity.spaceId,user:MEMBER});
   await db.pool.query(`UPDATE source_connections SET owner_user_id=$2,visibility='space_shared',access_level='summary' WHERE id=$1`,[feed,MEMBER]);
  }
  // The planning Agent's read is not blocked by it.
  const saved=(await rows('SELECT policy_json,consent_json FROM source_connections WHERE id=$1',[api]))[0];
  await db.pool.query(`UPDATE source_connections SET policy_json=policy_json||'{"source_egress_class":"external_provider_allowed"}',consent_json=consent_json||'{"allow_external_model_egress":true}' WHERE id=$1`,[api]);
  await db.pool.query(`INSERT INTO space_settings(space_id,retrieval_settings_json) VALUES($1,'{"external_egress_enabled":true}') ON CONFLICT DO NOTHING`,[identity.spaceId]).catch(()=>undefined);
  const call=await agentActions();
  expect(((await call('source.goal.read',{goal_id:goalId})).modelResult as {ok:boolean}).ok).toBe(true);
  await db.pool.query('UPDATE source_connections SET policy_json=$2,consent_json=$3 WHERE id=$1',[api,saved.policy_json,saved.consent_json]);
  // A new plan without it is written; the pin stays recorded until the person clears it, and clearing works.
  revision=(await rows('SELECT revision FROM source_goals WHERE id=$1',[goalId]))[0].revision as number;
  await expect(service.writeVersion(identity,{goal_id:goalId,expected_revision:revision,plan:plan([specs[1]!])},runId)).resolves.toMatchObject({revision:revision+1});
  const cleared=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'none',expected_change_id:pinId});
  expect(cleared.statusCode,cleared.body).toBe(200);
  expect(cleared.json().data).toMatchObject({preference:'none',previous_preference:'pinned'});
 });

 it('releases a pin on a Source deleted while paused: clear, undo, a new plan and resume stay possible without naming it',async ctx=>{
  if(!db.available)return ctx.skip();
  const v=await follow();
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  const pin=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'pinned',expected_change_id:null});
  expect(pin.statusCode,pin.body).toBe(200);
  const pinId=(pin.json().data as {change_id:string}).change_id;
  expect((await post(`/api/v1/sources/goals/${goalId}/pause`,{})).statusCode).toBe(200);
  await db.pool.query(`UPDATE source_connections SET deleted_at=now() WHERE id=$1`,[feed]);
  // Resume refuses with a stable code (no Source detail) while the vanished Source is still to be collected.
  const blocked=await post(`/api/v1/sources/goals/${goalId}/resume`,{version_id:v.id});
  expect(blocked.statusCode).toBe(409);
  expect(blocked.body).toContain('source_goal_source_unavailable');
  expect(blocked.body).not.toContain('feed');
  // The planning Agent can still read the follow and write a plan that drops the pinned, vanished Source.
  const saved=(await rows('SELECT policy_json,consent_json FROM source_connections WHERE id=$1',[api]))[0];
  await db.pool.query(`UPDATE source_connections SET policy_json=policy_json||'{"source_egress_class":"external_provider_allowed"}',consent_json=consent_json||'{"allow_external_model_egress":true}' WHERE id=$1`,[api]);
  await db.pool.query(`INSERT INTO space_settings(space_id,retrieval_settings_json) VALUES($1,'{"external_egress_enabled":true}') ON CONFLICT DO NOTHING`,[identity.spaceId]).catch(()=>undefined);
  const call=await agentActions();
  const read=(await call('source.goal.read',{goal_id:goalId})).modelResult as {ok:boolean};
  expect(read.ok).toBe(true);
  await db.pool.query('UPDATE source_connections SET policy_json=$2,consent_json=$3 WHERE id=$1',[api,saved.policy_json,saved.consent_json]);
  const revision=(await rows('SELECT revision FROM source_goals WHERE id=$1',[goalId]))[0].revision as number;
  await expect(service.writeVersion(identity,{goal_id:goalId,expected_revision:revision,plan:plan([specs[1]!])},runId)).resolves.toMatchObject({revision:revision+1});
  // Pinning a vanished Source again is refused; undoing the pin (back to none) is not.
  const undo=await post(`/api/v1/sources/goals/${goalId}/source-changes/${pinId}/undo`,{});
  expect(undo.statusCode,undo.body).toBe(200);
  const undoId=(undo.json().data as {change_id:string}).change_id;
  const again=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'pinned',expected_change_id:undoId});
  expect(again.statusCode).toBe(404);
  // An id this follow never used cannot be probed through the narrowing path.
  const probe=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:'no-such-source',preference:'excluded',expected_change_id:null});
  expect(probe.statusCode).toBe(404);
  // Excluding it is the safe release: resume no longer needs it, and it is never collected.
  const exclude=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'excluded',expected_change_id:undoId});
  expect(exclude.statusCode,exclude.body).toBe(200);
  const resumed=await post(`/api/v1/sources/goals/${goalId}/resume`,{version_id:v.id});
  expect(resumed.statusCode,resumed.body).toBe(200);
  const before=await runsFor(feed);
  await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL WHERE goal_id=$1`,[goalId]);
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  expect(await runsFor(feed)).toBe(before);
  expect(await runsFor(api)).toBeGreaterThan(0);
 });

 it('keeps Agent and person choices inside the follow: a repair Run only its binding, no other Project’s Source, pins re-verified on undo',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  // A repair Run bound to the feed's binding may adjust that Source only.
  const binding=(await rows('SELECT id FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2',[goalId,feed]))[0].id;
  await db.pool.query(`UPDATE runs SET contract_snapshot_json=$2 WHERE id=$1`,[runId,{workflow_input_json:{source_goal:{goal_id:goalId,purpose:'repair',binding_id:binding}}}]);
  const call=await agentActions();
  await expect(call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:api,action:'exclude',reason:'x'})).rejects.toMatchObject({message:'source_goal_source_not_in_repair'});
  expect((await call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:feed,action:'exclude',reason:'Broken parser'})).modelResult).toMatchObject({result:{status:'applied'}});
  // A person's later choice is not overwritten by the Agent: the person's exclusion stays and the Agent cannot restore it.
  const latest=(await rows('SELECT id FROM source_goal_source_changes WHERE goal_id=$1 ORDER BY seq DESC LIMIT 1',[goalId]))[0].id;
  const person=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:feed,preference:'excluded',reason:'I decided',expected_change_id:latest});
  expect(person.statusCode,person.body).toBe(200);
  await expect(call('source.goal.source_adjust',{goal_id:goalId,source_connection_id:feed,action:'restore',reason:'x'})).rejects.toMatchObject({message:'source_goal_source_person_choice'});
  // Another Project's Source cannot be pinned or excluded for this personal follow, so it never shows under that Source.
  const project=randomUUID();
  await db.pool.query(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Lab','active',now(),now())`,[project,identity.spaceId,identity.userId]);
  await seedProjectMainlineRoom(db.pool,{space:identity.spaceId,project,owner:identity.userId,title:'Lab',now:new Date().toISOString()});
  await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`,[spare,project]);
  for(const preference of ['excluded','pinned']){
   const out=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:spare,preference,expected_change_id:null});
   expect(out.statusCode).toBe(409);
   expect(out.body).toContain('source_goal_source_out_of_scope');
  }
  expect((await sources()).sources.find(s=>s.source_connection_id===spare)!.follows).toEqual([]);
  // Undo that would bring back a pin re-checks scope: a pin made in scope cannot be restored once the Source left it.
  await db.pool.query(`UPDATE source_connections SET project_id=NULL WHERE id=$1`,[spare]);
  const pin=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:spare,preference:'pinned',expected_change_id:null});
  expect(pin.statusCode,pin.body).toBe(200);
  const clear=await post(`/api/v1/sources/goals/${goalId}/source-preferences`,{source_connection_id:spare,preference:'none',expected_change_id:(pin.json().data as {change_id:string}).change_id});
  expect(clear.statusCode,clear.body).toBe(200);
  await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`,[spare,project]);
  const undo=await post(`/api/v1/sources/goals/${goalId}/source-changes/${(clear.json().data as {change_id:string}).change_id}/undo`,{});
  expect(undo.statusCode).toBe(409);
  expect(undo.body).toContain('source_goal_source_out_of_scope');
 });

 it('re-checks the choice at claim time, and concurrent ticks claim each binding once',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  // While this tick collects its first Source, the person excludes the other one for this follow.
  let excludedNow:string|null=null;
  beforeExecute=async connection=>{
   if(excludedNow)return;
   excludedNow=connection===feed?api:feed;
   await db.pool.query(`INSERT INTO source_goal_source_changes(id,space_id,goal_id,source_connection_id,preference,previous_preference,actor_kind,actor_user_id,reason) VALUES($1,$2,$3,$4,'excluded','none','person',$5,'mid-tick')`,[randomUUID(),identity.spaceId,goalId,excludedNow,identity.userId]);
  };
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  expect(await runsFor(excludedNow!)).toBe(0);
  const kept=excludedNow===feed?api:feed;
  expect(await runsFor(kept)).toBe(1);
  // Two ticks of the follow at once: the lease admits one collection of the included Source, none of the excluded one.
  beforeExecute=async()=>{await new Promise(resolve=>setTimeout(resolve,50));};
  await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL`);
  await Promise.all([runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor),runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor)]);
  expect(await runsFor(kept)).toBe(2);
  expect(await runsFor(excludedNow!)).toBe(0);
 });

 it('reports only real stops, clears the notice on recovery so the same failure notifies again, and notifies a reconciliation stop',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  const live=async()=>rows(`SELECT payload_json FROM activity_records WHERE payload_json->>'pointer_type'='following_source_failed' AND status<>'archived'`);
  const tick=async()=>{await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL WHERE goal_id=$1`,[goalId]);await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);};
  // A parser failure with repair attempts left is not a stop: no notice while the automatic repair is due.
  failWith[feed]='source_parser_failed';
  await tick();
  const repairState=(await rows('SELECT status FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2',[goalId,feed]))[0].status as string;
  if(repairState==='paused')expect((await live()).map(r=>r.payload_json.error)).toEqual(['source_parser_failed']);
  else expect(await live()).toEqual([]);
  // A real stop notifies once; collecting again retires it; the same stop later notifies again.
  await db.pool.query(`UPDATE source_goal_bindings SET status='active',repair_attempts=0 WHERE goal_id=$1`,[goalId]);
  await db.pool.query(`UPDATE activity_records SET status='archived' WHERE payload_json->>'pointer_type'='following_source_failed'`);
  failWith[feed]='source_contract_refused';
  await tick();
  expect((await live()).map(r=>r.payload_json.error)).toEqual(['source_contract_refused']);
  delete failWith[feed];
  await db.pool.query(`UPDATE source_goal_bindings SET status='active' WHERE goal_id=$1`,[goalId]);
  await tick();
  expect(await live()).toEqual([]);
  failWith[feed]='source_contract_refused';
  await tick();
  expect((await live()).map(r=>r.payload_json.error)).toEqual(['source_contract_refused']);
  // Resuming the follow retires the notice too.
  expect((await post(`/api/v1/sources/goals/${goalId}/pause`,{})).statusCode).toBe(200);
  await db.pool.query(`UPDATE source_goal_bindings SET status='active' WHERE goal_id=$1`,[goalId]);
  const version=(await rows('SELECT active_version_id FROM source_goals WHERE id=$1',[goalId]))[0].active_version_id;
  expect((await post(`/api/v1/sources/goals/${goalId}/resume`,{version_id:version})).statusCode).toBe(200);
  expect(await live()).toEqual([]);
  // A reconciliation that must pause the Source (its authority gone before materializing) notifies as a stop.
  const binding=(await rows('SELECT * FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2',[goalId,api]))[0];
  await db.pool.query(`UPDATE source_goal_bindings SET status='collecting' WHERE id=$1`,[binding.id]);
  await db.pool.query(`INSERT INTO source_goal_runs(id,space_id,goal_id,binding_id,version_id,status,result_json,started_at) VALUES($1,$2,$3,$4,$5,'accepted',$6,now())`,
   [randomUUID(),identity.spaceId,goalId,binding.id,version,{native_run_id:randomUUID(),spec:binding.spec_json,binding_revision:binding.revision,accepted_output:{contract_version:'custom_source.handler_output.v1',items:[]}}]);
  await db.pool.query(`UPDATE source_connections SET deleted_at=now() WHERE id=$1`,[api]);
  const {reconcileNativeSearch}=await import('../src/modules/sources/goals/nativeSearchResults.js');
  await reconcileNativeSearch(db.pool,config,goalId);
  expect((await rows('SELECT status FROM source_goal_bindings WHERE id=$1',[binding.id]))[0].status).toBe('paused');
  expect((await live()).map(r=>[r.payload_json.source_connection_id,r.payload_json.error])).toEqual([[api,'source_authority_revoked']]);
 });

 it('notifies every repair and authority stop once, to the topic owner only while they still belong to the Space',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  const [feed,api]=[specs[0]!.source_connection_id,specs[1]!.source_connection_id];
  const live=async()=>(await rows(`SELECT payload_json FROM activity_records WHERE payload_json->>'pointer_type'='following_source_failed' AND status<>'archived' ORDER BY created_at`)).map(r=>[r.payload_json.source_connection_id,r.payload_json.error]);
  const binding=async(id:string)=>(await rows('SELECT * FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2',[goalId,id]))[0];
  const budget=(await rows('SELECT budget_json FROM source_goals WHERE id=$1',[goalId]))[0].budget_json.repair_attempts as number;
  const {SourceGoalRepairService}=await import('../src/modules/sources/goals/repair.js');
  // 1. A repair candidate whose retry window ran out (timed out) stops the Source: one notice.
  const b=await binding(feed);
  await db.pool.query(`UPDATE source_goal_bindings SET status='repairing',retry_at=now() WHERE id=$1`,[b.id]);
  await db.pool.query(`INSERT INTO source_goal_repairs(id,space_id,binding_id,base_revision,candidate_json,created_by_run_id,status,validation_json) VALUES($1,$2,$3,$4,$5,$6,'pending',$7)`,
   [randomUUID(),identity.spaceId,b.id,b.revision,b.spec_json,runId,{retry_expires_at:new Date(Date.now()-1000).toISOString()}]);
  await new SourceGoalRepairService(db.pool,config,executor).retryPending(identity,goalId);
  expect((await binding(feed)).status).toBe('paused');
  expect(await live()).toEqual([[feed,'source_repair_timeout']]);
  // 2. A repair Run that ended with no candidate and no attempt left stops it too (worker reconciliation); the same
  // Source already stopped is not announced twice.
  await db.pool.query(`UPDATE source_goal_bindings SET status='repairing',repair_attempts=$2 WHERE id=$1`,[b.id,budget]);
  await db.pool.query(`UPDATE runs SET status='succeeded',contract_snapshot_json=$2 WHERE id=$1`,[runId,{workflow_input_json:{source_goal:{goal_id:goalId,purpose:'repair',binding_id:b.id}}}]);
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  expect((await binding(feed)).status).toBe('paused');
  expect((await rows(`SELECT count(*)::int AS n FROM activity_records WHERE payload_json->>'pointer_type'='following_source_failed'`))[0].n).toBe(1);
  await db.pool.query(`UPDATE activity_records SET status='archived' WHERE payload_json->>'pointer_type'='following_source_failed'`);
  await db.pool.query(`UPDATE source_goal_bindings SET status='repairing',repair_attempts=$2 WHERE id=$1`,[b.id,budget]);
  await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
  expect(await live()).toEqual([[feed,'source_repair_exhausted']]);
  // 3. Calibration finding the Source's authority revoked pauses and notifies once.
  await db.pool.query(`UPDATE activity_records SET status='archived' WHERE payload_json->>'pointer_type'='following_source_failed'`);
  await db.pool.query(`UPDATE source_goal_bindings SET status='repair_required',retry_at=now()+interval '1 hour' WHERE goal_id=$1 AND source_connection_id=$2`,[goalId,api]);
  await db.pool.query(`UPDATE source_connections SET deleted_at=now() WHERE id=$1`,[api]);
  const {checkRepairCalibration}=await import('../src/modules/sources/goals/calibration.js');
  const goalRow=(await rows('SELECT * FROM source_goals WHERE id=$1',[goalId]))[0] as never;
  await checkRepairCalibration(db.pool,config,identity,goalRow,undefined,true);
  await checkRepairCalibration(db.pool,config,identity,goalRow,undefined,true);
  expect((await binding(api)).status).toBe('paused');
  expect(await live()).toEqual([[api,'source_authority_revoked']]);
  // 4. An owner who left the Space is told nothing: the notice would name a topic they can no longer read.
  await db.pool.query(`UPDATE activity_records SET status='archived' WHERE payload_json->>'pointer_type'='following_source_failed'`);
  await db.pool.query(`UPDATE source_connections SET deleted_at=NULL WHERE id=$1`,[api]);
  await db.pool.query(`UPDATE source_goal_bindings SET status='repair_required' WHERE goal_id=$1 AND source_connection_id=$2`,[goalId,api]);
  await db.pool.query(`UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2`,[identity.spaceId,identity.userId]);
  await checkRepairCalibration(db.pool,config,identity,goalRow,undefined,true);
  expect((await binding(api)).status).toBe('paused');
  expect(await live()).toEqual([]);
 });

 it('applies a Project scope and a single-Source detail in the read itself, and pages past any ceiling by keyset',async ctx=>{
  if(!db.available)return ctx.skip();
  await follow();
  const project=randomUUID();
  await db.pool.query(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Lab','active',now(),now())`,[project,identity.spaceId,identity.userId]);
  await seedProjectMainlineRoom(db.pool,{space:identity.spaceId,project,owner:identity.userId,title:'Lab',now:new Date().toISOString()});
  await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`,[spare,project]);
  const get=async(query:string)=>{const r=await app.inject({method:'GET',url:`/api/v1/me/information-center/sources${query}`});return r;};
  const scoped=await get(`?space_id=${identity.spaceId}&project_id=${project}`);
  expect(scoped.statusCode,scoped.body).toBe(200);
  expect((scoped.json() as InformationSourceList).sources.map(s=>s.source_connection_id)).toEqual([spare]);
  const one=await get(`?source_connection_id=${specs[0]!.source_connection_id}`);
  expect((one.json() as InformationSourceList).sources.map(s=>s.source_connection_id)).toEqual([specs[0]!.source_connection_id]);
  // Another member reads the Project but not the owner's private Source: nothing, never the global list.
  await seedSpaceMember(db.pool,{space:identity.spaceId,user:MEMBER});
  __setAuthIdentityForTests({spaceId:identity.spaceId,userId:MEMBER});
  const member=await get(`?space_id=${identity.spaceId}&project_id=${project}`);
  expect(member.statusCode===404||(member.json() as InformationSourceList).sources.length===0).toBe(true);
  // Once out of the Space, the scope is refused outright.
  await db.pool.query(`UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2`,[identity.spaceId,MEMBER]);
  expect((await get(`?space_id=${identity.spaceId}&project_id=${project}`)).statusCode).toBe(404);
  __setAuthIdentityForTests(identity);
  expect((await get(`?project_id=${project}`)).statusCode).toBe(422);
  expect((await get(`?cursor=broken`)).statusCode).toBe(422);
  expect((await get(`?cursor=${Buffer.from(JSON.stringify({s:"a\u0000",n:"",i:"b"})).toString("base64url")}`)).statusCode).toBe(422);
  // One Source per page: every Source exactly once, in a stable order, the last page without a cursor.
  const seen:string[]=[];let cursor:string|null=null;
  for(let page=0;page<10;page++){
   const r=await get(`?limit=1${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`);expect(r.statusCode,r.body).toBe(200);
   const body=r.json() as InformationSourceList;seen.push(...body.sources.map(s=>s.source_connection_id));cursor=body.next_cursor;
   expect(body.truncated).toBe(cursor!==null);
   if(!cursor)break;
  }
  const all=(await sources()).sources.map(s=>s.source_connection_id);
  expect(seen).toEqual(all);
  expect(new Set(seen).size).toBe(3);
 });

 it('queues the body extraction from a real follow collection, and the extracted original reaches the Library',async ctx=>{
  if(!db.available)return ctx.skip();
  const upstream=await startMockUpstream((_request,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end('<html><body><article><h1>Robotics call</h1><p>Submissions close on 3 April 2027.</p></article></body></html>');});
  try{
   // A public Source whose current policy keeps full text (what extraction needs), as the Library test prepares it.
   const page=await makeSource('page');
   await db.pool.query(`UPDATE source_connections SET capture_policy='extract_text',policy_json=policy_json||'{"retention_policy":"full_text"}'::jsonb,consent_json=jsonb_set(COALESCE(consent_json,'{}'::jsonb),'{subject_user_ids}',to_jsonb(ARRAY[$2::text])) WHERE id=$1`,[page.source_connection_id,identity.userId]);
   envelope={retention_policy:'full_text',capture_policy:'extract_text',origins:[new URL(upstream.baseUrl).origin]};
   data[page.source_connection_id]=[item('call',`${upstream.baseUrl}/call`)];
   await follow([page]);
   await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
   const jobs=await rows(`SELECT id,job_type,status,metadata_json FROM extraction_jobs WHERE connection_id=$1`,[page.source_connection_id]);
   expect(jobs).toEqual([expect.objectContaining({job_type:'extract_text',status:'pending',metadata_json:expect.objectContaining({created_by:'source_goal_collection',goal_id:goalId})})]);
   // A repeated check does not queue it twice.
   await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL WHERE goal_id=$1`,[goalId]);
   await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);
   expect(await rows(`SELECT id FROM extraction_jobs WHERE connection_id=$1`,[page.source_connection_id])).toHaveLength(1);
   const {SourceExtractionWorker}=await import('../src/modules/sources/extractionWorker.js');
   expect((await new SourceExtractionWorker(db.pool,config,fixtureServerGuard).runPendingJob(jobs[0].id,identity.spaceId)).status).toBe('succeeded');
   const library=await app.inject({method:'GET',url:'/api/v1/me/information-library'});
   expect(library.statusCode,library.body).toBe(200);
   expect((library.json() as {entries:Array<{title:string}>}).entries.map(e=>e.title)).toEqual(['Robotics call']);
  }finally{await upstream.close();}
 });
});
