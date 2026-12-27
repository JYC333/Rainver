import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {SourceGoalBindingSpec,SourceGoalPlan} from '@rainver/protocol';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedCustomSourceWorld,upsertCustomSourceSpacePolicy} from './support/customSourceWorld.js';
import {seedRun} from './support/domainSeeds.js';
import {sourcePolicyEnvelope} from './support/customSourceFixtures.js';
import {buildModuleServer} from './support/moduleServer.js';
import {startMockUpstream} from './support/mockUpstream.js';
import {fixtureServerGuard} from './support/outboundGuard.js';
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import {SourceRecipeCreateService} from '../src/modules/sources/sourceRecipes/recipeCreateService.js';
import {SourceRecipeDryRunService} from '../src/modules/sources/sourceRecipes/recipeDryRunService.js';
import {SourceGoalService,type GoalExecutionPort} from '../src/modules/sources/goals/service.js';
import {runSourceGoalTick} from '../src/modules/sources/goals/worker.js';
import {informationCenterModule} from '../src/modules/informationCenter/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {registerInformationAlertDispatch} from '../src/modules/informationCenter/alerts/dispatch.js';
import type {TopicSignals} from '../src/modules/sources/goals/topicJudgment.js';

/**
 * Real-PostgreSQL journey of Information Center alerts through the one collection pipeline, with a local upstream
 * and a fixture collector (no outside network, no model): a new follow's baseline never alerts; a later collection
 * alerts an explicit keyword rule and a proactive deadline (the topic owner), while an ordinary result only enters
 * Recommended; lowering and resetting recommendation preferences changes nothing; an important change alerts once;
 * quiet hours hold an ordinary alert but let an urgent one through; a backfill never alerts; a paused rule and a
 * stopped follow withdraw what waits; the collected originals reach the Information Library through the queued
 * extraction and stay searchable and readable after the follow stops. Delivery is the real `information_alert_dispatch`
 * Job into the Inbox, generic words only.
 */
const db=useTestDatabase(import.meta.filename,{max:8});
const identity={spaceId:'alerts-space',userId:'alerts-owner'};
let config:ServerConfig,root:string,runId:string,service:SourceGoalService,goalId:string,profile:string,app:ReturnType<typeof buildModuleServer>;
let spec:SourceGoalBindingSpec;let items:unknown[];let history:unknown[];let signals:TopicSignals|null;let origin='';
const executor:GoalExecutionPort={async execute(_identity,_goal,s,cursor){
 const backfill=(cursor as {__goal_history?:boolean}).__goal_history===true;
 return {output:{contract_version:'custom_source.handler_output.v1',items:backfill?history:items},topicSignals:backfill?null:signals,fixture:{responses:[]},source_kind:s.reason,
  cursor:backfill?{...cursor,history_window:{exhausted:true}}:{...cursor,watermark:'2026-10-26T00:00:00Z'},filesRoot:root,
  envelope:sourcePolicyEnvelope({allowed_network_origins:['https://fixture.test',origin],retention_policy:'full_text',capture_policy:'extract_text'}),cleanup:async()=>{}};}};
const rows=async(sql:string,params:unknown[]=[])=>(await db.pool.query(sql,params)).rows;
const post=async(url:string,payload:object)=>{const r=await app.inject({method:'POST',url,payload,headers:{'idempotency-key':randomUUID()}});expect(r.statusCode,r.body).toBeLessThan(300);return r.json().data;};
const get=async(url:string)=>{const r=await app.inject({method:'GET',url});expect(r.statusCode,r.body).toBe(200);return r.json();};
const entry=(id:string,title:string,published:string)=>({external_id:id,title,source_uri:`${origin}/${id}`,published_at:published,snapshots:[],evidence:[]});
/** One scheduled check of the follow, as the collection scheduler runs it. */
const collect=async()=>{await db.pool.query(`UPDATE source_goal_bindings SET retry_at=NULL WHERE goal_id=$1`,[goalId]);await runSourceGoalTick(db.pool,config,goalId,identity.spaceId,executor);};
const deliveries=async()=>(await rows(`SELECT d.id,d.basis,d.reason,d.priority,d.status,d.withdrawn_reason,d.dedupe_key,si.title FROM information_alert_deliveries d JOIN source_items si ON si.id=d.source_item_id ORDER BY d.created_at,si.title`)) as {id:string;basis:string;reason:string;priority:string;status:string;withdrawn_reason:string|null;dedupe_key:string;title:string}[];
/** Runs the queued dispatch Jobs, as the Job worker does. */
async function dispatchAll(){
 const registry=new JobHandlerRegistry();registerInformationAlertDispatch(registry,config);
 const worker=new JobWorker(new PgJobQueueRepository(db.pool),registry,'alerts-test',['information_alert_dispatch']);
 await db.pool.query(`UPDATE jobs SET scheduled_at='2020-01-01T00:00:00Z' WHERE job_type='information_alert_dispatch' AND status='pending'`);
 for(let i=0;i<20;i++){const r=await worker.processOne();if(!r||r.status==='idle')break;}
}
const inbox=async()=>(await rows(`SELECT title,content,payload_json FROM activity_records WHERE owner_user_id=$1 AND activity_type='operational_alert' AND payload_json->>'pointer_type'='information_alert' ORDER BY created_at`,[identity.userId])) as {title:string;content:string;payload_json:{delivery_id:string}}[];

beforeEach(async()=>{
 if(!db.available)return;
 await resetTables(db.pool,['source_request_quota_state','spaces','users','source_provider_connectors','source_providers','source_connectors','jobs'],{cascade:true});
 await seedCustomSourceWorld(db.pool,identity);
 await db.pool.query(`UPDATE spaces SET type='personal' WHERE id=$1`,[identity.spaceId]);
 root=await mkdtemp(join(tmpdir(),'information-alerts-'));
 config={...loadConfig({}),databaseUrl:db.connectionUri,rainverHome:root,artifactStorageRoot:join(root,'artifacts')};
 await upsertCustomSourceSpacePolicy(db.pool,identity.spaceId,{default_capture_policy:'reference_only',default_retention_policy:'metadata_only',same_envelope_repair_auto_apply:true});
 runId=randomUUID();await seedRun(db.pool,{id:runId,space:identity.spaceId,owner:identity.userId,agent:'goal-agent',version:'goal-agent-version'});
 profile=(await rows(`SELECT id FROM agent_runtime_profiles WHERE agent_id='goal-agent'`))[0].id;
 service=new SourceGoalService(db.pool,config,executor);
 goalId=(await service.create(identity,{intent:'Follow robotics research and calls',includes:[],agent_id:'goal-agent',runtime_profile_id:profile})).id;
 await db.pool.query(`UPDATE runs SET instructed_by_user_id=$2,contract_snapshot_json=$3 WHERE id=$1`,[runId,identity.userId,{workflow_input_json:{source_goal:{goal_id:goalId,purpose:'explore'}}}]);
 const creator=new SourceRecipeCreateService(db.pool,config);
 const made=await creator.createSource(identity,{name:'calls',endpoint_url:'https://fixture.test/calls',fetch_frequency:'manual',source_type:'rss',capture_policy:'reference_only',retention_policy:'metadata_only'});
 await new SourceRecipeDryRunService(db.pool,config).dryRunRecipeVersion(identity,made.connection.id,{recipe_version_id:made.recipe_version.id,fixture_content:`<rss><channel><item><title>Robotics calls</title><guid>calls</guid><link>https://fixture.test/calls</link><pubDate>Mon, 26 Oct 2026 00:00:00 GMT</pubDate></item></channel></rss>`});
 await creator.activateRecipe(identity,made.connection.id,{recipe_version_id:made.recipe_version.id});
 // A public Source whose current policy keeps full text, so the collection queues each original's extraction.
 await db.pool.query(`UPDATE source_connections SET capture_policy='extract_text',policy_json=policy_json||'{"retention_policy":"full_text"}'::jsonb,consent_json=jsonb_set(COALESCE(consent_json,'{}'::jsonb),'{subject_user_ids}',to_jsonb(ARRAY[$2::text])) WHERE id=$1`,[made.connection.id,identity.userId]);
 spec={source_connection_id:made.connection.id,source_channel_id:made.connection.source_channel_id,reason:'calls',supports_history:true,implementation:{kind:'connector'}} as SourceGoalBindingSpec;
 items=[];history=[];signals=null;
 app=buildModuleServer(config,[informationCenterModule,systemActionsModule]);
 __setAuthIdentityForTests(identity);
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app?.close();if(root)await rm(root,{recursive:true,force:true});});

describe('Information Center alerts through the collection pipeline (real PG)',()=>{
 it('follow → collect → Library → Recommended; rules first, urgent proactive, one alert per change, quiet hours, no backfill, withdrawn on pause and stop',async ctx=>{
  if(!db.available)return ctx.skip();
  const upstream=await startMockUpstream((request,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end(`<html><body><article><h1>${request.url}</h1><p>Robotics call text for ${request.url}. Grant applications welcome.</p></article></body></html>`);});
  origin=upstream.baseUrl;
  try{
   // An explicit keyword rule before the follow's first collection: its baseline alerts nothing.
   const keyword=(await post('/api/v1/me/information-center/alerts/rules',{kind:'keyword',keyword:'grant'})).rule;
   expect(keyword).toMatchObject({kind:'keyword',status:'active',keyword:'grant',available:true});
   const plan:SourceGoalPlan={title:'Robotics calls',summary:'Calls and grants',sources:[spec],limitations:[]};
   const v=await service.writeVersion(identity,{goal_id:goalId,expected_revision:0,plan},runId);
   await service.follow(identity,goalId,{version_id:v.id,idempotency_key:'first'});
   items=[entry('lab','Robotics grant lab opens','2026-10-20T00:00:00Z')];
   await collect();
   expect(await deliveries()).toEqual([]);

   // A later check: the keyword rule alerts its match; a deadline within a week alerts the owner proactively (high);
   // an ordinary new paper only enters Recommended.
   items=[...items,entry('paper','Robotics paper','2026-10-27T00:00:00Z'),entry('grant','Robotics grant call','2026-10-28T00:00:00Z'),
    entry('workshop',`Robotics workshop: submissions close ${new Date(Date.now()+3*86_400_000).toISOString().slice(0,10)}`,'2026-10-29T00:00:00Z')];
   await collect();
   let d=await deliveries();
   expect(d.map(x=>[x.title,x.basis,x.reason,x.priority,x.status])).toEqual([
    ['Robotics grant call','rule','keyword','normal','queued'],
    [expect.stringContaining('Robotics workshop'),'proactive','deadline','high','queued'],
   ]);
   const recommended=(await get('/api/v1/me/information-center/items')).items.map((i:{title:string})=>i.title);
   expect(recommended).toContain('Robotics paper');
   await dispatchAll();
   d=await deliveries();
   expect(d.every(x=>x.status==='sent')).toBe(true);
   // The Inbox gets one generic pointer per alert: no title, address or topic in what it says.
   const notices=await inbox();
   expect(notices.map(n=>n.title).sort()).toEqual(['New information matching your alert','Urgent information for you']);
   expect(JSON.stringify(notices)).not.toMatch(/grant call|workshop|paper|http/i);
   let overview=await get('/api/v1/me/information-center/alerts');
   expect(overview.alerts.map((a:{title:string})=>a.title)).toEqual(expect.arrayContaining(['Robotics grant call']));
   expect(overview.settings).toMatchObject({proactive:true,channels:{in_app:true,wechat:false,email_available:false}});

   // Lowering the topic and marking the result "Not interested", then resetting, never touches alerts.
   await post('/api/v1/me/information-center/recommendations/preferences',{target:'topic',space_id:identity.spaceId,id:goalId,setting:'less'});
   await post('/api/v1/me/information-center/recommendations/reset',{confirm:true});
   items=[...items,entry('grant2','Robotics grant round two','2026-10-30T00:00:00Z')];
   await collect();
   expect((await deliveries()).find(x=>x.title==='Robotics grant round two')).toMatchObject({basis:'rule',status:'queued'});
   await dispatchAll();

   // An important change: alerted once by an explicit rule; the same evidence again adds nothing.
   await post('/api/v1/me/information-center/alerts/rules',{kind:'important_change'});
   signals={items:{[`${origin}/paper`]:{judgment:{importance:'important',reason:'Core topic'},change:{kind:'release',evidence_url:`${origin}/paper/notes`}}}};
   await collect();
   const changes=(await deliveries()).filter(x=>x.dedupe_key.startsWith('change:'));
   expect(changes.map(x=>[x.title,x.reason])).toEqual([['Robotics paper','important_change']]);
   await collect();
   expect((await deliveries()).filter(x=>x.dedupe_key.startsWith('change:'))).toHaveLength(1);
   // A genuinely different later change of the same result (new evidence) alerts again, once.
   signals={items:{[`${origin}/paper`]:{judgment:{importance:'important',reason:'Core topic'},change:{kind:'update',evidence_url:`${origin}/paper/erratum`}}}};
   await collect();
   await collect();
   expect((await deliveries()).filter(x=>x.dedupe_key.startsWith('change:')).map(x=>[x.title,x.reason])).toEqual([['Robotics paper','important_change'],['Robotics paper','important_change']]);
   await dispatchAll();

   // Quiet hours now: an ordinary match waits until they end; an urgent one is let through.
   const hhmm=(offset:number)=>new Date(Date.now()+offset).toISOString().slice(11,16);
   await post('/api/v1/me/information-center/alerts/settings',{quiet_hours:{enabled:true,start:hhmm(-3_600_000),end:hhmm(3_600_000),time_zone:'UTC'}});
   signals=null;
   items=[...items,entry('grant3','Robotics grant round three','2026-10-31T00:00:00Z'),
    entry('hack',`Robotics hackathon registration ends ${new Date(Date.now()+86_400_000).toISOString().slice(0,10)}`,'2026-11-01T00:00:00Z')];
   await collect();
   await dispatchAll();
   d=await deliveries();
   expect(d.find(x=>x.title==='Robotics grant round three')).toMatchObject({status:'held'});
   expect(d.find(x=>x.title.startsWith('Robotics hackathon'))).toMatchObject({status:'sent',priority:'high'});
   const held=(await rows(`SELECT due_at FROM information_alert_deliveries d JOIN source_items si ON si.id=d.source_item_id WHERE si.title='Robotics grant round three'`))[0];
   expect(Date.parse(held.due_at)).toBeGreaterThan(Date.now());

   // A backfill of earlier material matching the rule never alerts.
   history=[entry('old-grant','Robotics grant archive','2026-09-15T00:00:00Z')];
   await db.pool.query(`UPDATE source_goal_bindings SET gaps_json=$2 WHERE goal_id=$1`,[goalId,JSON.stringify([{from:{watermark:'2026-09-01T00:00:00Z'},at:'2026-10-01T00:00:00Z',reason:'source_watermark_recovered',recoverable:true}])]);
   await collect();
   expect((await rows(`SELECT 1 FROM source_goal_items gi JOIN source_items si ON si.id=gi.source_item_id WHERE si.title='Robotics grant archive'`))).toHaveLength(1);
   expect((await deliveries()).find(x=>x.title==='Robotics grant archive')).toBeUndefined();

   // Pausing the rule withdraws what it queued and stops new matches; resuming lets new ones through again.
   await post('/api/v1/me/information-center/alerts/settings',{quiet_hours:{enabled:false,start:'22:00',end:'07:00',time_zone:'UTC'}});
   items=[...items,entry('grant4','Robotics grant round four','2026-11-02T00:00:00Z')];
   await collect();
   await post(`/api/v1/me/information-center/alerts/rules/${keyword.id}`,{status:'paused'});
   expect((await deliveries()).find(x=>x.title==='Robotics grant round four')).toMatchObject({status:'withdrawn',withdrawn_reason:'rule_paused'});
   items=[...items,entry('grant5','Robotics grant round five','2026-11-03T00:00:00Z')];
   await collect();
   expect((await deliveries()).find(x=>x.title==='Robotics grant round five')).toBeUndefined();
   await post(`/api/v1/me/information-center/alerts/rules/${keyword.id}`,{status:'active'});
   items=[...items,entry('grant6','Robotics grant round six','2026-11-04T00:00:00Z')];
   await collect();
   expect((await deliveries()).find(x=>x.title==='Robotics grant round six')).toMatchObject({status:'queued'});

   // The collection queued each original's extraction; running them retains the public originals in the Library.
   const {SourceExtractionWorker}=await import('../src/modules/sources/extractionWorker.js');
   const extractor=new SourceExtractionWorker(db.pool,config,fixtureServerGuard);
   for(const job of await rows(`SELECT id FROM extraction_jobs WHERE connection_id=$1 AND job_type='extract_text' AND status='pending' ORDER BY created_at`,[spec.source_connection_id])){
    expect((await extractor.runPendingJob(job.id,identity.spaceId)).status).toBe('succeeded');
   }
   expect(upstream.requests.length).toBeGreaterThan(0);

   // Stopping the follow withdraws what still waits (even a held alert); the retained originals stay searchable and readable.
   await db.pool.query(`UPDATE source_goals SET status='deleted' WHERE id=$1`,[goalId]);
   await db.pool.query(`UPDATE information_alert_deliveries SET status='held' WHERE status='queued'`);
   const waiting=(await rows(`SELECT id FROM information_alert_deliveries WHERE status='held'`)).map(r=>r.id as string);
   expect(waiting.length).toBeGreaterThan(0);
   const {dispatchAlert}=await import('../src/modules/informationCenter/alerts/dispatch.js');
   for(const id of waiting)expect(await dispatchAlert(db.pool,id,identity.userId)).toMatchObject({status:'withdrawn',reason:'follow_stopped'});
   const found=(await get(`/api/v1/me/information-library/search?q=${encodeURIComponent('grant call')}`)).results;
   expect(found.map((r:{title:string})=>r.title)).toContain('Robotics grant call');
   const library=(await get(`/api/v1/me/information-library?q=${encodeURIComponent('Grant applications')}`)).entries as {id:string;title:string}[];
   const kept=library.find(e=>e.title==='Robotics grant call')!;
   expect((await get(`/api/v1/me/information-library/entries/${kept.id}`)).text).toContain('Grant applications welcome.');
   // Nothing alerted is named any more once the follow is gone; it is only counted.
   overview=await get('/api/v1/me/information-center/alerts');
   expect(overview.alerts).toEqual([]);
   expect(overview.hidden_alerts).toBeGreaterThan(0);
  }finally{await upstream.close();}
 });
});
