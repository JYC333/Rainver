import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {describe,expect,it,vi} from 'vitest';
import {JobHandlerRegistry} from '../src/modules/jobs/handlerRegistry.js';
import {PgJobQueueRepository} from '../src/modules/jobs/repository.js';
import {JobWorker} from '../src/modules/jobs/worker.js';
import {registerExecutionWorkspaceJobs} from '../src/modules/hosts/executionWorkspaceJobs.js';
import {sharedHostConnectionRegistry as hosts} from '../src/modules/hosts/connectionRegistry.js';
import {PREVERIFICATION_JOB} from '../src/modules/projectFolders/workspacePreverification.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {workspaceVerificationPlan} from '../src/modules/runs/verification/engine.js';
import {HostCommandVerificationExecutor} from '../src/modules/runs/verification/hostCommandExecutor.js';
import {PgVerificationRepository} from '../src/modules/runs/verification/repository.js';
import {useWorkspaceMergeFixture,HOST,LOCATION,OWNER,PROJECT,SPACE,accepted,actions,advance,commands,commit,config,configure,conversationTurn,journaledHost,declared,git,hooks,log,repo,row,runCount,savedBatch,state} from './support/workspaceMergeFixture.js';

/**
 * Checks between a saved turn and the click, on real PostgreSQL, a real
 * repository and the daemon's own Git, checkpoint and command code.
 */
const db=useWorkspaceMergeFixture(import.meta.filename);

function worker(type:string){
 const registry=new JobHandlerRegistry();registerExecutionWorkspaceJobs(registry,config(),hosts);
 return new JobWorker(new PgJobQueueRepository(db.pool),registry,`test-${randomUUID()}`,[type]);
}
/** Runs the waiting check Job as the server's worker would; returns its durable row. */
async function runChecks(){
 await db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE job_type=$1 AND status='pending'",[PREVERIFICATION_JOB]);
 await worker(PREVERIFICATION_JOB).processOne();
 return (await db.pool.query('SELECT status,error,result_json AS result,attempts FROM jobs WHERE job_type=$1 ORDER BY updated_at DESC LIMIT 1',[PREVERIFICATION_JOB])).rows[0];
}
const waiting=async()=>Number((await db.pool.query("SELECT count(*) FROM jobs WHERE job_type=$1 AND status='pending'",[PREVERIFICATION_JOB])).rows[0].count);
const record=async(id:string)=>(await db.pool.query("SELECT verification_json->'preverification' AS r FROM workspace_change_sets WHERE id=$1",[id])).rows[0].r;
const change=async(id:string)=>(await db.pool.query('SELECT state,revision,source_commit,updated_at FROM workspace_change_sets WHERE id=$1',[id])).rows[0];
const cleanup=async(id:string,attempt:string)=>(await db.pool.query('SELECT w.cleanup_json->$2 AS r FROM execution_workspaces w JOIN workspace_change_sets c ON c.workspace_id=w.id WHERE c.id=$1',[id,attempt])).rows[0].r;
/** Merges until it settles, as its Job is redelivered; returns why it waited. */
async function merge(id:string){
 const waits:string[]=[];
 for(let i=0;i<20;i++)try{return {result:await advance(id),waits};}catch(error){
  waits.push((error as Error).message);
  if(waits.at(-1)==='integration_background_agent_running')return {result:null,waits};
  if(waits.at(-1)==='integration_preverification_finishing')await new Promise(r=>setTimeout(r,20));
 }
 throw new Error(waits.join());
}
/** The first merge with these checks: nothing ran before its click. */
async function firstMerge(test:unknown[],build:unknown[]){
 await configure(test,build);
 const {changeSetId}=await conversationTurn([['first.txt','1\n','feat: first']]);
 expect(await runChecks()).toMatchObject({result:{skipped:true}});expect(commands()).toEqual([]);
 const started=performance.now(),m=await accepted(changeSetId);
 expect((await merge(m.id)).result).toMatchObject({status:'integrated'});
 const elapsed=performance.now()-started,ran=commands().length;
 await writeFile(log,'');actions.length=0;
 return {elapsed,ran};
}
/** As `firstMerge` leaves it, recorded instead of performed: this person merged with exactly these checks on this Host. */
async function acceptedBefore(test:unknown[]=[declared('unit')],build:unknown[]=[declared('build')]){
 await configure(test,build);
 const {changeSetId,runId}=await savedBatch([]);
 const plan=await workspaceVerificationPlan(new PgVerificationRepository(db.pool),(await new PgRunRepository(db.pool).getRun(SPACE,runId))!);
 await db.pool.query(`INSERT INTO task_merges(id,space_id,workspace_id,change_set_id,workspace_location_id,basis,generation,attempt_id,source_commit,base_commit,target_ref,status,requested_by_user_id,detail_json,completed_at,created_at,updated_at)
  SELECT $2,c.space_id,c.workspace_id,c.id,w.workspace_location_id,c.id,c.generation,$3,c.source_commit,c.base_commit,'refs/heads/dev','merged',$4,$5::jsonb,now(),now(),now() FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id WHERE c.id=$1`,
  [changeSetId,randomUUID(),randomUUID(),OWNER,JSON.stringify({background_merge_auto:true,verification:{status:'passed',plan}})]);
 await db.pool.query("UPDATE workspace_change_sets SET state='integrated' WHERE id=$1",[changeSetId]);
}
/** One leaves a file no seal can see; the other passes only where it was left. */
const leaves=['node','-e',"require('node:fs').writeFileSync('ignored.stamp','x')"],needs=['node','-e',"if(!require('node:fs').existsSync('ignored.stamp'))process.exit(1)"];
const failsOnce=['node','-e',"const fs=require('node:fs');if(!fs.existsSync('ignored.stamp')){fs.writeFileSync('ignored.stamp','x');process.exit(1)}"];
const ignoringTurn=()=>conversationTurn([['.gitignore','ignored.stamp\n','chore: ignore the stamp']]);
/** The replaced candidate is removed like any other. */
async function expectRemoved(turn:{changeSetId:string;workspaceId:string},attempt:string){
 const {advanceWorkspaceCleanup}=await import('../src/modules/hosts/workspaceCleanup.js');
 const done=await advanceWorkspaceCleanup(db.pool,turn.workspaceId,attempt,(await cleanup(turn.changeSetId,attempt)).operation_id,OWNER,hosts);
 expect(done,JSON.stringify(await cleanup(turn.changeSetId,attempt))).toMatchObject({cleanup_state:'cleaned'});
}
async function anotherUser(){
 const other=randomUUID();
 await db.pool.query(`INSERT INTO users SELECT (jsonb_populate_record(u,jsonb_build_object('id',$2::text,'email','other@example.test'))).* FROM users u WHERE id=$1`,[OWNER,other]);
 return other;
}

describe('checks between a saved conversation turn and the click on Merge',()=>{
 it('checks the real candidate once saved, publishes nothing, and the click repeats no command',async ctx=>{
  if(!db.available)return ctx.skip();
  const slow=400,first=await firstMerge([declared('t1',slow),declared('t2',slow),declared('t3',slow)],[declared('b1',slow),declared('b2',slow)]);
  // Nobody had accepted these commands yet, so the first merge ran them after its click.
  expect(first.ran).toBe(5);
  const dev=git('rev-parse','dev'),turn=await conversationTurn([['next.txt','1\n','feat: next']]),saved=await change(turn.changeSetId),runs=await runCount();
  const messages=async()=>Number((await db.pool.query('SELECT count(*) FROM messages')).rows[0].count),before=await messages();
  expect(await waiting()).toBe(1);
  expect(await runChecks()).toMatchObject({status:'completed',result:{verified:true}});
  expect(commands()).toEqual(['t1','t2','t3','b1','b2']);expect(actions).toEqual(['prepare','seal']);
  // Unclicked: target, batch, revision, conversation and Runs are exactly as they were saved.
  expect(git('rev-parse','dev')).toBe(dev);expect(await row(turn.changeSetId)).toBeUndefined();
  expect(await change(turn.changeSetId)).toEqual(saved);expect(await runCount()).toBe(runs);expect(await messages()).toBe(before);
  const {readVisibleWorkspaceChanges}=await import('../src/modules/projectFolders/workspaceReadModel.js');
  const view=(await readVisibleWorkspaceChanges(db.pool,SPACE,OWNER,{where:'c.id=$2',params:[turn.changeSetId]} as never)).entries[0]!.change;
  expect(JSON.stringify(view.integration_detail)).not.toContain('preverif');

  const {attempt_id}=await record(turn.changeSetId),started=performance.now(),m=await accepted(turn.changeSetId);
  expect(m.attempt_id).toBe(attempt_id);
  expect(await merge(m.id)).toMatchObject({result:{status:'integrated'},waits:[]});
  const warm=performance.now()-started;
  console.info(`click to published with 5 commands of ${slow} ms: ${Math.round(first.elapsed)} ms and 5 commands without earlier checks, ${Math.round(warm)} ms and ${commands().length-5} commands with them`);
  expect(commands()).toHaveLength(5);expect(warm).toBeLessThan(first.elapsed-3*slow);
  expect(git('rev-parse','dev^')).toBe(dev);expect(git('show','dev:next.txt')).toBe('1');expect(await state(turn.changeSetId)).toBe('integrated');
  expect((await row(turn.changeSetId)).detail_json.verification).toMatchObject({status:'passed',coverage:{commands:5,reused:5,reason:'earlier_results_apply'}});
  expect(actions).toEqual(['prepare','seal','prepare','seal','finish']);
 });

 it('does not run commands the person has not merged with yet, or after someone changed them',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();await configure([declared('unit')],[declared('planted')]);
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);
  expect(await runChecks()).toMatchObject({status:'completed',result:{skipped:true}});
  expect(commands()).toEqual([]);expect(actions).toEqual([]);expect(await record(turn.changeSetId)).toBeNull();
 });

 it.each(['did not publish','checked something else on this Host','was another person\'s','was on another Location','was an Agent\'s'] as const)('runs nothing when the only earlier merge %s',async mode=>{
  if(!db.available)return;
  await acceptedBefore();
  if(mode==='did not publish')await db.pool.query("UPDATE task_merges SET status='failed'");
  if(mode==='checked something else on this Host')await db.pool.query(`UPDATE task_merges SET detail_json=jsonb_set(detail_json,'{verification,plan}','"other"')`);
  if(mode==='was another person\'s')await db.pool.query('UPDATE task_merges SET requested_by_user_id=$1',[await anotherUser()]);
  if(mode==='was an Agent\'s')await db.pool.query("UPDATE task_merges SET detail_json=detail_json-'background_merge_auto'");
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);
  if(mode==='was on another Location'){
   const other=randomUUID();
   await db.pool.query(`INSERT INTO workspace_locations SELECT (jsonb_populate_record(l,jsonb_build_object('id',$2::text,'display_path','/workspace/other','status','archived'))).* FROM workspace_locations l WHERE id=$1`,[LOCATION,other]);
   const elsewhere=randomUUID();
   await db.pool.query(`INSERT INTO execution_workspaces SELECT (jsonb_populate_record(w,jsonb_build_object('id',$2::text,'workspace_location_id',$3::text,'state','retired'))).* FROM execution_workspaces w WHERE id=$1`,[turn.workspaceId,elsewhere,other]);
   await db.pool.query('UPDATE task_merges SET workspace_id=$1',[elsewhere]);
  }
  expect(await runChecks()).toMatchObject({status:'completed',result:{skipped:true}});
  expect(commands()).toEqual([]);expect(actions).toEqual([]);
 });

 it('runs nothing when the engine reads checks other than those admitted, even if they are changed back at once',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();const turn=await conversationTurn([['n.txt','1\n','feat: n']]),real=PgVerificationRepository.prototype.getPlan;let armed=false;
  hooks.beforeAction=async action=>{if(action==='prepare'){await configure([declared('unapproved')]);armed=true;}};
  const spy=vi.spyOn(PgVerificationRepository.prototype,'getPlan').mockImplementation(async function(this:PgVerificationRepository,...args){
   const plan=await real.apply(this,args);
   if(armed&&JSON.stringify(plan).includes('unapproved')){armed=false;await configure([declared('unit')],[declared('build')]);}
   return plan;
  });
  expect(await runChecks()).toMatchObject({status:'completed',result:{verified:false,stopped:true,commands:0}});
  spy.mockRestore();expect(armed).toBe(false);expect(commands()).toEqual([]);expect((await record(turn.changeSetId)).receipt).toBeUndefined();
 });

 it.each(['a command fails','a command changes tracked files'] as const)('checks a clean candidate when the click comes while %s',async mode=>{
  if(!db.available)return;
  // The second one runs last, passes and is only refused by the seal.
  const taints=['node','-e',"const fs=require('node:fs');if(!fs.existsSync('ignored.stamp')){fs.writeFileSync('ignored.stamp','x');fs.writeFileSync('a.txt','changed')}"];
  await acceptedBefore([declared('unit')],[mode==='a command fails'?failsOnce:taints]);
  const dev=git('rev-parse','dev'),turn=await ignoringTurn();let m:Awaited<ReturnType<typeof accepted>>|undefined;
  hooks.beforeCommand=async argv=>{if(argv[1]==='-e'&&!m)m=await accepted(turn.changeSetId);};
  expect(await runChecks()).toMatchObject({result:{verified:false}});
  const {attempt_id,state:ended}=await record(turn.changeSetId);expect(m!.attempt_id).toBe(attempt_id);expect(ended).toBe('failed');
  expect(await merge(m!.id)).toMatchObject({result:null,waits:['integration_candidate_replaced','integration_background_agent_running']});
  expect(git('rev-parse','dev')).toBe(dev);expect(commands()).toEqual(['unit','unit']);
  await expectRemoved(turn,attempt_id);
 });

 it.each(['shorter','replaced in the middle'] as const)('checks a clean candidate when the list became %s after the checks passed',async mode=>{
  if(!db.available)return;
  const middle=mode==='replaced in the middle';
  await acceptedBefore(middle?[declared('unit'),leaves,needs]:[leaves,needs],[]);
  const dev=git('rev-parse','dev'),turn=await ignoringTurn();expect(await runChecks()).toMatchObject({result:{verified:true}});
  const {attempt_id}=await record(turn.changeSetId);
  // Without the command that left the file, a clean tree fails.
  await configure(middle?[declared('unit'),needs]:[needs]);
  expect(await merge((await accepted(turn.changeSetId)).id)).toMatchObject({result:null,waits:['integration_candidate_replaced','integration_background_agent_running']});
  expect(git('rev-parse','dev')).toBe(dev);expect(commands()).toEqual(middle?['unit','unit']:[]);
  await expectRemoved(turn,attempt_id);
 });

 it('does not count a removed last command as harmless',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore([declared('unit'),declared('build')],[]);
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);expect(await runChecks()).toMatchObject({result:{verified:true}});
  await configure([declared('unit')]);const done=await merge((await accepted(turn.changeSetId)).id);
  expect(done).toMatchObject({result:{status:'integrated'},waits:['integration_candidate_replaced']});expect(commands()).toEqual(['unit','build','unit']);
 });

 it('continues in the checked candidate when commands were only appended',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore([declared('unit'),leaves],[]);
  const turn=await ignoringTurn();expect(await runChecks()).toMatchObject({result:{verified:true}});
  await configure([declared('unit'),leaves,needs,declared('extra')]);
  expect(await merge((await accepted(turn.changeSetId)).id)).toMatchObject({result:{status:'integrated'},waits:[]});
  expect(commands()).toEqual(['unit','extra']);
  expect((await row(turn.changeSetId)).detail_json.verification.coverage).toEqual({commands:4,reused:2,reason:'remaining_commands_run'});
 });

 it('does nothing for a turn that saved no change, and one Job serves repeated saves',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();
  await conversationTurn([]);expect(await waiting()).toBe(0);
  await conversationTurn([['n.txt','1\n','feat: n']]);
  await conversationTurn([]);expect(await waiting()).toBe(1);
  const last=await conversationTurn([['n.txt','2\n','feat: n again']]);expect(await waiting()).toBe(1);
  expect(await runChecks()).toMatchObject({result:{verified:true}});expect(commands()).toEqual(['unit','build']);
  expect((await record(last.changeSetId)).source_commit).toBe((await change(last.changeSetId)).source_commit);
 });

 it('waits while the conversation continues and skips content another person contributed',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);
  await db.pool.query("UPDATE runs SET status='running' WHERE id=$1",[turn.runId]);
  expect(await runChecks()).toMatchObject({status:'pending',error:'workspace_preverification_run_active'});
  await db.pool.query("UPDATE runs SET status='succeeded',instructed_by_user_id=$2 WHERE id=$1",[turn.runId,await anotherUser()]);
  expect(await runChecks()).toMatchObject({status:'completed',result:{skipped:true}});expect(commands()).toEqual([]);
 });

 it.each(['target','host','age','newer commands','another worktree epoch'] as const)('runs everything again when the earlier result was for another %s',async mode=>{
  if(!db.available)return;
  await acceptedBefore();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);expect(await runChecks()).toMatchObject({result:{verified:true}});
  const {attempt_id}=await record(turn.changeSetId);
  if(mode==='target')await commit('m.txt','m\n','target moved');
  if(mode==='host')await db.pool.query("UPDATE hosts SET daemon_version='1.0.1' WHERE id=$1",[HOST]);
  if(mode==='age')await db.pool.query(`UPDATE workspace_change_sets SET verification_json=jsonb_set(verification_json,'{preverification,receipt,at}',to_jsonb((now()-interval '31 minutes')::text)) WHERE id=$1`,[turn.changeSetId]);
  if(mode==='newer commands')await configure([declared('unit2')],[declared('build2')]);
  if(mode==='another worktree epoch')await db.pool.query('UPDATE execution_workspaces SET materialization_epoch=materialization_epoch+1 WHERE id=$1',[turn.workspaceId]);
  const m=await accepted(turn.changeSetId),done=await merge(m.id);
  expect(done.result).toMatchObject({status:'integrated'});
  expect(commands()).toEqual(['unit','build',...(mode==='newer commands'?['unit2','build2']:['unit','build'])]);
  // Nothing an unusable run left behind can influence the new one: another worktree, or one the Host reset for the new target.
  const final=await row(turn.changeSetId);
  if(mode==='host'||mode==='age'||mode==='newer commands'){expect(done.waits).toEqual(['integration_candidate_replaced']);expect(final.attempt_id).not.toBe(attempt_id);expect(await cleanup(turn.changeSetId,attempt_id)).toMatchObject({state:'pending'});}
  if(mode==='another worktree epoch')expect(final.attempt_id).not.toBe(attempt_id);
  else expect(final.detail_json.verification.coverage).toMatchObject({commands:2,reused:0,reason:'earlier_results_do_not_apply'});
 });

 it('a click while a command runs waits for its answer and runs only what is left',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore([declared('unit',300)],[declared('build')]);
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);let clicked:Promise<string[]>|undefined;
  hooks.beforeCommand=async argv=>{
   if(argv[2]!=='unit'||clicked)return;
   const m=await accepted(turn.changeSetId);clicked=merge(m.id).then(done=>{expect(done.result).toMatchObject({status:'integrated'});return done.waits;});
   await expect(advance(m.id)).rejects.toThrow(/integration_(preverification_finishing|already_advancing)/);
  };
  expect(await runChecks()).toMatchObject({status:'completed',result:{verified:false,stopped:true}});
  expect(await clicked).toContain('integration_preverification_finishing');
  expect(commands()).toEqual(['unit','build']);expect(await state(turn.changeSetId)).toBe('integrated');
  expect((await row(turn.changeSetId)).detail_json.verification.coverage).toEqual({commands:2,reused:1,reason:'remaining_commands_run'});
 });

 it('keeps a failed check to itself; the click finds it and hands over as before',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();const runs=await runCount(),dev=git('rev-parse','dev');
  const turn=await conversationTurn([['fail-build','x\n','feat: breaks the build']]);
  expect(await runChecks()).toMatchObject({status:'completed',result:{verified:false,reason:'checks_not_passed'}});
  const {attempt_id,state:result}=await record(turn.changeSetId);expect(result).toBe('failed');
  expect(await state(turn.changeSetId)).toBe('open');expect(await runCount()).toBe(runs+1);expect(git('rev-parse','dev')).toBe(dev);
  // Its candidate goes at once.
  await worker('execution_workspace_cleanup').processOne();
  await vi.waitFor(async()=>{await worker('execution_workspace_cleanup').processOne();expect(await cleanup(turn.changeSetId,attempt_id)).toMatchObject({state:'cleaned'});},{timeout:5000,interval:50});
  const m=await accepted(turn.changeSetId);expect(m.attempt_id).not.toBe(attempt_id);
  expect((await merge(m.id)).result).toBeNull();
  expect(git('rev-parse','dev')).toBe(dev);expect(await runCount()).toBe(runs+2);expect((await row(turn.changeSetId)).detail_json.background_merge_run_id).toBeTruthy();
 });

 it.each(['server died','host dropped'] as const)('never continues in a candidate whose command may still run: %s',async mode=>{
  if(!db.available)return;
  await acceptedBefore();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);
  if(mode==='server died'){
   await runChecks();
   await db.pool.query(`UPDATE workspace_change_sets SET verification_json=jsonb_set(verification_json,'{preverification,state}','"running"') WHERE id=$1`,[turn.changeSetId]);
  }else{
   hooks.beforeCommand=argv=>{if(argv[2]==='build')throw new Error('host_offline');};
   expect(await runChecks()).toMatchObject({status:'pending',error:expect.stringContaining('host')});
   hooks.beforeCommand=null;
   expect((await record(turn.changeSetId)).state).toBe('unclear');
  }
  const first=(await record(turn.changeSetId)).attempt_id,m=await accepted(turn.changeSetId),done=await merge(m.id);
  expect(done.result).toMatchObject({status:'integrated'});expect((await row(turn.changeSetId)).attempt_id).not.toBe(first);
  expect(commands().slice(-2)).toEqual(['unit','build']);
 });

 it('a click after the server stopped during a check asks the Host for that check\'s result and runs only what is left',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();await journaledHost();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]),real=vi.mocked(hosts.requestHostCommand).getMockImplementation()!;
  // The command ends on the Host after the process that asked for it is gone.
  let release!:()=>void;const stopped=new Promise<void>(done=>{release=done;});
  vi.mocked(hosts.requestHostCommand).mockImplementation((async(...args:Parameters<typeof real>)=>{const reply=await real(...args);if((args[1] as unknown as {command:{command:string[]}}).command.command[2]==='unit')await stopped;return reply;}) as never);
  const checks=runChecks();await vi.waitFor(async()=>{expect(commands().at(-1)).toBe('unit');expect((await record(turn.changeSetId)).receipt).toMatchObject({answerable:true});},{timeout:10_000});
  const interrupted=await record(turn.changeSetId);
  // Its Job ends without another word; the record stays as it was at that moment.
  vi.spyOn(HostCommandVerificationExecutor.prototype,'run').mockRejectedValue(new Error('server stopping'));release();await checks;vi.mocked(HostCommandVerificationExecutor.prototype.run).mockRestore();
  vi.mocked(hosts.requestHostCommand).mockImplementation(real);
  await db.pool.query(`UPDATE workspace_change_sets SET verification_json=jsonb_set(verification_json,'{preverification}',$2::jsonb) WHERE id=$1`,[turn.changeSetId,JSON.stringify(interrupted)]);
  await db.pool.query(`UPDATE execution_workspaces SET cleanup_json=jsonb_set(cleanup_json,ARRAY[$2,'state'],'"pending"')`+` WHERE id=$1 AND cleanup_json ? $2`,[turn.workspaceId,interrupted.attempt_id]);
  const before=commands().length,m=await accepted(turn.changeSetId);
  expect((await merge(m.id)).result).toMatchObject({status:'integrated'});
  expect((await row(turn.changeSetId)).attempt_id).toBe(interrupted.attempt_id);expect(commands().slice(before)).toEqual(['build']);
 });

 it('a redelivered or duplicate Job checks once, and after a Host failure starts over in a new candidate',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);let failed=false;
  hooks.beforeCommand=argv=>{if(argv[2]==='build'&&!failed){failed=true;throw new Error('host_offline');}};
  await runChecks();const first=await record(turn.changeSetId);
  expect(await runChecks()).toMatchObject({status:'completed',result:{verified:true}});
  const second=await record(turn.changeSetId);expect(second.attempt_id).not.toBe(first.attempt_id);expect(commands()).toEqual(['unit','unit','build']);
  const queue=new PgJobQueueRepository(db.pool),again=()=>queue.enqueue({job_type:PREVERIFICATION_JOB,space_id:SPACE,user_id:OWNER,payload:{change_set_id:turn.changeSetId}});
  await again();await again();
  await Promise.all([worker(PREVERIFICATION_JOB).processOne(),worker(PREVERIFICATION_JOB).processOne()]);
  expect(commands()).toHaveLength(3);expect(await record(turn.changeSetId)).toEqual(second);
 });

 it.each(['the Host changed owner','the person lost Project access','the content needs a review'] as const)('stops before the next command once %s',async mode=>{
  if(!db.available)return;
  await acceptedBefore();const dev=git('rev-parse','dev'),other=await anotherUser();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);
  hooks.beforeCommand=async argv=>{
   if(argv[2]!=='unit')return;
   if(mode==='the Host changed owner')await db.pool.query('UPDATE hosts SET owner_user_id=$2 WHERE id=$1',[HOST,other]);
   if(mode==='the person lost Project access'){
    await db.pool.query('UPDATE projects SET owner_user_id=$2 WHERE id=$1',[PROJECT,other]);
    await db.pool.query("UPDATE space_memberships SET role='guest' WHERE user_id=$1",[OWNER]);
   }
   if(mode==='the content needs a review')await db.pool.query(`UPDATE runs SET has_context_taint=true,context_taint_json='{"legacy":true}'::jsonb WHERE id=$1`,[turn.runId]);
  };
  expect(await runChecks()).toMatchObject({status:'completed',result:{verified:false,stopped:true}});
  expect(commands()).toEqual(['unit']);expect((await record(turn.changeSetId)).state).toBe('failed');expect(git('rev-parse','dev')).toBe(dev);
 });

 it('still refuses to publish verified content that needs a review at the click',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();const dev=git('rev-parse','dev'),turn=await conversationTurn([['n.txt','1\n','feat: n']]);
  expect(await runChecks()).toMatchObject({result:{verified:true}});
  const m=await accepted(turn.changeSetId);
  await db.pool.query(`UPDATE runs SET has_context_taint=true,context_taint_json='{"legacy":true}'::jsonb WHERE id=$1`,[turn.runId]);
  expect((await merge(m.id)).result).toMatchObject({status:'failed'});
  expect(await row(turn.changeSetId)).toMatchObject({detail_json:{error:'workspace_egress_review_required'}});expect(git('rev-parse','dev')).toBe(dev);
 });

 it('waits for the person\'s overlapping edit with verified content and keeps it',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();const dev=git('rev-parse','dev'),turn=await conversationTurn([['a.txt','agent\n','feat: edit a']]);
  expect(await runChecks()).toMatchObject({result:{verified:true}});await writeFile(join(repo,'a.txt'),'the person is editing\n');
  const m=await accepted(turn.changeSetId);expect((await merge(m.id)).result).toMatchObject({status:'failed'});
  expect(await row(turn.changeSetId)).toMatchObject({detail_json:{error:'integration_waiting_local_changes'}});expect(git('rev-parse','dev')).toBe(dev);
  git('checkout','--','a.txt');expect((await merge((await accepted(turn.changeSetId)).id)).result).toMatchObject({status:'integrated'});expect(commands()).toEqual(['unit','build']);
 });

 it('removes a candidate a newer save replaced or nobody clicked, leaving no branch or recovery ref',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);await runChecks();const first=await record(turn.changeSetId);
  const due=async(attempt:string)=>(await db.pool.query("SELECT scheduled_at>now()+interval '40 minutes' AS later FROM jobs WHERE job_type='execution_workspace_cleanup' AND status='pending' AND payload_json->>'operation_id'=$1",[(await cleanup(turn.changeSetId,attempt)).operation_id])).rows[0].later;
  expect(await due(first.attempt_id)).toBe(true);
  await conversationTurn([['n.txt','2\n','feat: n again']]);await runChecks();const second=await record(turn.changeSetId);
  expect(second.attempt_id).not.toBe(first.attempt_id);expect(await due(first.attempt_id)).toBe(false);
  const {advanceWorkspaceCleanup}=await import('../src/modules/hosts/workspaceCleanup.js');
  for(const {attempt_id} of [first,second])
   expect(await advanceWorkspaceCleanup(db.pool,turn.workspaceId,attempt_id,(await cleanup(turn.changeSetId,attempt_id)).operation_id,OWNER,hosts)).toMatchObject({cleanup_state:'cleaned'});
  const refs=git('for-each-ref','--format=%(refname)');for(const {attempt_id} of [first,second])expect(refs).not.toContain(attempt_id);
  // Expired: a click then builds its own.
  const m=await accepted(turn.changeSetId);expect(m.attempt_id).not.toBe(second.attempt_id);expect((await merge(m.id)).result).toMatchObject({status:'integrated'});
 });

 it.each(['after the checks','while a command runs'] as const)('removes the candidate promptly when the person discards the change %s',async mode=>{
  if(!db.available)return;
  await acceptedBefore();const turn=await conversationTurn([['n.txt','1\n','feat: n']]);
  const {operationRuntime}=await import('../src/modules/systemActions/operations/runtime.js'),{sessionActor}=await import('../src/modules/systemActions/operations/actor.js');
  const discard=async()=>{
   const reply=await (await operationRuntime(config())).execute('workspace.change.abandon',{change_set_id:turn.changeSetId,expected_revision:(await change(turn.changeSetId)).revision,reason:'not needed'},sessionActor({spaceId:SPACE,userId:OWNER}),randomUUID(),randomUUID());
   expect(reply.http_status,JSON.stringify(reply.body)).toBe(200);
  };
  let before:{operation_id:string}|undefined;
  const planned=async()=>cleanup(turn.changeSetId,(await record(turn.changeSetId)).attempt_id);
  if(mode==='while a command runs')hooks.beforeCommand=async argv=>{
   if(argv[2]!=='unit')return;
   before=await planned();await discard();
   // The running command keeps its worktree until it has answered.
   expect(await planned()).toEqual(before);
  };
  expect(await runChecks()).toMatchObject({status:'completed',result:mode==='after the checks'?{verified:true}:{verified:false,stopped:true}});
  if(mode==='after the checks'){before=await planned();await discard();}
  else expect(commands()).toEqual(['unit']);
  const after=await planned();expect(after.operation_id).not.toBe(before!.operation_id);
  expect((await db.pool.query("SELECT scheduled_at<=now() AS due FROM jobs WHERE payload_json->>'operation_id'=$1",[after.operation_id])).rows).toEqual([{due:true}]);
 });

 it('a cleanup that lost its candidate to the click leaves it alone',async ctx=>{
  if(!db.available)return ctx.skip();
  await acceptedBefore();
  const turn=await conversationTurn([['n.txt','1\n','feat: n']]);await runChecks();
  const {attempt_id}=await record(turn.changeSetId),{operation_id}=await cleanup(turn.changeSetId,attempt_id),m=await accepted(turn.changeSetId);
  const {advanceWorkspaceCleanup}=await import('../src/modules/hosts/workspaceCleanup.js');
  expect(await advanceWorkspaceCleanup(db.pool,turn.workspaceId,attempt_id,operation_id,OWNER,hosts)).toEqual({skipped:true});
  expect((await merge(m.id)).result).toMatchObject({status:'integrated'});expect(commands()).toEqual(['unit','build']);
 });
});
