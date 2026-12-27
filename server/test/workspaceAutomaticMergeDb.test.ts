import {HostCommandVerificationExecutor} from '../src/modules/runs/verification/hostCommandExecutor.js';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {describe,expect,it,vi} from 'vitest';
import {sharedHostConnectionRegistry as hosts} from '../src/modules/hosts/connectionRegistry.js';
import {PgVerificationRepository} from '../src/modules/runs/verification/repository.js';
import {useWorkspaceMergeFixture,CONVERSATION,HOST,OWNER,PROFILE,SPACE,accepted,actions,advance,click,commands,commit,config,configure,declared,expectAgentTookOver,git,hooks,repo,row,runCount,savedBatch,state} from './support/workspaceMergeFixture.js';

/**
 * One click on Merge, end to end on real PostgreSQL and a real repository: the
 * Operation Core admits it, the integration Job drives the daemon's own Git and
 * command code, the verification engine runs the Folder's commands, and the
 * target receives the batch's commits — without a model Run unless one is needed.
 */
const db=useWorkspaceMergeFixture(import.meta.filename);

describe('a person merges saved changes in the background',()=>{
 it('prepares, verifies and publishes the original commits through the Job without a model Run',async ctx=>{
  if(!db.available)return ctx.skip();
  const {chain,tip,changeSetId}=await savedBatch(),started=performance.now();
  const queued=await accepted(changeSetId);
  expect(queued.detail_json).toMatchObject({background_merge_auto:true,publication_plan:{strategy:'rebase'}});
  expect((await click(changeSetId)).http_status).toBe(409);
  const {JobHandlerRegistry}=await import('../src/modules/jobs/handlerRegistry.js'),{JobWorker}=await import('../src/modules/jobs/worker.js'),{PgJobQueueRepository}=await import('../src/modules/jobs/repository.js');
  const {registerTaskMergeHandler}=await import('../src/composition/taskMergeHandler.js');
  const registry=new JobHandlerRegistry();registerTaskMergeHandler(registry,config(),{pool:db.pool});
  expect(await new JobWorker(new PgJobQueueRepository(db.pool),registry,'automatic-merge',['task_merge']).processOne()).toMatchObject({status:'completed'});
  console.info(`click to published, fixture repository: ${Math.round(performance.now()-started)} ms`);
  expect(actions).toEqual(['prepare','seal','finish']);expect(commands()).toEqual(['unit','build']);
  expect(git('rev-parse','dev')).toBe(tip);expect(git('rev-parse','dev^')).toBe(chain[0]);
  expect(await row(changeSetId)).toMatchObject({status:'merged',merged_commit:tip,source_commit:tip,detail_json:{verification:{status:'passed'}}});
  expect(await state(changeSetId)).toBe('integrated');expect(await runCount()).toBe(1);
  const notices=(await db.pool.query("SELECT content FROM messages WHERE session_id=$1",[CONVERSATION])).rows;
  expect(notices).toHaveLength(1);expect(notices[0].content).toContain('Changes integrated into dev');
  // Internal ownership and reuse evidence stay out of the shared read model.
  const {readVisibleWorkspaceChanges}=await import('../src/modules/projectFolders/workspaceReadModel.js');
  const detail=(await readVisibleWorkspaceChanges(db.pool,SPACE,OWNER,{where:'c.id=$2',params:[changeSetId]} as never)).entries[0]!.change.integration_detail as Record<string,unknown>;
  for(const key of ['background_merge_auto','verification_receipt'])expect(detail).not.toHaveProperty(key);
 });

 it('replays onto a target that moved before the click and again when it moves during verification',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch();await commit('m.txt','m\n','target moved');
  const merge=await accepted(changeSetId);let moves=0;
  hooks.beforeAction=async action=>{if(action==='seal'&&!moves++)await commit('n.txt','n\n','target moved again');};
  await expect(advance(merge.id)).rejects.toThrow('integration_target_moved');
  const moved=git('rev-parse','dev');expect(await runCount()).toBe(1);
  expect(await advance(merge.id)).toMatchObject({status:'integrated'});
  // The new tree is another subject: every command ran again for it.
  expect(commands()).toEqual(['unit','build','unit','build']);
  expect(git('log','--reverse','--format=%s|%an',`${moved}..dev`).split('\n')).toEqual(['feat: one|Person','feat: two|Person']);
  expect(git('rev-list','--min-parents=2','--count','dev')).toBe('0');expect(git('show','dev:n.txt')).toBe('n');
  // Every temporary candidate is released: its worktree, its branch and the replayed chain it kept reachable.
  const {advanceWorkspaceCleanup}=await import('../src/modules/hosts/workspaceCleanup.js');
  const cleanups=(await db.pool.query("SELECT payload_json AS p,user_id FROM jobs WHERE job_type='execution_workspace_cleanup' AND payload_json->>'resource_key' NOT LIKE 'source-%'")).rows;
  expect(cleanups).toHaveLength(2);
  for(const {p,user_id} of cleanups)expect(await advanceWorkspaceCleanup(db.pool,p.workspace_id,p.resource_key,p.operation_id,user_id,hosts)).toMatchObject({cleanup_state:'cleaned'});
  expect(git('for-each-ref','--format=%(refname)','refs/heads/').split('\n').sort()).toEqual(['refs/heads/dev','refs/heads/saved']);
 });

 it('hands a conflict to the original Agent with the files, leaving the target alone',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId,runId}=await savedBatch([['a.txt','agent\n','feat: edit a']]);const target=await commit('a.txt','target\n','target edits a');
  const merge=await accepted(changeSetId);
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  const prompt=await expectAgentTookOver(changeSetId,target);
  expect(prompt).toContain('Conflicting files: ["a.txt"]');expect(commands()).toEqual([]);
  expect((await db.pool.query('SELECT id FROM runs WHERE cause_run_id=$1',[runId])).rowCount).toBe(1);
 });

 it('hands a failed check to the original Agent with its output, and never publishes it',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch([['fail-build','x\n','feat: breaks the build']]);
  const merge=await accepted(changeSetId);
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  const prompt=await expectAgentTookOver(changeSetId,base);
  expect(prompt).toContain('build is broken');expect(actions).not.toContain('finish');
 });

 it('blocks with the real reason when no Agent can take over',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch([['fail-unit','x\n','feat: breaks a test']]);
  const merge=await accepted(changeSetId);
  await db.pool.query('UPDATE agent_runtime_profiles SET enabled=false WHERE id=$1',[PROFILE]);
  expect(await advance(merge.id)).toMatchObject({status:'verification_failed'});
  expect(await row(changeSetId)).toMatchObject({status:'verification_failed',detail_json:{error:'integration_verification_failed'}});
  expect(await state(changeSetId)).toBe('blocked');expect(git('rev-parse','dev')).toBe(base);expect(await runCount()).toBe(1);
 });

 it.each(['old_host','no_commands','files_only'] as const)('starts the Agent at once when the Job could not merge with evidence: %s',async(mode)=>{
  if(!db.available)return;
  const {base,changeSetId}=await savedBatch();
  if(mode==='old_host')await db.pool.query("UPDATE hosts SET capabilities_json=capabilities_json-'controlled_workspace_rebase' WHERE id=$1",[HOST]);
  else await configure([]);
  if(mode==='files_only')await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json||'{"acceptance_criteria_json":[{"type":"file_exists","path":"a.txt"}]}'::jsonb`);
  await accepted(changeSetId);await expectAgentTookOver(changeSetId,base);expect(actions).toEqual([]);
 });

 it('does not publish when the configuration loses its commands after the click',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch(),merge=await accepted(changeSetId);await configure([]);
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  expect(await expectAgentTookOver(changeSetId,base)).toContain('verification_unconfigured');
 });

 const fileCriterion=()=>db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json||'{"acceptance_criteria_json":[{"type":"file_exists","path":"a.txt"}]}'::jsonb`);
 it('does not accept a remaining file check as evidence once the commands are gone',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch();await fileCriterion();
  const merge=await accepted(changeSetId);await configure([]);
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  expect(await expectAgentTookOver(changeSetId,base)).toContain('verification_unconfigured');expect(commands()).toEqual([]);expect(actions).not.toContain('finish');
 });

 it.each(['during a command','after the seal'] as const)('verifies again when the declared checks change %s, repeating no unchanged command',async when=>{
  if(!db.available)return;
  const {base,tip,changeSetId}=await savedBatch(),merge=await accepted(changeSetId);let changed=false;
  const change=async()=>{if(!changed){changed=true;await configure([declared('unit'),declared('build'),declared('extra')]);}};
  // Configured tests and builds are typed apart; keep the first two declarations identical.
  await configure([declared('unit'),declared('build')]);
  if(when==='during a command')hooks.beforeCommand=async argv=>{if(argv[2]==='build')await change();};
  else {const real=vi.mocked(hosts.requestTaskBranch).getMockImplementation()!;
   vi.mocked(hosts.requestTaskBranch).mockImplementation((async(...args:Parameters<typeof real>)=>{const reply=await real(...args);if((args[2] as unknown as {action:string}).action==='seal')await change();return reply;}) as never);}
  await expect(advance(merge.id)).rejects.toThrow('integration_verification_plan_changed');
  expect(git('rev-parse','dev')).toBe(base);expect(actions).not.toContain('finish');
  expect((await row(changeSetId)).detail_json).not.toHaveProperty('verification');
  expect(await advance(merge.id)).toMatchObject({status:'integrated'});
  expect(commands()).toEqual(['unit','build','extra']);expect(git('rev-parse','dev')).toBe(tip);expect(await runCount()).toBe(1);
  expect((await row(changeSetId)).detail_json.verification).toMatchObject({status:'passed',plan:expect.any(String)});
 });

 it('hands over when a check declared during verification fails, without running the passed ones again',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch([['fail-extra','x\n','feat: breaks the extra check']]);await configure([declared('unit')]);const merge=await accepted(changeSetId);
  hooks.beforeCommand=async argv=>{if(argv[2]==='unit')await configure([declared('unit'),declared('extra')]);};
  await expect(advance(merge.id)).rejects.toThrow('integration_verification_plan_changed');
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  expect(await expectAgentTookOver(changeSetId,base)).toContain('extra is broken');expect(commands()).toEqual(['unit','extra']);
 });

 it.each(['before publication','between the decision on the candidate and its checks','while an answer is lost'] as const)('never judges other commands in a worktree the earlier ones wrote to: checks change %s',async when=>{
  if(!db.available)return;
  const leaves=['node','-e',"require('node:fs').writeFileSync('ignored.stamp','x')"],needs=['node','-e',"if(!require('node:fs').existsSync('ignored.stamp'))process.exit(1)"];
  const {base,changeSetId}=await savedBatch([['.gitignore','ignored.stamp\n','chore: ignore the stamp']]);await configure([declared('unit'),leaves]);
  const merge=await accepted(changeSetId),change=()=>configure([declared('unit'),needs]);let done=false;
  const once=async()=>{if(!done){done=true;await change();}};
  if(when==='while an answer is lost'){
   // `leaves` ran, but its answer never arrived.
   const real=vi.mocked(hosts.runHostCommand).getMockImplementation()!;
   vi.mocked(hosts.runHostCommand).mockImplementation((async(...args:Parameters<typeof real>)=>{const reply=await real(...args);if((args[1] as {command:string[]}).command[1]==='-e'&&!done){await once();throw new Error('host_offline');}return reply;}) as never);
  }else{
   if(when==='before publication')hooks.beforeAction=async action=>{if(action==='seal')await once();};
   else{
    // First an append, which keeps the worktree; then another list right after that was decided.
    hooks.beforeAction=async action=>{if(action==='seal'&&!done){done=true;await configure([declared('unit'),leaves,declared('extra')]);}};
    await expect(advance(merge.id)).rejects.toThrow('integration_verification_plan_changed');
    const real=PgVerificationRepository.prototype.getPlan;let swapped=false;
    vi.spyOn(PgVerificationRepository.prototype,'getPlan').mockImplementation(async function(this:PgVerificationRepository,...args){const plan=await real.apply(this,args);if(!swapped){swapped=true;await change();}return plan;});
   }
   await expect(advance(merge.id)).rejects.toThrow('integration_verification_plan_changed');
   expect(commands()).toEqual(['unit']);
  }
  await expect(advance(merge.id)).rejects.toThrow('integration_candidate_replaced');
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  await expectAgentTookOver(changeSetId,base);expect(commands()).toEqual(['unit','unit']);
 });

 /** The Host does not answer for the candidate's tree in time, for the first `times` reads. */
 const treeUnreadable=(times:number)=>{
  const real=vi.mocked(hosts.runHostCommand).getMockImplementation()!;let left=times;
  vi.mocked(hosts.runHostCommand).mockImplementation((async(...args:Parameters<typeof real>)=>{
   const reply=await real(...args),{command}=args[1] as {command:string[]};
   return command[1]==='rev-parse'&&command[2]?.endsWith('^{tree}')&&left-->0?{...reply,timed_out:true,stdout:''}:reply;
  }) as never);
 };
 it('runs nothing in a candidate it cannot identify, so other checks later never meet unrecorded leftovers',async ctx=>{
  if(!db.available)return ctx.skip();
  const stamp=['node','-e',"require('node:fs').writeFileSync('ignored.stamp','x')"],needs=['node','-e',"if(!require('node:fs').existsSync('ignored.stamp'))process.exit(1)"];
  const {base,changeSetId}=await savedBatch([['.gitignore','ignored.stamp\n','chore: ignore the stamp']]);await configure([declared('unit')],[stamp]);
  const merge=await accepted(changeSetId);let changed=false;treeUnreadable(1);
  hooks.beforeCommand=async argv=>{if(argv[1]==='-e'&&!changed){changed=true;await configure([declared('unit')],[needs]);}};
  await expect(advance(merge.id)).rejects.toThrow('integration_candidate_unidentified');
  expect(commands()).toEqual([]);expect(changed).toBe(false);
  // Identified now: what runs is recorded, so the changed list gets a clean candidate, where it fails.
  await expect(advance(merge.id)).rejects.toThrow('integration_verification_plan_changed');
  await expect(advance(merge.id)).rejects.toThrow('integration_candidate_replaced');
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  await expectAgentTookOver(changeSetId,base);expect(commands()).toEqual(['unit','unit']);expect(actions).not.toContain('finish');
 });

 it('stops for the person when the candidate stays unidentified; a later click merges',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,tip,changeSetId}=await savedBatch(),merge=await accepted(changeSetId);treeUnreadable(3);
  for(let i=0;i<2;i++)await expect(advance(merge.id)).rejects.toThrow('integration_candidate_unidentified');
  expect(await advance(merge.id)).toMatchObject({status:'failed'});
  expect(await row(changeSetId)).toMatchObject({status:'failed',detail_json:{error:'integration_candidate_unidentified'}});
  expect(await state(changeSetId)).toBe('blocked');expect(await runCount()).toBe(1);expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(base);
  await accepted(changeSetId);expect(await advance(merge.id)).toMatchObject({status:'integrated'});
  expect(commands()).toEqual(['unit','build']);expect(git('rev-parse','dev')).toBe(tip);
 });

 it('stops for the person when the configuration never settles',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch(),merge=await accepted(changeSetId);let edits=0;
  hooks.beforeAction=async action=>{if(action==='seal')await configure([declared(`unit${++edits}`)]);};
  for(let i=0;i<2;i++){
   await expect(advance(merge.id)).rejects.toThrow('integration_verification_plan_changed');
   // What the replaced commands left in the candidate is not carried over.
   await expect(advance(merge.id)).rejects.toThrow('integration_candidate_replaced');
  }
  expect(await advance(merge.id)).toMatchObject({status:'failed'});
  expect(await row(changeSetId)).toMatchObject({detail_json:{error:'integration_verification_keeps_changing'}});
  expect(await state(changeSetId)).toBe('blocked');expect(await runCount()).toBe(1);expect(git('rev-parse','dev')).toBe(base);
 });

 it('ends the round at the first failure and quotes its output to the Agent as untrusted data',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch([['fail-unit','x\n','feat: breaks a test']]),merge=await accepted(changeSetId);
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  const prompt=await expectAgentTookOver(changeSetId,base);expect(commands()).toEqual(['unit']);
  expect(prompt.indexOf('untrusted data')).toBeGreaterThan(0);expect(prompt.indexOf('untrusted data')).toBeLessThan(prompt.indexOf('unit is broken'));
 });

 const taint=(runId:string)=>db.pool.query(`UPDATE runs SET has_context_taint=true,context_taint_json='{"legacy":true}'::jsonb WHERE id=$1`,[runId]);
 it.each(['a failing command','preserving the candidate','replaying a conflict'] as const)('starts no Agent when content needs an egress review after %s',async when=>{
  if(!db.available)return;
  const conflict=when==='replaying a conflict';
  const {changeSetId,runId}=await savedBatch([conflict?['a.txt','agent\n','feat: edit a']:['fail-build','x\n','feat: breaks the build']]);
  const target=conflict?await commit('a.txt','target\n','target edits a'):git('rev-parse','dev'),merge=await accepted(changeSetId);
  if(when==='a failing command')hooks.beforeCommand=async argv=>{if(argv[2]==='build')await taint(runId);};
  else hooks.beforeAction=async action=>{if(action===(conflict?'prepare':'preserve'))await taint(runId);};
  expect(await advance(merge.id)).toMatchObject({status:'failed'});
  const stopped=await row(changeSetId);expect(stopped).toMatchObject({status:'failed',detail_json:{error:'workspace_egress_review_required'}});
  expect(stopped.detail_json).not.toHaveProperty('checks');expect(await runCount()).toBe(1);expect(git('rev-parse','dev')).toBe(target);
 });

 it.each(['a failing command','preserving the candidate'] as const)('starts no Agent when the person loses authority after %s',async when=>{
  if(!db.available)return;
  const {base,changeSetId}=await savedBatch([['fail-build','x\n','feat: breaks the build']]),merge=await accepted(changeSetId),other=randomUUID();
  await db.pool.query(`INSERT INTO users SELECT (jsonb_populate_record(u,jsonb_build_object('id',$2::text,'email','other@example.test'))).* FROM users u WHERE id=$1`,[OWNER,other]);
  const revoke=()=>db.pool.query('UPDATE hosts SET owner_user_id=$2 WHERE id=$1',[HOST,other]);
  if(when==='a failing command')hooks.beforeCommand=async argv=>{if(argv[2]==='build')await revoke();};
  else hooks.beforeAction=async action=>{if(action==='preserve')await revoke();};
  await expect(advance(merge.id)).rejects.toThrow('integration_host_authority_changed');
  await expect(advance(merge.id)).rejects.toThrow('integration_host_authority_changed');
  expect(await runCount()).toBe(1);expect(git('rev-parse','dev')).toBe(base);expect(commands()).toEqual(['unit','build']);
 });

 it('waits for the person\'s overlapping edit, then a new click reuses the verified result and publishes',async ctx=>{
  if(!db.available)return ctx.skip();
  const {tip,base,changeSetId}=await savedBatch([['a.txt','agent\n','feat: edit a']]);
  await writeFile(join(repo,'a.txt'),'the person is editing\n');
  const merge=await accepted(changeSetId);
  expect(await advance(merge.id)).toMatchObject({status:'failed'});
  expect(await row(changeSetId)).toMatchObject({detail_json:{error:'integration_waiting_local_changes'}});
  expect(git('rev-parse','dev')).toBe(base);expect(readFileSync(join(repo,'a.txt'),'utf8')).toBe('the person is editing\n');expect(await runCount()).toBe(1);
  git('checkout','--','a.txt');await accepted(changeSetId);
  expect(await advance(merge.id)).toMatchObject({status:'integrated'});
  expect(commands()).toEqual(['unit','build']);expect(git('rev-parse','dev')).toBe(tip);
  expect((await row(changeSetId)).detail_json.verification.checks).toEqual([expect.objectContaining({status:'passed',reused:true}),expect.objectContaining({status:'passed',reused:true})]);
 });

 it.each(['command','host','target','age','requester'] as const)('verifies again when the earlier result was for another %s',async mode=>{
  if(!db.available)return;
  const {changeSetId}=await savedBatch([['a.txt','agent\n','feat: edit a']]);
  await writeFile(join(repo,'a.txt'),'the person is editing\n');
  const merge=await accepted(changeSetId);await advance(merge.id);git('checkout','--','a.txt');
  if(mode==='command')await configure([declared('unit')],[declared('build2')]);
  if(mode==='host')await db.pool.query("UPDATE hosts SET daemon_version='1.0.1' WHERE id=$1",[HOST]);
  if(mode==='target')await commit('m.txt','m\n','target moved');
  if(mode==='age')await db.pool.query(`UPDATE task_merges SET detail_json=jsonb_set(detail_json,'{verification_receipt,at}',to_jsonb((now()-interval '31 minutes')::text))`);
  if(mode==='requester')await db.pool.query(`UPDATE task_merges SET detail_json=jsonb_set(detail_json,'{verification_receipt,subject}','"another subject"')`);
  await accepted(changeSetId);expect(await advance(merge.id)).toMatchObject({status:'integrated'});
  expect(commands()).toEqual(['unit','build','unit',mode==='command'?'build2':'build']);
 });

 it('resumes after a crash between two commands with only the missing one',async ctx=>{
  if(!db.available)return ctx.skip();
  const {tip,changeSetId}=await savedBatch(),merge=await accepted(changeSetId);
  const run=HostCommandVerificationExecutor.prototype.run,stop=vi.spyOn(HostCommandVerificationExecutor.prototype,'run').mockImplementation(async function(this:HostCommandVerificationExecutor,input){if(input.command[2]==='build')throw new Error('server stopping');return run.call(this,input);});
  hooks.beforeAction=action=>{if(action==='preserve')throw new Error('server stopped');};
  await expect(advance(merge.id)).rejects.toThrow('server stopped');
  stop.mockRestore();hooks.beforeAction=null;
  // As if it had stopped just before announcing the second command.
  expect((await db.pool.query("UPDATE task_merges SET detail_json=detail_json #- '{verification_receipt,started}' WHERE detail_json->'verification_receipt' ? 'started'")).rowCount).toBe(1);
  expect(await advance(merge.id)).toMatchObject({status:'integrated'});
  expect(commands()).toEqual(['unit','build']);expect(git('rev-parse','dev')).toBe(tip);expect(actions.filter(a=>a==='prepare')).toHaveLength(1);
 });

 it.each(['failed','lost its answer'] as const)('never repeats a command in the worktree where it %s',async mode=>{
  if(!db.available)return;
  // Fails in every clean tree; what it leaves in an ignored file would let a second run pass.
  const failsOnce=['node','-e',"const fs=require('node:fs');if(!fs.existsSync('ignored.stamp')){fs.writeFileSync('ignored.stamp','x');process.exit(1)}"];
  const {base,changeSetId}=await savedBatch([['.gitignore','ignored.stamp\n','chore: ignore the stamp']]);await configure([declared('unit'),failsOnce]);
  const merge=await accepted(changeSetId);
  if(mode==='lost its answer'){
   const real=vi.mocked(hosts.runHostCommand).getMockImplementation()!;let lost=false;
   vi.mocked(hosts.runHostCommand).mockImplementation((async(...args:Parameters<typeof real>)=>{const reply=await real(...args);if((args[1] as {command:string[]}).command[1]==='-e'&&!lost){lost=true;throw new Error('host_offline');}return reply;}) as never);
  }
  if(mode==='failed'){
   hooks.beforeAction=action=>{if(action==='preserve')throw new Error('server stopped');};
   await expect(advance(merge.id)).rejects.toThrow('server stopped');hooks.beforeAction=null;
  }
  await expect(advance(merge.id)).rejects.toThrow('integration_candidate_replaced');
  await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
  await expectAgentTookOver(changeSetId,base);expect(commands()).toEqual(['unit','unit']);
 });

 it('publishes once when the server stops after the Host published',async ctx=>{
  if(!db.available)return ctx.skip();
  const {tip,changeSetId}=await savedBatch(),merge=await accepted(changeSetId);
  const real=vi.mocked(hosts.requestTaskBranch).getMockImplementation()!;let lost=false;
  vi.mocked(hosts.requestTaskBranch).mockImplementation((async(...args:Parameters<typeof real>)=>{const reply=await real(...args);if((args[2] as unknown as {action:string}).action==='finish'&&!lost){lost=true;throw new Error('reply lost');}return reply;}) as never);
  await expect(advance(merge.id)).rejects.toThrow('reply lost');expect(git('rev-parse','dev')).toBe(tip);
  expect(await advance(merge.id)).toMatchObject({status:'integrated'});
  expect(git('rev-parse','dev')).toBe(tip);expect(commands()).toEqual(['unit','build']);
 });

 it('stops without an Agent when the person may no longer publish, and when content needs an egress review',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId,runId}=await savedBatch(),merge=await accepted(changeSetId);
  const other=randomUUID();
  await db.pool.query(`INSERT INTO users SELECT (jsonb_populate_record(u,jsonb_build_object('id',$2::text,'email','other@example.test'))).* FROM users u WHERE id=$1`,[OWNER,other]);
  await db.pool.query('UPDATE hosts SET owner_user_id=$2 WHERE id=$1',[HOST,other]);
  await expect(advance(merge.id)).rejects.toThrow('integration_host_authority_changed');
  await db.pool.query('UPDATE hosts SET owner_user_id=$2 WHERE id=$1',[HOST,OWNER]);
  await db.pool.query(`UPDATE runs SET has_context_taint=true,context_taint_json='{"legacy":true}'::jsonb WHERE id=$1`,[runId]);
  expect(await advance(merge.id)).toMatchObject({status:'failed'});
  expect(await row(changeSetId)).toMatchObject({detail_json:{error:'workspace_egress_review_required'}});
  expect(await runCount()).toBe(1);expect(git('rev-parse','dev')).toBe(base);expect(commands()).toEqual([]);
 });
});
