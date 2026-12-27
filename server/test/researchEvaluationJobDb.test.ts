import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import {rollBackAndRelease,startRacing,waitForBlockedBy,waitForLockWaiter} from './support/lockWait.js';
import {buildModuleServer} from './support/moduleServer.js';
import {researchModule} from '../src/modules/research/index.js';
import {jobsModule} from '../src/modules/jobs/index.js';
import { runsModule } from "../src/modules/runs/routeModule.js";
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {registerAgentRunHandler} from '../src/modules/runs/agentRunHandler.js';
import {RUN_CANCELLATION_RECONCILE_JOB} from '../src/modules/jobs/agentRunGeneration.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {fileURLToPath} from 'node:url';
import {syncBuiltinPrompts} from '../src/modules/prompts/builtins.js';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {OperationActor} from '@rainver/protocol';
import {useTestDatabase} from './support/testDatabase.js';
import {seedSpaceMember,seedSpaceOwnerProject} from './support/domainSeeds.js';
import {resetTables} from './support/resetTables.js';
import {seedArxivSourceChain} from './support/researchSeeds.js';
import {providerTaskTestConfig,seedTestModelProvider} from './support/providerTaskFixture.js';
import {openAiChatResponse} from './support/piAiHttp.js';
import {__setProviderHttpClientForTests} from '../src/modules/providers/invocation/invocation.js';
import {withQueryableTransaction} from '../src/modules/routeUtils/common.js';
import {JobHandlerRegistry,type JobEnvelopeForHandler} from '../src/modules/jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {JobEffectLeaseLost,performJobEffect} from '../src/modules/jobs/effectAuthority.js';
import {ResearchContextRepository} from '../src/modules/projectResearch/question/researchContextRepository.js';
import {ResearchQueryRepository} from '../src/modules/research/queryPlanning/repository.js';
import {lockMonitorCreation} from '../src/modules/sources/sourceMonitorParent.js';
import {requestRunJob,registerResearchEvaluationJob,RESEARCH_EVALUATION_JOB,type ResearchEvaluationInput} from '../src/modules/research/evaluationJob.js';
const db=useTestDatabase(import.meta.url,{max:6});
const space=randomUUID(),user=randomUUID(),project=randomUUID(),identity={spaceId:space,userId:user};
const actor:OperationActor={principal:{kind:'user',id:user},on_behalf_of_user_id:user,agent_id:null,run_id:null,origin:'manual',effective_origin:'manual',root_run_id:null,continuation_hops:0,surface:'web',space_id:space};
const config=()=>providerTaskTestConfig(db.connectionUri,`/tmp/rainver-research-evaluation-${process.pid}`);
afterEach(()=>{__setProviderHttpClientForTests(null);__setAuthIdentityForTests(null);});
beforeEach(async()=>{if(!db.available)return;await resetTables(db.pool,['model_provider_space_grants','model_providers','spaces','users','source_providers','source_connectors'],{cascade:true});await seedSpaceOwnerProject(db.pool,{space,owner:user,project,spaceType:'team'});});
async function seed(){
 const context=await new ResearchContextRepository(db.pool).create(identity,project,{schema_version:'research_context.v1',objective:'Agent memory evaluation',sub_questions:[],in_scope:['agent memory'],out_of_scope:[],must_have:[],nice_to_have:[],time_window:null,source_scope:{providers:['openalex'],include_web:false}},{assessment:{answerable:true,finer:{feasible:4,interesting:4,novel:4,ethical:4,relevant:4}}});
 const strategy=await new ResearchQueryRepository(db.pool).createStrategy(identity,{projectId:project,researchContextVersionId:context.id,providers:['openalex'],policyVersion:'adaptive-recall.v1',policy:{},executionBudget:{candidate_budget:100,provider_candidate_budget:100}});
 const input:ResearchEvaluationInput={kind:'evaluate',request:{project_id:project,research_context_version_id:context.id,providers:['openalex'],candidate_budget:100}};
 return {strategy,input,context};
}
const request=(id:string,input:ResearchEvaluationInput)=>withQueryableTransaction(db.pool,tx=>requestRunJob(tx,config(),actor,id,input));
async function claim():Promise<JobEnvelopeForHandler>{
 const q=new PgJobQueueRepository(db.pool, settleRunBehindJob),j=await q.claimNext('evaluation-test',[RESEARCH_EVALUATION_JOB]);expect(j).not.toBeNull();await q.startJob(j!.id,'evaluation-test');
 return {job_id:j!.id,space_id:space,user_id:user,job_type:RESEARCH_EVALUATION_JOB,worker_id:'evaluation-test',attempts:j!.attempts,max_attempts:j!.max_attempts,payload:j!.payload_json};
}
function handler(effect?:()=>Promise<void>){
 let sends=0;const r=new JobHandlerRegistry();
 registerResearchEvaluationJob(r,config(), settleRunBehindJob,{previewGateway:{preview:async()=>performJobEffect(async()=>{sends++;await effect?.();return {providerHitCount:20,accessibleHitCount:20,candidates:[]};})},assessor:{assess:()=>({schema_version:'research_preview_observation.v1',provider_hit_count:20,accessible_hit_count:20,samples:[],relevance_rate:0.8,relevance_lower_bound:0.6,diversity_score:0.7,duplicate_rate:0})}});
 return {run:(j:JobEnvelopeForHandler)=>r.dispatch(j),registry:r,sends:()=>sends};
}
it('deduplicates admission and settles strategy, Run and exact Job receipt atomically',async()=>{
 const {strategy,input}=await seed(),accepted=await request(strategy.id,input);expect(await request(strategy.id,input)).toEqual(accepted);
 const job=await claim(),h=handler(),out=await h.run(job);expect(h.sends()).toBe(2);expect(out).toMatchObject({strategy:{id:strategy.id,status:'selected'}});
 expect(await new PgJobQueueRepository(db.pool, settleRunBehindJob).confirmCompletedJob(job.job_id,out,job.worker_id,job.attempts)).toBe(true);
 expect(accepted.run_id).toBeNull();expect((await db.pool.query('SELECT id FROM runs WHERE space_id=$1',[space])).rowCount).toBe(0);
 expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(1);
});
it('Project withdrawal prevents every send and leaves strategy untouched',async()=>{
 const {strategy,input}=await seed();await request(strategy.id,input);const job=await claim();
 await db.pool.query('UPDATE projects SET owner_user_id=NULL WHERE id=$1',[project]);await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2",[space,user]);
 const h=handler();await expect(h.run(job)).rejects.toBeDefined();expect(h.sends()).toBe(0);expect((await new ResearchQueryRepository(db.pool).getStrategy(space,project,strategy.id))?.status).toBe('planning');
});
it('stale claim cannot send, settle or fail the newer attempt',async()=>{
 const {strategy,input}=await seed(),accepted=await request(strategy.id,input),job=await claim();await db.pool.query('UPDATE jobs SET attempts=attempts+1 WHERE id=$1',[job.job_id]);
 const h=handler();await expect(h.run(job)).rejects.toBeDefined();expect(h.sends()).toBe(0);expect(accepted.run_id).toBeNull();
});
it('unknown send refuses replacement intent and publishes no partial strategy',async()=>{
 const {strategy,input}=await seed();await request(strategy.id,input);const job=await claim(),h=handler(async()=>{throw Object.assign(new Error('outcome unknown'),{name:'TimeoutError'});});
 await expect(h.run(job)).rejects.toBeDefined();expect(h.sends()).toBe(1);await expect(request(strategy.id,input)).rejects.toMatchObject({statusCode:409});
 expect((await db.pool.query('SELECT id FROM research_query_attempts WHERE space_id=$1',[space])).rowCount).toBe(0);expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(1);
});
it('late audit failure rolls back attempts, strategy, Run output and Job receipt',async()=>{
 const {strategy,input}=await seed(),accepted=await request(strategy.id,input),job=await claim();let effects=0;
 const h=handler(async()=>{if(++effects!==2)return;await db.pool.query("CREATE FUNCTION reject_evaluation_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'late evaluation audit failure'; END $$");await db.pool.query('CREATE CONSTRAINT TRIGGER reject_evaluation_audit AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_evaluation_audit()');});
 try{await expect(h.run(job)).rejects.toBeDefined();expect(h.sends()).toBe(2);expect((await db.pool.query('SELECT id FROM research_query_attempts WHERE space_id=$1',[space])).rowCount).toBe(0);expect(accepted.run_id).toBeNull();expect((await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(job.job_id))?.status).toBe('running');}
 finally{await db.pool.query('DROP TRIGGER reject_evaluation_audit ON policy_decision_records');await db.pool.query('DROP FUNCTION reject_evaluation_audit()');}
 expect((await request(strategy.id,input)).job_id).toBe(job.job_id);const replay=handler();await expect(replay.run(job)).rejects.toBeDefined();expect(replay.sends()).toBe(0);
});
it('review regression: a Job cancelled during its send gets no failure settlement or failure event from its old worker',async()=>{
 const {strategy,input}=await seed(),accepted=await request(strategy.id,input),queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);let cancelled:boolean|undefined;
 // The canonical queue cancellation takes the running Job while its first send is in flight; that send then fails.
 const h=handler(async()=>{cancelled=await queue.cancelJob(accepted.job_id,null);throw new Error('synthetic provider failure');});
 expect(await new JobWorker(queue,h.registry,'evaluation-test',[RESEARCH_EVALUATION_JOB]).processOne()).toEqual({status:'skipped',job_id:accepted.job_id});
 expect({sends:h.sends(),cancelled}).toEqual({sends:1,cancelled:true});
 // The canceller owns the terminal state: the owned failure path refuses, so it neither fails the Job nor marks a retry safe.
 const job=await queue.getJob(accepted.job_id);
 expect(job).toMatchObject({status:'cancelled',error:'Source dispatch cancelled after irreversible start; outcome unknown'});
 expect(job?.result_json).toEqual({source_dispatch:'started',effect_started:true});
 // Batch-73 worker contract: a failure update that changes no row writes no failure event.
 expect((await queue.getEvents(accepted.job_id)).map(event=>[event.event_type,event.message])).toEqual([['status_change','Job started by server worker']]);
 expect((await new ResearchQueryRepository(db.pool).getStrategy(space,project,strategy.id))?.status).toBe('planning');
 expect((await db.pool.query('SELECT id FROM research_query_attempts WHERE space_id=$1',[space])).rowCount).toBe(0);
 // An admitted send with an unknown outcome is never resent, even after cancellation.
 await expect(request(strategy.id,input)).rejects.toMatchObject({statusCode:409});
 expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(1);
});
it('proved failure before send permits one replacement Job',async()=>{
 const {strategy,input,context}=await seed(),accepted=await request(strategy.id,input),job=await claim();await db.pool.query("UPDATE project_research_context_versions SET assessment_json='{}'::jsonb WHERE id=$1",[context.id]);
 const h=handler();await expect(h.run(job)).rejects.toBeDefined();expect(h.sends()).toBe(0);expect((await request(strategy.id,input)).job_id).not.toBe(accepted.job_id);
});

it('uses the same handler for explicit provider retry, preserving its strategy identity',async()=>{
 const {strategy,input}=await seed();await request(strategy.id,input);await handler().run(await claim());
 const retry:ResearchEvaluationInput={kind:'retry',provider_key:'openalex',request:{project_id:project}};
 const accepted=await request(strategy.id,retry);expect(await request(strategy.id,retry)).toEqual(accepted);
 const h=handler(),result=await h.run(await claim());expect(h.sends()).toBe(2);expect(result).toMatchObject({strategy:{id:strategy.id,status:'selected'}});
 expect((await db.pool.query('SELECT round FROM research_query_attempts WHERE space_id=$1 ORDER BY round',[space])).rows.map(r=>r.round)).toEqual([0,1]);
});
it('withdrawal after provider I/O withholds every staged result at settlement',async()=>{
 const {strategy,input}=await seed();await request(strategy.id,input);const job=await claim();let effects=0;
 const h=handler(async()=>{if(++effects!==2)return;await db.pool.query('UPDATE projects SET owner_user_id=NULL WHERE id=$1',[project]);await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2",[space,user]);});
 await expect(h.run(job)).rejects.toBeDefined();expect(h.sends()).toBe(2);
 expect((await db.pool.query('SELECT id FROM research_query_attempts WHERE space_id=$1',[space])).rowCount).toBe(0);
 expect((await new ResearchQueryRepository(db.pool).getStrategy(space,project,strategy.id))?.status).toBe('planning');
});

async function seedPlanner(){
 await syncBuiltinPrompts(db.pool,fileURLToPath(new URL('../../catalog',import.meta.url)),['research_query.intent_plan']);
 return seedTestModelProvider(db.pool,{space,owner:user,config:config()});
}
it('binds actual model planning to one bounded Run and settles its trusted attempt',async()=>{
 const {strategy,input}=await seed(),provider=await seedPlanner();
 input.request.execution={model_provider_id:provider,model_name:'test-model'};let sends=0;
 __setProviderHttpClientForTests({fetch:async()=>{sends++;return openAiChatResponse({choices:[{message:{content:JSON.stringify({core:[{value:'agent memory',synonyms:[],weight:1}],expansions:[],qualifiers:[],exclusions:[]})}}],model:'test-model',usage:{}});}});
 const accepted=await request(strategy.id,input);expect(accepted.run_id).not.toBeNull();const out=await handler().run(await claim());expect(out).toMatchObject({strategy:{status:'selected'}});expect(sends).toBe(1);
 const run=(await db.pool.query('SELECT status,agent_id,provider_task_control_id,provider_task_delivery_id,provider_task_snapshot_id FROM runs WHERE id=$1',[accepted.run_id])).rows[0];
 expect(run.status).toBe('succeeded');expect(run.agent_id).toBeNull();for(const field of ['provider_task_control_id','provider_task_delivery_id','provider_task_snapshot_id'])expect(run[field]).not.toBeNull();
});
it('model network ambiguity neither retries its key nor authorizes a replacement Job',async()=>{
 const {strategy,input}=await seed(),provider=await seedPlanner();
 input.request.execution={model_provider_id:provider};let sends=0;
 __setProviderHttpClientForTests({fetch:async()=>{sends++;throw new TypeError('fetch failed');}});
 await request(strategy.id,input);await expect(handler().run(await claim())).rejects.toBeDefined();expect(sends).toBe(1);await expect(request(strategy.id,input)).rejects.toMatchObject({statusCode:409});
});

const formalRequest=(app:ReturnType<typeof buildModuleServer>,input:ResearchEvaluationInput,key='formal-evaluation')=>app.inject({method:'POST',url:'/api/v1/research/query-strategies/evaluate',headers:{'idempotency-key':key},payload:input.request});
it('formal evaluation accepts one Job, replays, executes and releases only its typed result',async()=>{
 const {input}=await seed();__setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
 try{
  const response=await formalRequest(app,input);expect(response.statusCode,response.body).toBe(202);
  const accepted=response.json().data;expect(accepted.run_id).toBeNull();expect((await formalRequest(app,input)).json()).toEqual(response.json());
  const pending=await app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${accepted.job_id}`});expect(pending.statusCode,pending.body).toBe(200);expect(pending.json()).toMatchObject({status:'queued',result:null});
  const h=handler();await h.run(await claim());expect(h.sends()).toBe(2);
  const result=await app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${accepted.job_id}`});expect(result.statusCode,result.body).toBe(200);expect(result.json()).toMatchObject({status:'succeeded',strategy_id:accepted.strategy_id,result:{strategy:{id:accepted.strategy_id,status:'selected'}}});
  await db.pool.query('UPDATE projects SET owner_user_id=NULL WHERE id=$1',[project]);await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2",[space,user]);
  expect((await formalRequest(app,input)).statusCode).toBe(404);expect((await app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${accepted.job_id}`})).statusCode).toBe(404);
 }finally{await app.close();}
});
it('formal initial admission rejects inherited context withdrawal before creating a strategy',async()=>{
 const {input,context}=await seed(),other=randomUUID();await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Inherited','active',now(),now())",[other,space,user]);
 const inherited=await new ResearchContextRepository(db.pool).create(identity,other,context.context);
 await db.pool.query('UPDATE project_research_context_versions SET provenance_json=$2::jsonb WHERE id=$1',[context.id,JSON.stringify({inherited_context_id:inherited.id})]);
 await db.pool.query('UPDATE projects SET owner_user_id=NULL WHERE id=$1',[other]);await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2",[space,user]);
 __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
 try{const r=await formalRequest(app,input);expect(r.statusCode,r.body).toBe(404);expect((await db.pool.query('SELECT id FROM research_query_strategies WHERE space_id=$1',[space])).rowCount).toBe(1);expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(0);}finally{await app.close();}
});
it('formal late audit failure rolls back the fresh strategy, Job and receipt',async()=>{
 const {input}=await seed();__setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
 await db.pool.query("CREATE FUNCTION reject_formal_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$");await db.pool.query('CREATE CONSTRAINT TRIGGER reject_formal_audit AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_formal_audit()');
 try{const r=await formalRequest(app,input);expect(r.statusCode,r.body).toBe(503);expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(0);expect((await db.pool.query('SELECT id FROM research_query_strategies WHERE space_id=$1',[space])).rowCount).toBe(1);}
 finally{await db.pool.query('DROP TRIGGER reject_formal_audit ON policy_decision_records');await db.pool.query('DROP FUNCTION reject_formal_audit()');await app.close();}
});
it('cross-strategy fresh keys cannot bypass unknown sends for the same context intent',async()=>{
 const {strategy,input,context}=await seed();await request(strategy.id,input);const h=handler(async()=>{throw new TypeError('unknown send');});await expect(h.run(await claim())).rejects.toBeDefined();expect(h.sends()).toBe(1);
 const next=await new ResearchQueryRepository(db.pool).createStrategy(identity,{projectId:project,researchContextVersionId:context.id,providers:['openalex'],policyVersion:'adaptive-recall.v1',policy:{},executionBudget:{candidate_budget:100,provider_candidate_budget:100}});
 await expect(request(next.id,input)).rejects.toMatchObject({statusCode:409});
 __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);try{const r=await formalRequest(app,input,'new-key');expect(r.statusCode,r.body).toBe(409);expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(1);expect((await db.pool.query('SELECT id FROM research_query_strategies WHERE space_id=$1',[space])).rowCount).toBe(2);}finally{await app.close();}
});
it('formal provider retry uses the same queued owner and preserves strategy identity',async()=>{
 const {strategy,input}=await seed();await request(strategy.id,input);await handler().run(await claim());__setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
 try{const response=await app.inject({method:'POST',url:`/api/v1/research/query-strategies/${strategy.id}/providers/openalex/retry`,headers:{'idempotency-key':'formal-retry'},payload:{project_id:project}});expect(response.statusCode,response.body).toBe(202);expect(response.json().data.strategy_id).toBe(strategy.id);const h=handler();await h.run(await claim());expect(h.sends()).toBe(2);const result=await app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${response.json().data.job_id}`});expect(result.json()).toMatchObject({status:'succeeded',result:{strategy:{id:strategy.id,status:'selected'}}});}finally{await app.close();}
});
it('formal business replay with a fresh key reuses the completed strategy without creating another version',async()=>{
 const {input}=await seed();__setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
 try{
  const first=await formalRequest(app,input);expect(first.statusCode,first.body).toBe(202);await handler().run(await claim());
  const next=await formalRequest(app,input,'another-key');expect(next.statusCode,next.body).toBe(202);expect(next.json().data).toMatchObject({job_id:first.json().data.job_id,strategy_id:first.json().data.strategy_id,status:'succeeded'});
  expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(1);expect((await db.pool.query('SELECT id FROM research_query_strategies WHERE space_id=$1',[space])).rowCount).toBe(2);
 }finally{await app.close();}
});
it('formal result consumers recheck inherited authority on strategy lists and attempt pages',async()=>{
 const {strategy,input,context}=await seed(),other=randomUUID();await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Inherited','active',now(),now())",[other,space,user]);
 const inherited=await new ResearchContextRepository(db.pool).create(identity,other,context.context);
 await db.pool.query('UPDATE project_research_context_versions SET provenance_json=$2::jsonb WHERE id=$1',[context.id,JSON.stringify({inherited_context_id:inherited.id})]);
 await request(strategy.id,input);await handler().run(await claim());__setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
 const list=()=>app.inject({method:'GET',url:`/api/v1/projects/${project}/research/query-strategies`});
 const attempts=()=>app.inject({method:'GET',url:`/api/v1/research/query-strategies/${strategy.id}/providers/openalex/attempts?project_id=${project}`});
 try{
  expect((await list()).statusCode).toBe(200);expect((await attempts()).statusCode).toBe(200);
  await db.pool.query('UPDATE projects SET owner_user_id=NULL WHERE id=$1',[other]);await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2",[space,user]);
  expect([403,404]).toContain((await list()).statusCode);expect([403,404]).toContain((await attempts()).statusCode);
 }finally{await app.close();}
});

it('formal evaluation rereads Source consent before admission, receipt replay and result release',async()=>{
 const {input}=await seed(),connection=randomUUID();
 await seedArxivSourceChain(db.pool,{space,owner:user,connector:randomUUID(),connection,channel:randomUUID(),now:new Date().toISOString()});
 const source=(await db.pool.query('SELECT provider_id FROM source_provider_connectors WHERE id=(SELECT provider_connector_id FROM source_connections WHERE id=$1)',[connection])).rows[0];
 await db.pool.query("UPDATE source_providers SET provider_key='openalex' WHERE id=$1",[source.provider_id]);
 __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
 const consent=(await db.pool.query('SELECT consent_json FROM source_connections WHERE id=$1',[connection])).rows[0].consent_json;
 try{
  await db.pool.query("UPDATE source_connections SET consent_json='{}'::jsonb WHERE id=$1",[connection]);
  expect((await formalRequest(app,input,'withdrawn')).statusCode).toBe(404);expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rowCount).toBe(0);
  await db.pool.query('UPDATE source_connections SET consent_json=$2::jsonb WHERE id=$1',[connection,JSON.stringify(consent)]);
  const first=await formalRequest(app,input);expect(first.statusCode,first.body).toBe(202);await handler().run(await claim());
  await db.pool.query("UPDATE source_connections SET consent_json='{}'::jsonb WHERE id=$1",[connection]);
  expect((await formalRequest(app,input)).statusCode).toBe(404);
  expect((await app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${first.json().data.job_id}`})).statusCode).toBe(404);
 }finally{await app.close();}
});

it('formal result waits for the actual Source consent writer and refuses the committed withdrawal',async()=>{
 const {input}=await seed(),connection=randomUUID();
 await seedArxivSourceChain(db.pool,{space,owner:user,connector:randomUUID(),connection,channel:randomUUID(),now:new Date().toISOString()});
 const source=(await db.pool.query('SELECT provider_id FROM source_provider_connectors WHERE id=(SELECT provider_connector_id FROM source_connections WHERE id=$1)',[connection])).rows[0];
 await db.pool.query("UPDATE source_providers SET provider_key='openalex' WHERE id=$1",[source.provider_id]);
 __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]),writer=await db.pool.connect();
 try{
  const first=await formalRequest(app,input);expect(first.statusCode,first.body).toBe(202);await handler().run(await claim());
  await writer.query('BEGIN');const pid=(await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await writer.query("UPDATE source_connections SET consent_json='{}'::jsonb WHERE id=$1",[connection]);
  let settled=false;const read=app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${first.json().data.job_id}`}).then(r=>{settled=true;return r;});
  await waitForBlockedBy(db.pool,pid,{settled:()=>settled});expect(settled).toBe(false);
  await writer.query('COMMIT');expect((await read).statusCode).toBe(404);
 }finally{await writer.query('ROLLBACK');writer.release();await app.close();}
});

describe('public job.cancel of a model-planned evaluation (review P2)',()=>{
 const cancel=(app:ReturnType<typeof buildModuleServer>,jobId:string,key:string)=>app.inject({method:'POST',url:`/api/v1/jobs/${jobId}/cancel`,headers:{'idempotency-key':key}});
 const state=async(jobId:string,runId:string|null)=>({
  job:(await db.pool.query('SELECT status FROM jobs WHERE id=$1',[jobId])).rows[0]?.status,
  run:runId?(await db.pool.query("SELECT status,error_json->>'error_code' AS code FROM runs WHERE id=$1",[runId])).rows[0]:null,
  events:Number((await db.pool.query("SELECT count(*) AS n FROM job_events WHERE job_id=$1 AND message='Job cancelled by user'",[jobId])).rows[0].n),
 });
 async function admitModelPlanned(app:ReturnType<typeof buildModuleServer>,provider:string|null,key:string){
  const {input}=await seed();if(provider)input.request.execution={model_provider_id:provider,model_name:'test-model'};
  const response=await formalRequest(app,input,key);expect(response.statusCode,response.body).toBe(202);
  return response.json().data as {job_id:string;run_id:string|null};
 }
 it('ends the queued Run with its pending or claimed Job in one transaction, replays, and keeps owner, running and no-model contracts',async()=>{
  const provider=await seedPlanner(),other=randomUUID();let sends=0;
  await seedSpaceMember(db.pool,{space,user:other});
  __setProviderHttpClientForTests({fetch:async()=>{sends++;throw new Error('synthetic transport must not be reached');}});
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule,jobsModule]);
  try{
   // Pending: the owner's public cancel ends Job and Run together; another member sees nothing.
   const pending=await admitModelPlanned(app,provider,'pending');expect(pending.run_id).not.toBeNull();
   expect(await state(pending.job_id,pending.run_id)).toEqual({job:'pending',run:{status:'queued',code:null},events:0});
   __setAuthIdentityForTests({spaceId:space,userId:other});
   expect((await cancel(app,pending.job_id,'foreign')).statusCode).toBe(404);
   expect(await state(pending.job_id,pending.run_id)).toEqual({job:'pending',run:{status:'queued',code:null},events:0});
   __setAuthIdentityForTests(identity);
   const first=await cancel(app,pending.job_id,'cancel-pending');expect(first.statusCode,first.body).toBe(200);
   expect(first.json()).toEqual({status:'succeeded',data:{job_id:pending.job_id,status:'cancelled'}});
   expect(await state(pending.job_id,pending.run_id)).toEqual({job:'cancelled',run:{status:'cancelled',code:'run_cancelled'},events:1});
   expect((await cancel(app,pending.job_id,'cancel-pending')).json()).toEqual(first.json());
   expect((await cancel(app,pending.job_id,'cancel-again')).statusCode).toBe(409);
   expect(await state(pending.job_id,pending.run_id)).toEqual({job:'cancelled',run:{status:'cancelled',code:'run_cancelled'},events:1});

   // Claimed: the worker loses its claim-conditioned start and never reaches the transport.
   const claimed=await admitModelPlanned(app,provider,'claimed'),queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);
   expect((await queue.claimNext('evaluation-test',[RESEARCH_EVALUATION_JOB]))?.id).toBe(claimed.job_id);
   expect((await cancel(app,claimed.job_id,'cancel-claimed')).statusCode).toBe(200);
   expect(await state(claimed.job_id,claimed.run_id)).toEqual({job:'cancelled',run:{status:'cancelled',code:'run_cancelled'},events:1});
   expect(await queue.startJob(claimed.job_id,'evaluation-test')).toBe(false);

   // Running stays its worker's: 409, Job and Run untouched.
   const running=await admitModelPlanned(app,provider,'running');
   expect((await queue.claimNext('evaluation-test',[RESEARCH_EVALUATION_JOB]))?.id).toBe(running.job_id);
   expect(await queue.startJob(running.job_id,'evaluation-test')).toBe(true);
   const refused=await cancel(app,running.job_id,'cancel-running');expect(refused.statusCode,refused.body).toBe(409);
   expect(refused.json().error.code).toBe('operation_conflict');
   expect(await state(running.job_id,running.run_id)).toEqual({job:'running',run:{status:'queued',code:null},events:0});

   // No model: no Run exists and none is created by cancellation.
   const heuristic=await admitModelPlanned(app,null,'heuristic');expect(heuristic.run_id).toBeNull();
   const runs=Number((await db.pool.query('SELECT count(*) AS n FROM runs WHERE space_id=$1',[space])).rows[0].n);
   expect((await cancel(app,heuristic.job_id,'cancel-heuristic')).statusCode).toBe(200);
   expect(await state(heuristic.job_id,null)).toEqual({job:'cancelled',run:null,events:1});
   expect(Number((await db.pool.query('SELECT count(*) AS n FROM runs WHERE space_id=$1',[space])).rows[0].n)).toBe(runs);
   expect(sends).toBe(0);
  }finally{await app.close();}
 });
 it('worker admission waits on the Run before its Job, so a canceller holding the Run ends both without deadlock',async()=>{
  const {strategy,input}=await seed(),provider=await seedPlanner();let sends=0;
  input.request.execution={model_provider_id:provider,model_name:'test-model'};
  __setProviderHttpClientForTests({fetch:async()=>{sends++;throw new Error('synthetic transport must not be reached');}});
  const accepted=await request(strategy.id,input),job=await claim(),queue=new PgJobQueueRepository(db.pool, settleRunBehindJob),canceller=await db.pool.connect();
  try{
   // The queue canceller's first lock (lockBackingRun) is the Run row.
   await canceller.query('BEGIN');const pid=(await canceller.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await canceller.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[accepted.run_id]);
   let settled=false;const worker=handler().run(job).then(()=>{settled=true;return null;},error=>{settled=true;return error;});
   await waitForBlockedBy(db.pool,pid,{settled:()=>settled});expect(settled).toBe(false);
   // The waiting worker holds no Job row lock (an inverted order would hold it and deadlock the canceller).
   const probe=await db.pool.connect();
   try{await probe.query('BEGIN');expect((await probe.query('SELECT id FROM jobs WHERE id=$1 FOR UPDATE NOWAIT',[accepted.job_id])).rowCount).toBe(1);}
   finally{await probe.query('ROLLBACK');probe.release();}
   expect(await new PgJobQueueRepository(canceller, settleRunBehindJob).cancelJob(accepted.job_id,null)).toBe(true);
   await canceller.query('COMMIT');
   expect(await worker).toBeInstanceOf(JobEffectLeaseLost);
  }finally{await canceller.query('ROLLBACK').catch(()=>undefined);canceller.release();}
  // A running Job cancelled before its worker recorded any dispatch is replacement-safe.
  expect(await queue.getJob(accepted.job_id)).toMatchObject({status:'cancelled',result_json:{research_evaluation_retry_safe:true}});
  expect((await db.pool.query("SELECT status,error_json->>'error_code' AS code FROM runs WHERE id=$1",[accepted.run_id])).rows[0]).toEqual({status:'cancelled',code:'run_cancelled'});
  expect(sends).toBe(0);
 });
 it('cancellation before any dispatch permits one fresh-key resubmission of the same context; the old key replays and a started dispatch still refuses',async()=>{
  const provider=await seedPlanner();let sends=0;
  __setProviderHttpClientForTests({fetch:async()=>{sends++;throw new Error('synthetic transport must not be reached');}});
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule,jobsModule]);
  const counts=async()=>(await db.pool.query<{jobs:string;runs:string}>('SELECT (SELECT count(*) FROM jobs WHERE space_id=$1) AS jobs,(SELECT count(*) FROM runs WHERE space_id=$1) AS runs',[space])).rows[0];
  try{
   // A Job cancelled after its worker recorded dispatch carries no marker and refuses a fresh key.
   const started=await seed(),queue=new PgJobQueueRepository(db.pool, settleRunBehindJob);
   const dispatched=await request(started.strategy.id,started.input),job=await claim();expect(job.job_id).toBe(dispatched.job_id);
   await db.pool.query(`UPDATE jobs SET result_json='{"source_dispatch":"started"}'::jsonb WHERE id=$1 AND result_json IS NULL`,[dispatched.job_id]);
   expect(await queue.cancelJob(dispatched.job_id,null)).toBe(true);
   expect((await queue.getJob(dispatched.job_id))?.result_json).toEqual({source_dispatch:'started'});
   const refused=await formalRequest(app,started.input,'after-dispatch');expect(refused.statusCode,refused.body).toBe(409);
   expect(await counts()).toEqual({jobs:'1',runs:'0'});

   // Public cancellation of a pending model-planned Job records the replacement-safe marker.
   const {input}=await seed();input.request.execution={model_provider_id:provider,model_name:'test-model'};
   const first=await formalRequest(app,input,'first');expect(first.statusCode,first.body).toBe(202);
   const old=first.json().data as {job_id:string;run_id:string};
   expect((await cancel(app,old.job_id,'cancel-first')).statusCode).toBe(200);
   expect((await db.pool.query('SELECT result_json FROM jobs WHERE id=$1',[old.job_id])).rows[0].result_json).toEqual({research_evaluation_retry_safe:true});
   expect(await counts()).toEqual({jobs:'2',runs:'1'});
   // The original key still replays its own receipt and admits nothing new.
   const replay=await formalRequest(app,input,'first');expect(replay.statusCode).toBe(202);expect(replay.json()).toEqual(first.json());
   expect(await counts()).toEqual({jobs:'2',runs:'1'});
   // A fresh key admits exactly one new Job and Run; the cancelled pair stays cancelled.
   const second=await formalRequest(app,input,'second');expect(second.statusCode,second.body).toBe(202);
   const next=second.json().data as {job_id:string;run_id:string;status:string};
   expect(next.job_id).not.toBe(old.job_id);expect(next.run_id).not.toBe(old.run_id);expect(next.status).toBe('queued');
   expect(await counts()).toEqual({jobs:'3',runs:'2'});
   expect(await state(old.job_id,old.run_id)).toEqual({job:'cancelled',run:{status:'cancelled',code:'run_cancelled'},events:1});
   // While that replacement is active, a third key reuses it instead of admitting more work.
   expect((await formalRequest(app,input,'third')).json().data.job_id).toBe(next.job_id);
   expect(await counts()).toEqual({jobs:'3',runs:'2'});
   expect(sends).toBe(0);
  }finally{await app.close();}
 });
});

describe('result reads and the worker gate share strategy admission (review P1)',()=>{
 // A third session holds the context row that admission locks after its per-person
 // monitor-creation key, so the first admission is parked holding that key when the
 // second starts. Neither may refuse the other with 409 nor fail the Job.
 const reads={
  result:(job:string)=>`/api/v1/research/query-evaluations/${job}`,
  list:()=>`/api/v1/projects/${project}/research/query-strategies`,
  attempts:(_job:string,strategy:string)=>`/api/v1/research/query-strategies/${strategy}/providers/openalex/attempts?project_id=${project}`,
 };
 it.each([['result','read'],['result','worker'],['list','read'],['list','worker'],['attempts','read'],['attempts','worker']] as const)('%s GET with the %s admission holding the key first',async(read,first)=>{
  const {strategy,input,context}=await seed(),accepted=await request(strategy.id,input),job=await claim(),h=handler();
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]),blocker=await db.pool.connect();
  const done={read:false,worker:false};
  const readOnce=()=>app.inject({method:'GET',url:reads[read](accepted.job_id,strategy.id)}).finally(()=>{done.read=true;});
  const workOnce=()=>h.run(job).then(out=>({out}),(error:unknown)=>({error})).finally(()=>{done.worker=true;});
  let response:ReturnType<typeof readOnce>|undefined,worked:ReturnType<typeof workOnce>|undefined;
  try{
   await blocker.query('BEGIN');const pid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await blocker.query('SELECT id FROM project_research_context_versions WHERE id=$1 FOR UPDATE',[context.id]);
   const start={read:()=>{response=readOnce();},worker:()=>{worked=workOnce();}},second=first==='read'?'worker':'read';
   start[first]();await waitForBlockedBy(db.pool,pid,{settled:()=>done[first]});expect(done[first]).toBe(false);
   start[second]();await waitForLockWaiter(db.pool,{waiters:2,settled:()=>done[second]});expect(done[second]).toBe(false);
   await blocker.query('COMMIT');
   const got=await response!;expect(got.statusCode,got.body).toBe(200);
   expect(await worked!).toMatchObject({out:{strategy:{id:strategy.id,status:'selected'}}});expect(h.sends()).toBe(2);
   expect(await new PgJobQueueRepository(db.pool, settleRunBehindJob).getJob(job.job_id)).toMatchObject({status:'completed'});
  }finally{await blocker.query('ROLLBACK').catch(()=>undefined);blocker.release();await Promise.allSettled([response,worked]);await app.close();}
 });
 it('a Source monitor creator holding the key still refuses the result read and the worker gate before any send',async()=>{
  const {strategy,input}=await seed(),accepted=await request(strategy.id,input),job=await claim(),h=handler();
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]),creator=await db.pool.connect();
  try{
   await creator.query('BEGIN');await lockMonitorCreation(creator,identity,true);
   expect((await app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${accepted.job_id}`})).statusCode).toBe(409);
   await expect(h.run(job)).rejects.toMatchObject({statusCode:409});expect(h.sends()).toBe(0);
  }finally{await creator.query('ROLLBACK');creator.release();await app.close();}
 });
 // Exact probe of this person's monitor-creation key: PostgreSQL stores a bigint
 // advisory key as classid (high 32 bits) and objid (low 32 bits), objsubid 1.
 const keyLocks=async(pid:number)=>(await db.pool.query<{mode:string;granted:boolean}>(`SELECT mode,granted FROM pg_locks
   WHERE pid=$1 AND locktype='advisory' AND objsubid=1 AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
     AND ((classid::bigint<<32)|objid::bigint)=hashtextextended($2,0) ORDER BY mode`,[pid,`source-monitor-create:${space}:${user}`])).rows;
 it.each(['result','list','attempts'] as const)('a %s GET holding the key shared refuses a nonwaiting write admission and parks a waiting creator on that key until it commits',async read=>{
  const {strategy,input,context}=await seed(),accepted=await request(strategy.id,input);
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]),blocker=await db.pool.connect(),creator=await db.pool.connect();
  const cleanup:Promise<void>[]=[];
  try{
   await blocker.query('BEGIN');const blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await blocker.query('SELECT id FROM project_research_context_versions WHERE id=$1 FOR UPDATE',[context.id]);
   const reading=startRacing(app.inject({method:'GET',url:reads[read](accepted.job_id,strategy.id)}));cleanup.push(reading.done);
   await waitForBlockedBy(db.pool,blockerPid,{settled:reading.settled});expect(reading.settled()).toBe(false);
   const parked=(await db.pool.query<{pid:number}>('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))',[blockerPid])).rows;
   expect(parked).toHaveLength(1);const readerPid=parked[0]!.pid;
   expect(await keyLocks(readerPid)).toEqual([{mode:'ShareLock',granted:true}]);
   // Formal evaluation admission only tries the key exclusively: refused at once,
   // never queued behind the parked reader's rows (a regression fails, not hangs).
   const writing=startRacing(formalRequest(app,input,'shared-reader-excludes-evaluate'));cleanup.push(writing.done);
   await waitForLockWaiter(db.pool,{waiters:2,settled:writing.settled});expect(writing.settled()).toBe(true);
   const refused=await writing.outcome;expect(refused.statusCode,refused.body).toBe(409);
   expect(refused.json()).toMatchObject({error:{code:'operation_conflict',domain:'sources'}});
   expect((await db.pool.query('SELECT id FROM jobs WHERE space_id=$1',[space])).rows).toEqual([{id:accepted.job_id}]);
   expect((await db.pool.query('SELECT id FROM research_query_strategies WHERE space_id=$1',[space])).rows).toEqual([{id:strategy.id}]);
   // A root creator waits on exactly that shared holder, not on any row.
   await creator.query('BEGIN');const creatorPid=(await creator.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const creating=startRacing(lockMonitorCreation(creator,identity,true));cleanup.push(creating.done);
   await waitForBlockedBy(db.pool,readerPid,{settled:creating.settled});expect(creating.settled()).toBe(false);
   expect(await keyLocks(creatorPid)).toEqual([{mode:'ExclusiveLock',granted:false}]);
   expect((await db.pool.query('SELECT pg_blocking_pids($1::int) AS pids',[creatorPid])).rows[0].pids).toEqual([readerPid]);
   expect(reading.settled()).toBe(false);
   await blocker.query('COMMIT');
   const got=await reading.outcome;expect(got.statusCode,got.body).toBe(200);
   await creating.outcome;expect(await keyLocks(creatorPid)).toEqual([{mode:'ExclusiveLock',granted:true}]);
  }finally{await rollBackAndRelease(blocker);await rollBackAndRelease(creator);await Promise.all(cleanup);await app.close();}
 });
});

describe('result GET across the worker final settlement commit (review P2)',()=>{
 const SETTLE_GATE=917_204_118;
 const result=(app:ReturnType<typeof buildModuleServer>,job:string)=>app.inject({method:'GET',url:`/api/v1/research/query-evaluations/${job}`});
 // A monitoring adaptation's write shape, committed by a non-Job writer: on the
 // selected attempt's plan it appends a completed success and a completed failure
 // carrying error_class, then reselects the success. Created, used and dropped
 // inside the caller's transaction or trigger lifetime.
 const MONITORING_APPEND=`CREATE OR REPLACE FUNCTION synthetic_monitoring_append(target varchar) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE ok varchar:=gen_random_uuid()::text; bad varchar:=gen_random_uuid()::text; old research_query_attempts;
  BEGIN
   SELECT a.* INTO STRICT old FROM research_query_attempts a JOIN research_query_provider_selections s ON s.attempt_id=a.id WHERE a.space_id=target;
   INSERT INTO research_query_attempts SELECT (jsonb_populate_record(NULL::research_query_attempts,to_jsonb(old)||jsonb_build_object('id',ok,'round',old.round+1,'sequence',1))).*;
   INSERT INTO research_query_attempts SELECT (jsonb_populate_record(NULL::research_query_attempts,to_jsonb(old)||jsonb_build_object('id',bad,'round',old.round+1,'sequence',2,'error_class','provider_unavailable','provider_hit_count',NULL,'accessible_hit_count',NULL,'sample_summary_json',NULL,'relevance_metrics_json',NULL,'score',NULL,'decision',NULL,'decision_reason',NULL))).*;
   UPDATE research_query_provider_selections SET attempt_id=ok WHERE provider_plan_id=old.provider_plan_id;
  END $$`;
 /** Parks this Job's real final transaction at commit, after its flush and receipt,
  * while a GET that already discovered the old closure waits on its Project row.
  * `foreign` runs in that commit after the gate opens: another writer's change
  * that the Job's receipt does not hold. */
 async function raceRealSettlement(foreign=''){
  const {strategy,input}=await seed(),accepted=await request(strategy.id,input),job=await claim(),h=handler();
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]),gate=await db.pool.connect();
  if(foreign)await db.pool.query(MONITORING_APPEND);
  await db.pool.query(`CREATE FUNCTION hold_evaluation_settlement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${SETTLE_GATE}); ${foreign} RETURN NULL; END $$`);
  await db.pool.query('CREATE CONSTRAINT TRIGGER hold_evaluation_settlement AFTER INSERT ON research_query_provider_selections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hold_evaluation_settlement()');
  const done={read:false,worker:false};let response:Promise<Awaited<ReturnType<typeof result>>>|undefined,worked:Promise<unknown>|undefined;
  try{
   await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock($1)',[SETTLE_GATE]);const pid=(await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   worked=h.run(job).finally(()=>{done.worker=true;});
   await waitForBlockedBy(db.pool,pid,{settled:()=>done.worker});expect(done.worker).toBe(false);
   expect((await db.pool.query('SELECT id FROM research_query_attempts WHERE space_id=$1',[space])).rowCount).toBe(0);
   response=result(app,accepted.job_id).finally(()=>{done.read=true;});
   await waitForLockWaiter(db.pool,{waiters:2,settled:()=>done.read});expect(done.read).toBe(false);
   await gate.query('COMMIT');
   expect(await worked).toMatchObject({strategy:{id:strategy.id,status:'selected'}});
   const raced=await response,reread=await result(app,accepted.job_id);
   // The worker's preview plus its import-shape check; no read resends anything.
   expect(h.sends()).toBe(2);
   return {strategy,raced,reread};
  }finally{await gate.query('ROLLBACK').catch(()=>undefined);gate.release();await Promise.allSettled([response,worked]);await db.pool.query('DROP TRIGGER IF EXISTS hold_evaluation_settlement ON research_query_provider_selections');await db.pool.query('DROP FUNCTION IF EXISTS hold_evaluation_settlement()');await db.pool.query('DROP FUNCTION IF EXISTS synthetic_monitoring_append(varchar)');await app.close();}
 }
 it('a GET that read the old attempts/selection before the worker committed gets the narrow settling 409, then reads the result',async()=>{
  const {strategy,raced,reread}=await raceRealSettlement();
  expect(raced.statusCode,raced.body).toBe(409);expect(raced.json()).toMatchObject({code:'research_evaluation_settling'});
  expect(reread.statusCode,reread.body).toBe(200);expect(reread.json()).toMatchObject({status:'succeeded',result:{strategy:{id:strategy.id,status:'selected'}}});
 });
 it('review P2: a monitoring append and reselect landing with the real settlement is not in its receipt and keeps the generic conflict',async()=>{
  const {raced}=await raceRealSettlement('PERFORM synthetic_monitoring_append(NEW.space_id);');
  expect(raced.statusCode,raced.body).toBe(409);expect((raced.json() as {code?:string}).code).toBeUndefined();
  // The foreign write committed: the success it reselected, plus its completed failure.
  expect((await db.pool.query("SELECT count(*)::int AS n FROM research_query_attempts WHERE space_id=$1 AND completed_at IS NOT NULL AND error_class='provider_unavailable'",[space])).rows[0].n).toBe(1);
 });
 // A synthetic writer holds the Project row the GET waits on, then commits one change.
 // The Job already completed, so none is its settlement: none is narrowed.
 // Copies the selected attempt as a later round: `completed:false` clears its canonical completion marker.
 const copySelected=async(tx:import('pg').PoolClient,rounds:number,completed=true)=>{
  const old=(await tx.query<{id:string;provider_plan_id:string}>('SELECT a.id,a.provider_plan_id FROM research_query_attempts a JOIN research_query_provider_selections s ON s.attempt_id=a.id WHERE a.space_id=$1',[space])).rows[0]!,next=randomUUID();
  await tx.query(`INSERT INTO research_query_attempts SELECT (jsonb_populate_record(NULL::research_query_attempts,to_jsonb(a)||jsonb_build_object('id',$2::text,'round',a.round+$3::int)||CASE WHEN $4::boolean THEN '{}'::jsonb ELSE '{"completed_at":null}'::jsonb END)).* FROM research_query_attempts a WHERE a.id=$1`,[old.id,next,rounds,completed]);
  return {old,next};
 };
 const retrySettlement=async(tx:import('pg').PoolClient)=>{
  const {old,next}=await copySelected(tx,1);
  await tx.query('UPDATE research_query_provider_selections SET attempt_id=$2 WHERE provider_plan_id=$1',[old.provider_plan_id,next]);
 };
 const revoke=async(tx:import('pg').PoolClient)=>{await tx.query('UPDATE projects SET owner_user_id=NULL WHERE id=$1',[project]);await tx.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2",[space,user]);};
 type Change=(tx:import('pg').PoolClient,context:string)=>Promise<unknown>;
 // A historical attempt committed before the GET discovers, for the repointing counterexample.
 let historical='';
 const cases:Array<{name:string;change:Change;status:number;prepare?:Change}>=[
  // Review P2: this Job completed before the GET began, so no write in the window is
  // its settlement, however settlement-shaped. Only its own receipt attributes one.
  {name:'a retry-shaped write by another writer after the Job completed',change:async(tx:import('pg').PoolClient)=>retrySettlement(tx),status:409},
  {name:'a monitoring append of a completed success and a completed error_class failure, success reselected',change:async(tx:import('pg').PoolClient)=>{await tx.query(MONITORING_APPEND);await tx.query('SELECT synthetic_monitoring_append($1)',[space]);await tx.query('DROP FUNCTION synthetic_monitoring_append(varchar)');},status:409},
  {name:'on one plan a new completed attempt selected plus a new unfinished one left unselected',change:async(tx:import('pg').PoolClient)=>{const {old,next}=await copySelected(tx,1);await copySelected(tx,2,false);await tx.query('UPDATE research_query_provider_selections SET attempt_id=$2 WHERE provider_plan_id=$1',[old.provider_plan_id,next]);},status:409},
  // Review P2 counterexamples: attempts grow but no formal settlement wrote this shape.
  {name:'an appended unfinished attempt alone',change:async(tx:import('pg').PoolClient)=>copySelected(tx,1,false),status:409},
  {name:'an appended finished attempt left unselected',change:async(tx:import('pg').PoolClient)=>copySelected(tx,1),status:409},
  {name:'a finished attempt with the selection deleted',change:async(tx:import('pg').PoolClient)=>{await copySelected(tx,1);await tx.query('DELETE FROM research_query_provider_selections WHERE space_id=$1',[space]);},status:409},
  {name:'a selection repointed to a historical attempt',change:async(tx:import('pg').PoolClient)=>{const {old}=await copySelected(tx,2);await tx.query('UPDATE research_query_provider_selections SET attempt_id=$2 WHERE provider_plan_id=$1',[old.provider_plan_id,historical]);},status:409,prepare:async(tx:import('pg').PoolClient)=>{historical=(await copySelected(tx,1)).next;}},
  {name:'another strategy on the context',change:async(tx:import('pg').PoolClient,context:string)=>{await new ResearchQueryRepository(tx).createStrategy(identity,{projectId:project,researchContextVersionId:context,providers:['openalex'],policyVersion:'adaptive-recall.v1',policy:{},executionBudget:{candidate_budget:100,provider_candidate_budget:100}});},status:409},
  {name:'a removed attempt',change:async(tx:import('pg').PoolClient)=>{await tx.query('DELETE FROM research_query_provider_selections WHERE space_id=$1',[space]);await tx.query('DELETE FROM research_query_attempts WHERE space_id=$1',[space]);},status:409},
  {name:'settlement with Project access withdrawn',change:async(tx:import('pg').PoolClient)=>{await retrySettlement(tx);await revoke(tx);},status:404},
 ];
 it.each(cases)('$name committed while the GET waits on the Project',async({change,status,prepare})=>{
  const {strategy,input,context}=await seed(),accepted=await request(strategy.id,input);await handler().run(await claim());
  if(prepare){const tx=await db.pool.connect();try{await prepare(tx,context.id);}finally{tx.release();}}
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]),writer=await db.pool.connect();let settled=false,response:Promise<Awaited<ReturnType<typeof result>>>|undefined;
  try{
   await writer.query('BEGIN');const pid=(await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await writer.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[project]);
   response=result(app,accepted.job_id).finally(()=>{settled=true;});
   await waitForBlockedBy(db.pool,pid,{settled:()=>settled});expect(settled).toBe(false);
   await change(writer,context.id);await writer.query('COMMIT');
   const got=await response;expect(got.statusCode,got.body).toBe(status);expect((got.json() as {code?:string}).code).toBeUndefined();
  }finally{await writer.query('ROLLBACK').catch(()=>undefined);writer.release();await Promise.allSettled([response]);await app.close();}
 });
});
describe('replacement after pre-dispatch exhaustion and legacy cancellation (review P2)',()=>{
 const counts=async()=>(await db.pool.query<{jobs:string;runs:string}>('SELECT (SELECT count(*) FROM jobs WHERE space_id=$1) AS jobs,(SELECT count(*) FROM runs WHERE space_id=$1) AS runs',[space])).rows[0];
 // The canonical sweep, run as if the claim's heartbeat went stale an hour ago.
 const reclaim=()=>new PgJobQueueRepository(db.pool, settleRunBehindJob).reclaimStuckJobs(600,new Date(Date.now()+3_600_000));
 const job=async(id:string)=>(await db.pool.query('SELECT status,error,result_json FROM jobs WHERE id=$1',[id])).rows[0];
 it('a claim exhausted by reclaim before dispatch is replaceable once; its old worker, old key and active replacement keep their contracts',async()=>{
  const provider=await seedPlanner();let sends=0;
  __setProviderHttpClientForTests({fetch:async()=>{sends++;throw new Error('synthetic transport must not be reached');}});
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   const {input}=await seed();input.request.execution={model_provider_id:provider,model_name:'test-model'};
   const first=await formalRequest(app,input,'first');expect(first.statusCode,first.body).toBe(202);
   const old=first.json().data as {job_id:string;run_id:string};expect(old.run_id).not.toBeNull();
   // The worker claims its only attempt, then dies before its first write records dispatch.
   const claimed=await claim();expect(claimed.job_id).toBe(old.job_id);
   expect(await reclaim()).toMatchObject({reclaimed_count:1,failures:[]});
   expect(await job(old.job_id)).toEqual({status:'failed',error:'job stuck and retry attempts exhausted',result_json:{research_evaluation_retry_safe:true}});
   expect((await db.pool.query("SELECT status,error_json->>'error_code' AS code FROM runs WHERE id=$1",[old.run_id])).rows[0]).toEqual({status:'failed',code:'run_abandoned'});
   // A slow old worker that resumes after the sweep has no claim: it sends nothing and writes nothing.
   await expect(handler().run(claimed)).rejects.toBeInstanceOf(JobEffectLeaseLost);
   expect(await job(old.job_id)).toMatchObject({status:'failed',result_json:{research_evaluation_retry_safe:true}});
   expect(await counts()).toEqual({jobs:'1',runs:'1'});
   // The original key replays its own receipt and admits nothing.
   const replay=await formalRequest(app,input,'first');expect(replay.statusCode).toBe(202);expect(replay.json()).toEqual(first.json());
   expect(await counts()).toEqual({jobs:'1',runs:'1'});
   // A fresh key admits exactly one new Job and Run.
   const second=await formalRequest(app,input,'second');expect(second.statusCode,second.body).toBe(202);
   const next=second.json().data as {job_id:string;run_id:string;status:string};
   expect(next.job_id).not.toBe(old.job_id);expect(next.run_id).not.toBe(old.run_id);expect(next.status).toBe('queued');
   expect(await counts()).toEqual({jobs:'2',runs:'2'});
   // While it is active, another fresh key reuses it.
   expect((await formalRequest(app,input,'third')).json().data.job_id).toBe(next.job_id);
   expect(await counts()).toEqual({jobs:'2',runs:'2'});
   expect(sends).toBe(0);
  }finally{await app.close();}
 });
 it('a claim exhausted after it recorded dispatch stays unknown: no marker, and every fresh key is refused',async()=>{
  const {strategy,input}=await seed(),accepted=await request(strategy.id,input),claimed=await claim();
  // The handler's first write committed, then the worker died before any send settled.
  await db.pool.query(`UPDATE jobs SET result_json='{"source_dispatch":"started"}'::jsonb WHERE id=$1 AND result_json IS NULL`,[accepted.job_id]);
  expect(await reclaim()).toMatchObject({reclaimed_count:1,failures:[]});
  expect(await job(accepted.job_id)).toEqual({status:'failed',error:'Source dispatch outcome unknown; external work will not be repeated',result_json:{source_dispatch:'started'}});
  const h=handler();await expect(h.run(claimed)).rejects.toBeInstanceOf(JobEffectLeaseLost);expect(h.sends()).toBe(0);
  await expect(request(strategy.id,input)).rejects.toMatchObject({statusCode:409});
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{const refused=await formalRequest(app,input,'after-dispatch');expect(refused.statusCode,refused.body).toBe(409);}finally{await app.close();}
  expect(await counts()).toEqual({jobs:'1',runs:'0'});
 });
 it('a cancellation committed before the cancel marker existed is replaceable only if it left no result',async()=>{
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  // Legacy cancelJob wrote only status and timestamps.
  const legacyCancel=(id:string)=>db.pool.query("UPDATE jobs SET status='cancelled',heartbeat_at=NULL,completed_at=now(),updated_at=now() WHERE id=$1",[id]);
  try{
   const dispatched=await seed(),started=await request(dispatched.strategy.id,dispatched.input);await claim();
   await db.pool.query(`UPDATE jobs SET result_json='{"source_dispatch":"started"}'::jsonb WHERE id=$1 AND result_json IS NULL`,[started.job_id]);await legacyCancel(started.job_id);
   const refused=await formalRequest(app,dispatched.input,'legacy-dispatched');expect(refused.statusCode,refused.body).toBe(409);
   expect(await counts()).toEqual({jobs:'1',runs:'0'});
   const pending=await seed(),old=await request(pending.strategy.id,pending.input);await legacyCancel(old.job_id);
   expect(await job(old.job_id)).toMatchObject({status:'cancelled',result_json:null});
   const fresh=await formalRequest(app,pending.input,'legacy-undispatched');expect(fresh.statusCode,fresh.body).toBe(202);
   expect(fresh.json().data.job_id).not.toBe(old.job_id);expect(await counts()).toEqual({jobs:'3',runs:'0'});
   expect(await job(old.job_id)).toMatchObject({status:'cancelled',result_json:null});
  }finally{await app.close();}
 });
 it('review P3: a cancelled Job holding a JSONB null result is not the SQL-null legacy proof and stays unknown',async()=>{
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   const {strategy,input}=await seed(),old=await request(strategy.id,input);
   await db.pool.query("UPDATE jobs SET status='cancelled',result_json='null'::jsonb,heartbeat_at=NULL,completed_at=now(),updated_at=now() WHERE id=$1",[old.job_id]);
   // The driver hands both SQL NULL and JSONB null to JavaScript as null; only SQL tells them apart.
   expect((await db.pool.query('SELECT result_json IS NULL AS sql_null,jsonb_typeof(result_json) AS type FROM jobs WHERE id=$1',[old.job_id])).rows[0]).toEqual({sql_null:false,type:'null'});
   const refused=await formalRequest(app,input,'jsonb-null');expect(refused.statusCode,refused.body).toBe(409);
   await expect(request(strategy.id,input)).rejects.toMatchObject({statusCode:409});
   expect(await counts()).toEqual({jobs:'1',runs:'0'});
  }finally{await app.close();}
 });
});

describe('a legacy cancellation that left its model Run queued (review P2)',()=>{
 // Before the queue ended a Run-backed evaluation's Run with its Job, cancelJob
 // wrote only the Job: cancelled, SQL-null result, the model Run still queued.
 const legacyCancel=(id:string)=>db.pool.query("UPDATE jobs SET status='cancelled',heartbeat_at=NULL,completed_at=now(),updated_at=now() WHERE id=$1",[id]);
 const counts=async()=>(await db.pool.query<{jobs:string;runs:string}>('SELECT (SELECT count(*) FROM jobs WHERE space_id=$1) AS jobs,(SELECT count(*) FROM runs WHERE space_id=$1) AS runs',[space])).rows[0];
 const run=async(id:string)=>(await db.pool.query("SELECT status,error_json->>'error_code' AS code FROM runs WHERE id=$1",[id])).rows[0];
 const job=async(id:string)=>(await db.pool.query('SELECT status,result_json IS NULL AS sql_null FROM jobs WHERE id=$1',[id])).rows[0];
 // From another transaction, without waiting: is the predecessor Job row unlocked?
 const jobFree=async(id:string)=>{const probe=await db.pool.connect();try{await probe.query('BEGIN');return (await probe.query('SELECT id FROM jobs WHERE id=$1 FOR UPDATE NOWAIT',[id])).rowCount===1;}finally{await rollBackAndRelease(probe);}};
 let sends=0,provider:string|undefined;
 async function legacyPair(app:ReturnType<typeof buildModuleServer>,key:string){
  provider??=await seedPlanner();const {strategy,input}=await seed();input.request.execution={model_provider_id:provider,model_name:'test-model'};
  const first=await formalRequest(app,input,key);expect(first.statusCode,first.body).toBe(202);
  const old=first.json().data as {job_id:string;run_id:string};expect(old.run_id).not.toBeNull();
  await legacyCancel(old.job_id);
  expect(await job(old.job_id)).toEqual({status:'cancelled',sql_null:true});expect(await run(old.run_id)).toEqual({status:'queued',code:null});
  return {first,old,input,strategy};
 }
 beforeEach(()=>{sends=0;provider=undefined;__setProviderHttpClientForTests({fetch:async()=>{sends++;throw new Error('synthetic transport must not be reached');}});});
 it('the replacement ends exactly that unstarted Run in its own transaction; old key, reuse and replay keep their contracts',async()=>{
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   const {first,old,input}=await legacyPair(app,'first');
   // The original key replays its receipt and touches nothing.
   const replay=await formalRequest(app,input,'first');expect(replay.json()).toEqual(first.json());
   expect(await run(old.run_id)).toEqual({status:'queued',code:null});expect(await counts()).toEqual({jobs:'1',runs:'1'});
   // A fresh key admits one Job and Run and ends the old Run as the queue cancel now would.
   const second=await formalRequest(app,input,'second');expect(second.statusCode,second.body).toBe(202);
   const next=second.json().data as {job_id:string;run_id:string};expect(next.run_id).not.toBe(old.run_id);
   expect(await run(old.run_id)).toEqual({status:'cancelled',code:'run_cancelled'});
   expect(await run(next.run_id)).toEqual({status:'queued',code:null});
   expect(await job(old.job_id)).toEqual({status:'cancelled',sql_null:true});
   expect(await counts()).toEqual({jobs:'2',runs:'2'});
   // Repeats: the active replacement is reused, its own key replays; nothing more ends or is created.
   expect((await formalRequest(app,input,'third')).json().data.job_id).toBe(next.job_id);
   expect((await formalRequest(app,input,'second')).json()).toEqual(second.json());
   expect((await formalRequest(app,input,'first')).json()).toEqual(first.json());
   expect(await counts()).toEqual({jobs:'2',runs:'2'});expect(await run(next.run_id)).toEqual({status:'queued',code:null});
   expect(sends).toBe(0);
  }finally{await app.close();}
 });
 it('the Run ending commits only with the replacement: a rolled-back admission leaves the pair as it was',async()=>{
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   const {old,input,strategy}=await legacyPair(app,'first');
   await expect(withQueryableTransaction(db.pool,async tx=>{await requestRunJob(tx,config(),actor,strategy.id,input);expect((await tx.query('SELECT status FROM runs WHERE id=$1',[old.run_id])).rows[0].status).toBe('cancelled');throw new Error('late failure');})).rejects.toThrow('late failure');
   expect(await run(old.run_id)).toEqual({status:'queued',code:null});expect(await counts()).toEqual({jobs:'1',runs:'1'});
  }finally{await app.close();}
 });
 it('concurrent fresh keys: one admits and ends the Run, the other is refused busy and later reuses; a waiting replacement does not end a Run already ended',async()=>{
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  const holder=await db.pool.connect(),races:{done:Promise<void>}[]=[];
  try{
   const {old,input,strategy}=await legacyPair(app,'first');
   await holder.query('BEGIN');const accepted=await requestRunJob(holder,config(),actor,strategy.id,input);
   const busy=await formalRequest(app,input,'racing');expect(busy.statusCode,busy.body).toBe(409);
   expect(await run(old.run_id)).toEqual({status:'queued',code:null});
   await holder.query('COMMIT');
   expect(await run(old.run_id)).toEqual({status:'cancelled',code:'run_cancelled'});
   expect((await formalRequest(app,input,'racing')).json().data.job_id).toBe(accepted.job_id);
   expect(await counts()).toEqual({jobs:'2',runs:'2'});

   // A second legacy pair: another terminal writer holds its Run; the replacement waits on the
   // Run row (before the Job), then sees it ended and writes no second terminal.
   await new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(accepted.job_id,null);
   const later=await legacyPair(app,'later');
   await holder.query('BEGIN');const pid=(await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await holder.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[later.old.run_id]);
   const replacing=startRacing(request(later.strategy.id,later.input));races.push(replacing);
   await waitForBlockedBy(db.pool,pid,{settled:replacing.settled});expect(replacing.settled()).toBe(false);
   // While it waits on the Run it holds no lock on its predecessor Job (Job-first would).
   expect(await jobFree(later.old.job_id)).toBe(true);
   await holder.query("UPDATE runs SET status='cancelled',error_json='{\"error_code\":\"other_writer\"}'::jsonb,ended_at=now(),updated_at=now() WHERE id=$1",[later.old.run_id]);
   await holder.query('COMMIT');
   const replaced=await replacing.outcome;expect(replaced.job_id).not.toBe(later.old.job_id);
   expect(await run(later.old.run_id)).toEqual({status:'cancelled',code:'other_writer'});
   expect(sends).toBe(0);
  }finally{await rollBackAndRelease(holder);await Promise.all(races.map(r=>r.done));await app.close();}
 });
 it('a formal run.stop that takes the old Run first is its only terminal writer: the replacement waiting behind it is refused, nothing resends, and a later key replaces without ending it again',async()=>{
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule,systemActionsModule,runsModule]);
  const holder=await db.pool.connect(),races:{done:Promise<void>}[]=[];
  const evaluations=async()=>Number((await db.pool.query('SELECT count(*) AS n FROM jobs WHERE space_id=$1 AND job_type=$2',[space,RESEARCH_EVALUATION_JOB])).rows[0].n);
  const reconciles=async(runId:string)=>(await db.pool.query<{status:string}>("SELECT status FROM jobs WHERE job_type=$1 AND payload_json->>'run_id'=$2 ORDER BY created_at,id",[RUN_CANCELLATION_RECONCILE_JOB,runId])).rows.map(r=>r.status);
  const runRow=async(id:string)=>(await db.pool.query('SELECT row_to_json(r)::text AS row FROM runs r WHERE id=$1',[id])).rows[0].row as string;
  // The first terminal write to the old Run (the stop's, after its `cancelling` commit) waits here until released;
  // every terminal write that lands on it is recorded with its requester.
  let oldRunId:string|undefined,gated=false,release!:()=>void;
  const released=new Promise<void>(r=>{release=r;}),written:(string|null)[]=[];
  const terminal=PgRunRepository.prototype.markRunTerminal;
  const terminalWrites=vi.spyOn(PgRunRepository.prototype,'markRunTerminal').mockImplementation(async function(this:PgRunRepository,update){
   if(update.run_id!==oldRunId)return terminal.call(this,update);
   if(!gated){gated=true;await released;}
   const out=await terminal.call(this,update);
   if(out)written.push(((update.error_json??{}) as {requested_by_user_id?:string}).requested_by_user_id??null);
   return out;
  });
  try{
   await app.ready();
   const {old,input}=await legacyPair(app,'first');oldRunId=old.run_id;
   // Hold the old Run so the stop queues on it first and the replacement behind the stop.
   await holder.query('BEGIN');const pid=(await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await holder.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE',[old.run_id]);
   const stop=startRacing(app.inject({method:'POST',url:'/api/v1/actions/run.stop',headers:{'idempotency-key':'stop-old'},payload:{run_id:old.run_id}}));races.push(stop);
   await waitForBlockedBy(db.pool,pid,{settled:stop.settled});expect(stop.settled()).toBe(false);
   const replace=startRacing(formalRequest(app,input,'fresh'));races.push(replace);
   // The replacement reaches its Run row lock (endReplacedRun's read) and waits there...
   await vi.waitUntil(async()=>replace.settled()||(await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%AS unstarted%'")).rowCount===1,{timeout:10_000,interval:20});
   expect(replace.settled()).toBe(false);expect(stop.settled()).toBe(false);
   // ...holding no lock on its predecessor Job.
   expect(await jobFree(old.job_id)).toBe(true);
   await holder.query('COMMIT');
   // The stop has committed `cancelling` and is held before its terminal write: the replacement
   // can only see `cancelling`, not proof that nothing ran, so it is refused. A stop that settles before
   // reaching the gate fails here with its own error or response instead of waiting for a gate it will never reach.
   await vi.waitUntil(()=>gated||stop.settled(),{timeout:10_000,interval:20});
   if(!gated){const early=await stop.outcome;throw new Error(`run.stop settled before its terminal write: ${early.statusCode} ${early.body}`);}
   expect(await run(old.run_id)).toEqual({status:'cancelling',code:'run_cancel_requested'});
   await vi.waitUntil(replace.settled,{timeout:10_000,interval:20});
   const refused=await replace.outcome;expect(refused.statusCode,refused.body).toBe(409);expect(refused.body).toContain('outcome is unknown');
   expect(stop.settled()).toBe(false);expect(written).toEqual([]);
   release();
   const stopped=await stop.outcome;expect(stopped.statusCode,stopped.body).toBe(200);
   // The stop alone ends the Run, once, recording its requester.
   expect(written).toEqual([user]);
   expect((await db.pool.query("SELECT status,error_json->>'error_code' AS code,error_json->>'requested_by_user_id' AS by FROM runs WHERE id=$1",[old.run_id])).rows[0]).toEqual({status:'cancelled',code:'run_cancelled',by:user});
   expect(await job(old.job_id)).toEqual({status:'cancelled',sql_null:true});
   expect(await evaluations()).toBe(1);expect(Number((await counts()).runs)).toBe(1);
   const ended=await runRow(old.run_id);
   // The stop's pending reconcile Job settles against the ended Run without writing it again.
   expect(await reconciles(old.run_id)).toEqual(['pending']);
   const registry=new JobHandlerRegistry();registerAgentRunHandler(registry,config(), settleRunBehindJob);
   expect(await new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob),registry,'evaluation-stop-reconcile',[RUN_CANCELLATION_RECONCILE_JOB]).processOne()).toMatchObject({status:'completed'});
   expect(await reconciles(old.run_id)).toEqual(['completed']);expect(await runRow(old.run_id)).toBe(ended);
   // A later fresh key replaces once and leaves the ended Run as it is.
   const later=await formalRequest(app,input,'later');expect(later.statusCode,later.body).toBe(202);
   const next=later.json().data as {job_id:string;run_id:string};expect(next.job_id).not.toBe(old.job_id);expect(next.run_id).not.toBe(old.run_id);
   expect(await runRow(old.run_id)).toBe(ended);expect(await run(next.run_id)).toEqual({status:'queued',code:null});
   expect(await evaluations()).toBe(2);expect(Number((await counts()).runs)).toBe(2);
   expect(written).toEqual([user]);expect(sends).toBe(0);
  }finally{release();await rollBackAndRelease(holder);await Promise.all(races.map(r=>r.done));terminalWrites.mockRestore();await app.close();}
 });
 it('a started, stopping, foreign, completed or dispatch-unknown predecessor Run is neither ended nor replaced',async()=>{
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   const cases:[string,string,string|null][]=[
    // Started as the bounded task starts it: all four ledger references with running.
    ['started',"UPDATE runs SET status='running',started_at=now(),model_provider_id=$2,provider_task_control_id=gen_random_uuid()::text,provider_task_delivery_id=gen_random_uuid()::text,provider_task_snapshot_id=gen_random_uuid()::text WHERE id=$1",null],
    ['cancelling',"UPDATE runs SET status='cancelling' WHERE id=$1",null],
    ['foreign',"UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json,'{route_hints_json,strategy_id}',to_jsonb(gen_random_uuid()::text)) WHERE id=$1",null],
    ['succeeded',"UPDATE runs SET status='succeeded',started_at=now(),ended_at=now(),model_provider_id=$2,provider_task_control_id=gen_random_uuid()::text,provider_task_delivery_id=gen_random_uuid()::text,provider_task_snapshot_id=gen_random_uuid()::text WHERE id=$1",null],
    ['dispatch-unknown',"SELECT $1::text",`UPDATE jobs SET result_json='{"source_dispatch":"started"}'::jsonb WHERE id=$1`],
   ];
   for(const [name,runEdit,jobEdit] of cases){
    // Each case seeds its own context version, so earlier cases are outside its predecessor scope.
    const {old,input}=await legacyPair(app,`${name}-first`),total=await counts();
    await db.pool.query(runEdit,runEdit.includes('$2')?[old.run_id,provider]:[old.run_id]);if(jobEdit)await db.pool.query(jobEdit,[old.job_id]);
    const before=(await db.pool.query('SELECT row_to_json(r)::text AS row FROM runs r WHERE id=$1',[old.run_id])).rows[0].row;
    const refused=await formalRequest(app,input,`${name}-fresh`);expect(refused.statusCode,`${name}: ${refused.body}`).toBe(409);
    expect((await db.pool.query('SELECT row_to_json(r)::text AS row FROM runs r WHERE id=$1',[old.run_id])).rows[0].row,name).toBe(before);
    expect(await counts(),name).toEqual(total);
   }
   expect(sends).toBe(0);
  }finally{await app.close();}
 });
});

describe('a later-stamped safe predecessor cannot shadow an active or started replacement (review P2)',()=>{
 const jobs=async()=>Number((await db.pool.query('SELECT count(*) AS n FROM jobs WHERE space_id=$1',[space])).rows[0].n);
 // The application clock stamps created_at; a clock stepped back can order the
 // safe old Job after the replacement it authorized.
 const stampAfter=(older:string,newer:string)=>db.pool.query("UPDATE jobs SET created_at=(SELECT created_at FROM jobs WHERE id=$2)+interval '1 hour' WHERE id=$1",[older,newer]);
 const unknownSend=()=>handler(async()=>{throw new TypeError('unknown send');});
 it('provider retry reuses its active replacement, then refuses once that replacement started a send',async()=>{
  const {strategy,input}=await seed();await request(strategy.id,input);await handler().run(await claim());
  const retry:ResearchEvaluationInput={kind:'retry',provider_key:'openalex',request:{project_id:project}};
  const safe=await request(strategy.id,retry);expect(await new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(safe.job_id,null)).toBe(true);
  const replacement=await request(strategy.id,retry);expect(replacement.job_id).not.toBe(safe.job_id);
  await stampAfter(safe.job_id,replacement.job_id);
  expect(await request(strategy.id,retry)).toEqual(replacement);expect(await jobs()).toBe(3);
  const h=unknownSend();await expect(h.run(await claim())).rejects.toBeDefined();expect(h.sends()).toBe(1);
  expect((await db.pool.query("SELECT status,result_json->'effect_started' AS started,result_json ? 'research_evaluation_retry_safe' AS marked FROM jobs WHERE id=$1",[replacement.job_id])).rows[0]).toEqual({status:'failed',started:true,marked:false});
  await expect(request(strategy.id,retry)).rejects.toMatchObject({statusCode:409});expect(await jobs()).toBe(3);
 });
 it('evaluation under a fresh strategy is refused behind an active or started replacement; formal active reuse is kept',async()=>{
  const {strategy,input}=await seed(),context=input.request.research_context_version_id;
  const another=()=>new ResearchQueryRepository(db.pool).createStrategy(identity,{projectId:project,researchContextVersionId:context,providers:['openalex'],policyVersion:'adaptive-recall.v1',policy:{},executionBudget:{candidate_budget:100,provider_candidate_budget:100}});
  const safe=await request(strategy.id,input);expect(await new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(safe.job_id,null)).toBe(true);
  const replacement=await request((await another()).id,input);expect(replacement.job_id).not.toBe(safe.job_id);
  await stampAfter(safe.job_id,replacement.job_id);
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   await expect(request((await another()).id,input)).rejects.toMatchObject({statusCode:409});
   const reused=await formalRequest(app,input,'while-active');expect(reused.statusCode,reused.body).toBe(202);expect(reused.json().data.job_id).toBe(replacement.job_id);
   expect(await jobs()).toBe(2);
   const h=unknownSend();await expect(h.run(await claim())).rejects.toBeDefined();expect(h.sends()).toBe(1);
   await expect(request((await another()).id,input)).rejects.toMatchObject({statusCode:409});
   const refused=await formalRequest(app,input,'after-start');expect(refused.statusCode,refused.body).toBe(409);
   expect(await jobs()).toBe(2);
  }finally{await app.close();}
 });
 const formalRetry=(app:ReturnType<typeof buildModuleServer>,strategyId:string,key:string)=>app.inject({method:'POST',url:`/api/v1/research/query-strategies/${strategyId}/providers/openalex/retry`,headers:{'idempotency-key':key},payload:{project_id:project}});
 const retryRounds=async(strategyId:string)=>(await db.pool.query("SELECT a.round FROM research_query_attempts a JOIN research_query_provider_plans p ON p.id=a.provider_plan_id WHERE p.strategy_id=$1 AND p.provider_key='openalex' ORDER BY a.round",[strategyId])).rows.map(r=>r.round);
 it('review P2: formal retry refuses a fresh key once its same-strategy replacement completed, even behind a later-stamped safe predecessor',async()=>{
  const {strategy,input}=await seed();await request(strategy.id,input);await handler().run(await claim());
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   const first=await formalRetry(app,strategy.id,'first');expect(first.statusCode,first.body).toBe(202);
   expect(await new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(first.json().data.job_id,null)).toBe(true);
   const second=await formalRetry(app,strategy.id,'second');expect(second.statusCode,second.body).toBe(202);expect(second.json().data.job_id).not.toBe(first.json().data.job_id);
   const h=handler();expect(await h.run(await claim())).toMatchObject({strategy:{id:strategy.id,status:'selected'}});expect(h.sends()).toBe(2);
   await stampAfter(first.json().data.job_id,second.json().data.job_id);
   // The completed replacement, not the later-stamped safe Job, decides: already completed, do not resend.
   const refused=await formalRetry(app,strategy.id,'third');expect(refused.statusCode,refused.body).toBe(409);
   expect(await jobs()).toBe(3);expect(await retryRounds(strategy.id)).toEqual([0,1]);
   // Each original key still replays its own receipt and admits nothing.
   expect((await formalRetry(app,strategy.id,'first')).json()).toEqual(first.json());
   expect((await formalRetry(app,strategy.id,'second')).json()).toEqual(second.json());
   expect(await jobs()).toBe(3);expect(h.sends()).toBe(2);
  }finally{await app.close();}
 });
 it('review P2: another strategy\'s completed retry permits its own independent retry but never shadows the requested strategy\'s completion',async()=>{
  const {strategy:a,input}=await seed();await request(a.id,input);await handler().run(await claim());
  const b=await new ResearchQueryRepository(db.pool).createStrategy(identity,{projectId:project,researchContextVersionId:input.request.research_context_version_id,providers:['openalex'],policyVersion:'adaptive-recall.v1',policy:{},executionBudget:{candidate_budget:100,provider_candidate_budget:100}});
  await request(b.id,input);await handler().run(await claim());
  __setAuthIdentityForTests(identity);const app=buildModuleServer(config(),[researchModule]);
  try{
   const ra=await formalRetry(app,a.id,'a');expect(ra.statusCode,ra.body).toBe(202);await handler().run(await claim());
   // A completed; B's retry is a different strategy's legal, independent request.
   const rb=await formalRetry(app,b.id,'b');expect(rb.statusCode,rb.body).toBe(202);expect(rb.json().data).toMatchObject({strategy_id:b.id,status:'queued'});
   await handler().run(await claim());
   expect(await retryRounds(a.id)).toEqual([0,1]);expect(await retryRounds(b.id)).toEqual([0,1]);
   // A then B completed: each strategy's own completion refuses its fresh key, whichever completed last.
   const againA=await formalRetry(app,a.id,'a-again');expect(againA.statusCode,againA.body).toBe(409);
   const againB=await formalRetry(app,b.id,'b-again');expect(againB.statusCode,againB.body).toBe(409);
   expect(await jobs()).toBe(4);
   expect((await formalRetry(app,a.id,'a')).json()).toEqual(ra.json());expect((await formalRetry(app,b.id,'b')).json()).toEqual(rb.json());
   expect(await jobs()).toBe(4);
  }finally{await app.close();}
 });
});
