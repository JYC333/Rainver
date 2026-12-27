import {describe,expect,it,vi} from 'vitest';
import {useWorkspaceMergeFixture,OWNER,SPACE,accepted,advance,click,commands,commit,configure,expectAgentTookOver,git,hooks,journaledHost,row,savedBatch} from './support/workspaceMergeFixture.js';
import {readAllVisibleWorkspaceChanges} from '../src/modules/projectFolders/workspaceReadModel.js';
import {sharedHostConnectionRegistry as hosts} from '../src/modules/hosts/connectionRegistry.js';

/** What the Changes card is told about a merge while it runs. Real PostgreSQL and Git, read through the ordinary reader. */
const db=useWorkspaceMergeFixture(import.meta.filename);
const read=async(id:string,user=OWNER)=>(await readAllVisibleWorkspaceChanges(db.pool,SPACE,user,{where:'c.id=$2',params:[id]}))[0]?.change;
const progress=async(id:string)=>(await read(id))!.merge_progress!;
const steps=(p:Awaited<ReturnType<typeof progress>>)=>p.steps.map(s=>s.step);

describe('progress of a clicked merge (real PG and Git)',()=>{
 it('follows preparation, each check and publication with the server\'s times',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch();
  expect((await read(changeSetId))!.merge_progress).toBeNull();
  const m=await accepted(changeSetId);
  expect(await progress(changeSetId)).toMatchObject({ended_at:null,steps:[{step:'queued',ended_at:null}],checks:null,waiting:null,recovery:null});
  const seen:Record<string,Awaited<ReturnType<typeof progress>>>={};
  hooks.beforeAction=async action=>{seen[action]??=await progress(changeSetId);};
  hooks.beforeCommand=async argv=>{if(argv[0]==='node')seen[argv[2]!]=await progress(changeSetId);};
  expect(await advance(m.id)).toMatchObject({status:'integrated'});
  expect(steps(seen.prepare!)).toEqual(['queued','prepare']);
  expect(seen.unit).toMatchObject({checks:{kinds:['test','command'],passed:0,reused:null,running_since:expect.any(String)}});
  expect(seen.build).toMatchObject({ended_at:null,checks:{passed:1,running_since:expect.any(String)}});expect(steps(seen.build!)).toEqual(['queued','prepare','verify']);
  expect(Date.parse(seen.build!.as_of)).toBeGreaterThanOrEqual(Date.parse(seen.build!.checks!.running_since!));
  expect(seen.finish).toMatchObject({checks:{passed:2,running_since:null}});expect(seen.finish!.steps.at(-1)).toMatchObject({step:'publish',ended_at:null});
  const done=await progress(changeSetId);
  expect(done).toMatchObject({ended_at:expect.any(String),checks:{passed:2,reused:0,running_since:null},waiting:null,recovery:null});
  expect(done.steps.map((s,i)=>s.ended_at===(done.steps[i+1]?.started_at??done.ended_at))).toEqual([true,true,true,true]);
 });

 it('tells kinds, counts and reasons only: no command, path, output or record behind them, and nothing to someone who may not read the batch',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch();await configure([['node','verify.mjs','unit',`TOKEN=${'s3cr3t'.repeat(4)}`]]);const m=await accepted(changeSetId);
  let during='';hooks.beforeCommand=async argv=>{if(argv[0]==='node')during=JSON.stringify(await read(changeSetId));};
  await advance(m.id).catch(()=>undefined);
  expect(during).toContain('"passed":0');
  for(const hidden of ['s3cr3t','verify.mjs','merge_steps','verification_receipt','background_merge_auto'])expect(during).not.toContain(hidden);
  expect(await read(changeSetId,'dddddddd-dddd-4ddd-8ddd-dddddddddddd')).toBeUndefined();
 });

 it('names what a merge waits for, keeps the time of that check, and why checks started over',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch();const m=await accepted(changeSetId);
  let offline=true;const branch=vi.mocked(hosts.requestTaskBranch).getMockImplementation()!;
  vi.mocked(hosts.requestTaskBranch).mockImplementation((async(...args:Parameters<typeof branch>)=>offline?{ok:false,error:'host_offline'}:branch(...args)) as never);
  await expect(advance(m.id)).rejects.toThrow('host_offline');
  const first=await progress(changeSetId);expect(first).toMatchObject({waiting:{reason:'host'}});
  await expect(advance(m.id)).rejects.toThrow('host_offline');expect((await progress(changeSetId)).waiting).toEqual(first.waiting);
  offline=false;
  const host=await journaledHost({after:argv=>{if(argv[2]==='build'){host.answers.after=null;throw new Error('host_disconnected');}}});
  await expect(advance(m.id)).rejects.toThrow('integration_verification_unanswered');
  const asked=await progress(changeSetId);expect(asked).toMatchObject({waiting:{reason:'check_result'},checks:{passed:1,running_since:null},recovery:null});
  let again:Awaited<ReturnType<typeof progress>>|undefined;const real=vi.mocked(hosts.requestHostCommand).getMockImplementation()!,since=(await row(changeSetId)).detail_json.merge_steps.check.since;
  vi.mocked(hosts.requestHostCommand).mockImplementation((async()=>{again=await progress(changeSetId);return {sent:true,outcome:'interrupted',replayed:true,result:null};}) as never);
  await expect(advance(m.id)).rejects.toThrow('integration_candidate_replaced');
  expect(again).toMatchObject({waiting:null,checks:{passed:1,running_since:since}});
  // The new candidate starts from nothing: what passed in the old one is not shown as passed.
  expect(await progress(changeSetId)).toMatchObject({clicked_at:first.clicked_at,steps:[{step:'queued'}],checks:null,recovery:{reason:'interrupted',times:1}});
  vi.mocked(hosts.requestHostCommand).mockImplementation(real);
  expect(await advance(m.id)).toMatchObject({status:'integrated'});
  expect(await progress(changeSetId)).toMatchObject({clicked_at:first.clicked_at,ended_at:expect.any(String),recovery:{reason:'interrupted'}});
  expect(commands()).toEqual(['unit','build','unit','build']);
 });

 it('stops counting a result that has expired',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch();const m=await accepted(changeSetId);
  const host=await journaledHost({after:argv=>{if(argv[2]==='build'){host.answers.after=null;throw new Error('host_disconnected');}}});
  await expect(advance(m.id)).rejects.toThrow('integration_verification_unanswered');expect((await progress(changeSetId)).checks!.passed).toBe(1);
  await db.pool.query(`UPDATE task_merges SET detail_json=jsonb_set(detail_json,'{verification_receipt,at}',to_jsonb((now()-interval '31 minutes')::text)) WHERE id=$1`,[m.id]);
  expect((await progress(changeSetId)).checks!.passed).toBe(0);
 });

 it('says that a moved target started a new round',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch();const m=await accepted(changeSetId);
  hooks.beforeAction=async action=>{if(action==='finish'){hooks.beforeAction=null;await commit('other.txt','o\n','feat: other');}};
  await expect(advance(m.id)).rejects.toThrow('integration_target_moved');
  expect(await progress(changeSetId)).toMatchObject({steps:[{step:'queued'}],recovery:{reason:'target_moved',times:1},ended_at:null});
  expect(await advance(m.id)).toMatchObject({status:'integrated'});
 });

 it.each([['conflict','a.txt','theirs\n'],['checks','fail-unit','x\n']] as const)('says that an Agent has it because of %s, without what the Agent was told',async(reason,file,text)=>{
  if(!db.available)return;
  const {changeSetId}=await savedBatch([[file,text,'feat: mine']]);
  const target=reason==='conflict'?await commit('a.txt','ours\n','feat: ours'):git('rev-parse','dev');
  const m=await accepted(changeSetId);await expect(advance(m.id)).rejects.toThrow('integration_background_agent_running');
  await expectAgentTookOver(changeSetId,target);
  const change=(await read(changeSetId))!;
  expect(change.merge_progress).toMatchObject({agent_reason:reason,steps:[{step:'agent',ended_at:null}],checks:null,ended_at:null});
  expect(JSON.stringify(change)).not.toContain('is broken');expect(JSON.stringify(change)).not.toContain((await row(changeSetId)).detail_json.background_merge_run_id);
 });

 it('ends when the merge stops for the person, and a new click counts from its own time',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch([['a.txt','theirs\n','feat: mine']]);
  const {writeFile}=await import('node:fs/promises'),{join}=await import('node:path'),{repo}=await import('./support/workspaceMergeFixture.js');
  await writeFile(join(repo,'a.txt'),'unsaved\n');
  const m=await accepted(changeSetId);expect(await advance(m.id)).toMatchObject({status:'failed'});
  const stopped=(await read(changeSetId))!;
  expect(stopped).toMatchObject({state:'blocked',integration_detail:{error:'integration_waiting_local_changes'},merge_progress:{ended_at:expect.any(String),waiting:null}});
  expect((await click(changeSetId)).http_status).toBe(200);
  const next=await progress(changeSetId);expect(next).toMatchObject({ended_at:null,recovery:null,steps:[{step:'queued'}]});
  expect(Date.parse(next.clicked_at)).toBeGreaterThan(Date.parse(stopped.merge_progress!.clicked_at));
 });
});
