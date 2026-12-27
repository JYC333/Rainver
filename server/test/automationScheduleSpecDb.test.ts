import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AUTOMATION_FIRE_JOB} from '@rainver/protocol';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedSpaceOwnerProject,seedAgentWithVersion,seedServerRuntimeProfile} from './support/domainSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import {loadConfig} from '../src/config.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {registerRoutes} from '../src/modules/automations/routes.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {registerAutomationFireJob} from '../src/modules/automations/fireRequests.js';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {AutomationService} from '../src/modules/automations/service.js';
import {PgAutomationRepository} from '../src/modules/automations/repository.js';
import {registerAutomationOwnedTargetHandlers} from '../src/modules/automations/targetHandlers.js';
import {nextScheduleSlot} from '../src/modules/scheduler/scheduleSpec.js';

const db=useTestDatabase(import.meta.filename);
let space:string,owner:string,agent:string,project:string,folder:string;
let app:ReturnType<typeof buildModuleServer>,queue:PgJobQueueRepository,registry:JobHandlerRegistry;
const base=()=>`/api/v1/spaces/${space}/automations`;
const send=(method:'POST'|'PATCH',url:string,payload:object)=>app.inject({method,url,payload,headers:{'idempotency-key':randomUUID()}});
const config=()=>loadConfig({SERVER_DATABASE_URL:db.connectionUri});
const scanner=()=>new AutomationService(config(),new PgAutomationRepository(db.pool));
const work=()=>new JobWorker(queue,registry,'schedule-spec-test',[AUTOMATION_FIRE_JOB]).processOne();
const fireJobs=async()=>(await db.pool.query('SELECT payload_json FROM jobs WHERE job_type=$1 ORDER BY created_at',[AUTOMATION_FIRE_JOB])).rows;
const grants=async(id:string)=>(await db.pool.query('SELECT status FROM automation_credential_grants WHERE automation_id=$1 ORDER BY created_at',[id])).rows.map(r=>r.status);
const task=async(id:string)=>(await db.pool.query("SELECT next_run_at,status FROM scheduler_tasks WHERE task_type='automation' AND task_key=$1",[id])).rows[0];
const create=(extra:object)=>send('POST',base(),{name:'Scheduled check',agent_id:agent,project_id:project,project_folder_id:folder,trigger_type:'schedule',...extra});

beforeEach(async()=>{
 if(!db.available)return;
 await resetTables(db.pool,['spaces','users','machines'],{cascade:true});
 space=randomUUID();owner=randomUUID();agent=randomUUID();project=randomUUID();folder=randomUUID();
 await seedSpaceOwnerProject(db.pool,{space,owner,project});
 await seedAgentWithVersion(db.pool,{space,owner,agent,version:randomUUID(),name:'Agent'});
 await seedServerRuntimeProfile(db.pool,{space,agent,hostId:randomUUID()});
 await db.pool.query("INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at) VALUES($1,$2,$3,$4,'Code','active','code',true,false,false,now(),now())",[folder,space,project,owner]);
 app=buildModuleServer(config(),[{name:'automations',registerRoutes},systemActionsModule]);
 __setAuthIdentityForTests({spaceId:space,userId:owner});
 queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);registry=new JobHandlerRegistry();registerAutomationFireJob(registry,config());
});
afterEach(async()=>{__setAuthIdentityForTests(null);registerAutomationOwnedTargetHandlers();await app?.close();});

describe('flexible Automation schedules',()=>{
 it('anchors any minute interval and reschedules it in place to several daily times without pausing or losing grants',async()=>{
  const made=await create({config_json:{target_type:'agent_run',prompt:'Check the inbox summary',schedule:{kind:'interval',every_minutes:17}}});
  expect(made.statusCode,made.body).toBe(201);
  const created=made.json().data;
  const anchor=created.config_json.schedule.anchor_at as string;
  expect(Date.parse(anchor)-Date.now()).toBeGreaterThan(16*60_000);
  expect(created.next_run_at).toBe(anchor);
  expect(created.schedule_description).toMatch(/^every 17 minute\(s\) starting /);
  expect(await grants(created.id)).toEqual(['active']);

  const shanghai={kind:'calendar',times:['08:15','12:15','17:40'],timezone:'Asia/Shanghai',weekdays:[1,2,3,4,5]};
  const changed=await send('PATCH',`${base()}/${created.id}`,{config_json:{target_type:'agent_run',prompt:'Check the inbox summary',schedule:shanghai}});
  expect(changed.statusCode,changed.body).toBe(200);
  const updated=changed.json().data;
  expect(updated).toMatchObject({status:'active',trigger_type:'schedule',schedule_description:'on weekdays at 08:15, 12:15, 17:40 (Asia/Shanghai)'});
  expect(updated.next_run_at).toBe(nextScheduleSlot(shanghai as never,new Date(Date.parse(updated.updated_at)-1000))!.toISOString());
  expect(await task(created.id)).toMatchObject({status:'active'});
  expect(await grants(created.id)).toEqual(['active']);
  expect(await fireJobs()).toEqual([]);
 });

 it('fires a one-time schedule once at its time, then has nothing due and keeps its history',async()=>{
  const at=new Date(Date.now()+3_600_000).toISOString();
  const made=await create({config_json:{target_type:'agent_run',prompt:'Send the weekly note',schedule:{kind:'once',at}}});
  expect(made.statusCode,made.body).toBe(201);
  const id=made.json().data.id;
  expect(made.json().data.next_run_at).toBe(new Date(at).toISOString());
  // Reach its time: the stored instant and its due row move into the past together.
  const past=new Date(Date.now()-60_000).toISOString();
  await db.pool.query("UPDATE automations SET config_json=jsonb_set(config_json,'{schedule,at}',to_jsonb($2::text)) WHERE id=$1",[id,past]);
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$2 WHERE task_type='automation' AND task_key=$1",[id,past]);
  expect(await Promise.all([scanner().scanAndFire(),scanner().scanAndFire()]).then(c=>c.reduce((a,b)=>a+b,0))).toBe(1);
  expect((await fireJobs()).map(j=>j.payload_json.schedule_slot)).toEqual([past]);
  expect((await work()).status).toBe('completed');
  expect(await task(id)).toMatchObject({next_run_at:null,status:'active'});
  // A later sweep (or a restarted server's first sweep) finds nothing due.
  expect(await scanner().scanAndFire()).toBe(0);
  expect((await db.pool.query('SELECT trigger_type FROM automation_runs WHERE automation_id=$1',[id])).rows).toEqual([{trigger_type:'schedule'}]);
  // Its prompt can still be edited; the spent single run is not re-validated as "in the past".
  const current=(await new PgAutomationRepository(db.pool).get(space,id))!;
  const edited=await send('PATCH',`${base()}/${id}`,{config_json:{...current.config_json,prompt:'Send the weekly note (v2)'}});
  expect(edited.statusCode,edited.body).toBe(200);
  expect(edited.json().data.next_run_at).toBeNull();
 });

 it('does not repeat a slot that was already queued when the schedule changes, and replaces a slot not yet queued',async()=>{
  const made=await create({config_json:{target_type:'agent_run',prompt:'Configured',schedule:{kind:'interval',every_minutes:30}}});
  const id=made.json().data.id;
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute' WHERE task_type='automation' AND task_key=$1",[id]);
  expect(await scanner().scanAndFire()).toBe(1);
  const changed=await send('PATCH',`${base()}/${id}`,{config_json:{target_type:'agent_run',prompt:'Configured',schedule:{kind:'interval',every_minutes:45}}});
  expect(changed.statusCode,changed.body).toBe(200);
  expect(Date.parse(changed.json().data.next_run_at)).toBeGreaterThan(Date.now()+44*60_000);
  expect(await scanner().scanAndFire()).toBe(0);
  expect(await fireJobs()).toHaveLength(1);
  // A due slot not yet swept is replaced by the new rule, not fired late in addition.
  await db.pool.query("UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute' WHERE task_type='automation' AND task_key=$1",[id]);
  const again=await send('PATCH',`${base()}/${id}`,{config_json:{target_type:'agent_run',prompt:'Configured',schedule:{kind:'calendar',times:['06:00'],timezone:'Europe/London'}}});
  expect(again.statusCode,again.body).toBe(200);
  expect(await scanner().scanAndFire()).toBe(0);
  expect(await fireJobs()).toHaveLength(1);
 });

 it('turns a manual Automation into a scheduled one in place and back, granting and revoking unattended use',async()=>{
  const made=await send('POST',base(),{name:'By hand',agent_id:agent,project_id:project,project_folder_id:folder,trigger_type:'manual',config_json:{target_type:'agent_run',prompt:'Configured'}});
  expect(made.statusCode,made.body).toBe(201);
  const id=made.json().data.id;
  expect(await grants(id)).toEqual([]);
  const scheduled=await send('PATCH',`${base()}/${id}`,{trigger_type:'schedule',config_json:{target_type:'agent_run',prompt:'Configured',schedule:{kind:'cron',expressions:['0 9 * * 1','30 18 * * 5'],timezone:'America/New_York'}}});
  expect(scheduled.statusCode,scheduled.body).toBe(200);
  expect(scheduled.json().data).toMatchObject({trigger_type:'schedule',status:'active',schedule_description:'cron 0 9 * * 1 | 30 18 * * 5 (America/New_York)'});
  expect(scheduled.json().data.next_run_at).not.toBeNull();
  expect(await grants(id)).toEqual(['active']);
  const manual=await send('PATCH',`${base()}/${id}`,{trigger_type:'manual'});
  expect(manual.statusCode,manual.body).toBe(200);
  expect(manual.json().data).toMatchObject({trigger_type:'manual',next_run_at:null,schedule_description:null});
  expect(await grants(id)).toEqual(['revoked']);
 });

 it('refuses an impossible or ambiguous schedule with its concrete reason and changes nothing',async()=>{
  const past=await create({config_json:{target_type:'agent_run',prompt:'x',schedule:{kind:'once',at:'2020-01-01T09:00:00Z'}}});
  expect(past.statusCode).toBe(422);
  expect(past.body).toMatch(/already passed/);
  const both=await create({config_json:{target_type:'agent_run',prompt:'x',cron:'0 9 * * *',schedule:{kind:'interval',every_minutes:5}}});
  expect(both.statusCode).toBe(422);
  expect(both.body).toMatch(/either config_json.schedule or config_json.cron/);
  const zone=await create({config_json:{target_type:'agent_run',prompt:'x',schedule:{kind:'calendar',times:['09:00'],timezone:'Mars/Olympus'}}});
  expect(zone.statusCode).toBe(422);
  expect(zone.body).toMatch(/Unknown timezone/);
  expect((await db.pool.query('SELECT id FROM automations')).rows).toEqual([]);
 });
});
