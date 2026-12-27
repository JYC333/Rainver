import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import type {ConversationMergeConfig,ConversationMergeMode} from '@rainver/protocol';
import {operationRuntime} from '../src/modules/systemActions/operations/runtime.js';
import {sessionActor} from '../src/modules/systemActions/operations/actor.js';
import {mergeTargetLock} from '../src/modules/projectFolders/conversationMerge.js';
import {readVisibleWorkspaceChanges} from '../src/modules/projectFolders/workspaceReadModel.js';
import {enqueuePreverification} from '../src/modules/projectFolders/workspacePreverification.js';
import {useWorkspaceMergeFixture,conversationTurn,HOST,FOLDER,LOCATION,OWNER,PROJECT,SPACE,accepted,actions,advance,commands,commit,config,declared,git,hooks,openTurn,row,runCount,savedBatch} from './support/workspaceMergeFixture.js';

const db=useWorkspaceMergeFixture(import.meta.filename);
const actor=sessionActor({spaceId:SPACE,userId:OWNER});
async function setup(overrides:Partial<ConversationMergeConfig>={}){
 const engine=await operationRuntime(config());
 const r=await engine.execute('project.folder.execution_config.update',{project_id:PROJECT,folder_id:FOLDER,
  conversation_merge_json:{location_id:LOCATION,target_branch:'dev',default_mode:'quick',affected_commands:[declared('affected').join(' ')],
   full_commands:[declared('regression').join(' ')],after_merge:false,...overrides}},actor,randomUUID(),randomUUID());
 expect(r.http_status,JSON.stringify(r.body)).toBe(200);
}
async function requestMode(id:string,mode:ConversationMergeMode){
 const {revision}=(await db.pool.query('SELECT revision FROM workspace_change_sets WHERE id=$1',[id])).rows[0];
 return (await operationRuntime(config())).execute('workspace.change.complete',{change_set_id:id,expected_revision:revision,
  summary:'Merge saved changes',background:true,merge_mode:mode},actor,randomUUID(),randomUUID());
}
async function choose(id:string,mode:ConversationMergeMode){
 const answer=await requestMode(id,mode);
 expect(answer.http_status,JSON.stringify(answer.body)).toBe(200);
 return row(id);
}
it('refuses undeclared suites without changing the saved batch',async ctx=>{
 if(!db.available)return ctx.skip();
 const {changeSetId}=await savedBatch();
 for(const mode of ['affected','full'] as const){
  expect((await requestMode(changeSetId,mode)).http_status).toBe(409);
  expect(await row(changeSetId)).toBeUndefined();
 }
 expect((await db.pool.query('SELECT state FROM workspace_change_sets WHERE id=$1',[changeSetId])).rows[0].state).toBe('open');
});
it.each(['inherited','absent','another branch'])('offers a single Git check when folder settings are %s without writing a default',async setting=>{
 if(!db.available)return;
 const {changeSetId,tip}=await savedBatch();
 if(setting==='absent')await db.pool.query('DELETE FROM project_folder_execution_configs WHERE project_folder_id=$1',[FOLDER]);
 if(setting==='another branch')await setup({target_branch:'preview',default_mode:'full'});
 const settings=async()=>(await db.pool.query('SELECT * FROM project_folder_execution_configs WHERE project_folder_id=$1',[FOLDER])).rows;
 const before=await settings();
 const change=(await readVisibleWorkspaceChanges(db.pool,SPACE,OWNER,{where:'c.id=$2',params:[changeSetId]})).entries[0]!.change;
 expect(change.merge_options).toEqual({default_mode:'inherit',affected:false,full:false,after_merge:false});
 const m=await choose(changeSetId,'quick');
 const executed:string[][]=[];hooks.beforeCommand=argv=>executed.push(argv);
 expect(await advance(m.id)).toMatchObject({status:'integrated'});
 expect(executed).toContainEqual(['git','diff','--check','HEAD~1','HEAD','--']);
 expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(tip);
 expect(await settings()).toEqual(before);
 expect(await runCount()).toBe(1);
});
it('stops a one-time choice if the Folder policy changes before checks start',async ctx=>{
 if(!db.available)return ctx.skip();
 const {base,changeSetId}=await savedBatch();
 const m=await choose(changeSetId,'quick');
 await setup({default_mode:'full'});
 expect(await advance(m.id)).toMatchObject({status:'verification_failed'});
 expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(base);
});
it('checks the Git delta without Folder defaults or speculative tests, retaining Task configuration',async ctx=>{
 if(!db.available)return ctx.skip();
 const {runId,changeSetId,tip}=await savedBatch();
 await setup();
 await enqueuePreverification(db.pool,changeSetId,runId);
 expect((await db.pool.query("SELECT 1 FROM jobs WHERE job_type='execution_workspace_preverify'")).rowCount).toBe(0);
 const change=(await readVisibleWorkspaceChanges(db.pool,SPACE,OWNER,{where:'c.id=$2',params:[changeSetId]})).entries[0]!.change;
 expect(change.merge_options).toEqual({default_mode:'quick',affected:true,full:true,after_merge:false});
 const merge=await accepted(changeSetId);
 const executed:string[][]=[];hooks.beforeCommand=argv=>executed.push(argv);
 expect(await advance(merge.id)).toMatchObject({status:'integrated'});
 expect(executed).toContainEqual(['git','diff','--check','HEAD~1','HEAD','--']);
 expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(tip);
 expect((await row(changeSetId)).detail_json.verification.level).toBe('basic');
 expect((await db.pool.query('SELECT test_commands_json FROM project_folder_execution_configs')).rows[0].test_commands_json).toEqual([declared('unit')]);
});
it.each(['affected','full'] as const)('the click can select %s checks without changing defaults',async mode=>{
 if(!db.available)return;
 const {changeSetId}=await savedBatch();await setup({after_merge:mode==='full'});
 const m=await choose(changeSetId,mode);
 expect(await advance(m.id)).toMatchObject({status:'integrated'});
 expect(commands()).toEqual([mode==='affected'?'affected':'regression']);
 expect((await db.pool.query("SELECT 1 FROM jobs WHERE job_type='execution_workspace_regression'")).rowCount).toBe(0);
});
it('uses inherited checks on another branch',async ctx=>{
 if(!db.available)return ctx.skip();
 const {changeSetId}=await savedBatch();await setup({target_branch:'preview'});
 const m=await accepted(changeSetId);
 expect(await advance(m.id)).toMatchObject({status:'integrated'});
 expect(commands()).toEqual(['unit','build']);
});
it.each(['whitespace','forbidden'])('quick checks catch %s violations in the first commit of a batch',async issue=>{
 if(!db.available)return;
 const {base,changeSetId}=await savedBatch([['first.txt',issue==='whitespace'?'one  \n':'one\n','first'],['last.txt','two\n','last']]);
 await setup();
 if(issue==='forbidden')await db.pool.query("UPDATE project_folder_execution_configs SET forbidden_paths_json='[\"first.txt\"]'::jsonb WHERE project_folder_id=$1",[FOLDER]);
 const m=await accepted(changeSetId);
 expect(await advance(m.id)).toMatchObject({status:'verification_failed'});
 expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(base);expect(await runCount()).toBe(1);
});
it('an explicit contract command still blocks a quick merge without escalating to another Agent',async ctx=>{
 if(!db.available)return ctx.skip();
 const {base,runId,changeSetId}=await savedBatch([['fail-required','x','broken']]);await setup();
 await db.pool.query("UPDATE runs SET contract_snapshot_json=contract_snapshot_json||$2::jsonb WHERE id=$1",[runId,JSON.stringify({acceptance_criteria_json:[{type:'command',command:declared('required')}]})]);
 const m=await accepted(changeSetId);
 expect(await advance(m.id)).toMatchObject({status:'verification_failed'});
 expect(commands()).toEqual(['required']);expect(git('rev-parse','dev')).toBe(base);expect(await runCount()).toBe(1);
});
it('waits before prepare while the target is taken, and rejects a changed policy at publication',async ctx=>{
 if(!db.available)return ctx.skip();
 const {base,changeSetId}=await savedBatch();await setup();
 const m=await accepted(changeSetId);
 const held=await db.pool.connect();
 try{
  await held.query('BEGIN');await held.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[mergeTargetLock(m)]);
  await expect(advance(m.id)).rejects.toThrow('integration_target_busy');expect(actions).toEqual([]);
 }finally{await held.query('ROLLBACK');held.release();}
 hooks.beforeAction=async action=>{if(action==='seal')await setup({default_mode:'full'});};
 await expect(advance(m.id)).rejects.toThrow('integration_verification_plan_changed');
 expect(await advance(m.id)).toMatchObject({status:'verification_failed'});
 expect(actions).not.toContain('finish');expect(git('rev-parse','dev')).toBe(base);
});
it('runs regression once on a separate copy and reports failure without undoing publication',async ctx=>{
 if(!db.available)return ctx.skip();
 const {REGRESSION_JOB}=await import('../src/modules/hosts/workspaceRegression.js');
 const {JobHandlerRegistry}=await import('../src/modules/jobs/handlerRegistry.js');
 const {PgJobQueueRepository}=await import('../src/modules/jobs/repository.js');
 const {JobWorker}=await import('../src/modules/jobs/worker.js');
 const {registerExecutionWorkspaceJobs}=await import('../src/modules/hosts/executionWorkspaceJobs.js');
 await setup({after_merge:true});
 const first=await conversationTurn([['first.txt','one\n','feat: first']]);
 const one=await accepted(first.changeSetId);
 expect(await advance(one.id)).toMatchObject({status:'integrated'});
 const {changeSetId,workspaceId}=await conversationTurn([['fail-regression','x','feat: new']]);
 const m=await accepted(changeSetId);expect(await advance(m.id)).toMatchObject({status:'integrated'});
 const tip=git('rev-parse','dev');
 expect(commands()).toEqual([]);
 const jobs=await db.pool.query("SELECT id,payload_json,scheduled_at-created_at>=interval '119 seconds' AS delayed FROM jobs WHERE job_type=$1 AND status='pending'",[REGRESSION_JOB]);
 expect(jobs.rows).toMatchObject([{delayed:true,payload_json:{merge_id:m.id,merges:[one.id,m.id]}}]);
 // The worker compares a JS millisecond timestamp with the database's microsecond timestamp.
 const due=()=>db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE id=$1",[jobs.rows[0].id]);
 const registry=new JobHandlerRegistry();registerExecutionWorkspaceJobs(registry,config());
 const worker=new JobWorker(new PgJobQueueRepository(db.pool),registry,'regression',[REGRESSION_JOB]);
 const held=await db.pool.connect();
 try{
  await held.query('BEGIN');await held.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['workspace-regression:'+HOST]);
  await due();expect(await worker.processOne()).toMatchObject({status:'deferred'});
  expect((await db.pool.query('SELECT status,attempts FROM jobs WHERE id=$1',[jobs.rows[0].id])).rows[0]).toMatchObject({status:'pending',attempts:0});
  expect(commands()).toEqual([]);
 }finally{await held.query('ROLLBACK');held.release();}
 await due();expect(await worker.processOne()).toMatchObject({status:'completed'});
 const job=(await db.pool.query('SELECT status,result_json,error FROM jobs WHERE id=$1',[jobs.rows[0].id])).rows[0];
 expect(job).toMatchObject({status:'completed',result_json:{commit:tip,passed:false,failed_command:1}});
 expect(commands()).toEqual(['regression']);expect(git('rev-parse','dev')).toBe(tip);
 expect(await row(changeSetId)).toMatchObject({status:'merged',detail_json:{regression:{passed:false}}});
 expect((await row(first.changeSetId)).detail_json.regression).toMatchObject({commit:tip,passed:false});
 const {advanceWorkspaceCleanup}=await import('../src/modules/hosts/workspaceCleanup.js');
 const {sharedHostConnectionRegistry}=await import('../src/modules/hosts/connectionRegistry.js');
 const [cleanup]=(await db.pool.query("SELECT key,value FROM execution_workspaces w,jsonb_each(w.cleanup_json) WHERE w.id=$1 AND value->>'regression'='true'",[workspaceId])).rows;
 expect(await advanceWorkspaceCleanup(db.pool,workspaceId,cleanup.key,cleanup.value.operation_id,OWNER,sharedHostConnectionRegistry)).toMatchObject({cleanup_state:'cleaned'});
 expect((await db.pool.query("SELECT 1 FROM activity_records WHERE title='Post-merge checks failed'")).rowCount).toBe(1);
});

async function stoppedPreparation(edited=false){
 const {changeSetId,workspaceId}=await conversationTurn([['fail-unit','x\n','feature'],['second.txt','two\n','second']]);
 const m=await accepted(changeSetId);
 await expect(advance(m.id)).rejects.toThrow('integration_background_agent_running');
 const runId=(await row(changeSetId)).detail_json.background_merge_run_id;
 const turn=await openTurn({runId,changeSetId});
 expect(turn.ownChangeSetId).not.toBe(changeSetId);
 expect((await turn.act('prepare')).progress).toMatchObject({status:'prepared'});
 if(edited)await turn.write('later.txt','extra\n','private edit after preparation');
 await turn.end('cancelled');
 await advance(m.id);
 const stopped=await row(changeSetId);
 expect(stopped.status).toBe('failed');
 return {changeSetId,workspaceId,stopped,other:turn.ownChangeSetId};
}

it('checks an external replay after the background Run checkpointed into another batch',async ctx=>{
 if(!db.available)return ctx.skip();
 const {stopped,changeSetId,other}=await stoppedPreparation();
 await commit('unrelated.txt','other\n','concurrent work');
 git('cherry-pick',stopped.base_commit+'..'+stopped.source_commit);
 const tip=git('rev-parse','dev'),runs=await runCount();
 expect(tip).not.toBe(stopped.source_commit);
 const result=await (await operationRuntime(config())).execute('workspace.integration.retry',{
  integration_id:stopped.id,expected_revision:stopped.revision,reconcile_only:true},actor,randomUUID(),randomUUID());
 expect(result.http_status,JSON.stringify(result.body)).toBe(200);
 expect(await advance(stopped.id)).toEqual({status:'no_changes'});
 expect(await row(changeSetId)).toMatchObject({status:'no_changes',detail_json:{already_present_at:tip}});
 expect((await db.pool.query('SELECT state FROM workspace_change_sets WHERE id=$1',[other])).rows[0].state).toBe('open');
 expect(await runCount()).toBe(runs);expect(commands()).toEqual(['unit']);
 expect(git('rev-parse','dev')).toBe(tip);expect(actions).not.toContain('finish');
});

it.each([false,true])('offers Git-only retry only for a fully saved preparation (later edits: %s)',async edited=>{
 if(!db.available)return;
 const {stopped,changeSetId}=await stoppedPreparation(edited);
 const change=(await readVisibleWorkspaceChanges(db.pool,SPACE,OWNER,{where:'c.id=$2',params:[changeSetId]})).entries[0]!.change;
 const runs=await runCount();
 if(edited){
  expect(change.merge_options).toBeFalsy();
  expect((await requestMode(changeSetId,'quick')).http_status).toBe(409);
  expect((await row(changeSetId)).status).toBe('failed');
 }else{
  expect(change.merge_options?.default_mode).toBe('inherit');
  const next=await choose(changeSetId,'quick');
  expect(next.id).toBe(stopped.id);
  expect(await advance(next.id)).toEqual({status:'integrated'});
  expect((await row(changeSetId)).detail_json.verification.level).toBe('basic');
 }
 expect(commands()).toEqual(['unit']);expect(await runCount()).toBe(runs);
});

it('keeps the automatic retry option after an inconclusive check without a publication chain',async ctx=>{
 if(!db.available)return ctx.skip();
 const {base,changeSetId}=await savedBatch([['bad.txt','trailing  \n','bad whitespace']]);
 const first=await choose(changeSetId,'quick');
 expect(await advance(first.id)).toEqual({status:'verification_failed'});
 await db.pool.query("UPDATE task_merges SET detail_json=detail_json-'publication' WHERE id=$1",[first.id]);
 const result=await (await operationRuntime(config())).execute('workspace.integration.retry',{
  integration_id:first.id,expected_revision:(await row(changeSetId)).revision,reconcile_only:true},actor,randomUUID(),randomUUID());
 expect(result.http_status,JSON.stringify(result.body)).toBe(200);
 expect(await advance(first.id)).toEqual({status:'failed'});
 expect((await row(changeSetId)).detail_json.error).toBe('integration_not_yet_adopted');
 expect(git('rev-parse','dev')).toBe(base);expect(await runCount()).toBe(1);
 expect(actions).not.toContain('finish');expect(commands()).toEqual([]);
 expect((await choose(changeSetId,'quick')).detail_json.background_merge_auto).toBe(true);
});
