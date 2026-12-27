import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import {describe,it,expect} from 'vitest';
import {PgProposalApplyService} from '../src/modules/proposals/applyService.js';
import {previewNow} from './support/sourceGoalPreview.js';
import {randomUUID} from 'node:crypto';
import {monitoringFixture} from './support/monitoringFixture.js';
import {findLegacyGoal,takeGoalSchedulingOwnership} from '../src/modules/sources/goals/compatibility.js';
import {syncChannelCollectionSchedule} from '../src/modules/sources/sourceConnectionScheduler.js';
import {withDbTransaction} from '../src/modules/routeUtils/common.js';
import {SourceGoalService} from '../src/modules/sources/goals/service.js';
const {db,space,owner,project,agent,channel,connection,identity,scope,accept,config,service}=monitoringFixture(import.meta.filename);
/** The fixture's Project Source is manual; collecting it on a daily rule gives it its Channel topic in the one
 * collection scheduler. The owner's explicit Agent choice is recorded only when a test plans on it. */
async function topic(chooseAgent=false){await db.pool.query("UPDATE source_channels SET fetch_frequency='daily' WHERE id=$1",[channel]);await syncChannelCollectionSchedule(db.pool,channel);
 const {goal_id}=await findLegacyGoal(db.pool,config(),identity,channel);if(!goal_id)throw new Error('no channel topic');
 if(chooseAgent)await db.pool.query(`UPDATE source_goals SET agent_id=a.id,runtime_profile_id=(SELECT p.id FROM agent_runtime_profiles p WHERE p.agent_id=a.id ORDER BY p.id LIMIT 1) FROM (SELECT id FROM agents WHERE space_id=$2 ORDER BY id LIMIT 1) a WHERE source_goals.id=$1`,[goal_id,space]);
 return {goal:(await db.pool.query('SELECT * FROM source_goals WHERE id=$1',[goal_id])).rows[0]};}
const goals=()=>new SourceGoalService(db.pool,config(),{async execute(){throw new Error('No collection authorized by mapping')}});
it('gives a Project Source its Channel topic without touching its confirmed monitoring, then pauses/resumes through the canonical gate',async ctx=>{
 if(!db.available)return ctx.skip();const active=await accept({...scope(),schedule:{collection_time:'22:00',stop_time:'23:45',digest_time:'07:00',recent_window_candidates:100}});const monitoring=async()=>(await db.pool.query("SELECT to_jsonb(t) AS row FROM scheduler_tasks t WHERE task_type='project_information_monitoring'")).rows;const before=await monitoring();
 const m=await topic();expect(m.goal).toMatchObject({project_id:project,agent_id:null});expect(await monitoring()).toEqual(before);const view=await goals().read(identity,m.goal.id);expect(view.legacy?.source_connection_id).toBe(connection);expect(view.schedule).toMatchObject({status:'active'});
 await goals().stop(identity,m.goal.id);expect((await service().state(identity,project)).paused).toBe(true);await expect(service().start(identity,project,{version_id:active.id,config_hash:active.config_hash,kind:'check',idempotency_key:'paused'})).rejects.toMatchObject({statusCode:409});await goals().resume(identity,m.goal.id,'legacy');expect((await service().state(identity,project)).paused).toBe(false);
});
it('stops the Project trigger before transferring ownership, and a later stop of the goal restarts neither',async ctx=>{
 if(!db.available)return ctx.skip();await accept({...scope(),schedule:{collection_time:'22:00',stop_time:'23:45',digest_time:'07:00',recent_window_candidates:100}});const m=await topic();
 await withDbTransaction(db.pool,tx=>takeGoalSchedulingOwnership(tx,m.goal.id,space,channel));expect((await db.pool.query("SELECT status FROM scheduler_tasks WHERE task_type='project_information_monitoring'")).rows[0].status).toBe('paused');
 await goals().stop(identity,m.goal.id,true);expect((await db.pool.query("SELECT status FROM scheduler_tasks WHERE task_type='project_information_monitoring'")).rows[0].status).toBe('paused');expect((await db.pool.query("SELECT task_type,task_key FROM scheduler_tasks WHERE status='active' AND next_run_at IS NOT NULL AND task_type IN ('source_goal_tick','source_channel_scan','project_information_monitoring')")).rows).toEqual([]);expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0);
});
it('rechecks Project membership even when the caller still owns the source and goal',async ctx=>{
 if(!db.available)return ctx.skip();const m=await topic();const other=randomUUID();await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES($1,'Other','active',$2,'system',now(),now())`,[other,other+'@test.invalid']);await db.pool.query('UPDATE projects SET owner_user_id=$2 WHERE id=$1',[project,other]);await expect(goals().read(identity,m.goal.id)).rejects.toMatchObject({statusCode:404});await expect(findLegacyGoal(db.pool,config(),identity,channel)).rejects.toMatchObject({statusCode:404});expect((await goals().list(identity)).goals).toEqual([]);expect((await db.pool.query('SELECT owner_user_id FROM source_connections WHERE id=$1',[connection])).rows[0].owner_user_id).toBe(owner);
});
it('A3: a manual Project Source gets no Channel topic and its confirmed monitoring stays the Project\'s own',async ctx=>{
 if(!db.available)return ctx.skip();await accept(scope());const before=(await db.pool.query('SELECT to_jsonb(t) row FROM scheduler_tasks t ORDER BY id')).rows;expect(await syncChannelCollectionSchedule(db.pool,channel)).toBeNull();expect(await findLegacyGoal(db.pool,config(),identity,channel)).toEqual({goal_id:null});expect((await db.pool.query('SELECT count(*)::int n FROM source_goals')).rows[0].n).toBe(0);expect((await db.pool.query('SELECT to_jsonb(t) row FROM scheduler_tasks t ORDER BY id')).rows).toEqual(before);expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0);
});
it('A1: a full Project follow keeps a single automatic owner and refuses a parallel monitoring run',async ctx=>{
 if(!db.available)return ctx.skip();const monitored=await accept({...scope(),schedule:{collection_time:'22:00',stop_time:'23:45',digest_time:'07:00',recent_window_candidates:100}});const m=await topic(true);const author=randomUUID();const {seedRun}=await import('./support/domainSeeds.js');const agent=(await db.pool.query('SELECT current_version_id FROM agents WHERE id=$1',[m.goal.agent_id])).rows[0];await seedRun(db.pool,{id:author,agent:m.goal.agent_id,version:agent.current_version_id,space,owner,existingAgent:true});await db.pool.query('UPDATE runs SET project_id=$2,instructed_by_user_id=$3,contract_snapshot_json=$4 WHERE id=$1',[author,project,owner,{workflow_input_json:{source_goal:{goal_id:m.goal.id,purpose:'explore'}}}]);
 const executor={async execute(){return {output:{contract_version:'custom_source.handler_output.v1',items:[{external_id:'project-source',title:String(m.goal.intent_json.intent),source_uri:'https://arxiv.org/abs/2601.00001',published_at:'2026-10-27T00:00:00Z',snapshots:[],evidence:[]}]},fixture:{responses:[]},filesRoot:'/tmp',envelope:{capture_policy:'reference_only',retention_policy:'metadata_only'},source_kind:'feed',cursor:{},cleanup:async()=>{}}}};const s=new SourceGoalService(db.pool,config(),executor);const v=await s.writeVersion(identity,{goal_id:m.goal.id,expected_revision:0,plan:{title:'Robotics',summary:'Existing Project direction',sources:[{source_connection_id:connection,source_channel_id:channel,reason:'Existing Project source',supports_history:false,implementation:{kind:'connector'}}],limitations:[]}},author);
 for(const key of ['first']){await previewNow(s,identity,m.goal.id,v.id,AbortSignal.timeout(10000));await s.follow(identity,m.goal.id,{version_id:v.id,idempotency_key:key});expect((await db.pool.query("SELECT task_type FROM scheduler_tasks WHERE status='active' AND next_run_at IS NOT NULL AND task_type IN ('source_goal_tick','source_channel_scan','project_information_monitoring') ORDER BY task_type")).rows).toEqual([{task_type:'source_goal_tick'}]);}
 // A historical alias must not pause the live channel or change Project monitoring.
 await db.pool.query('UPDATE source_goals SET legacy_channel_id=NULL WHERE id=$1',[m.goal.id]);
 const alias=await s.create(identity,{intent:'Legacy duplicate',project_id:project,agent_id:m.goal.agent_id,runtime_profile_id:m.goal.runtime_profile_id});
 await db.pool.query('UPDATE source_goals SET legacy_channel_id=$2,compatibility_json=$3 WHERE id=$1',[alias.id,channel,{scheduler_owner:'legacy'}]);
 const tasks=(await db.pool.query('SELECT to_jsonb(t) row FROM scheduler_tasks t ORDER BY id')).rows;
 const monitorPaused=(await service().state(identity,project)).paused;
 await s.stop(identity,alias.id,true);
 expect((await db.pool.query('SELECT status FROM source_channels WHERE id=$1',[channel])).rows[0].status).toBe('active');
 expect((await db.pool.query('SELECT to_jsonb(t) row FROM scheduler_tasks t ORDER BY id')).rows).toEqual(tasks);
 expect((await service().state(identity,project)).paused).toBe(monitorPaused);
 // The followed topic owns the Source schedule; a manual Project monitoring run cannot double-collect it.
 await expect(service().start(identity,project,{version_id:monitored.id,config_hash:monitored.config_hash,kind:'check',idempotency_key:'parallel'})).rejects.toMatchObject({statusCode:409});expect((await db.pool.query('SELECT count(*)::int n FROM extraction_jobs')).rows[0].n).toBe(0);
});

describe('Project monitoring and a topic taking its Source serialize on one ownership check',()=>{
 const daily=(collection_time='22:00')=>({...scope(),schedule:{collection_time,stop_time:'23:45',digest_time:'07:00',recent_window_candidates:100}});
 const ask=(key:string,cfg:Record<string,unknown>=daily(),expected:string|null=null)=>service().propose(identity,project,{config:cfg,expected_active_version_id:expected,idempotency_key:key});
 const monitoringTasks=async()=>(await db.pool.query("SELECT status,next_run_at FROM scheduler_tasks WHERE task_type='project_information_monitoring' ORDER BY id")).rows;
 const projectRow=async()=>(await db.pool.query('SELECT (SELECT active_version_id FROM project_information_monitorings WHERE project_id=$1 ORDER BY created_at LIMIT 1) AS active,(SELECT paused FROM project_information_monitorings WHERE project_id=$1 ORDER BY created_at LIMIT 1) AS paused',[project])).rows[0];
 const rules=async()=>Number((await db.pool.query('SELECT count(*) FROM source_post_processing_rules WHERE space_id=$1',[space])).rows[0].count);
 /** A Project topic confirmed over the fixture Source, the way activation does it: takeover, then its active version. */
 async function topicTakes(){
  const goal=randomUUID();
  await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
   VALUES ($1,$2,$3,$4,$5,$6,'{"intent":"Secret topic name","includes":[],"excludes":[]}'::jsonb,'{}'::jsonb,'draft',now())`,[goal,space,owner,project,agent,randomUUID()]);
  await db.pool.query('INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,$5::jsonb)',[randomUUID(),space,goal,connection,JSON.stringify({source_connection_id:connection,source_channel_id:channel})]);
  return {goal,take:()=>withDbTransaction(db.pool,async tx=>{await takeGoalSchedulingOwnership(tx,goal,space,channel);await tx.query("UPDATE source_goals SET active_version_id=$2,status='running' WHERE id=$1",[goal,randomUUID()]);}),
   stop:()=>db.pool.query("UPDATE source_goals SET status='deleted' WHERE id=$1",[goal])};
 }
 const refusedQuietly=async(p:Promise<unknown>)=>{await expect(p).rejects.toMatchObject({statusCode:409});await expect(p).rejects.toThrow(/^(?!.*Secret topic name).*collection topic/);};
 it('approval after a topic took the Source refuses with no effect, also twice at once, and succeeds once the topic stops',async ctx=>{
  if(!db.available)return ctx.skip();
  const apply=new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());const proposed=await ask('race-approve');
  for(const dep of proposed.dependencies??[])await apply.accept(String(dep.id),identity);
  const t=await topicTakes();await t.take();const rulesBefore=await rules();
  await refusedQuietly(apply.accept(String(proposed.proposal!.id),identity));
  const twice=await Promise.allSettled([apply.accept(String(proposed.proposal!.id),identity),apply.accept(String(proposed.proposal!.id),identity)]);
  expect(twice.map(r=>r.status)).toEqual(['rejected','rejected']);
  expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[proposed.proposal!.id])).rows[0].status).toBe('pending');
  expect(await monitoringTasks()).toEqual([]);expect(await projectRow()).toMatchObject({active:null});expect(await rules()).toBe(rulesBefore);
  // The refusal is not terminal: once the topic stops, the same approval installs one schedule, once.
  await t.stop();
  const retried=await Promise.allSettled([apply.accept(String(proposed.proposal!.id),identity),apply.accept(String(proposed.proposal!.id),identity)]);
  expect(retried.some(r=>r.status==='fulfilled')).toBe(true);
  // Approving it again is a no-op, never a second schedule.
  expect(await apply.accept(String(proposed.proposal!.id),identity)).toBeNull();
  expect(await monitoringTasks()).toMatchObject([{status:'active'}]);expect(await projectRow()).toMatchObject({active:proposed.version!.id,paused:0});
 });
 it('a topic taking an active monitoring Source pauses it; resume, timing changes, reuse and start stay refused until it stops',async ctx=>{
  if(!db.available)return ctx.skip();
  const apply=new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());const active=await accept(daily());
  const earlier=await ask('earlier',daily('20:00'),active.id);expect(earlier.dependencies).toEqual([]);
  const t=await topicTakes();await t.take();
  expect((await service().state(identity,project)).paused).toBe(true);expect(await monitoringTasks()).toEqual([{status:'paused',next_run_at:null}]);
  const before={tasks:await monitoringTasks(),project:await projectRow(),rules:await rules()};
  await refusedQuietly(service().setPaused(identity,project,active.id,false));
  await refusedQuietly(apply.accept(String(earlier.proposal!.id),identity));
  await refusedQuietly(ask('later',daily('21:00'),active.id));
  await refusedQuietly(ask('same-again',daily(),active.id));
  await refusedQuietly(service().start(identity,project,{version_id:active.id,config_hash:active.config_hash,kind:'check',idempotency_key:'owned'}));
  expect({tasks:await monitoringTasks(),project:await projectRow(),rules:await rules()}).toEqual(before);
  // Pausing stays allowed; resuming and the timing change work again once the topic no longer owns the Source.
  await service().setPaused(identity,project,active.id,true);
  await t.stop();await service().setPaused(identity,project,active.id,false);
  expect(await monitoringTasks()).toMatchObject([{status:'active'}]);
  await apply.accept(String(earlier.proposal!.id),identity);
  expect(await monitoringTasks()).toMatchObject([{status:'active'}]);expect(await projectRow()).toMatchObject({active:earlier.version!.id,paused:0});
 });
 it('an approval racing a takeover leaves the Source with one schedule owner',async ctx=>{
  if(!db.available)return ctx.skip();
  const apply=new PgProposalApplyService(config(), createDefaultProposalApplierRegistry());const proposed=await ask('race');
  for(const dep of proposed.dependencies??[])await apply.accept(String(dep.id),identity);
  const t=await topicTakes();
  const [approved,taken]=await Promise.allSettled([apply.accept(String(proposed.proposal!.id),identity),t.take()]);
  expect(taken.status).toBe('fulfilled');
  const row=await projectRow();
  if(approved.status==='fulfilled')expect(row).toMatchObject({active:proposed.version!.id,paused:1});else expect(row).toMatchObject({active:null});
  expect((await monitoringTasks()).filter(task=>task.status==='active')).toEqual([]);
 });
});
