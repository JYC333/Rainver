import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {describe,expect,it,vi} from 'vitest';
import {sharedHostConnectionRegistry as hosts} from '../src/modules/hosts/connectionRegistry.js';
import {MERGE_CHECK_JOB,readMergeCheck} from '../src/modules/projectFolders/workspaceMergeCheck.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {mergeCheckInstruction} from '../src/modules/projectFolders/delegatedWorkspaceInstructions.js';
import {readAllVisibleWorkspaceChanges} from '../src/modules/projectFolders/workspaceReadModel.js';
import {useWorkspaceMergeFixture,CONVERSATION,HOST,OWNER,SPACE,accepted,actions,advance,commit,config,conversationTurn,git,hooks,openTurn,row,runCount,runJobs,savedBatch,state} from './support/workspaceMergeFixture.js';

/**
 * The conflict check of saved work, on real PostgreSQL, a real repository and
 * the daemon's own Git: found while the Agent still works, never acting on it.
 */
const db=useWorkspaceMergeFixture(import.meta.filename);
const check=async(id:string)=>(await readMergeCheck(db.pool,id))?.check;
const change=async(id:string)=>(await db.pool.query('SELECT state,revision,source_commit,base_commit,updated_at FROM workspace_change_sets WHERE id=$1',[id])).rows[0];
const waiting=async()=>Number((await db.pool.query("SELECT count(*) FROM jobs WHERE job_type=$1 AND status='pending'",[MERGE_CHECK_JOB])).rows[0].count);
const refs=()=>git('for-each-ref','--format=%(refname) %(objectname)');
const enqueueAgain=async(id:string)=>{const {enqueueMergeCheck}=await import('../src/modules/projectFolders/workspaceMergeCheck.js');await enqueueMergeCheck(db.pool,id,(await db.pool.query('SELECT originating_run_id AS r FROM workspace_change_sets WHERE id=$1',[id])).rows[0].r);};

describe('conflict check while developing (real PG and Git)',()=>{
 it('finds a conflict at a checkpoint of the running turn, touching nothing, and clears it once the Agent replays its commit',async ctx=>{
  if(!db.available)return ctx.skip();
  const turn=await openTurn();await turn.write('a.txt','agent\n','feat: edit a');await turn.write('b.txt','b\n','feat: b');
  const moved=await commit('a.txt','target\n','target edit');
  const saved=await turn.act('checkpoint');expect(saved.progress,JSON.stringify(saved)).toMatchObject({status:'checkpointed'});
  expect(await check(turn.changeSetId)).toMatchObject({state:'checking'});
  // Work the Agent has not saved, while its Run is active and holds the workspace.
  await turn.write('a.txt','still typing\n');
  const before=await change(turn.changeSetId),runs=await runCount(),kept=refs(),worktrees=git('worktree','list');actions.length=0;
  expect(await runJobs(MERGE_CHECK_JOB)).toMatchObject({status:'completed',result:{state:'conflict'}});
  expect(await check(turn.changeSetId)).toMatchObject({state:'conflict',source_commit:before.source_commit,target_ref:'refs/heads/dev',target_commit:moved,conflicted_files:['a.txt'],more_files:false,stopped_commit:turn.git('rev-parse','HEAD~1')});
  expect(actions).toEqual(['preview']);expect(await readFile(join(turn.root,'a.txt'),'utf8')).toBe('still typing\n');
  expect(await change(turn.changeSetId)).toEqual(before);expect(await runCount()).toBe(runs);expect(refs()).toBe(kept);expect(git('worktree','list')).toBe(worktrees);
  expect(await row(turn.changeSetId)).toBeUndefined();expect(git('rev-parse','dev')).toBe(moved);
  // The same read model a person's page and the Agent's change.get use; the raw record stays out of the progress detail.
  const [entry]=await readAllVisibleWorkspaceChanges(db.pool,SPACE,OWNER,{where:'c.id=$2',params:[turn.changeSetId]});
  expect(entry!.change.merge_check).toMatchObject({state:'conflict',conflicted_files:['a.txt']});expect(entry!.change.integration_detail).not.toHaveProperty('merge_check');
  const {operationRuntime}=await import('../src/modules/systemActions/operations/runtime.js'),{runActor}=await import('../src/modules/systemActions/operations/actor.js');
  const read=await (await operationRuntime(config())).execute('workspace.change.get',{change_set_id:turn.changeSetId},await runActor(db.pool,(await new PgRunRepository(db.pool).getRun(SPACE,turn.runId))!),randomUUID(),randomUUID());
  expect(read.body).toMatchObject({data:{state:'open',merge_check:{state:'conflict',target_commit:moved,conflicted_files:['a.txt']}}});
  const known=(await readMergeCheck(db.pool,turn.changeSetId))!,told=mergeCheckInstruction(known.check,known.base_commit)!;
  expect(told).toContain(`git rebase --onto ${moved} ${before.base_commit}`);expect(told).toContain('["a.txt"]');expect(told).toContain('do not prepare or publish');

  // Exactly what it is told to do, with its own Git.
  await turn.write('a.txt','agent\n');
  expect(()=>turn.git('rebase','--onto',moved,before.base_commit)).toThrow();
  await turn.write('a.txt','target and agent\n');turn.git('add','a.txt');turn.git('-c','core.editor=true','rebase','--continue');
  expect((await turn.act('checkpoint')).progress).toMatchObject({status:'checkpointed'});
  // The older answer never stands for the newer save.
  expect(await check(turn.changeSetId)).toMatchObject({state:'checking',conflicted_files:[]});
  await runJobs(MERGE_CHECK_JOB);
  expect(await check(turn.changeSetId)).toMatchObject({state:'clean',target_commit:moved,conflicted_files:[]});
  await turn.end();
  const m=await accepted(turn.changeSetId);
  expect(await advance(m.id)).toMatchObject({status:'integrated'});
  expect(git('log','--reverse','--format=%s',`${moved}..dev`).split('\n')).toEqual(['feat: edit a','feat: b']);expect(git('show','dev:a.txt')).toBe('target and agent');
 });

 it('replays cleanly over an unrelated target change, drops what the target already has, and says so',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await conversationTurn([['next.txt','1\n','feat: next']]);const target=await commit('other.txt','o\n','unrelated');
  await runJobs(MERGE_CHECK_JOB);
  expect(await check(changeSetId)).toMatchObject({state:'clean',target_commit:target});
  git('cherry-pick',(await change(changeSetId)).source_commit);await enqueueAgain(changeSetId);await runJobs(MERGE_CHECK_JOB);
  expect(await check(changeSetId)).toMatchObject({state:'already_in_target',target_commit:git('rev-parse','dev')});expect(await state(changeSetId)).toBe('open');
 });

 it('is outdated once another batch is published to the target, and that publication has it checked again',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await conversationTurn([['a.txt','mine\n','feat: mine']]);await runJobs(MERGE_CHECK_JOB);
  expect(await check(changeSetId)).toMatchObject({state:'clean'});
  // A second conversation's batch on the same repository and target.
  const other=randomUUID();await db.pool.query(`INSERT INTO sessions (id,space_id,project_id,room_id,status,created_at,updated_at) SELECT $1,space_id,project_id,room_id,'active',now(),now() FROM sessions WHERE id=$2`,[other,CONVERSATION]);
  const second=await savedBatch([['a.txt','theirs\n','feat: theirs']],other),m=await accepted(second.changeSetId);
  expect(await advance(m.id)).toMatchObject({status:'integrated'});const landed=git('rev-parse','dev');
  expect(await check(changeSetId)).toMatchObject({state:'outdated',conflicted_files:[]});expect(await waiting()).toBe(1);
  await runJobs(MERGE_CHECK_JOB);
  expect(await check(changeSetId)).toMatchObject({state:'conflict',target_commit:landed,conflicted_files:['a.txt']});
  // A closed batch carries no check, and is not checked again.
  expect(await check(second.changeSetId)).toBeUndefined();expect(await runCount()).toBe(2);
 });

 it('drops an answer that arrives after a newer save, and learns of an outside target move when a turn starts',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await conversationTurn([['a.txt','mine\n','feat: mine']]);
  hooks.beforeAction=async()=>{hooks.beforeAction=null;await db.pool.query('UPDATE workspace_change_sets SET source_commit=$2 WHERE id=$1',[changeSetId,'f'.repeat(40)]);};
  const source=(await change(changeSetId)).source_commit;
  expect(await runJobs(MERGE_CHECK_JOB)).toMatchObject({result:{superseded:true}});
  expect(await check(changeSetId)).toMatchObject({state:'outdated'});
  await db.pool.query('UPDATE workspace_change_sets SET source_commit=$2 WHERE id=$1',[changeSetId,source]);
  await commit('a.txt','outside\n','pushed outside');
  const turn=await openTurn();expect(turn.changeSetId).toBe(changeSetId);expect(await waiting()).toBe(0);
  const {recordWorkspaceLaunch}=await import('../src/modules/projectFolders/executionWorkspaces.js');
  await recordWorkspaceLaunch(db.pool,(await new PgRunRepository(db.pool).getRun(SPACE,turn.runId))!,{id:turn.workspaceId,generation:1,start_commit:source,target_ref:'refs/heads/dev',launch_sequence:2});
  expect(await waiting()).toBe(1);await runJobs(MERGE_CHECK_JOB);
  expect(await check(changeSetId)).toMatchObject({state:'conflict',conflicted_files:['a.txt']});turn.release();
 });

 it('answers unavailable, never clean, when the Host is too old, unreachable or no longer permitted',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await conversationTurn([['a.txt','mine\n','feat: mine']]);
  const real=vi.mocked(hosts.requestTaskBranch).getMockImplementation()!;
  vi.mocked(hosts.requestTaskBranch).mockImplementation((async()=>({ok:false,outcome:null,main_branch:null,onto_commit:null,candidate_commit:null,conflicted_files:[],error:'host_offline'})) as never);
  expect(await runJobs(MERGE_CHECK_JOB,1)).toMatchObject({status:'pending',attempts:1});expect(await check(changeSetId)).toMatchObject({state:'checking'});
  await db.pool.query("UPDATE jobs SET max_attempts=2,scheduled_at=now()-interval '1 second' WHERE job_type=$1 AND status='pending'",[MERGE_CHECK_JOB]);
  await runJobs(MERGE_CHECK_JOB,1);expect(await check(changeSetId)).toMatchObject({state:'unavailable',reason:'host_unavailable'});
  vi.mocked(hosts.requestTaskBranch).mockImplementation(real);

  actions.length=0;await enqueueAgain(changeSetId);
  const {rows:[host]}=await db.pool.query('SELECT owner_user_id FROM hosts WHERE id=$1',[HOST]);
  const stranger=randomUUID();await db.pool.query("INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES($1::varchar,'Other','active',$1::varchar||'@test.invalid','system',now(),now())",[stranger]);
  await db.pool.query('UPDATE hosts SET owner_user_id=$2 WHERE id=$1',[HOST,stranger]);
  await runJobs(MERGE_CHECK_JOB);expect(await check(changeSetId)).toMatchObject({state:'unavailable',reason:'access_changed'});expect(actions).toEqual([]);
  await db.pool.query('UPDATE hosts SET owner_user_id=$2 WHERE id=$1',[HOST,host.owner_user_id]);

  await db.pool.query("UPDATE hosts SET capabilities_json=capabilities_json-'workspace_merge_preview' WHERE id=$1",[HOST]);
  const jobs=await waiting();await enqueueAgain(changeSetId);
  expect(await check(changeSetId)).toMatchObject({state:'unavailable',reason:'host_update_required'});expect(await waiting()).toBe(jobs);expect(actions).toEqual([]);
 });
});
