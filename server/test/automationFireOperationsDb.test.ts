import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import {AsyncResource} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AUTOMATION_FIRE_JOB} from '@rainver/protocol';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedSpaceOwnerProject,seedSpaceMember,seedAgentWithVersion,seedServerRuntimeProfile} from './support/domainSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import {loadConfig} from '../src/config.js';
import {withTransaction} from '../src/db/tx.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {registerRoutes} from '../src/modules/automations/routes.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {registerAutomationFireJob} from '../src/modules/automations/fireRequests.js';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {performJobEffect,bindJobEffectAuthority} from '../src/modules/jobs/effectAuthority.js';
import {jobToOut} from '../src/modules/jobs/routes.js';
import {automationTargetHandlerRegistry} from '../src/modules/automations/targetRegistry.js';
import {AutomationService} from '../src/modules/automations/service.js';
import {PgAutomationRepository} from '../src/modules/automations/repository.js';
import {registerAutomationOwnedTargetHandlers} from '../src/modules/automations/targetHandlers.js';
const db=useTestDatabase(import.meta.filename);
let space:string,owner:string,agent:string,project:string,id:string;
let app:ReturnType<typeof buildModuleServer>,queue:PgJobQueueRepository,registry:JobHandlerRegistry;
const base=()=>`/api/v1/spaces/${space}/automations`;
const send=(url:string,payload:object={},key:string|null=randomUUID())=>app.inject({method:'POST',url,payload,headers:key?{'idempotency-key':key}:{}});
const fire=(key:string|null=randomUUID(),body:object={})=>send(`${base()}/${id}/fire`,body,key);
const work=()=>new JobWorker(queue,registry,'fire-test',[AUTOMATION_FIRE_JOB]).processOne();
const result=(job:string)=>app.inject({method:'GET',url:`${base()}/${id}/fire-requests/${job}`});

async function expectNoTargetWork() {
  expect((await db.pool.query('SELECT id FROM runs')).rows).toEqual([]);
  expect((await db.pool.query('SELECT id FROM automation_runs')).rows).toEqual([]);
  expect((await db.pool.query("SELECT id FROM jobs WHERE job_type='agent_run'")).rows).toEqual([]);
}

async function expectUnsettledReplacementClaim(jobId: string) {
  expect(await queue.getJob(jobId)).toMatchObject({
    status: 'running',
    claimed_by: 'replacement',
    error: null,
    completed_at: null,
  });
  expect(await queue.getEvents(jobId)).toMatchObject([
    {event_type: 'status_change', message: 'Job started by server worker'},
  ]);
}

beforeEach(async()=>{
 if(!db.available)return;
 await resetTables(db.pool,['spaces','users','machines'],{cascade:true});
 space=randomUUID();owner=randomUUID();agent=randomUUID();project=randomUUID();
 await seedSpaceOwnerProject(db.pool,{space,owner,project});
 await seedAgentWithVersion(db.pool,{space,owner,agent,version:randomUUID(),name:'Agent'});
 await seedServerRuntimeProfile(db.pool,{space,agent,hostId:randomUUID()});
 const folder=randomUUID();
 await db.pool.query("INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at) VALUES($1,$2,$3,$4,'Code','active','code',true,false,false,now(),now())",[folder,space,project,owner]);
 const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri});
 app=buildModuleServer(config,[{name:'automations',registerRoutes},systemActionsModule]);
 __setAuthIdentityForTests({spaceId:space,userId:owner});
 const made=await send(base(),{name:'Fire',agent_id:agent,project_id:project,project_folder_id:folder,trigger_type:'schedule',config_json:{target_type:'agent_run',prompt:'Configured',cron:'0 * * * *'}});
 expect(made.statusCode,made.body).toBe(201);id=made.json().data.id;
 queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);registry=new JobHandlerRegistry();registerAutomationFireJob(registry,config);
});
afterEach(async()=>{__setAuthIdentityForTests(null);registerAutomationOwnedTargetHandlers();await app?.close();});
describe('formal durable automation.fire',()=>{
 it('requires a key and strict input, atomically queues once, then uses the real Run owner and readable receipt',async()=>{
  expect((await fire(null)).statusCode).toBe(422);
  expect((await fire(randomUUID(),{trigger_type:'schedule'})).statusCode).toBe(422);
  expect((await fire(randomUUID(),{owner_user_id:owner})).statusCode).toBe(422);
  const key=randomUUID(),accepted=await fire(key,{prompt:'My request'});
  expect(accepted.statusCode,accepted.body).toBe(202);
  expect((await send('/api/v1/actions/automation.fire',{space_id:space,automation_id:id,prompt:'My request'},key)).json()).toEqual(accepted.json());
  expect((await db.pool.query('SELECT id FROM runs')).rows).toHaveLength(0);
  expect((await db.pool.query('SELECT max_attempts FROM jobs WHERE job_type=$1',[AUTOMATION_FIRE_JOB])).rows).toEqual([{max_attempts:1}]);
  expect((await work()).status).toBe('completed');
  const job=await queue.getJob(accepted.json().data.job_id);expect(job?.result_json).toMatchObject({value:{trigger_origin:'manual'}});
  const value=(await result(job!.id)).json();expect(value.outcome).toBe('completed');expect(value.result.run_id).toBeTruthy();
  expect((await db.pool.query('SELECT instructed_by_user_id,trigger_origin,project_id FROM runs WHERE id=$1',[value.result.run_id])).rows).toEqual([{instructed_by_user_id:owner,trigger_origin:'manual',project_id:project}]);
  expect((await db.pool.query('SELECT id FROM automation_runs')).rows).toHaveLength(1);
  expect((await db.pool.query("SELECT id FROM jobs WHERE job_type='agent_run'")).rows).toHaveLength(1);
  expect(jobToOut(job!).payload).toBeNull();expect(jobToOut(job!).result).toBeNull();
  expect((await fire(key,{prompt:'My request'})).json()).toEqual(accepted.json());
  expect((await db.pool.query('SELECT id FROM jobs WHERE job_type=$1',[AUTOMATION_FIRE_JOB])).rows).toHaveLength(1);
 });
 it('rechecks authority on current-key replay and on private result release',async()=>{
  const key=randomUUID(),accepted=await fire(key);expect(accepted.statusCode,accepted.body).toBe(202);
  await db.pool.query("UPDATE users SET status='disabled' WHERE id=$1",[owner]);
  expect((await fire(key)).statusCode).toBe(404);
  expect([403,404]).toContain((await result(accepted.json().data.job_id)).statusCode);
  expect((await work()).status).toBe('failed');
  expect((await db.pool.query('SELECT id FROM runs')).rows).toHaveLength(0);
 });
 it.each(['configuration','version','grant'] as const)('refuses stale %s before the target creates work',async kind=>{
  const accepted=await fire();expect(accepted.statusCode,accepted.body).toBe(202);
  if(kind==='configuration')await db.pool.query("UPDATE automations SET config_json=config_json || '{\"prompt\":\"changed\"}'::jsonb WHERE id=$1",[id]);
  if(kind==='version')await db.pool.query("UPDATE agent_runtime_profiles SET runtime_config_json='{\"changed\":true}' WHERE agent_id=$1",[agent]);
  if(kind==='grant')await db.pool.query("UPDATE automation_credential_grants SET status='revoked' WHERE automation_id=$1",[id]);
  expect((await work()).status).toBe('failed');
  expect((await db.pool.query('SELECT id FROM runs')).rows).toHaveLength(0);
 });
 it('rolls intent and core receipt back when mandatory audit fails at COMMIT',async()=>{
  await db.pool.query(`CREATE FUNCTION refuse_fire_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS(SELECT 1 FROM jobs WHERE job_type='automation_fire') THEN RAISE EXCEPTION 'injected fire audit failure'; END IF; RETURN NEW; END $$`);
  await db.pool.query('CREATE CONSTRAINT TRIGGER refuse_fire_audit AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_fire_audit()');
  const key=randomUUID();
  try{
   expect((await fire(key)).statusCode).toBeGreaterThanOrEqual(500);
   expect((await db.pool.query('SELECT id FROM jobs WHERE job_type=$1',[AUTOMATION_FIRE_JOB])).rows).toHaveLength(0);
   expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE idempotency_key=$1',[key])).rows).toHaveLength(0);
  }finally{await db.pool.query('DROP TRIGGER refuse_fire_audit ON policy_decision_records');}
  expect((await fire(key)).statusCode).toBe(202);
 });
 it('refuses an invalidated worker claim at the target owner and never repeats unknown work', async () => {
   const original = automationTargetHandlerRegistry.get('agent_run')!;
   await db.pool.query("UPDATE automations SET config_json='{\"target_type\":\"context_ops_review_cycle\"}' WHERE id=$1", [id]);
   const key = randomUUID();
   let jobId: string;
   let targetCalls = 0;
   automationTargetHandlerRegistry.register('context_ops_review_cycle', {
     preflight: async () => ({executable: true}),
     execute: async (context) => {
       targetCalls++;
       await db.pool.query("UPDATE jobs SET claimed_by='replacement' WHERE id=$1", [jobId]);
       return original.execute(context);
     },
   }, 'contextOps');
   const accepted = await fire(key);
   expect(accepted.statusCode, accepted.body).toBe(202);
   jobId = accepted.json().data.job_id;

   expect(await work()).toEqual({status: 'skipped', job_id: jobId});
   await expectUnsettledReplacementClaim(jobId);
   await expectNoTargetWork();
   const row = (await queue.getJob(jobId))!;
   expect(row.result_json).toEqual({source_dispatch: 'started'});
   expect((await result(jobId)).json()).toMatchObject({status: 'running', outcome: 'pending', result: null, error: null});
   // Even a dispatch carrying the replacement claim must stop at the start fence.
   await expect(registry.dispatch({
     job_id: jobId, space_id: space, user_id: owner, job_type: AUTOMATION_FIRE_JOB,
     attempts: row.attempts, max_attempts: row.max_attempts, worker_id: 'replacement', payload: row.payload_json!,
   })).rejects.toThrow('will not be repeated');
   expect(targetCalls).toBe(1);

   const reclaimed = await queue.reclaimStuckJobs(600, new Date(Date.now() + 3_600_000));
   expect(reclaimed).toMatchObject({reclaimed_count: 1, exhausted_jobs: [{id: jobId}], failures: []});
   expect((await result(jobId)).json()).toMatchObject({
     status: 'failed', outcome: 'unknown', result: null, error: 'Execution outcome unknown; fire will not be repeated',
   });
   const replay = await fire(key);
   expect(replay.statusCode, replay.body).toBe(202);
   expect(replay.json()).toEqual(accepted.json());
   expect(await work()).toEqual({status: 'idle'});
   expect((await db.pool.query('SELECT id FROM jobs WHERE job_type=$1', [AUTOMATION_FIRE_JOB])).rows).toEqual([{id: jobId}]);
   await expectNoTargetWork();
 });

 it.each(['authority', 'claim'] as const)('rechecks %s at the actual external effect after asynchronous preparation', async (kind) => {
   await db.pool.query("UPDATE automations SET config_json='{\"target_type\":\"context_ops_review_cycle\"}' WHERE id=$1", [id]);
   let jobId: string;
   const incoming = new AsyncResource('test incoming Host event');
   let boundaryCalls = 0;
   let sends = 0;
   automationTargetHandlerRegistry.register('context_ops_review_cycle', {
     preflight: async () => ({executable: true}),
     execute: async () => {
       const send = bindJobEffectAuthority(() => performJobEffect(() => { sends++; }));
       if (kind === 'authority') {
         await db.pool.query("UPDATE users SET status='disabled' WHERE id=$1", [owner]);
       } else {
         await db.pool.query("UPDATE jobs SET claimed_by='replacement' WHERE id=$1", [jobId]);
       }
       boundaryCalls++;
       await incoming.runInAsyncScope(send);
       return {sent: true};
     },
   }, 'contextOps');
   const accepted = await fire();
   expect(accepted.statusCode, accepted.body).toBe(202);
   jobId = accepted.json().data.job_id;

   const outcome = await work();
   expect(boundaryCalls).toBe(1);
   expect(sends).toBe(0);
   const row = await queue.getJob(jobId);
   expect(row?.result_json).toEqual({source_dispatch: 'started'});
   if (kind === 'claim') {
     expect(outcome).toEqual({status: 'skipped', job_id: jobId});
     await expectUnsettledReplacementClaim(jobId);
   } else {
     expect(outcome).toMatchObject({status: 'failed', job_id: jobId, error: expect.any(String)});
     expect(row).toMatchObject({status: 'failed', claimed_by: 'fire-test', completed_at: expect.anything()});
     expect(row?.error).toBeTruthy();
     expect(await queue.getEvents(jobId)).toMatchObject([
       {event_type: 'status_change', message: 'Job started by server worker'},
       {event_type: 'error', message: expect.stringMatching(/^Job failed: /)},
     ]);
   }
   await expectNoTargetWork();
 });

 it('scheduler sweeps commit the same single-attempt intent once per due slot and use the same worker',async()=>{
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute' WHERE task_type='automation' AND task_key=$1",[id]);
  const service=()=>new AutomationService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),new PgAutomationRepository(db.pool));
  const counts=await Promise.all([service().scanAndFire(),service().scanAndFire()]);
  expect(counts.reduce((a,b)=>a+b,0)).toBe(1);
  const jobs=(await db.pool.query('SELECT payload_json,max_attempts FROM jobs WHERE job_type=$1',[AUTOMATION_FIRE_JOB])).rows;
  expect(jobs).toHaveLength(1);expect(jobs[0].max_attempts).toBe(1);expect(jobs[0].payload_json.trigger_type).toBe('schedule');
  expect((await db.pool.query('SELECT id FROM runs')).rows).toHaveLength(0);
  expect((await work()).status).toBe('completed');
  expect((await db.pool.query('SELECT trigger_type FROM automation_runs')).rows).toEqual([{trigger_type:'schedule'}]);
  expect((await service().scanAndFire())).toBe(0);
 });

});

it('holds one due slot for an offline browser and expires it with one private notice',async()=>{
  const service=new AutomationService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),new PgAutomationRepository(db.pool));
  const settings={browser:'chrome',origin:'https://fixture.test',scheduled:true,automation_id:id,share_counts:true,
    catch_up_minutes:60,unknown_effects:false,navigate:false,capture:false,edit:false};
  await db.pool.query(`INSERT INTO browser_grants(id,user_id,agent_id,task_key,host_id,settings)
    VALUES($1,$2,$3,'*',$4,$5)`,[randomUUID(),owner,agent,randomUUID(),JSON.stringify(settings)]);
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '2 minutes' WHERE task_type='automation' AND task_key=$1",[id]);
  for(let i=0;i<2;i++) expect(await service.scanAndFire()).toBe(0);
  expect((await db.pool.query("SELECT title FROM activity_records WHERE user_id=$1 AND title LIKE 'Browser check%'",[owner])).rows)
    .toEqual([{title:'Browser check waiting'}]);
  await db.pool.query("UPDATE automations SET config_json=jsonb_set(config_json,'{cron}',to_jsonb($1::text)) WHERE id=$2",
    ['0 '+((new Date().getUTCHours()+12)%24)+' * * *',id]);
  await db.pool.query("UPDATE browser_grants SET settings=jsonb_set(settings,'{catch_up_minutes}','1') WHERE agent_id=$1",[agent]);
  expect(await service.scanAndFire()).toBe(0);
  expect((await db.pool.query("SELECT title FROM activity_records WHERE user_id=$1 AND title LIKE 'Browser check%'",[owner])).rows)
    .toEqual([{title:'Browser check expired'}]);
  await expectNoTargetWork();
});

it('rechecks connection and consumes only the latest browser slot once after reconnect',async()=>{
  const {PgHostRepository}=await import('../src/modules/hosts/repository.js');
  const {sharedHostConnectionRegistry:hosts}=await import('../src/modules/hosts/connectionRegistry.js');
  const remote=await new PgHostRepository(db.pool).issuePairingCode(owner,'Schedule browser');
  if(!('host_id' in remote)) throw Error(remote.detail);
  const host=remote.host_id;
  const service=new AutomationService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),new PgAutomationRepository(db.pool));
  await db.pool.query("UPDATE hosts SET status='online' WHERE id=$1",[host]);
  await db.pool.query(`INSERT INTO browser_grants(id,user_id,agent_id,task_key,host_id,settings)
    VALUES($1,$2,$3,'*',$4,$5)`,[randomUUID(),owner,agent,host,JSON.stringify({
    browser:'chrome',origin:'https://fixture.test',scheduled:true,automation_id:id,share_counts:true,
    catch_up_minutes:120,unknown_effects:false,navigate:false,capture:false,edit:false})]);
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '6 hours' WHERE task_type='automation' AND task_key=$1",[id]);
  expect(await service.scanAndFire()).toBe(0);
  const sink:import('../src/modules/hosts/connectionRegistry.js').HostFrameSink={close(){},send(frame){
    if(frame.type==='browser_request' && frame.request.kind==='monitor')
      hosts.browserReply(host,frame.request_id,{status:'connected',active:0,paused:0});
  }};
  hosts.registerConnection(host,sink);
  try{
    expect(await service.scanAndFire()).toBe(1);
    expect(await service.scanAndFire()).toBe(0);
    const jobs=(await db.pool.query('SELECT payload_json FROM jobs WHERE job_type=$1',[AUTOMATION_FIRE_JOB])).rows;
    expect(jobs).toHaveLength(1);
    expect(Date.now()-Date.parse(jobs[0].payload_json.schedule_slot)).toBeLessThan(3601000);
    expect((await work()).status).toBe('completed');
    const run=(await db.pool.query('SELECT capabilities_json FROM runs')).rows[0];
    expect(run.capabilities_json).toContain('browser.page.use');
  }finally{hosts.unregisterConnection(host,sink)}
});

it('commits other due plans while a secondary browser monitor is unresponsive', async () => {
  const { PgHostRepository } = await import('../src/modules/hosts/repository.js');
  const { sharedHostConnectionRegistry: hosts } = await import('../src/modules/hosts/connectionRegistry.js');
  const remote = await new PgHostRepository(db.pool).issuePairingCode(owner, 'Slow synthetic browser');
  if (!('host_id' in remote)) throw Error(remote.detail);
  const host = remote.host_id;
  const service = new AutomationService(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), new PgAutomationRepository(db.pool));
  const folder = (await db.pool.query('SELECT project_folder_id FROM automations WHERE id=$1', [id])).rows[0].project_folder_id;
  const another = await send(base(), { name: 'Other schedule', agent_id: agent, project_id: project,
    project_folder_id: folder, trigger_type: 'schedule',
    config_json: { target_type: 'agent_run', prompt: 'Other', cron: '0 * * * *' },
  });
  expect(another.statusCode, another.body).toBe(201);
  const other = another.json().data.id;
  await db.pool.query("UPDATE hosts SET status='online' WHERE id=$1", [host]);
  await db.pool.query(`INSERT INTO browser_grants(id,user_id,agent_id,task_key,host_id,settings)
    VALUES($1,$2,$3,'*',$4,$5)`, [randomUUID(), owner, agent, host, {
      browser: 'chrome', origin: 'https://primary.test', scheduled: true, automation_id: id, share_counts: true,
      catch_up_minutes: 120, unknown_effects: false, navigate: false, capture: false, edit: false,
      sites: [{ browser: 'msedge', origin: 'https://secondary.test' }],
    }]);
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '2 minutes' WHERE task_type='automation'");
  const monitored = new Set();
  const sink: import('../src/modules/hosts/connectionRegistry.js').HostFrameSink = {
    close() {},
    send(frame) {
      if (frame.type !== 'browser_request' || frame.request.kind !== 'monitor') return;
      monitored.add(frame.request.browser);
      if (frame.request.browser === 'chrome')
        hosts.browserReply(host, frame.request_id, { status: 'connected', active: 0, paused: 0 });
    },
  };
  hosts.registerConnection(host, sink);
  try {
    const pending = Promise.all([service.scanAndFire(), service.scanAndFire()]);
    const jobs = async () => (await db.pool.query('SELECT payload_json FROM jobs WHERE job_type=$1', [AUTOMATION_FIRE_JOB])).rows;
    await expect.poll(async () => (await jobs()).map(row => row.payload_json.input.automation_id), { timeout: 900 }).toEqual([other]);
    expect((await pending).reduce((a, b) => a + b, 0)).toBe(1);
    expect(monitored).toEqual(new Set(['chrome', 'msedge']));
    expect(await jobs()).toHaveLength(1);
  } finally {
    hosts.unregisterConnection(host, sink);
  }
});

it.each([403, 422])('consumes a permanently refused %s slot and routes one content-free notice per lawful recipient, never again once closed', async status => {
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const repo = new PgAutomationRepository(db.pool);
  const scanner = new AutomationService(config, repo);
  const due = () => db.pool.query(
    "UPDATE scheduler_tasks SET next_run_at=now()-interval '5 days' WHERE task_type='automation' AND task_key=$1", [id],
  );
  // People who must hear nothing: a member who left the Project and a Space member who never read it.
  const departed = randomUUID(), outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: departed });
  await seedSpaceMember(db.pool, { space, user: outsider });
  await db.pool.query(
    `INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'member','revoked',now(),now())`, [randomUUID(), space, project, departed],
  );
  await db.pool.query("UPDATE automations SET name='Secret quarterly plan' WHERE id=$1", [id]);
  let lawful: string;
  if (status === 403) {
    // A Project Automation whose creator lost write: only the Project's managers hear of it, never the creator privately.
    lawful = randomUUID();
    await seedSpaceMember(db.pool, { space, user: lawful, role: 'owner' });
    await db.pool.query('UPDATE projects SET owner_user_id=$2 WHERE id=$1', [project, lawful]);
    await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2", [space, owner]);
    await db.pool.query(
      `INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, owner],
    );
  } else {
    // A target no Project shares is its owner's own work: the owner alone hears of it.
    lawful = owner;
    await db.pool.query("UPDATE automations SET config_json=jsonb_set(config_json,'{target_type}','\"retired_target\"') WHERE id=$1", [id]);
  }
  await expect(withTransaction(db.pool, tx =>
    AutomationService.forFireAdmissionTransaction(config, tx).prepareFire({
      spaceId: space, automationId: id, actorUserId: owner, triggerType: 'schedule',
    }),
  )).rejects.toMatchObject({ statusCode: status });
  await due();
  expect(await Promise.all([scanner.scanAndFire(), scanner.scanAndFire()])).toEqual([0, 0]);
  const nextSlot = (await repo.get(space, id))!.next_run_at!;
  expect(Date.parse(nextSlot)).toBeGreaterThan(Date.now());
  const alerts = async () => (await db.pool.query(
    `SELECT id,status,visibility,owner_user_id,title,content,payload_json->>'alert_kind' AS kind FROM activity_records
      WHERE space_id=$1 AND activity_type='operational_alert' ORDER BY payload_json->>'alert_kind'`, [space],
  )).rows;
  const code = status === 403 ? 'automation_authority_changed' : 'automation_config_invalid';
  const sent = await alerts();
  expect(sent).toEqual([
    ...(status === 422 ? [{
      id: expect.any(String), status: 'raw', visibility: 'private', owner_user_id: owner, kind: 'automation_fire_failed',
      title: 'Automation failed to run', content: 'A scheduled Automation could not start. Open the automation center for its state.',
    }] : []),
    {
      id: expect.any(String), status: 'raw', visibility: 'private', owner_user_id: lawful, kind: 'work_failure',
      title: 'Automatic work needs attention (automation)', content: `${code}. You manage this work: open it to see what it needs.`,
    },
  ]);
  // Neither the item's title nor the refusal's raw message reaches anyone, and no one outside the lawful recipient hears.
  for (const alert of sent) expect(`${alert.title} ${alert.content}`).not.toMatch(/Secret quarterly plan|Requires project writer|Unsupported automation target_type|retired_target/);
  expect(sent.map(alert => alert.owner_user_id)).not.toContain(departed);
  expect(sent.map(alert => alert.owner_user_id)).not.toContain(outsider);
  if (status === 403) expect(sent.map(alert => alert.owner_user_id)).not.toContain(owner);
  expect(await scanner.scanAndFire()).toBe(0);
  expect((await repo.get(space, id))?.next_run_at).toBe(nextSlot);
  // Closed alerts stay closed when the same refusal recurs at the next slot.
  await db.pool.query("UPDATE activity_records SET status='archived' WHERE space_id=$1 AND activity_type='operational_alert'", [space]);
  await due();
  expect(await scanner.scanAndFire()).toBe(0);
  expect(await alerts()).toEqual(sent.map(alert => ({ ...alert, status: 'archived' })));
  expect(Date.parse((await repo.get(space, id))!.next_run_at!)).toBeGreaterThan(Date.now());
  expect((await db.pool.query('SELECT id FROM jobs WHERE job_type=$1', [AUTOMATION_FIRE_JOB])).rows).toEqual([]);
  await expectNoTargetWork();
});

it('bounds a large sweep and retries a slot after a connection-class enqueue failure', async () => {
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const repo = new PgAutomationRepository(db.pool);
  const scanner = new AutomationService(config, repo);
  const folder = (await db.pool.query('SELECT project_folder_id FROM automations WHERE id=$1', [id])).rows[0].project_folder_id;
  const total = 24;
  for (let i = 1; i < total; i++) {
    const result = await send(base(), {
      name: 'Due ' + i, agent_id: agent, project_id: project, project_folder_id: folder,
      trigger_type: 'schedule', config_json: { target_type: 'agent_run', prompt: 'Sweep', cron: '0 * * * *' },
    });
    expect(result.statusCode, result.body).toBe(201);
  }
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '2 minutes' WHERE task_type='automation'");
  const originalSlot = (await repo.get(space, id))?.next_run_at;
  await db.pool.query(`
    CREATE FUNCTION fail_one_fire_connection() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.job_type='automation_fire' THEN
        IF NEW.payload_json#>>'{input,automation_id}' = TG_ARGV[0] THEN
          RAISE EXCEPTION 'injected connection failure' USING ERRCODE='08006';
        END IF;
        PERFORM pg_sleep(0.05);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fail_one_fire_connection BEFORE INSERT ON jobs
      FOR EACH ROW EXECUTE FUNCTION fail_one_fire_connection('${id}');
  `);
  const activeAdmissions = async () => Number((await db.pool.query(`
    SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
      AND xact_start IS NOT NULL AND pid<>pg_backend_pid()
  `)).rows[0].count);
  const executions = async () => (await db.pool.query(
    "SELECT payload_json#>>'{input,automation_id}' AS id FROM jobs WHERE job_type=$1", [AUTOMATION_FIRE_JOB],
  )).rows.map(row => row.id);
  const sweep = scanner.scanAndFire();
  try {
    await expect.poll(activeAdmissions).toBeGreaterThan(0);
    expect(await activeAdmissions()).toBeLessThanOrEqual(4);
    expect(await sweep).toBe(total - 1);
    expect((await repo.get(space, id))?.next_run_at).toBe(originalSlot);
    expect(await executions()).not.toContain(id);
    // A Project Automation's infrastructure fault reaches its managers through the work routing only: no private
    // creator notice, no raw error, no name; the slot stays due and the closed notice stays closed on the retry.
    const notices = async () => (await db.pool.query(
      `SELECT owner_user_id,status,title,content,payload_json->>'alert_kind' AS kind FROM activity_records
        WHERE space_id=$1 AND activity_type='operational_alert'`, [space])).rows;
    expect(await notices()).toEqual([{
      owner_user_id: owner, status: 'raw', kind: 'work_failure', title: 'Automatic work needs attention (automation)',
      content: 'automation_fire_failed. You manage this work: open it to see what it needs.',
    }]);
    expect((await db.pool.query("UPDATE activity_records SET status='archived' WHERE space_id=$1 AND activity_type='operational_alert'", [space])).rowCount).toBe(1);
    expect(await scanner.scanAndFire()).toBe(0);
    expect((await repo.get(space, id))?.next_run_at).toBe(originalSlot);
    expect((await notices()).map(row => row.status)).toEqual(['archived']);
  } finally {
    await sweep;
    await db.pool.query('DROP TRIGGER fail_one_fire_connection ON jobs; DROP FUNCTION fail_one_fire_connection()');
  }
  const retried = await Promise.all([scanner.scanAndFire(), scanner.scanAndFire()]);
  expect(retried[0] + retried[1]).toBe(1);
  expect(new Set(await executions()).size).toBe(total);
  expect(await executions()).toHaveLength(total);
  expect((await repo.get(space, id))?.next_run_at).not.toBe(originalSlot);
}, 30_000);
