import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import {randomUUID} from 'node:crypto';
import {beforeEach,afterEach,it,expect} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedSpaceOwnerProject,seedRun,seedServerHost} from './support/domainSeeds.js';
import {linkProposalOperation} from './support/linkedProposalOperation.js';
import {buildModuleServer} from './support/moduleServer.js';
import {projectsModule} from '../src/modules/projects/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {loadConfig} from '../src/config.js';
import {loadRuntimeConfig} from './support/runtimeConfig.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {insertProposalRow} from '../src/modules/proposals/reviewPackets.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {RUN_CANCELLATION_RECONCILE_JOB} from '../src/modules/jobs/agentRunGeneration.js';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {registerAgentRunHandler} from '../src/modules/runs/agentRunHandler.js';
import {sharedHostConnectionRegistry,type HostFrameSink} from '../src/modules/hosts/connectionRegistry.js';
const db=useTestDatabase(import.meta.filename,{max:6});
let space:string,user:string,project:string,app:ReturnType<typeof buildModuleServer>;
const call=(id:string,input:object,key:string=randomUUID())=>app.inject({method:'POST',url:'/api/v1/actions/'+id,payload:input,headers:{'idempotency-key':key}});
beforeEach(async()=>{await resetTables(db.pool,['spaces','users'],{cascade:true});space=randomUUID();user=randomUUID();project=randomUUID();await seedSpaceOwnerProject(db.pool,{space,owner:user,project,spaceType:'team'});app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[projectsModule,systemActionsModule]);__setAuthIdentityForTests({spaceId:space,userId:user});});
afterEach(async()=>{__setAuthIdentityForTests(null);await app.close();});
async function workflow(){
 const run=randomUUID(),agent=randomUUID(),asset=randomUUID(),version=randomUUID(),automation=randomUUID(),execution=randomUUID();await seedRun(db.pool,{id:run,agent,version:randomUUID(),space,owner:user});await db.pool.query("UPDATE runs SET status='running',started_at=now(),project_id=$2 WHERE id=$1",[run,project]);
 await db.pool.query("INSERT INTO evolvable_assets(id,space_id,asset_type,asset_key,display_name,owner_scope_type,owner_scope_id,status,metadata_json,created_at,updated_at) VALUES($1,$2,'workflow_template',$1,'PRIVATE workflow','space',$2,'active','{}',now(),now())",[asset,space]);await db.pool.query("INSERT INTO evolvable_asset_versions(id,asset_id,space_id,scope_type,scope_id,version,status,source,content_json,created_at,updated_at) VALUES($1,$2,$3,'space',$3,1,'approved','user_authored','{}',now(),now())",[version,asset,space]);await db.pool.query("INSERT INTO automations(id,space_id,owner_user_id,agent_id,name,trigger_type,status,config_json,project_id,created_at,updated_at) VALUES($1,$2,$3,$4,'PRIVATE automation','manual','active','{}',$5,now(),now())",[automation,space,user,agent,project]);await db.pool.query("INSERT INTO workflow_executions(id,space_id,automation_id,workflow_version_id,status,root_run_id,trigger_type,input_json,definition_json,resolution_trace_json,budget_snapshot_json,responsible_user_id,created_at,updated_at) VALUES($1,$2,$3,$4,'running',$5,'manual','{}','{}','[]','{}',$6,now(),now())",[execution,space,automation,version,run,user]);
 const proposal=await insertProposalRow(db.pool,{spaceId:space,createdByRunId:run,proposalType:'memory_create',title:'PRIVATE staged output',payload:{proposed_content:'PRIVATE content'},rationale:'Fixture',createdByUserId:user,visibility:'private'});const request=await linkProposalOperation(db.pool,{spaceId:space,userId:user},proposal.id);await db.pool.query("UPDATE proposals SET status='staged' WHERE id=$1",[proposal.id]);const job=await new PgJobQueueRepository(db.pool, settleRunBehindJob).enqueue({job_type:'agent_run',space_id:space,user_id:user,payload:{run_id:run}});return {run,proposal:proposal.id,request,job:job.id,automation,execution};
}
async function state(f:Awaited<ReturnType<typeof workflow>>){return (await db.pool.query('SELECT p.status AS project,r.status AS run,a.status AS automation,w.status AS execution,pr.status AS proposal,i.state AS request,j.status AS job FROM projects p JOIN runs r ON r.id=$2 JOIN automations a ON a.id=$3 JOIN workflow_executions w ON w.id=$4 JOIN proposals pr ON pr.id=$5 JOIN operation_idempotency i ON i.id=$6 JOIN jobs j ON j.id=$7 WHERE p.id=$1',[project,f.run,f.automation,f.execution,f.proposal,f.request,f.job])).rows[0];}
it('edits normal fields via formal and generic entries and preserves archived Project editing/reactivation semantics',async()=>{
 const key=randomUUID(),body={name:'PRIVATE renamed',description:null,current_focus:'PRIVATE focus',settings_json:{setting:true}};const r=await app.inject({method:'PATCH',url:`/api/v1/projects/${project}`,payload:body,headers:{'idempotency-key':key}});expect(r.statusCode,r.body).toBe(200);expect(r.body).not.toContain('PRIVATE');expect((await call('project.update',{project_id:project,...body},key)).json()).toEqual(r.json());expect((await db.pool.query('SELECT name,description,current_focus,settings_json FROM projects WHERE id=$1',[project])).rows).toEqual([{name:body.name,description:null,current_focus:body.current_focus,settings_json:body.settings_json}]);
 expect((await call('project.archive',{project_id:project})).statusCode).toBe(200);expect((await call('project.update',{project_id:project,description:'Edit while archived'})).statusCode).toBe(200);expect((await call('project.update',{project_id:project,status:'active'})).statusCode).toBe(200);expect((await db.pool.query('SELECT status FROM projects WHERE id=$1',[project])).rows).toEqual([{status:'active'}]);
});
it.each(['project.archive','project.update'])('atomically retires linked Workflow/Run/Proposal/request and Job effects through %s',async id=>{
 const f=await workflow(),body={project_id:project,...(id==='project.update'?{status:'archived'}:{})},r=await call(id,body);expect(r.statusCode,r.body).toBe(200);expect(r.body).not.toContain('PRIVATE');expect(await state(f)).toEqual({project:'archived',run:'cancelled',automation:'paused',execution:'cancelled',proposal:'rejected',request:'rejected',job:'cancelled'});
});
it('preserves a live Workflow dispatch until its Host confirms exit',async()=>{
 const f=await workflow(), runs=new PgRunRepository(db.pool), jobs=new PgJobQueueRepository(db.pool, settleRunBehindJob);
 const host=randomUUID();
 await seedServerHost(db.pool,{id:host});
 await db.pool.query(`UPDATE runs SET runtime_profile_snapshot_json=jsonb_build_object('execution_host_id',$2::text) WHERE id=$1`,[f.run,host]);
 expect((await jobs.claimNextAgentRun('workflow-worker'))?.id).toBe(f.job);
 expect(await jobs.startJob(f.job,'workflow-worker')).toBe(true);
 expect(await runs.tryAcquireExecutionLock({run_id:f.run,worker_id:'workflow-worker',job_id:f.job})).toBe(true);
 const launch=randomUUID();
 await db.pool.query("INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,launch_id,started_at,created_at,updated_at) VALUES($1,$2,$3,1,'running',$4,now(),now(),now())",[randomUUID(),space,f.run,launch]);
 const reply=await call('project.archive',{project_id:project});
 expect(reply.statusCode,reply.body).toBe(200);
 expect(await state(f)).toMatchObject({project:'archived',run:'cancelling',job:'running',automation:'paused',execution:'cancelled',proposal:'staged'});
 expect(await runs.getLatestRunAttempt(space,f.run)).toMatchObject({status:'cancelling',launch_id:launch,ended_at:null});
 const archivedAgain=await call('project.archive',{project_id:project});
 expect(archivedAgain.statusCode,archivedAgain.body).toBe(200);
 const stop=await db.pool.query<{id:string}>(`SELECT id FROM jobs WHERE job_type=$1 AND payload_json->>'run_id'=$2`,[RUN_CANCELLATION_RECONCILE_JOB,f.run]);
 expect(stop.rows).toHaveLength(1);
 let markSent!: (frame: Parameters<HostFrameSink['send']>[0])=>void;
 const sent=new Promise<Parameters<HostFrameSink['send']>[0]>(resolve=>{markSent=resolve;});
 const connection:HostFrameSink={send:markSent,close(){}};
 const registry=new JobHandlerRegistry();
 registerAgentRunHandler(registry,loadRuntimeConfig({SERVER_DATABASE_URL:db.connectionUri}), settleRunBehindJob);
 const worker=new JobWorker(jobs,registry,'stop-worker',[RUN_CANCELLATION_RECONCILE_JOB]);
 sharedHostConnectionRegistry.registerConnection(host,connection);
 try {
   const pending=worker.processOne();
   const frame=await Promise.race([sent,pending.then(result=>{throw new Error(`Stop job ended before sending termination: ${JSON.stringify(result)}`);})]);
   expect(frame).toMatchObject({type:'terminate',run_id:f.run,launch_id:launch});
   expect((await state(f)).run).toBe('cancelling');
   expect((await db.pool.query('SELECT job_id FROM run_execution_locks WHERE run_id=$1',[f.run])).rows).toEqual([{job_id:f.job}]);
   await runs.releaseExecutionLock(f.run,'workflow-worker');
   sharedHostConnectionRegistry.receiveComplete(host,f.run,{exit_code:1,timed_out:false,error:null},launch);
   await expect(pending).resolves.toEqual({status:'completed',job_id:stop.rows[0]!.id});
   expect(await jobs.completeJob(f.job,{},'workflow-worker')).toBe(true);
   expect(await state(f)).toMatchObject({run:'cancelled',job:'completed',proposal:'rejected',request:'rejected'});
 } finally {
   sharedHostConnectionRegistry.unregisterConnection(host,connection);
 }
});
it.each(['project.archive','project.update'])('rolls every nested effect back when linked request storage fails through %s',async id=>{
 const f=await workflow(),before=await state(f);await db.pool.query("CREATE FUNCTION refuse_lifecycle_request() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state='rejected' THEN RAISE EXCEPTION 'PRIVATE lifecycle request failure'; END IF; RETURN NEW; END $$");await db.pool.query('CREATE TRIGGER refuse_lifecycle_request BEFORE UPDATE ON operation_idempotency FOR EACH ROW EXECUTE FUNCTION refuse_lifecycle_request()');
 try{const r=await call(id,{project_id:project,...(id==='project.update'?{status:'archived'}:{})});expect(r.statusCode,r.body).toBe(500);expect(r.body).not.toContain('PRIVATE');expect(await state(f)).toEqual(before);expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE id<>$1',[f.request])).rows).toEqual([]);}finally{await db.pool.query('DROP TRIGGER refuse_lifecycle_request ON operation_idempotency');await db.pool.query('DROP FUNCTION refuse_lifecycle_request()');}
});
it('replays an old archive event without stopping work explicitly created after reactivation',async()=>{
 const first=await workflow(),key=randomUUID(),body={project_id:project},r=await call('project.archive',body,key);expect(r.statusCode,r.body).toBe(200);expect((await call('project.update',{project_id:project,status:'active'})).statusCode).toBe(200);const next=await workflow();expect((await call('project.archive',body,key)).json()).toEqual(r.json());expect((await state(first)).project).toBe('active');expect((await state(next))).toMatchObject({project:'active',run:'running',automation:'active',execution:'running',proposal:'staged',request:'pending_approval',job:'pending'});
});
