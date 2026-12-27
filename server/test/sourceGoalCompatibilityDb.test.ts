import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { runtimeConfig } from "./support/runtimeConfig.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import {withDbTransaction} from '../src/modules/routeUtils/common.js';
import {previewNow} from './support/sourceGoalPreview.js';
import {waitForBlockedBy,waitForLockWaiter} from './support/lockWait.js';
import {RuntimeContextContinuityService} from '../src/modules/runtimeContext/continuity/service.js';
import {ExecutionControlSnapshotRepository} from '../src/modules/policy/executionControlSnapshots.js';
import {RuntimeContextPolicyRepository} from '../src/modules/policy/runtimeContextPolicyRepository.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {admitSourceRequest,sourceQuotaGroup} from '../src/modules/sources/sourceRequestQuota.js';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedCustomSourceWorld} from './support/customSourceWorld.js';
import {seedRun,seedSpaceMember} from './support/domainSeeds.js';
import {sourcePolicyEnvelope} from './support/customSourceFixtures.js';
import { type ServerConfig } from '../src/config.js';
import { loadConfig } from "../src/config.js";
import {SourceRecipeCreateService} from '../src/modules/sources/sourceRecipes/recipeCreateService.js';
import {SourceRecipeDryRunService} from '../src/modules/sources/sourceRecipes/recipeDryRunService.js';
import {findLegacyGoal,setLegacyGoalPaused} from '../src/modules/sources/goals/compatibility.js';
import {SourceGoalService,type GoalExecutionPort} from '../src/modules/sources/goals/service.js';
import {SourceGoalConversation} from '../src/modules/sources/goals/conversation.js';
import {SourceChannelService} from '../src/modules/sources/channels/sourceChannelService.js';
import {enqueueDueSourceGoals} from '../src/modules/sources/goals/worker.js';
const db=useTestDatabase(import.meta.filename);const identity={spaceId:'stage3-space',userId:'stage3-owner'};let config:ServerConfig,root:string,channelId:string,connectionId:string,author:string;
const port:GoalExecutionPort={async execute(){return {output:{contract_version:'custom_source.handler_output.v1',items:[{external_id:'preserved',title:'Robotics update',source_uri:'https://fixture.test/article',published_at:'2026-10-27T00:00:00Z',snapshots:[],evidence:[]}]},fixture:{responses:[]},filesRoot:root,envelope:sourcePolicyEnvelope({allowed_network_origins:['https://fixture.test'],capture_policy:'reference_only',retention_policy:'metadata_only'}),source_kind:'feed',cursor:{watermark:'2026-10-27T00:00:00Z'},cleanup:async()=>{}}}};
beforeEach(async()=>{if(!db.available)return;await resetTables(db.pool,['source_request_quota_state','spaces','users','source_provider_connectors','source_providers','source_connectors'],{cascade:true});await seedCustomSourceWorld(db.pool,identity);await db.pool.query(`UPDATE spaces SET type='personal' WHERE id=$1`,[identity.spaceId]);root=await mkdtemp(join(tmpdir(),'stage3-goals-'));config=runtimeConfig({...loadConfig({}),databaseUrl:db.connectionUri,rainverHome:root,artifactStorageRoot:root});author=randomUUID();await seedRun(db.pool,{id:author,space:identity.spaceId,owner:identity.userId,agent:'stage3-agent',version:'stage3-version'});const creator=new SourceRecipeCreateService(db.pool,config);const source=await creator.createSource(identity,{name:'Existing robotics',source_type:'rss',endpoint_url:'https://fixture.test/feed',fetch_frequency:'daily',capture_policy:'reference_only',retention_policy:'metadata_only'});connectionId=source.connection.id;channelId=source.connection.source_channel_id;await new SourceRecipeDryRunService(db.pool,config).dryRunRecipeVersion(identity,connectionId,{recipe_version_id:source.recipe_version.id,fixture_content:'<rss><channel><item><guid>preserved</guid><title>Robotics</title><link>https://fixture.test/article</link></item></channel></rss>'});await creator.activateRecipe(identity,connectionId,{recipe_version_id:source.recipe_version.id});await db.pool.query(`INSERT INTO source_items(id,space_id,connection_id,owner_user_id,created_by_user_id,source_external_id,item_type,title,source_uri,content_hash,content_state,retention_policy,first_seen_at,last_seen_at,created_at,updated_at) VALUES($1,$2,$3,$4,$4,'historic','external_url','Preserved historic item','https://fixture.test/historic','historic-hash','metadata_only','metadata_only',now(),now(),now(),now())`,[randomUUID(),identity.spaceId,connectionId,identity.userId]);await db.pool.query(`INSERT INTO source_channel_item_links(id,space_id,source_channel_id,source_item_id,status,matched_at,created_at,updated_at) SELECT $1,$2,$3,id,'active',now(),now(),now() FROM source_items WHERE connection_id=$4`,[randomUUID(),identity.spaceId,channelId,connectionId]);await db.pool.query(`INSERT INTO source_channel_user_subscriptions(id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at) VALUES($1,$2,$3,$4,'subscribed',true,false,now(),now()) ON CONFLICT(space_id,source_channel_id,user_id) DO NOTHING`,[randomUUID(),identity.spaceId,channelId,identity.userId]);await admitSourceRequest(db.pool,sourceQuotaGroup(identity.userId,'migration-account'),[{window:'day',limit:10}]);await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute',metadata_json=metadata_json||'{"cursor":{"page":"existing-token"},"watermark":{"last_published_at":"2026-10-26T00:00:00Z"}}'::jsonb WHERE task_key=$1`,[channelId]);});
afterEach(async()=>{vi.restoreAllMocks();if(root)await rm(root,{recursive:true,force:true})});
async function snapshot(){const result:Record<string,unknown>={};for(const table of ['source_connections','source_channels','source_items','source_channel_item_links','source_channel_user_subscriptions','source_request_quota_state','scheduler_tasks','extraction_jobs'])result[table]=(await db.pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;return result;}
/** The Channel's own topic in the one collection scheduler, created when the Source was activated. */
async function topicOf(who:{spaceId:string;userId:string},channel:string,chooseAgent=true){const {goal_id}=await findLegacyGoal(db.pool,config,who,channel);if(!goal_id)throw new Error('no channel topic');
 // A Channel topic binds no Agent; planning on it starts from the owner's explicit choice (see 'binds explicit execution').
 if(chooseAgent)await db.pool.query(`UPDATE source_goals SET agent_id='stage3-agent',runtime_profile_id=(SELECT id FROM agent_runtime_profiles WHERE agent_id='stage3-agent' ORDER BY id LIMIT 1) WHERE id=$1 AND agent_id IS NULL`,[goal_id]);
 return {goal:(await db.pool.query('SELECT * FROM source_goals WHERE id=$1',[goal_id])).rows[0]};}
const dueTicks=async()=>(await db.pool.query(`SELECT task_type,task_key FROM scheduler_tasks WHERE status='active' AND next_run_at IS NOT NULL ORDER BY id`)).rows;
async function prepared(){const mapped=await topicOf(identity,channelId);const goal=mapped.goal!;await db.pool.query('UPDATE runs SET instructed_by_user_id=$2,contract_snapshot_json=$3 WHERE id=$1',[author,identity.userId,{workflow_input_json:{source_goal:{goal_id:goal.id,purpose:'explore'}}}]);const service=new SourceGoalService(db.pool,config,port);const version=await service.writeVersion(identity,{goal_id:goal.id,expected_revision:0,plan:{title:'Robotics',summary:'Preserve this source',sources:[{source_connection_id:connectionId,source_channel_id:channelId,reason:'Existing robotics source',supports_history:false,implementation:{kind:'connector'}}],limitations:[]}},author);const preview=await previewNow(service,identity,goal.id,version.id,AbortSignal.timeout(10000));return {goal,service,version,preview};}
it('activation gave the Channel one topic with no Agent; reading it for an old link writes nothing and queues nothing before its time',async ctx=>{if(!db.available)return ctx.skip();const before=await snapshot();expect((before.source_channel_user_subscriptions as unknown[]).length).toBeGreaterThan(0);expect((before.source_channel_item_links as unknown[]).length).toBeGreaterThan(0);const a=await topicOf(identity,channelId,false);const b=await topicOf(identity,channelId,false);expect(a.goal.id).toBe(b.goal.id);expect(a.goal).toMatchObject({agent_id:null,runtime_profile_id:null,active_version_id:null,status:'running',legacy_channel_id:channelId});expect(a.goal.compatibility_json).toMatchObject({scheduler_owner:'legacy',collector:'channel'});expect((await db.pool.query('SELECT count(*)::int n FROM source_goals')).rows[0].n).toBe(1);expect(await dueTicks()).toEqual([{task_type:'source_goal_tick',task_key:a.goal.id}]);expect(await snapshot()).toEqual(before);await enqueueDueSourceGoals(db.pool,config);expect((await db.pool.query(`SELECT count(*)::int n FROM jobs WHERE job_type='source_goal_tick'`)).rows[0].n).toBe(0);expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0)});
it('transfers exactly one schedule only after fresh confirmation, guards legacy job writers, and after the Following is deleted only the owner gives the Channel a fresh schedule',async ctx=>{if(!db.available)return ctx.skip();const before=await snapshot();const {goal,service,version}=await prepared();expect(await dueTicks()).toEqual([{task_type:'source_goal_tick',task_key:goal.id}]);await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'start'});expect((await dueTicks()).map(t=>t.task_type)).toEqual(['source_goal_tick']);await expect(new SourceChannelService(db.pool,config).scan(identity,channelId)).rejects.toMatchObject({statusCode:409});await expect(db.pool.query(`INSERT INTO extraction_jobs(id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES($1,$2,$3,'connection_scan','pending',$4,now())`,[randomUUID(),identity.spaceId,connectionId,{source_channel_id:channelId}])).rejects.toMatchObject({code:'23514'});const scanState=async()=>(await db.pool.query(`SELECT to_jsonb(t) row FROM scheduler_tasks t WHERE task_type='source_channel_scan' AND task_key=$1`,[channelId])).rows;const cursor=await scanState();await service.stop(identity,goal.id,true);expect(await dueTicks()).toEqual([]);await enqueueDueSourceGoals(db.pool,config);expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0);const left=(await db.pool.query('SELECT status,fetch_frequency FROM source_channels WHERE id=$1',[channelId])).rows[0];expect(left).toEqual({status:'active',fetch_frequency:'manual'});await new SourceChannelService(db.pool,config).update(identity,channelId,{fetch_frequency:'daily'});const ticks=await dueTicks();expect(ticks).toHaveLength(1);expect(ticks[0].task_key).not.toBe(goal.id);const fresh=(await db.pool.query('SELECT agent_id,legacy_channel_id,compatibility_json FROM source_goals WHERE id=$1',[ticks[0].task_key])).rows[0];expect(fresh).toMatchObject({agent_id:null,legacy_channel_id:channelId,compatibility_json:expect.objectContaining({scheduler_owner:'legacy'})});expect((await db.pool.query('SELECT status,legacy_channel_id,compatibility_json FROM source_goals WHERE id=$1',[goal.id])).rows[0]).toMatchObject({status:'deleted',legacy_channel_id:null,compatibility_json:expect.objectContaining({released_channel_id:channelId})});const after=await snapshot();expect(after.source_connections).toEqual(before.source_connections);expect(after.source_items).toEqual(before.source_items);expect(after.source_channel_item_links).toEqual(before.source_channel_item_links);expect(after.source_channel_user_subscriptions).toEqual(before.source_channel_user_subscriptions);expect(after.source_request_quota_state).toEqual(before.source_request_quota_state);expect(await scanState()).toEqual(cursor)});
it('refuses handover with an existing admitted job and never changes its scheduler',async ctx=>{if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();await new SourceChannelService(db.pool,config).scan(identity,channelId);const before=await snapshot();await expect(service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'start'})).rejects.toMatchObject({statusCode:409});expect(await snapshot()).toEqual(before)});
it('enforces owner/Space boundaries on the Channel topic lookup',async ctx=>{if(!db.available)return ctx.skip();await expect(topicOf({...identity,spaceId:'other'},channelId)).rejects.toMatchObject({statusCode:404});await expect(topicOf({...identity,userId:'other'},channelId)).rejects.toMatchObject({statusCode:404});expect((await db.pool.query('SELECT count(*)::int n FROM source_goals')).rows[0].n).toBe(1)});
it('uses canonical persisted messages and a single exact-profile Run under replay, rejecting secrets before storage',async ctx=>{if(!db.available)return ctx.skip();const conversation=new SourceGoalConversation(db.pool,config);const g=await conversation.begin(identity,{search_path:'api',intent:'Follow robotics updates'});await expect(conversation.send(identity,g.id,{content:'api_key=THIS_IS_NOT_A_REAL_KEY_123456789',idempotency_key:'secret'})).rejects.toMatchObject({statusCode:422});const [a,b]=await Promise.all([conversation.send(identity,g.id,{content:'Follow robotics updates',idempotency_key:'one'}),conversation.send(identity,g.id,{content:'Follow robotics updates',idempotency_key:'one'})]);expect(a.run_id).toBe(b.run_id);expect((await db.pool.query('SELECT count(*)::int n FROM messages')).rows[0].n).toBe(1);const run=(await db.pool.query('SELECT * FROM runs WHERE id=$1',[a.run_id])).rows[0];expect(run.model_override_json.chat_turn.session_id).toBe(a.session_id);expect(run.requested_runtime_profile_id).toBe(g.runtime_profile_id);expect((await new SourceGoalService(db.pool,config,port).read(identity,g.id)).messages).toHaveLength(1)});
it('a headless goal Run that joins a conversation inherits what the conversation holds, and is not placed in one that needs an isolated launch',async ctx=>{
 if(!db.available)return ctx.skip();
 const conversation=new SourceGoalConversation(db.pool,config);const {PgSessionRepository}=await import('../src/modules/sessions/repository.js');const sessions=new PgSessionRepository(db.pool);
 const {queueSourceGoalAgent}=await import('../src/modules/sources/goals/agent.js');
 const other='stage3-other-owner';
 // An earlier Run of the conversation held another person's private content beside a read of theirs.
 const held=(reads:unknown[])=>({schema_version:1,narrowest_visibility:'private',input_owner_user_ids:[other],non_instructing_owner_user_ids:[other],ordinary_owner_user_ids:[other],personal_memory_grant_ids:[],plugin_reads:reads});
 const join=async(key:string,reads:unknown[],earlierTaint:Record<string,unknown>=held(reads),instructor=identity.userId)=>{
  const g=await conversation.begin(identity,{search_path:'api',intent:`Follow ${key}`});
  const session=await sessions.createSession(identity.spaceId,identity.userId,{title:key,metadata:{source_goal_id:g.id}});
  await db.pool.query('UPDATE source_goals SET session_id=$2 WHERE id=$1',[g.id,session.id]);
  const earlier=randomUUID();await seedRun(db.pool,{id:earlier,space:identity.spaceId,owner:identity.userId,agent:randomUUID(),version:randomUUID()});
  await db.pool.query('UPDATE runs SET session_id=$2,context_taint_json=$3::jsonb,instructed_by_user_id=$4 WHERE id=$1',[earlier,session.id,JSON.stringify(earlierTaint),instructor]);
  await sessions.addMessage(identity.spaceId,identity.userId,session.id,{role:'user',content:`Follow ${key}`,metadata:{source_goal_message_key:key,source_goal_dispatch_pending:true}});
  const admitted=await queueSourceGoalAgent(db.pool,config,identity,g.id,'explore');
  expect((await db.pool.query('SELECT session_id,context_taint_json FROM runs WHERE id=$1',[admitted.run_id])).rows[0]).toEqual({session_id:null,context_taint_json:null});
  return {admitted,goal:g.id,session:session.id,send:()=>conversation.send(identity,g.id,{content:`Follow ${key}`,idempotency_key:key})};
 };
 const joined=await join('inherits',[{plugin_id:'core:gmail',data_class:'sensitive',owner_user_id:other,gmail_scope:{project_id:'p',grant_id:'g'}}]);
 expect((await joined.send()).run_id).toBe(joined.admitted.run_id);
 expect((await db.pool.query('SELECT context_taint_json FROM runs WHERE id=$1',[joined.admitted.run_id])).rows[0].context_taint_json).toMatchObject({
  non_instructing_owner_user_ids:[other],ordinary_owner_user_ids:[other],plugin_reads:[expect.objectContaining({plugin_id:'core:gmail',owner_user_id:other,gmail_scope:{project_id:'p',grant_id:'g'}})]});
 // Late binding weighs the source facts against the joining Run's own instructing person, as creation does: an earlier
 // Run that the other person instructed held their own private content and Memory grant, which binds the goal owner's Run.
 await seedSpaceMember(db.pool,{space:identity.spaceId,user:other});
 const own=await join('own-content',[],{schema_version:1,narrowest_visibility:'private',input_owner_user_ids:[other],non_instructing_owner_user_ids:[],
  ordinary_owner_user_ids:[],ordinary_source_owner_user_ids:[other],personal_memory_grant_ids:['grant-1']},other);
 expect((await own.send()).run_id).toBe(own.admitted.run_id);
 expect((await db.pool.query('SELECT context_taint_json FROM runs WHERE id=$1',[own.admitted.run_id])).rows[0].context_taint_json).toMatchObject({
  non_instructing_owner_user_ids:[other],ordinary_owner_user_ids:[other],personal_memory_grant_ids:['grant-1']});
 // A plugin's sensitive read needs an isolated launch this Run was not admitted with: it stays out of the conversation.
 const isolated=await join('isolated',[{plugin_id:'fixture_plugin',data_class:'sensitive',owner_user_id:other}]);
 // A stable code, so the page shows its fixed recovery (a new topic) rather than a retry that cannot change it.
 await expect(isolated.send()).rejects.toMatchObject({statusCode:409,responseBody:{error:'source_goal_isolated_conversation_required'}});
 // Everything the bind did rolls back: the Run stays unbound and untainted, the message unattached and still pending.
 expect((await db.pool.query('SELECT session_id,context_taint_json,model_override_json FROM runs WHERE id=$1',[isolated.admitted.run_id])).rows[0]).toEqual({session_id:null,context_taint_json:null,model_override_json:null});
 expect((await db.pool.query(`SELECT run_id,metadata_json->>'source_goal_dispatch_pending' AS pending FROM messages WHERE session_id=$1 AND role='user'`,[isolated.session])).rows).toEqual([{run_id:null,pending:'true'}]);
 // A retry is refused the same way and changes nothing.
 await expect(isolated.send()).rejects.toMatchObject({statusCode:409,responseBody:{error:'source_goal_isolated_conversation_required'}});
 expect((await db.pool.query('SELECT session_id FROM runs WHERE id=$1',[isolated.admitted.run_id])).rows[0]).toEqual({session_id:null});
 // Reading the topic again reports that refusal on the submitted message for as long as it lasts, so the page keeps
 // the recovery after a refresh instead of offering a resubmission; nothing is written by the read.
 const service=new SourceGoalService(db.pool,config,port);
 const submitted=async(goal:string)=>((await service.read(identity,goal)).messages??[]).filter(m=>m.role==='user').map(m=>m.metadata_json);
 expect(await submitted(isolated.goal)).toEqual([expect.objectContaining({source_goal_dispatch_pending:true,source_goal_dispatch_failed:true,source_goal_dispatch_error:'source_goal_isolated_conversation_required'})]);
 expect((await db.pool.query(`SELECT metadata_json ? 'source_goal_dispatch_failed' AS stored FROM messages WHERE session_id=$1 AND role='user'`,[isolated.session])).rows).toEqual([{stored:false}]);
 // A message that joined its Run reads as dispatched.
 expect(await submitted(joined.goal)).toEqual([expect.not.objectContaining({source_goal_dispatch_failed:true})]);
 // The read asks the bind's own condition. Once the planning Run has started it can no longer be placed in any
 // conversation: the bind refuses for that cause, not isolation, and the read no longer reports the isolation recovery.
 await db.pool.query(`UPDATE runs SET runtime_profile_id=requested_runtime_profile_id,runtime_profile_selection_source='explicit',runtime_key='claude_code',
  runtime_profile_snapshot_json='{}'::jsonb,status='running',started_at=now() WHERE id=$1`,[isolated.admitted.run_id]);
 expect(await submitted(isolated.goal)).toEqual([expect.not.objectContaining({source_goal_dispatch_failed:true})]);
 const started=await isolated.send().then(()=>null,(error:unknown)=>error as {statusCode?:number;responseBody?:{error?:string}});
 expect(started?.statusCode).toBe(409);
 expect(started?.responseBody?.error).not.toBe('source_goal_isolated_conversation_required');
 // When it has ended nothing blocks the message: the read reports no refusal, so the page offers the resume again.
 await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`,[isolated.admitted.run_id]);
 expect(await submitted(isolated.goal)).toEqual([expect.objectContaining({source_goal_dispatch_pending:true})]);
 expect(await submitted(isolated.goal)).toEqual([expect.not.objectContaining({source_goal_dispatch_failed:true})]);
});
it('deduplicates initial creation by client key and refuses a different intent under that key',async ctx=>{if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const [a,b]=await Promise.all([c.begin(identity,{search_path:'api',intent:'Follow robotics',idempotency_key:'begin'}),c.begin(identity,{search_path:'api',intent:'Follow robotics',idempotency_key:'begin'})]);expect(a.id).toBe(b.id);await expect(c.begin(identity,{search_path:'api',intent:'Different objective',idempotency_key:'begin'})).rejects.toMatchObject({statusCode:409});expect((await db.pool.query('SELECT count(*)::int n FROM source_goals WHERE legacy_channel_id IS NULL')).rows[0].n).toBe(1)});
it('does not expose compatibility goals after source deletion or across a Project ACL boundary',async ctx=>{if(!db.available)return ctx.skip();const m=await topicOf(identity,channelId);const service=new SourceGoalService(db.pool,config,port);await db.pool.query('UPDATE source_connections SET deleted_at=now() WHERE id=$1',[connectionId]);await expect(service.read(identity,m.goal.id)).rejects.toMatchObject({statusCode:404});expect((await service.list(identity)).goals).toEqual([])});
it('uses versioned filters and slower cadence while refusing an unapproved faster budget',async ctx=>{if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();const stored=(await db.pool.query('SELECT plan_json FROM source_goal_versions WHERE id=$1',[version.id])).rows[0].plan_json;expect(stored.intent_snapshot.intent).toBe(goal.intent_json.intent);await db.pool.query('UPDATE source_goal_versions SET plan_json=$2 WHERE id=$1',[version.id,{...stored,filters:{includes:[],excludes:[],excluded_origins:['https://fixture.test']}}]);const excluded=await previewNow(service,identity,goal.id,version.id,AbortSignal.timeout(10000));expect(excluded.complete).toBe(false);expect((excluded.contributions[0] as unknown as {selection:unknown})?.selection).toMatchObject({observed_count:1,filtered_count:1,selected_count:0});await db.pool.query('UPDATE source_goal_versions SET plan_json=$2 WHERE id=$1',[version.id,{...stored,interval_seconds:3600}]);await previewNow(service,identity,goal.id,version.id,AbortSignal.timeout(10000));await expect(service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'too-fast'})).rejects.toMatchObject({statusCode:403})});
it('rejects a secret before initial goal persistence',async ctx=>{if(!db.available)return ctx.skip();await expect(new SourceGoalConversation(db.pool,config).begin(identity,{search_path:'api',intent:'api_key=THIS_IS_NOT_A_REAL_KEY_123456789'})).rejects.toMatchObject({statusCode:422});expect((await db.pool.query('SELECT count(*)::int n FROM source_goals WHERE legacy_channel_id IS NULL')).rows[0].n).toBe(0)});
it('lets several topics follow one Channel independently (ADR 0039 §3), each on its own tick, and preserves the original transfer snapshot on a later plan',async ctx=>{
 if(!db.available)return ctx.skip();const a=await prepared();const b=await a.service.create(identity,{intent:'Robotics',agent_id:a.goal.agent_id,runtime_profile_id:a.goal.runtime_profile_id});await db.pool.query('UPDATE runs SET contract_snapshot_json=$2 WHERE id=$1',[author,{workflow_input_json:{source_goal:{goal_id:b.id,purpose:'explore'}}}]);const bv=await a.service.writeVersion(identity,{goal_id:b.id,expected_revision:0,plan:{title:'Robotics',summary:'Robotics',sources:[{source_connection_id:connectionId,source_channel_id:channelId,reason:'Robotics',supports_history:false,implementation:{kind:'connector'}}],limitations:[]}},author);await previewNow(a.service,identity,b.id,bv.id,AbortSignal.timeout(10000));const results=await Promise.allSettled([a.service.follow(identity,a.goal.id,{version_id:a.version.id,idempotency_key:'a'}),a.service.follow(identity,b.id,{version_id:bv.id,idempotency_key:'b'})]);expect(results.map(r=>r.status)).toEqual(['fulfilled','fulfilled']);expect((await db.pool.query(`SELECT count(*)::int n FROM scheduler_tasks WHERE task_type='source_goal_tick' AND status='active'`)).rows[0].n).toBe(2);
 const followed=(await db.pool.query("SELECT * FROM source_goals WHERE active_version_id IS NOT NULL ORDER BY (compatibility_json->'transfers'->$1->>'joined') NULLS FIRST",[channelId])).rows;expect(followed).toHaveLength(2);
 // The first confirmed took the Channel over; the second joined it without pausing or snapshotting anything new.
 const [owner,joined]=followed;expect(owner.compatibility_json.transfers[channelId].joined).toBeUndefined();expect(joined.compatibility_json.transfers[channelId].joined).toBe(true);
 expect((await db.pool.query('SELECT fetch_frequency FROM source_channels WHERE id=$1',[channelId])).rows[0].fetch_frequency).toBe('manual');
 // Pausing one topic leaves the other's schedule alone; resuming it does not disturb the other either.
 await a.service.stop(identity,joined.id);
 expect((await db.pool.query(`SELECT task_key,status FROM scheduler_tasks WHERE task_type='source_goal_tick' AND task_key=ANY($1::varchar[]) ORDER BY task_key=$2`,[[owner.id,joined.id],owner.id])).rows.map(r=>r.status)).toEqual(['paused','active']);
 await a.service.resume(identity,joined.id,joined.active_version_id);
 expect((await db.pool.query(`SELECT count(*)::int n FROM scheduler_tasks WHERE task_type='source_goal_tick' AND status='active' AND task_key=ANY($1::varchar[])`,[[owner.id,joined.id]])).rows[0].n).toBe(2);
 // Each topic collects on its own run; the shared Channel stores the same item once and each topic keeps its own link to it.
 const {runSourceGoalTick}=await import('../src/modules/sources/goals/worker.js');
 for(const id of [owner.id,joined.id])await runSourceGoalTick(db.pool,config,id,identity.spaceId,port);
 expect((await db.pool.query(`SELECT count(*)::int n FROM source_items WHERE space_id=$1 AND source_external_id='preserved'`,[identity.spaceId])).rows[0].n).toBe(1);
 expect((await db.pool.query(`SELECT goal_id FROM source_goal_items WHERE goal_id=ANY($1::varchar[]) ORDER BY goal_id`,[[owner.id,joined.id]])).rows.map(r=>r.goal_id)).toEqual([owner.id,joined.id].sort());const first=owner.compatibility_json.transfers[channelId];await db.pool.query('UPDATE runs SET contract_snapshot_json=$2 WHERE id=$1',[author,{workflow_input_json:{source_goal:{goal_id:owner.id,purpose:'explore'}}}]);const next=await a.service.writeVersion(identity,{goal_id:owner.id,expected_revision:owner.revision,plan:{title:'Robotics',summary:'Refined robotics',sources:[{source_connection_id:connectionId,source_channel_id:channelId,reason:'Robotics',supports_history:false,implementation:{kind:'connector'}}],limitations:[]}},author);await previewNow(a.service,identity,owner.id,next.id,AbortSignal.timeout(10000));await a.service.follow(identity,owner.id,{version_id:next.id,idempotency_key:'next'});expect((await db.pool.query('SELECT compatibility_json FROM source_goals WHERE id=$1',[owner.id])).rows[0].compatibility_json.transfers[channelId]).toEqual(first);
});
it('recovers a pending message onto an already admitted headless goal Run without another dispatch or budget charge',async ctx=>{
 if(!db.available)return ctx.skip();const conversation=new SourceGoalConversation(db.pool,config);const g=await conversation.begin(identity,{search_path:'api',intent:'Follow robotics'});const {PgSessionRepository}=await import('../src/modules/sessions/repository.js');const sessions=new PgSessionRepository(db.pool);const session=await sessions.createSession(identity.spaceId,identity.userId,{title:'Follow robotics',metadata:{source_goal_id:g.id}});await db.pool.query('UPDATE source_goals SET session_id=$2 WHERE id=$1',[g.id,session.id]);const message=await sessions.addMessage(identity.spaceId,identity.userId,session.id,{role:'user',content:'Follow robotics',metadata:{source_goal_message_key:'interrupted',source_goal_dispatch_pending:true}});const {queueSourceGoalAgent}=await import('../src/modules/sources/goals/agent.js');const admitted=await queueSourceGoalAgent(db.pool,config,identity,g.id,'explore');const resumed=await conversation.send(identity,g.id,{content:'Follow robotics',idempotency_key:'interrupted'});expect(resumed.run_id).toBe(admitted.run_id);expect((await db.pool.query('SELECT session_id FROM runs WHERE id=$1',[resumed.run_id])).rows[0].session_id).toBe(session.id);expect((await db.pool.query('SELECT run_id,metadata_json FROM messages WHERE id=$1',[message!.id])).rows[0]).toMatchObject({run_id:admitted.run_id});expect((await db.pool.query('SELECT agent_attempts FROM source_goals WHERE id=$1',[g.id])).rows[0].agent_attempts).toBe(1);expect((await db.pool.query(`SELECT count(*)::int n FROM jobs WHERE payload_json->>'run_id'=$1`,[admitted.run_id])).rows[0].n).toBe(1);
});
it('uses the first natural-language refinement of a legacy source and refuses changed message replay',async ctx=>{
 if(!db.available)return ctx.skip();const m=await topicOf(identity,channelId);const c=new SourceGoalConversation(db.pool,config);await c.send(identity,m.goal.id,{content:'Follow robotics, excluding advertising',idempotency_key:'legacy-message'});const goal=(await db.pool.query('SELECT * FROM source_goals WHERE id=$1',[m.goal.id])).rows[0];expect(goal.intent_json.intent).toContain('excluding advertising');expect(goal.compatibility_json.scheduler_owner).toBe('legacy');expect((await db.pool.query('SELECT fetch_frequency FROM source_channels WHERE id=$1',[channelId])).rows[0].fetch_frequency).toBe('daily');await expect(c.send(identity,m.goal.id,{content:'A different objective',idempotency_key:'legacy-message'})).rejects.toMatchObject({statusCode:409});
});
it('serializes a competing legacy job and scheduler transfer without dual ownership',async ctx=>{
 if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();const holder=await db.pool.connect();await holder.query('BEGIN');await holder.query('SELECT id FROM source_channels WHERE id=$1 FOR UPDATE',[channelId]);
 const start=service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'handover-race'});let insert:Promise<unknown>|undefined;
 try{
  let waiting=false;for(let n=0;n<100&&!waiting;n++){waiting=(await db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM source_channels%'`)).rows.length>0;if(!waiting)await new Promise(r=>setTimeout(r,10));}expect(waiting).toBe(true);
  insert=db.pool.query(`INSERT INTO extraction_jobs(id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES($1,$2,$3,'connection_scan','pending',$4,now())`,[randomUUID(),identity.spaceId,connectionId,{source_channel_id:channelId}]);
  // The INSERT may take the connection lock before transfer reaches it.
  // Both serial orders are valid; accepting both mutations is never valid.
  const settled=Promise.allSettled([start,insert]);await holder.query('COMMIT');const [handover,job]=await settled;
  const owner=(await db.pool.query("SELECT compatibility_json->>'scheduler_owner' AS owner FROM source_goals WHERE id=$1",[goal.id])).rows[0].owner;
  const ticks=(await db.pool.query("SELECT count(*)::int n FROM scheduler_tasks WHERE task_type='source_goal_tick' AND task_key=$1 AND status='active'",[goal.id])).rows[0].n;
  if(handover.status==='fulfilled'){expect(job.status).toBe('rejected');if(job.status==='rejected')expect(job.reason).toMatchObject({code:'23514'});expect(owner).toBe('goal');expect(ticks).toBe(1);expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0);}
  else{expect(handover.reason).toMatchObject({statusCode:409});expect(job.status).toBe('fulfilled');expect(owner).toBe('legacy');expect(ticks).toBe(0);expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(1);}
 }finally{await holder.query('ROLLBACK');holder.release();await Promise.allSettled([start,...(insert?[insert]:[])])}
});
it('lets a legacy writer holding the channel finish its foreign-key check before takeover',async ctx=>{
 if(!db.available)return ctx.skip();
 const {goal,service,version}=await prepared();
 const writer=await db.pool.connect();
 let handover:Promise<unknown>|undefined;
 try{
  await writer.query('BEGIN');
  await writer.query('SELECT id FROM source_channels WHERE id=$1 FOR UPDATE',[channelId]);
  const {pid}=(await writer.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0];
  handover=service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'legacy-wins'});
  const refused=expect(handover).rejects.toMatchObject({statusCode:409});
  void refused.catch(()=>undefined);
  await waitForBlockedBy(db.pool,pid);
  await writer.query(`INSERT INTO extraction_jobs(id,space_id,connection_id,job_type,status,metadata_json,created_at)
   VALUES($1,$2,$3,'connection_scan','pending',$4,now())`,[randomUUID(),identity.spaceId,connectionId,{source_channel_id:channelId}]);
  await writer.query('COMMIT');
  await refused;
  expect((await db.pool.query("SELECT compatibility_json->>'scheduler_owner' AS owner FROM source_goals WHERE id=$1",[goal.id])).rows)
   .toEqual([{owner:'legacy'}]);
  expect((await db.pool.query("SELECT count(*)::int AS n FROM scheduler_tasks WHERE task_type='source_goal_tick' AND task_key=$1 AND status='active'",[goal.id])).rows)
   .toEqual([{n:1}]); // still the Channel topic's own collection tick, not a goal-owned one
 }finally{
  await writer.query('ROLLBACK');
  writer.release();
  await Promise.allSettled(handover?[handover]:[]);
 }
});
it('does not resume or modify a legacy schedule after its Source access is revoked',async ctx=>{
 if(!db.available)return ctx.skip();const m=await topicOf(identity,channelId);const service=new SourceGoalService(db.pool,config,port);await service.stop(identity,m.goal.id);await db.pool.query('UPDATE source_connections SET deleted_at=now() WHERE id=$1',[connectionId]);const before=await snapshot();await expect(service.resume(identity,m.goal.id,'legacy')).rejects.toMatchObject({statusCode:404});expect(await snapshot()).toEqual(before);
});
it('freezes a pre-UI active plan intent without rewriting its immutable version while a new conversation draft runs',async ctx=>{
 if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();await db.pool.query(`UPDATE source_goal_versions SET plan_json=plan_json-'intent_snapshot' WHERE id=$1`,[version.id]);const immutable=(await db.pool.query('SELECT plan_json FROM source_goal_versions WHERE id=$1',[version.id])).rows[0].plan_json;await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'pre-ui'});await new SourceGoalConversation(db.pool,config).send(identity,goal.id,{content:'Give more weight to climate news',idempotency_key:'refine-pre-ui'});const {requireGoal,activeGoalIntent}=await import('../src/modules/sources/goals/access.js');const draft=await requireGoal(db.pool,identity,goal.id,true);expect(draft.intent_json.intent).toContain('climate');expect((await activeGoalIntent(db.pool,draft)).intent_json).toEqual(goal.intent_json);expect((await db.pool.query('SELECT plan_json FROM source_goal_versions WHERE id=$1',[version.id])).rows[0].plan_json).toEqual(immutable);const {runSourceGoalTick}=await import('../src/modules/sources/goals/worker.js');await runSourceGoalTick(db.pool,config,goal.id,identity.spaceId,port);expect((await db.pool.query('SELECT count(*)::int n FROM source_items')).rows[0].n).toBe(2);expect((await db.pool.query('SELECT active_version_id,status FROM source_goals WHERE id=$1',[goal.id])).rows[0]).toMatchObject({active_version_id:version.id,status:'running'});
});

async function selectFixtureRun(run:string){await db.pool.query(`UPDATE runs r SET status='running',runtime_profile_id=p.id,runtime_key=p.runtime_key,runtime_profile_snapshot_json=to_jsonb(p) FROM agent_runtime_profiles p WHERE r.id=$1 AND p.id=r.requested_runtime_profile_id`,[run]);}
it('C1: supports eight explicit user adjustment cycles, each finite and audited, without changing account limits or active collection',async ctx=>{
 if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'initial'});const history=(await snapshot()).source_items;const c=new SourceGoalConversation(db.pool,config);const originalBudget=goal.budget_json;let active=version.id;
 for(let n=1;n<=8;n++){const key='cycle-'+n;const a=await c.send(identity,goal.id,{content:'Prioritize robotics '+n+' '+('focus '.repeat(180)),idempotency_key:key});expect((await c.send(identity,goal.id,{content:'Prioritize robotics '+n+' '+('focus '.repeat(180)),idempotency_key:key})).run_id).toBe(a.run_id);const g=(await db.pool.query('SELECT * FROM source_goals WHERE id=$1',[goal.id])).rows[0];expect(g.intent_json.intent.length).toBeLessThan(2000);expect(g.agent_attempts).toBe(1);expect(g.adjustment_cycle).toBe(n);expect(g.active_version_id).toBe(active);expect(g.status).toBe('running');await selectFixtureRun(a.run_id);const v=await service.writeVersion(identity,{goal_id:goal.id,expected_revision:g.revision,plan:{title:'Robotics',summary:'User adjustment '+n,sources:[{source_connection_id:connectionId,source_channel_id:channelId,reason:'Existing robotics',supports_history:false,implementation:{kind:'connector'}}],limitations:[]}},a.run_id);await previewNow(service,identity,goal.id,v.id,AbortSignal.timeout(10000));await service.follow(identity,goal.id,{version_id:v.id,idempotency_key:key});active=v.id;await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1",[a.run_id]);}
 expect((await db.pool.query('SELECT count(DISTINCT adjustment_cycle)::int n FROM source_goal_versions WHERE goal_id=$1',[goal.id])).rows[0].n).toBe(9);expect((await db.pool.query('SELECT budget_json FROM source_goals WHERE id=$1',[goal.id])).rows[0].budget_json).toEqual(originalBudget);expect((await snapshot()).source_items).toEqual(history);expect((await db.pool.query('SELECT count(*)::int n FROM messages WHERE metadata_json ? \'source_goal_cycle\'')).rows[0].n).toBe(8);
});
it('C1: unattended exploration and version writes still stop at the per-cycle limit and stale cycles cannot publish',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const g=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});const first=await c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'first'});await selectFixtureRun(first.run_id);const service=new SourceGoalService(db.pool,config,port);const plan={title:'Robotics',summary:'Robotics',sources:[{source_connection_id:connectionId,source_channel_id:channelId,reason:'Robotics',supports_history:false,implementation:{kind:'connector'}}],limitations:[]};
 for(let n=0;n<2;n++){const row=(await db.pool.query('SELECT revision FROM source_goals WHERE id=$1',[g.id])).rows[0];await service.writeVersion(identity,{goal_id:g.id,expected_revision:row.revision,plan},first.run_id);}let row=(await db.pool.query('SELECT revision FROM source_goals WHERE id=$1',[g.id])).rows[0];await expect(service.writeVersion(identity,{goal_id:g.id,expected_revision:row.revision,plan},first.run_id)).rejects.toMatchObject({statusCode:429});await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1",[first.run_id]);const {queueSourceGoalAgent}=await import('../src/modules/sources/goals/agent.js');const second=await queueSourceGoalAgent(db.pool,config,identity,g.id,'explore');await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1",[second.run_id]);await expect(queueSourceGoalAgent(db.pool,config,identity,g.id,'explore')).rejects.toMatchObject({statusCode:429});await c.send(identity,g.id,{content:'New user adjustment',idempotency_key:'next-cycle'});row=(await db.pool.query('SELECT revision FROM source_goals WHERE id=$1',[g.id])).rows[0];await expect(service.writeVersion(identity,{goal_id:g.id,expected_revision:row.revision,plan},first.run_id)).rejects.toMatchObject({statusCode:403});
});
it('C-P2-2: a disabled Profile fails dispatch without leaving a permanent pending message',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const g=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});await db.pool.query('UPDATE agent_runtime_profiles SET enabled=false,is_default=false WHERE id=$1',[g.runtime_profile_id]);await expect(c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'disabled'})).rejects.toThrow();// Message, cycle and queued Run commit together: a refused admission leaves no dispatch claim behind.
expect((await db.pool.query('SELECT count(*)::int n FROM messages')).rows[0].n).toBe(0);expect((await db.pool.query('SELECT agent_attempts FROM source_goals WHERE id=$1',[g.id])).rows[0].agent_attempts).toBe(0);await db.pool.query('UPDATE agent_runtime_profiles SET enabled=true,is_default=true WHERE id=$1',[g.runtime_profile_id]);const resumed=await c.send(identity,g.id,{content:'Prioritize robotics',idempotency_key:'enabled'});expect(resumed.run_id).toBeTruthy();expect((await db.pool.query('SELECT count(*)::int n FROM jobs')).rows[0].n).toBe(1);
});
it.for([{status:'paused'},{fetch_frequency:'daily'},{schedule_rule:{frequency:'daily',hour:8,minute:0}}])('A2: legacy PATCH refuses owned channel changes atomically (%j)',async(body,ctx)=>{
 if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'start'});const before=await snapshot();await expect(new SourceChannelService(db.pool,config).update(identity,channelId,body)).rejects.toMatchObject({statusCode:409,message:'source_goal_owns_schedule'});expect(await snapshot()).toEqual(before);
});
it('C-P2-4: the repository manual scan returns a domain409 with no job or quota charge',async ctx=>{
 if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'start'});const before=await snapshot();const {PgSourcesRepository}=await import('../src/modules/sources/repository.js');await expect(new PgSourcesRepository(db.pool,config).scanChannel(identity,channelId)).rejects.toMatchObject({statusCode:409,message:'source_goal_owns_schedule'});expect(await snapshot()).toEqual(before);
});
async function seedLegacyBackfill(status:string){const id=randomUUID();await db.pool.query(`INSERT INTO source_backfill_plans(id,space_id,source_channel_id,requested_by_user_id,origin,strategy_json,quota_policy_json,status,idempotency_key,created_at,updated_at) VALUES($1,$2,$3,$4,'user','{}','{}',$5,$1,now(),now())`,[id,identity.spaceId,channelId,identity.userId,status]);return id;}
it.for(['approved','paused'])('C-P2-3: transfers a %s history plan, the dispatcher sends nothing while the goal owns it and deleting the goal restarts nothing',async(status,ctx)=>{
 if(!db.available)return ctx.skip();const id=await seedLegacyBackfill(status);const before=(await db.pool.query('SELECT to_jsonb(p) row FROM source_backfill_plans p')).rows;const {goal,service,version}=await prepared();await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'start'});expect((await db.pool.query('SELECT status FROM source_backfill_plans WHERE id=$1',[id])).rows[0].status).toBe('paused');const {SourceBackfillExecutionService}=await import('../src/modules/sources/sourceBackfillExecutionService.js');expect(await new SourceBackfillExecutionService(db.pool).executeNext(identity.spaceId,id)).toBeNull();await service.stop(identity,goal.id,true);expect((await db.pool.query('SELECT status FROM source_backfill_plans WHERE id=$1',[id])).rows[0].status).toBe('paused');expect(before).toHaveLength(1);expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0);
});
it('A-P2: legacy lookup is read-only, finds the Channel topic and refuses deleted or cross-Space mappings',async ctx=>{
 if(!db.available)return ctx.skip();const before=await snapshot();const m=await topicOf(identity,channelId,false);expect(await findLegacyGoal(db.pool,config,identity,channelId)).toEqual({goal_id:m.goal.id});expect(await snapshot()).toEqual(before);await expect(findLegacyGoal(db.pool,config,{...identity,spaceId:'other'},channelId)).rejects.toMatchObject({statusCode:404});await db.pool.query("UPDATE source_goals SET status='deleted' WHERE id=$1",[m.goal.id]);await expect(findLegacyGoal(db.pool,config,identity,channelId)).rejects.toMatchObject({statusCode:409});
});
it('C-P2-2: admission budget refusal clears the dispatch claim, and replay after response loss never queues twice',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const g=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});const {PgRunRepository}=await import('../src/modules/runs/repository.js');const {RunBudgetExceededError}=await import('../src/modules/runs/budgetEnforcement.js');vi.spyOn(PgRunRepository.prototype,'createQueuedRunWithBudgetAdmission').mockRejectedValueOnce(new RunBudgetExceededError('fixture_budget_exceeded','Budget admission refused'));await expect(c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'budget'})).rejects.toThrow('Budget admission refused');expect((await db.pool.query('SELECT count(*)::int n FROM messages')).rows[0].n).toBe(0);const admitted=await c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'budget'});const replay=await c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'budget'});expect(replay.run_id).toBe(admitted.run_id);expect((await db.pool.query('SELECT agent_attempts FROM source_goals WHERE id=$1',[g.id])).rows[0].agent_attempts).toBe(1);expect((await db.pool.query('SELECT count(*)::int n FROM jobs')).rows[0].n).toBe(1);
});
it('C-P2-2/A-P2: a pause racing dispatch waits for it and cancels its Run; an explicit paused adjustment preserves every schedule',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const m=await topicOf(identity,channelId);const agents=await import('../src/modules/sources/goals/agent.js');const original=agents.queueSourceGoalAgent;const s=new SourceGoalService(db.pool,config,port);
 // Message, cycle and queued Run commit in one goal-locked transaction: a pause arriving mid-dispatch waits for it, then cancels the committed Run.
 let stop:Promise<unknown>|undefined;let stopped=false;vi.spyOn(agents,'queueSourceGoalAgent').mockImplementationOnce(async(...args)=>{stop=s.stop(identity,m.goal.id).finally(()=>{stopped=true;});await waitForLockWaiter(db.pool,{settled:()=>stopped});expect(stopped).toBe(false);return original(...args)});
 const raced=await c.send(identity,m.goal.id,{content:'Refine robotics',idempotency_key:'raced'});await stop;
 expect((await db.pool.query('SELECT status FROM source_goals WHERE id=$1',[m.goal.id])).rows[0].status).toBe('paused');
 expect(['cancelling','cancelled']).toContain((await db.pool.query('SELECT status FROM runs WHERE id=$1',[raced.run_id])).rows[0].status);
 expect((await db.pool.query("SELECT run_id,metadata_json->>'source_goal_dispatch_pending' AS pending FROM messages")).rows).toEqual([{run_id:raced.run_id,pending:null}]);
 // The Run sweep finishes a cancellation whose process stop has no live runtime here.
 await db.pool.query("UPDATE runs SET status='cancelled' WHERE id=$1 AND status='cancelling'",[raced.run_id]);const before=await snapshot();const paused=await c.send(identity,m.goal.id,{content:'Prepare a narrower robotics draft',idempotency_key:'paused-request'});await selectFixtureRun(paused.run_id);const g=(await db.pool.query('SELECT * FROM source_goals WHERE id=$1',[m.goal.id])).rows[0];await s.writeVersion(identity,{goal_id:g.id,expected_revision:g.revision,plan:{title:'Robotics',summary:'Paused draft',sources:[{source_connection_id:connectionId,source_channel_id:channelId,reason:'Existing source',supports_history:false,implementation:{kind:'connector'}}],limitations:[]}},paused.run_id);expect((await db.pool.query('SELECT status FROM source_goals WHERE id=$1',[g.id])).rows[0].status).toBe('paused');expect(await snapshot()).toEqual(before);await expect(previewNow(s,identity,g.id,(await db.pool.query('SELECT current_version_id FROM source_goals WHERE id=$1',[g.id])).rows[0].current_version_id,AbortSignal.timeout(10000))).rejects.toMatchObject({statusCode:409});
});
it('A2: a legacy PATCH waiting behind takeover cannot reactivate the old task',async ctx=>{
 if(!db.available)return ctx.skip();const {goal,service,version}=await prepared();const holder=await db.pool.connect();await holder.query('BEGIN');await holder.query('SELECT id FROM source_channels WHERE id=$1 FOR UPDATE',[channelId]);const holderPid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() pid')).rows[0].pid;const start=service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'patch-race'});let patch:Promise<unknown>|undefined;try{
  // Exact barrier, observed on the holder's own connection (the pool is busy
  // with the two contenders): the takeover's backend is blocked by this holder...
  const blockedBy=async(pid:number)=>{await holder.query('SELECT pg_stat_clear_snapshot()');return (await holder.query<{pid:number;query:string}>("SELECT pid,query FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",[pid])).rows};
  let follower:number|undefined;for(let n=0;n<500&&!follower;n++){follower=(await blockedBy(holderPid)).find(r=>r.query.startsWith('SELECT id FROM source_channels'))?.pid;if(!follower)await new Promise(r=>setTimeout(r,10));}
  expect(follower).toBeDefined();
  patch=new SourceChannelService(db.pool,config).update(identity,channelId,{fetch_frequency:'daily',status:'active'});const refused=expect(patch).rejects.toMatchObject({statusCode:409});
  // ...and the PATCH is queued behind that takeover backend (tuple-lock order), before the holder releases.
  let queued=false;for(let n=0;n<500&&!queued;n++){await holder.query('SELECT pg_stat_clear_snapshot()');queued=(await holder.query<{n:number}>("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND pid<>$1 AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT id,project_id,owner_user_id,visibility FROM source_connections%'",[follower!])).rows[0].n>0;if(!queued)await new Promise(r=>setTimeout(r,10));}
  expect(queued).toBe(true);
  await holder.query('COMMIT');await start;await refused;expect((await db.pool.query("SELECT task_type FROM scheduler_tasks WHERE status='active' AND next_run_at IS NOT NULL")).rows).toEqual([{task_type:'source_goal_tick'}]);}finally{await holder.query('ROLLBACK');holder.release();await Promise.allSettled([start,...(patch?[patch]:[])])}
});
it('C-P2-3: an externally retried old history plan is skipped without trigger errors, quota or jobs',async ctx=>{
 if(!db.available)return ctx.skip();const id=await seedLegacyBackfill('approved');const {goal,service,version}=await prepared();await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'start'});await db.pool.query("UPDATE source_backfill_plans SET status='approved' WHERE id=$1",[id]);const {SourceBackfillExecutionService}=await import('../src/modules/sources/sourceBackfillExecutionService.js');expect(await new SourceBackfillExecutionService(db.pool).executeNext(identity.spaceId,id)).toEqual({paused:true,reason:'source_goal_owns_schedule'});expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0);expect((await db.pool.query('SELECT count(*)::int n FROM source_quota_buckets')).rows[0].n).toBe(0);
});

it('pins explicit setup selection, rejects foreign profiles and changed idempotent bindings',async ctx=>{if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const profile=(await db.pool.query("SELECT id FROM agent_runtime_profiles WHERE agent_id='stage3-agent' LIMIT 1")).rows[0];const input={search_path:'api' as const,intent:'Follow robotics',agent_id:'stage3-agent',runtime_profile_id:profile.id,idempotency_key:'explicit'};const g=await c.begin(identity,input);expect(g.agent_id).toBe(input.agent_id);expect(g.runtime_profile_id).toBe(profile.id);const sent=await c.send(identity,g.id,{content:input.intent,idempotency_key:'message'});expect((await db.pool.query('SELECT requested_runtime_profile_id FROM runs WHERE id=$1',[sent.run_id])).rows[0].requested_runtime_profile_id).toBe(profile.id);await expect(c.begin(identity,{...input,runtime_profile_id:'foreign-profile',idempotency_key:'foreign'})).rejects.toMatchObject({statusCode:403});await expect(c.send(identity,g.id,{content:'Change search',idempotency_key:'changed',agent_id:'other-agent',runtime_profile_id:profile.id})).rejects.toMatchObject({statusCode:409});});
it('binds explicit execution when a legacy source receives its first planning message',async ctx=>{if(!db.available)return ctx.skip();const {goal}=await topicOf(identity,channelId,false);const profile=(await db.pool.query("SELECT id FROM agent_runtime_profiles WHERE agent_id='stage3-agent' LIMIT 1")).rows[0];const c=new SourceGoalConversation(db.pool,config);const result=await c.send(identity,goal.id,{content:'Follow existing robotics',idempotency_key:'legacy-profile',agent_id:'stage3-agent',runtime_profile_id:profile.id});expect((await db.pool.query('SELECT agent_id,runtime_profile_id FROM source_goals WHERE id=$1',[goal.id])).rows[0]).toEqual({agent_id:'stage3-agent',runtime_profile_id:profile.id});expect((await db.pool.query('SELECT requested_runtime_profile_id FROM runs WHERE id=$1',[result.run_id])).rows[0].requested_runtime_profile_id).toBe(profile.id)});

it('admits a goal chat message to its canonical runtime context before any model call',async ctx=>{
 if(!db.available)return ctx.skip();
 const c=new SourceGoalConversation(db.pool,config);const goal=await c.begin(identity,{search_path:'api',intent:'Follow robotics updates'});
 const sent=await c.send(identity,goal.id,{content:'Follow robotics updates',idempotency_key:'context-message'});
 const run=(await new PgRunRepository(db.pool).getRun(identity.spaceId,sent.run_id))!;
 await new RuntimeContextPolicyRepository(db.pool).write(identity,'space',identity.spaceId,{base_version_id:null,policy:{constraints:{},preferences:{retrieval_enabled:false}},reason:'Source goal context regression'});
 const policy=await new RuntimeContextPolicyRepository(db.pool).resolveForExecution({spaceId:identity.spaceId,userId:identity.userId,agentId:run.agent_id});
 const control=await new ExecutionControlSnapshotRepository(db.pool).createForRun(run,policy);
 const message=(await db.pool.query("SELECT id FROM messages WHERE run_id=$1 AND role='user'",[run.id])).rows[0];
 const continuity=new RuntimeContextContinuityService(db.pool);
 await expect(continuity.ingest({invocation_id:run.id,event_type:'user_message',canonical_ref:{type:'message',id:message.id},semantic_role:'user_input',token_estimate:1})).resolves.toMatchObject({work_context_scope_id:sent.session_id});
 expect(control.work_context_scope_id).toBe(sent.session_id);expect(run.session_id).toBe(sent.session_id);
});

it.for(['captured','other_session'])('does not move an admitted Run into a new conversation after %s',async(kind,ctx)=>{
 if(!db.available)return ctx.skip();
 const c=new SourceGoalConversation(db.pool,config);const goal=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});
 const {PgSessionRepository}=await import('../src/modules/sessions/repository.js');const sessions=new PgSessionRepository(db.pool);
 const session=await sessions.createSession(identity.spaceId,identity.userId,{title:'Goal regression'});
 await db.pool.query('UPDATE source_goals SET session_id=$2 WHERE id=$1',[goal.id,session.id]);
 const message=await sessions.addMessage(identity.spaceId,identity.userId,session.id,{role:'user',content:'Follow robotics',metadata:{source_goal_message_key:'recover',source_goal_dispatch_pending:true}});
 const {queueSourceGoalAgent}=await import('../src/modules/sources/goals/agent.js');const admitted=await queueSourceGoalAgent(db.pool,config,identity,goal.id,'explore');
 let expectedSession:string|null=null;
 if(kind==='other_session'){const other=await sessions.createSession(identity.spaceId,identity.userId,{title:'Separate conversation'});expectedSession=other.id;await db.pool.query('UPDATE runs SET session_id=$2 WHERE id=$1',[admitted.run_id,other.id]);}
 else{const run=(await new PgRunRepository(db.pool).getRun(identity.spaceId,admitted.run_id))!;const policies=new RuntimeContextPolicyRepository(db.pool);await policies.write(identity,'space',identity.spaceId,{base_version_id:null,policy:{constraints:{},preferences:{}},reason:'Goal captured scope regression'});await new ExecutionControlSnapshotRepository(db.pool).createForRun(run,await policies.resolveForExecution({spaceId:identity.spaceId,userId:identity.userId,agentId:run.agent_id}));}
 await expect(c.send(identity,goal.id,{content:'Follow robotics',idempotency_key:'recover'})).rejects.toMatchObject({statusCode:409});
 expect((await db.pool.query('SELECT session_id FROM runs WHERE id=$1',[admitted.run_id])).rows[0].session_id).toBe(expectedSession);
 expect((await db.pool.query('SELECT run_id FROM messages WHERE id=$1',[message!.id])).rows[0].run_id).toBeNull();
 expect((await db.pool.query('SELECT agent_attempts FROM source_goals WHERE id=$1',[goal.id])).rows[0].agent_attempts).toBe(1);
});
it('creates a real activation proposal from a fresh channel timestamp and keeps it paused until approval',async ctx=>{
 if(!db.available)return ctx.skip();const channels=new SourceChannelService(db.pool,config);
 const result=await channels.proposeActivation(identity,{provider_key:'custom_source',endpoint_url:'https://fixture.test/new-source',name:'New approved-scope candidate'},{agentId:'stage3-agent',runId:author,idempotencyKey:'new-source'});
 const proposal=(await db.pool.query('SELECT payload_json,status FROM proposals WHERE id=$1',[result.proposal.id])).rows[0];
 expect(proposal.status).toBe('pending');expect(proposal.payload_json.draft_updated_at).toEqual(expect.any(String));expect(Number.isFinite(Date.parse(proposal.payload_json.draft_updated_at))).toBe(true);
 expect(result.channel.status).toBe('paused');expect(result.auto_applied).toBe(false);
});
it.each(["accept", "reject"] as const)("keeps activation drafts independent when the owner %ss the first proposal", async (decision) => {
  if (!db.available) return;
  const channels = new SourceChannelService(db.pool, config);
  const approvals = new PgProposalApplyService(config, createDefaultProposalApplierRegistry());
  const propose = (key: string) => channels.proposeActivation(identity, {
    provider_key: "custom_source",
    endpoint_url: `https://fixture.test/${key}`,
    name: "Robotics monitor",
    source_name: "Review feed",
  }, { agentId: "stage3-agent", runId: author, idempotencyKey: key, forceReview: true });
  const first = await propose("first");
  if (decision === "accept") await approvals.accept(first.proposal.id, identity);
  const second = await propose("second");
  if (decision === "reject") await approvals.reject(first.proposal.id, identity);

  expect(second.channel.source_connection_id).not.toBe(first.channel.source_connection_id);
  expect(first.channel.source_name).toBe("Review feed");
  expect(second.channel.source_name).toBe("Review feed (2)");
  expect(await approvals.accept(second.proposal.id, identity)).not.toBeNull();
  const task = await db.pool.query(
    `SELECT t.status,t.next_run_at FROM scheduler_tasks t JOIN source_goals g ON g.id::text=t.task_key WHERE t.task_type='source_goal_tick' AND g.legacy_channel_id=$1`,
    [second.channel.id],
  );
  expect(task.rows).toEqual([{ status: "active", next_run_at: expect.any(Date) }]);
  const replay = await propose("second");
  expect(replay.proposal.id).toBe(second.proposal.id);
  expect(replay.channel.id).toBe(second.channel.id);
});

it('validates model and runtime mode against the existing backend catalog and snapshots exact selections',async ctx=>{
 if(!db.available)return ctx.skip();const {seedServerHost}=await import('./support/domainSeeds.js');const host=randomUUID();
 const options=[{id:'model',name:'Model',description:null,category:'model',type:'select',current_value:'vendor/default',options:[{value:'vendor/default',name:'Default',description:null,group:null},{value:'vendor/chosen',name:'Chosen',description:null,group:null}]},{id:'mode',name:'Mode',description:null,category:'mode',type:'select',current_value:'default',options:[{value:'default',name:'Default',description:null,group:null},{value:'plan',name:'Plan',description:null,group:null}]}];
 await seedServerHost(db.pool,{id:host,installations:{opencode:[{id:'managed:1.0.0',version:'1.0.0',logged_in:true,options:null}]}});
 await db.pool.query('UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1',[host,JSON.stringify({installations:{opencode:[{id:'managed:1.0.0',version:'1.0.0',logged_in:true,options:{session_available:true,config_options:options}}]}})]);
 await db.pool.query("UPDATE agent_runtime_profiles SET execution_host_id=$1,workspace_mode='managed',runtime_installation='managed:1.0.0' WHERE agent_id='stage3-agent'",[host]);
 const c=new SourceGoalConversation(db.pool,config);const g=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});
 const selected=[{id:'model',type:'select' as const,category:'model',value:'vendor/chosen'},{id:'mode',type:'select' as const,category:'mode',value:'plan'}];
 const sent=await c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'config-one',session_config:selected});
 const row=(await db.pool.query('SELECT model_override_json FROM runs WHERE id=$1',[sent.run_id])).rows[0];expect(row.model_override_json.acp_session_config).toEqual(selected);
 expect((await c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'config-one',session_config:selected})).run_id).toBe(sent.run_id);
 await expect(c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'config-one',session_config:[{...selected[0],value:'vendor/default'}]})).rejects.toMatchObject({statusCode:409});
 await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1",[sent.run_id]);
 await expect(c.send(identity,g.id,{content:'Retry robotics',idempotency_key:'bad-option',session_config:[{...selected[0],value:'unadvertised'}]})).rejects.toMatchObject({statusCode:422});
 expect((await db.pool.query('SELECT agent_attempts FROM source_goals WHERE id=$1',[g.id])).rows[0].agent_attempts).toBe(1);
 const {queueSourceGoalAgent}=await import('../src/modules/sources/goals/agent.js');const headless=await queueSourceGoalAgent(db.pool,config,identity,g.id,'explore');const next=(await db.pool.query('SELECT session_id,model_override_json FROM runs WHERE id=$1',[headless.run_id])).rows[0];expect(next.session_id).toBeNull();expect(next.model_override_json.acp_session_config).toEqual(selected);
});
it('projects timed-out planning as needs-information without leaking raw errors or altering active collection',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const goal=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});const sent=await c.send(identity,goal.id,{content:'Follow robotics',idempotency_key:'progress'});
 await db.pool.query("UPDATE runs SET status='failed',error_message='The Run reached its time limit of 180s and was stopped.' WHERE id=$1",[sent.run_id]);
 const service=new SourceGoalService(db.pool,config,port);const read=await service.read(identity,goal.id);expect(read.goal.status).toBe('needs_information');expect(read.goal.execution).toMatchObject({phase:'failed',failure_reason:'time_limit',run_id:sent.run_id});expect((await service.list(identity)).goals[0].status).toBe('needs_information');
 await db.pool.query("UPDATE source_goals SET status='running' WHERE id=$1",[goal.id]);expect((await service.read(identity,goal.id)).goal.status).toBe('running');await db.pool.query("UPDATE runs SET error_message='PRIVATE_FIXTURE_DIAGNOSTIC_DO_NOT_EXPOSE' WHERE id=$1",[sent.run_id]);expect(JSON.stringify(await service.read(identity,goal.id))).not.toContain('PRIVATE_FIXTURE_DIAGNOSTIC_DO_NOT_EXPOSE');await db.pool.query("INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,error_message,created_at) VALUES($1,$2,$3,100,'action_completed','failed','rss channel requires endpoint_url',now())",[randomUUID(),identity.spaceId,sent.run_id]);expect((await service.read(identity,goal.id)).goal.execution?.block_reason).toBe('source_setup_incomplete');await db.pool.query("INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,created_at) VALUES($1,$2,$3,101,'action_completed','succeeded',now())",[randomUUID(),identity.spaceId,sent.run_id]);expect((await service.read(identity,goal.id)).goal.execution?.block_reason).toBeNull();
});

it('ignores another owners Run even when its workflow claims this goal ID',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const goal=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});const own=await c.send(identity,goal.id,{content:'Follow robotics',idempotency_key:'owned-progress'});const outsider=randomUUID();await db.pool.query("INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES($1,'Other','active',$2,'system',now(),now())",[outsider,outsider+'@test.invalid']);const fake=randomUUID();await seedRun(db.pool,{id:fake,space:identity.spaceId,owner:outsider,agent:'stage3-agent',version:'stage3-version',existingAgent:true});await db.pool.query("UPDATE runs SET created_at=now()+interval '1 second',contract_snapshot_json=contract_snapshot_json||$2::jsonb WHERE id=$1",[fake,{workflow_input_json:{source_goal:{goal_id:goal.id,purpose:'explore',adjustment_cycle:1}}}]);const detail=await new SourceGoalService(db.pool,config,port).read(identity,goal.id);expect(detail.goal.execution?.run_id).toBe(own.run_id);expect(detail.agent_runs.some(r=>r.id===fake)).toBe(false);
});

it('keeps successful goal chat pending until canonical completion and returns its saved reply',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const g=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});const sent=await c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'reply-race'});const service=new SourceGoalService(db.pool,config,port);
 await selectFixtureRun(sent.run_id);await db.pool.query("UPDATE runs SET status='degraded' WHERE id=$1",[sent.run_id]);expect((await service.read(identity,g.id)).agent_runs[0]).toMatchObject({id:sent.run_id,chat_completed:false});
 const {PgSessionRepository}=await import('../src/modules/sessions/repository.js');await new PgSessionRepository(db.pool).addAssistantMessageForRun(identity.spaceId,identity.userId,sent.session_id,sent.run_id,{content:'I prepared a focused robotics plan. Try its sample before following.'});
 await new PgRunRepository(db.pool).appendRunEvent({space_id:identity.spaceId,run_id:sent.run_id,event_type:'chat_completed',status:'succeeded'});const detail=await service.read(identity,g.id);expect(detail.agent_runs[0].chat_completed).toBe(true);expect(detail.messages?.some(m=>m.role==='assistant'&&m.content.includes('focused robotics plan'))).toBe(true);
});
it('lets owner-started goal setup request review without authorizing Source activation',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const g=await c.begin(identity,{search_path:'api',intent:'Follow robotics'});const sent=await c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'source-review'});const run=(await new PgRunRepository(db.pool).getAgentRun(identity.spaceId,sent.run_id))!;
 const {canRequestGoalSourceActivation}=await import('../src/modules/sources/goals/access.js');const {enforceDeclaredResourcePolicy}=await import('../src/modules/systemActions/systemActionDispatcher.js');const {SYSTEM_ACTION_REGISTRY}=await import('@rainver/protocol');const definition=SYSTEM_ACTION_REGISTRY.find(a=>a.id==='source.channel.propose_activation')!;
 expect(await canRequestGoalSourceActivation(db.pool,run)).toBe(true);expect((await enforceDeclaredResourcePolicy(db.connectionUri,definition,definition.policy_resource!,{},run)).allowed).toBe(true);
 for(const changed of [{session_id:null},{trigger_origin:'system' as const},{owner_user_id:'another-owner'},{instructed_by_user_id:'another-person'},{project_id:'another-project'},{space_id:'another-space'},{agent_id:'another-agent'},{session_id:'another-session'}])expect(await canRequestGoalSourceActivation(db.pool,{...run,...changed})).toBe(false);
 const proposed=await new SourceChannelService(db.pool,config).proposeActivation(identity,{provider_key:'custom_source',endpoint_url:'https://fixture.test/review-feed',name:'Robotics review',fetch_frequency:'manual'},{agentId:run.agent_id,runId:run.id,idempotencyKey:'review-once'});expect(proposed.auto_applied).toBe(false);expect(proposed.proposal.status).toBe('pending');expect((await db.pool.query('SELECT status FROM source_channels WHERE id=$1',[proposed.channel.id])).rows[0].status).toBe('paused');
 const detail=await new SourceGoalService(db.pool,config,port).read(identity,g.id);expect(detail.action_previews).toEqual([expect.objectContaining({proposal_id:proposed.proposal.id,status:'proposed'})]);expect((await db.pool.query('SELECT count(*)::int n FROM action_approval_grants WHERE target_run_id=$1',[run.id])).rows[0].n).toBe(0);
 await db.pool.query('UPDATE source_goals SET adjustment_cycle=adjustment_cycle+1 WHERE id=$1',[g.id]);expect(await canRequestGoalSourceActivation(db.pool,run)).toBe(false);
});
it('rejects unavailable execution configuration before initial persistence or paid planning without silently choosing API',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const before=(await db.pool.query('SELECT count(*)::int n FROM runs')).rows[0].n;await expect(c.begin(identity,{intent:'Native robotics'})).rejects.toThrow('source_goal_execution_setup_required');await expect(c.begin(identity,{intent:'Native robotics',search_path:'agent'})).rejects.toThrow('source_goal_execution_setup_required');expect((await db.pool.query('SELECT count(*)::int n FROM source_goals WHERE legacy_channel_id IS NULL')).rows[0].n).toBe(0);expect((await db.pool.query('SELECT count(*)::int n FROM runs')).rows[0].n).toBe(before);
 const g=await c.begin(identity,{intent:'Follow robotics',search_path:'api'});await db.pool.query('UPDATE source_goals SET compatibility_json=$2 WHERE id=$1',[g.id,{search_path:'agent'}]);await expect(c.send(identity,g.id,{content:'Follow robotics',idempotency_key:'blocked'})).rejects.toThrow('source_goal_execution_setup_required');const {queueSourceGoalAgent}=await import('../src/modules/sources/goals/agent.js');await expect(queueSourceGoalAgent(db.pool,config,identity,g.id,'explore')).rejects.toThrow('source_goal_execution_setup_required');expect((await db.pool.query('SELECT agent_attempts,compatibility_json,session_id FROM source_goals WHERE id=$1',[g.id])).rows[0]).toMatchObject({agent_attempts:0,compatibility_json:{search_path:'agent'},session_id:null});expect((await db.pool.query('SELECT count(*)::int n FROM runs')).rows[0].n).toBe(before);expect((await db.pool.query('SELECT count(*)::int n FROM messages')).rows[0].n).toBe(0);
});
async function advertiseModelAndMode(){
 const {seedServerHost}=await import('./support/domainSeeds.js');const host=randomUUID();
 const options=[{id:'model',name:'Model',description:null,category:'model',type:'select',current_value:'vendor/default',options:[{value:'vendor/default',name:'Default',description:null,group:null},{value:'vendor/chosen',name:'Chosen',description:null,group:null}]},{id:'mode',name:'Mode',description:null,category:'mode',type:'select',current_value:'default',options:[{value:'default',name:'Default',description:null,group:null},{value:'plan',name:'Plan',description:null,group:null}]}];
 await seedServerHost(db.pool,{id:host,installations:{opencode:[{id:'managed:1.0.0',version:'1.0.0',logged_in:true,options:null}]}});
 await db.pool.query('UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1',[host,JSON.stringify({installations:{opencode:[{id:'managed:1.0.0',version:'1.0.0',logged_in:true,options:{session_available:true,config_options:options}}]}})]);
 await db.pool.query("UPDATE agent_runtime_profiles SET execution_host_id=$1,workspace_mode='managed',runtime_installation='managed:1.0.0' WHERE agent_id='stage3-agent'",[host]);
 return (await db.pool.query<{id:string}>("SELECT id FROM agent_runtime_profiles WHERE agent_id='stage3-agent' ORDER BY id LIMIT 1")).rows[0].id;
}
const planningRuns=async(goalId:string)=>(await db.pool.query<{id:string;status:string;model_override_json:{acp_session_config?:unknown}}>("SELECT id,status,model_override_json FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'source_goal'->>'goal_id'=$1 AND contract_snapshot_json->'workflow_input_json'->'source_goal'->>'purpose'='explore' ORDER BY created_at",[goalId])).rows;
it('P3FIX creation and its follow confirmation commit together with the explicit model/mode bound before the first planning Run; replays and races keep one topic and one Run',async ctx=>{
 if(!db.available)return ctx.skip();const profile=await advertiseModelAndMode();const c=new SourceGoalConversation(db.pool,config);
 const selected=[{id:'model',type:'select' as const,category:'model',value:'vendor/chosen'},{id:'mode',type:'select' as const,category:'mode',value:'plan'}];
 const input={search_path:'api' as const,intent:'Follow robotics releases',idempotency_key:'create-1',agent_id:'stage3-agent',runtime_profile_id:profile,session_config:selected,follow:{interval_seconds:604800,requests_per_run:4,items_per_source:10}};
 const [a,b]=await Promise.all([c.begin(identity,input),c.begin(identity,input)]);expect(b.id).toBe(a.id);
 const g=(await db.pool.query('SELECT * FROM source_goals WHERE id=$1',[a.id])).rows[0];expect(g.follow_json).toMatchObject({interval_seconds:604800,requests_per_run:4,items_per_source:10,idempotency_key:'begin:create-1'});expect(g.budget_json).toMatchObject({interval_seconds:604800,requests_per_run:4,items_per_source:10});expect(g.agent_attempts).toBe(1);
 let runs=await planningRuns(a.id);expect(runs).toHaveLength(1);expect(runs[0].status).toBe('queued');expect(runs[0].model_override_json.acp_session_config).toEqual(selected);
 // A lost response replays the exact confirmation: same topic, no second Run or attempt.
 expect((await c.begin(identity,input)).id).toBe(a.id);runs=await planningRuns(a.id);expect(runs).toHaveLength(1);expect((await db.pool.query('SELECT agent_attempts FROM source_goals WHERE id=$1',[a.id])).rows[0].agent_attempts).toBe(1);
 expect(await c.findCreation(identity,'create-1',null)).toEqual({goal_id:a.id,space_id:identity.spaceId});expect(await c.findCreation(identity,'never-committed',null)).toEqual({goal_id:null});
 await expect(c.begin(identity,{...input,follow:{...input.follow,interval_seconds:86400}})).rejects.toMatchObject({statusCode:409});
 await expect(c.begin(identity,{...input,session_config:[{...selected[0],value:'vendor/default'},selected[1]]})).rejects.toMatchObject({statusCode:409});
 expect((await db.pool.query("SELECT count(*)::int n FROM source_goals WHERE creation_key='create-1'")).rows[0].n).toBe(1);
 // An unadvertised choice is refused before anything is committed.
 await expect(c.begin(identity,{...input,idempotency_key:'create-bad',session_config:[{...selected[0],value:'unadvertised'}]})).rejects.toMatchObject({statusCode:422});
 expect((await db.pool.query("SELECT count(*)::int n FROM source_goals WHERE creation_key='create-bad'")).rows[0].n).toBe(0);
});
it('P3FIX a replayed default-Agent creation keeps the Agent/Profile it was confirmed with',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const input={search_path:'api' as const,intent:'Follow robotics',idempotency_key:'create-default',follow:{interval_seconds:86400,requests_per_run:8,items_per_source:20}};
 const first=await c.begin(identity,input);const before=(await db.pool.query('SELECT agent_id,runtime_profile_id FROM source_goals WHERE id=$1',[first.id])).rows[0];
 // Another Profile becomes the owner's default: the replay keeps the confirmed pair, never switching silently.
 await db.pool.query('UPDATE agent_runtime_profiles SET is_default=false WHERE id=$1',[before.runtime_profile_id]);
 await db.pool.query(`INSERT INTO agent_runtime_profiles SELECT (jsonb_populate_record(NULL::agent_runtime_profiles,to_jsonb(p)||jsonb_build_object('id','new-default-profile','name','New default','is_default',true))).* FROM agent_runtime_profiles p WHERE p.id=$1`,[before.runtime_profile_id]);
 expect((await c.begin(identity,input)).id).toBe(first.id);expect((await db.pool.query('SELECT agent_id,runtime_profile_id FROM source_goals WHERE id=$1',[first.id])).rows[0]).toEqual(before);
 expect((await planningRuns(first.id))).toHaveLength(1);
 // The confirmed Profile is disabled: the replay is refused by the Profile gate rather than moved to the new default.
 await db.pool.query('UPDATE agent_runtime_profiles SET enabled=false WHERE id=$1',[before.runtime_profile_id]);
 await expect(c.begin(identity,input)).rejects.toMatchObject({statusCode:403});expect((await db.pool.query("SELECT count(*)::int n FROM source_goals WHERE creation_key='create-default'")).rows[0].n).toBe(1);
});
it('P3FIX a confirmed topic paused while preparing cancels planning, never activates a plan, and resumes once within the original budget',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const service=new SourceGoalService(db.pool,config,port);
 const created=await c.begin(identity,{search_path:'api',intent:'Follow robotics',idempotency_key:'prep',follow:{interval_seconds:86400,requests_per_run:8,items_per_source:20}});
 expect(await planningRuns(created.id)).toHaveLength(1);
 await service.stop(identity,created.id);let runs=await planningRuns(created.id);expect(runs.every(r=>['cancelled','cancelling'].includes(r.status))).toBe(true);
 expect((await service.read(identity,created.id)).goal.follow_state).toMatchObject({intent:'paused',phase:'stopped'});
 // Resume continues the same confirmation with one new planning Run (attempt 2 of 2); a repeat is refused, not duplicated.
 expect(await service.resume(identity,created.id,'null')).toMatchObject({status:'exploring',prepare:true});runs=await planningRuns(created.id);expect(runs.filter(r=>r.status==='queued')).toHaveLength(1);
 await expect(service.resume(identity,created.id,'null')).rejects.toMatchObject({statusCode:409});expect((await planningRuns(created.id)).filter(r=>r.status==='queued')).toHaveLength(1);
 expect((await db.pool.query('SELECT agent_attempts FROM source_goals WHERE id=$1',[created.id])).rows[0].agent_attempts).toBe(2);
 // The planning Run writes its plan while the topic is paused (cancellation not yet landed): it stays a draft.
 const run=runs.find(r=>r.status==='queued')!;await db.pool.query(`UPDATE runs r SET status='running',runtime_profile_id=p.id,runtime_key=p.runtime_key,runtime_profile_snapshot_json=to_jsonb(p) FROM agent_runtime_profiles p WHERE r.id=$1 AND p.id=r.requested_runtime_profile_id`,[run.id]);
 await db.pool.query("UPDATE source_goals SET status='paused' WHERE id=$1",[created.id]);const g=(await db.pool.query('SELECT revision FROM source_goals WHERE id=$1',[created.id])).rows[0];
 const v=await service.writeVersion(identity,{goal_id:created.id,expected_revision:g.revision,plan:{title:'Robotics',summary:'Robotics',sources:[{source_connection_id:connectionId,source_channel_id:channelId,reason:'Robotics',supports_history:false,implementation:{kind:'connector'}}],limitations:[]}},run.id);
 expect((await db.pool.query('SELECT status,active_version_id,current_version_id FROM source_goals WHERE id=$1',[created.id])).rows[0]).toEqual({status:'paused',active_version_id:null,current_version_id:v.id});
 expect((await db.pool.query("SELECT count(*)::int n FROM scheduler_tasks WHERE task_type='source_goal_tick' AND task_key=$1",[created.id])).rows[0].n).toBe(0);
 // Explicit resume activates that exact plan through the confirmed follow; one automatic owner.
 expect(await service.resume(identity,created.id,'null')).toMatchObject({status:'running',activated:true});
 expect((await db.pool.query("SELECT task_type FROM scheduler_tasks WHERE status='active' AND next_run_at IS NOT NULL AND task_type IN ('source_goal_tick','source_channel_scan','project_information_monitoring')")).rows).toEqual([{task_type:'source_goal_tick'}]);
});
it('P3FIX resuming a preparing topic whose planning budget is spent records the refusal instead of charging again',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const service=new SourceGoalService(db.pool,config,port);
 const created=await c.begin(identity,{search_path:'api',intent:'Follow robotics',idempotency_key:'spent',follow:{interval_seconds:86400,requests_per_run:8,items_per_source:20}});
 await db.pool.query('UPDATE source_goals SET agent_attempts=2 WHERE id=$1',[created.id]);await service.stop(identity,created.id);const before=(await planningRuns(created.id)).length;
 expect(await service.resume(identity,created.id,'null')).toMatchObject({prepare:true});expect((await planningRuns(created.id)).length).toBe(before);
 expect((await db.pool.query('SELECT follow_json->>\'last_error\' AS e,agent_attempts FROM source_goals WHERE id=$1',[created.id])).rows[0]).toEqual({e:'source_goal_exploration_budget_exhausted',agent_attempts:2});
 expect((await service.read(identity,created.id)).goal.follow_state).toMatchObject({phase:'blocked',blocked_reason:'source_goal_exploration_budget_exhausted'});
});

it('P3LOOKUP creation recovery is read-only, exact-scope and canonical-ACL checked',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);
 const personal=await c.begin(identity,{search_path:'api',intent:'Personal robotics',idempotency_key:'lookup-personal'});
 const project=randomUUID();await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Lookup project','active',now(),now())",[project,identity.spaceId,identity.userId]);
 const {seedProjectMainlineRoom}=await import('./support/domainSeeds.js');await seedProjectMainlineRoom(db.pool,{space:identity.spaceId,project,owner:identity.userId});
 const scoped=await c.begin(identity,{search_path:'api',intent:'Project robotics',project_id:project,idempotency_key:'lookup-project'});
 const counts=async()=>(await db.pool.query('SELECT (SELECT count(*)::int FROM source_goals) goals,(SELECT count(*)::int FROM runs) runs,(SELECT count(*)::int FROM jobs) jobs,(SELECT count(*)::int FROM sessions) sessions')).rows[0];const before=await counts();
 expect(await c.findCreation(identity,'lookup-personal',null)).toEqual({goal_id:personal.id,space_id:identity.spaceId});
 expect(await c.findCreation(identity,'lookup-project',project)).toEqual({goal_id:scoped.id,space_id:identity.spaceId});
 expect(await c.findCreation(identity,'lookup-personal',project)).toEqual({goal_id:null});expect(await c.findCreation(identity,'lookup-project',null)).toEqual({goal_id:null});
 expect(await c.findCreation(identity,'absent',null)).toEqual({goal_id:null});
 for(const who of [{...identity,userId:'other-owner'},{...identity,spaceId:'other-space'}])for(const [key,scope] of [['lookup-personal',null],['lookup-project',project]] as const)expect(await c.findCreation(who,key,scope)).toEqual({goal_id:null});
 await db.pool.query('UPDATE projects SET deleted_at=now() WHERE id=$1',[project]);expect(await c.findCreation(identity,'lookup-project',project)).toEqual({goal_id:null});
 await db.pool.query('UPDATE projects SET deleted_at=NULL,owner_user_id=NULL WHERE id=$1',[project]);await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1",[identity.spaceId]);await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[project,identity.userId]);
 await expect(new SourceGoalService(db.pool,config,port).read(identity,scoped.id)).rejects.toMatchObject({statusCode:404});expect(await c.findCreation(identity,'lookup-project',project)).toEqual({goal_id:null});
 expect(await counts()).toEqual(before);expect((await db.pool.query('SELECT follow_json FROM source_goals WHERE id=ANY($1::varchar[])',[[personal.id,scoped.id]])).rows.every(r=>r.follow_json===null)).toBe(true);
});
it('P3FIX creation lookup returns a topic only in its exact scope, under the canonical goal access check, and writes nothing',async ctx=>{
 if(!db.available)return ctx.skip();const c=new SourceGoalConversation(db.pool,config);const follow={interval_seconds:86400,requests_per_run:8,items_per_source:20};
 const {seedProjectMainlineRoom}=await import('./support/domainSeeds.js');
 const project=async(name:string)=>{const id=randomUUID();await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())",[id,identity.spaceId,identity.userId,name]);await seedProjectMainlineRoom(db.pool,{space:identity.spaceId,project:id,owner:identity.userId});return id;};
 const pa=await project('Project A'),pb=await project('Project B'),pc=await project('Project C');
 const personal=await c.begin(identity,{search_path:'api',intent:'Follow personal robotics',idempotency_key:'lookup-personal',follow});
 const inA=await c.begin(identity,{search_path:'api',intent:'Follow project robotics',project_id:pa,idempotency_key:'lookup-a',follow});
 const inC=await c.begin(identity,{search_path:'api',intent:'Follow other robotics',project_id:pc,idempotency_key:'lookup-c',follow});
 const snapshot=async()=>(await db.pool.query("SELECT (SELECT count(*)::int FROM source_goals) goals,(SELECT count(*)::int FROM runs) runs,(SELECT count(*)::int FROM scheduler_tasks) tasks,(SELECT count(*)::int FROM sessions) sessions,(SELECT count(*)::int FROM jobs) jobs,(SELECT md5(string_agg(to_jsonb(g)::text,'' ORDER BY id)) FROM source_goals g) goal_rows")).rows[0];
 const before=await snapshot();
 // Exact scope: personal and the same Project resolve.
 expect(await c.findCreation(identity,'lookup-personal',null)).toEqual({goal_id:personal.id,space_id:identity.spaceId});
 expect(await c.findCreation(identity,'lookup-a',pa)).toEqual({goal_id:inA.id,space_id:identity.spaceId});
 // Personal ↔ Project and Project ↔ another Project never match.
 expect(await c.findCreation(identity,'lookup-personal',pa)).toEqual({goal_id:null});
 expect(await c.findCreation(identity,'lookup-a',null)).toEqual({goal_id:null});
 expect(await c.findCreation(identity,'lookup-a',pb)).toEqual({goal_id:null});
 // Another user with the same key sees nothing.
 const other=randomUUID();await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES($1,'Other','active',$2,'system',now(),now())`,[other,other+'@test.invalid']);await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'member','active',now(),now())`,[randomUUID(),identity.spaceId,other]);
 expect(await c.findCreation({spaceId:identity.spaceId,userId:other},'lookup-personal',null)).toEqual({goal_id:null});
 // Project access withdrawn (ownership moved away) or Project deleted: no id is revealed in any scope.
 // The lookups wrote nothing (no topic, Run, task, Session or job; topic rows unchanged).
 expect(await snapshot()).toEqual(before);
 // A deleted topic is absent.
 await new SourceGoalService(db.pool,config,port).stop(identity,personal.id,true);expect(await c.findCreation(identity,'lookup-personal',null)).toEqual({goal_id:null});
 // The Space becomes shared, where Project membership is the read boundary, and Project C moves to another owner.
 await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1",[identity.spaceId]);await db.pool.query('UPDATE projects SET owner_user_id=$2 WHERE id=$1',[pc,other]);
 await expect(new SourceGoalService(db.pool,config,port).read(identity,inC.id)).rejects.toMatchObject({statusCode:404});
 expect(await c.findCreation(identity,'lookup-c',pc)).toEqual({goal_id:null});expect(await c.findCreation(identity,'lookup-c',null)).toEqual({goal_id:null});
 await db.pool.query('UPDATE projects SET deleted_at=now() WHERE id=$1',[pa]);
 await expect(new SourceGoalService(db.pool,config,port).read(identity,inA.id)).rejects.toMatchObject({statusCode:404});
 expect(await c.findCreation(identity,'lookup-a',pa)).toEqual({goal_id:null});expect(await c.findCreation(identity,'lookup-a',null)).toEqual({goal_id:null});
});

it('a stale legacy alias can be removed without pausing a channel owned by another Following, and cannot resume or remap it',async ctx=>{
 if(!db.available)return ctx.skip();
 const {goal,service,version}=await prepared();await service.follow(identity,goal.id,{version_id:version.id,idempotency_key:'owner'});
 // A newer native Following has bindings without a legacy channel identity.
 await db.pool.query('UPDATE source_goals SET legacy_channel_id=NULL WHERE id=$1',[goal.id]);
 expect(await findLegacyGoal(db.pool,config,identity,channelId)).toEqual({goal_id:goal.id});
 const alias=await service.create(identity,{intent:'Old duplicate',agent_id:goal.agent_id,runtime_profile_id:goal.runtime_profile_id});
 await db.pool.query('UPDATE source_goals SET legacy_channel_id=$2,compatibility_json=$3 WHERE id=$1',[alias.id,channelId,{scheduler_owner:'legacy'}]);
 const before=await snapshot();
 for(const ownerPaused of [false,true]){
  if(ownerPaused)await service.stop(identity,goal.id);
  const owned=await snapshot();await service.stop(identity,alias.id);
  expect(await snapshot()).toEqual(owned);
  await expect(service.resume(identity,alias.id,'legacy')).rejects.toMatchObject({statusCode:409,message:'source_goal_owns_schedule'});
  expect(await snapshot()).toEqual(owned);
 }
 const paused=await snapshot();await service.stop(identity,alias.id,true);expect(await snapshot()).toEqual(paused);
 expect((await db.pool.query('SELECT status FROM source_channels WHERE id=$1',[channelId])).rows[0].status).toBe('active');
 expect((await db.pool.query('SELECT status FROM source_goals WHERE id=$1',[alias.id])).rows[0].status).toBe('deleted');
 expect((await snapshot()).source_items).toEqual(before.source_items);
});

it('locks the Source parent before channel writes while pausing a Channel topic',async ctx=>{
 if(!db.available)return ctx.skip();
 const {goal}=await prepared();
 const holder=await db.pool.connect();let settled=false;let pending:Promise<unknown>|undefined;
 try{
  await holder.query('BEGIN');await holder.query('SELECT id FROM source_connections WHERE id=$1 FOR UPDATE',[connectionId]);
  pending=withDbTransaction(db.pool,tx=>setLegacyGoalPaused(tx,identity,goal.id,true,config));
  void pending.then(()=>{settled=true},()=>{settled=true});
  await waitForLockWaiter(db.pool,{settled:()=>settled});expect(settled).toBe(false);
  await holder.query('COMMIT');await pending;
 }finally{await holder.query('ROLLBACK');holder.release();if(pending)await Promise.allSettled([pending]);}
});
