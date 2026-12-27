import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect,describe,it,vi} from 'vitest';
import {useWorkspaceMergeFixture,HOST,accepted,actions,advance,commands,commit,configure,conversationTurn,declared,git,hooks,journaledHost,openTurn,row,runCount,savedBatch,state} from './support/workspaceMergeFixture.js';
import {sharedHostConnectionRegistry as hosts} from '../src/modules/hosts/connectionRegistry.js';

/**
 * Checks the Job was running when a server, a connection or a Host stopped. Real PostgreSQL and Git, the daemon's
 * own command code and its own journal on disk.
 */
const db=useWorkspaceMergeFixture(import.meta.filename);
const receipt=async(id:string)=>(await row(id)).detail_json.verification_receipt;
const three=()=>configure([declared('unit'),declared('build'),declared('last')]);
async function drive(id:string){
 const waits:string[]=[];
 for(let i=0;i<20;i++)try{return {result:await advance(id),waits};}catch(error){waits.push((error as Error).message);if(waits.at(-1)==='integration_background_agent_running')return {result:null,waits};}
 throw new Error(waits.join());
}
const journalFiles=()=>{const dir=join(process.env.RAINVER_HOST_CONFIG_DIR!,'host-commands');return readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>({path:join(dir,f),receipt:JSON.parse(readFileSync(join(dir,f),'utf8'))}));};

describe('automatic merge whose checks were interrupted (real PG, Git and Host journal)',()=>{
 it.each(['the connection dropped','the server stopped'] as const)('runs no command twice when %s during one: it asks for that one\'s result and goes on',async mode=>{
  if(!db.available)return;
  const {tip,changeSetId}=await savedBatch();await three();const m=await accepted(changeSetId),runs=await runCount();
  const host=await journaledHost({after:argv=>{if(argv[2]==='build'){host.answers.after=null;throw new Error('host_disconnected');}}});
  if(mode==='the server stopped'){
   // The Job of the old process dies with its connection; its command still ends on the Host.
   db.pool.on('acquire',client=>{client.on('error',()=>undefined);});
   const real=vi.mocked(hosts.requestHostCommand).getMockImplementation()!;
   vi.mocked(hosts.requestHostCommand).mockImplementation((async(...args:Parameters<typeof real>)=>{const reply=await real(...args);if(reply.outcome===null){vi.mocked(hosts.requestHostCommand).mockImplementation(real);await db.pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()");}return reply;}) as never);
   await expect(advance(m.id)).rejects.toThrow();
  }else await expect(advance(m.id)).rejects.toThrow('integration_verification_unanswered');
  expect(await receipt(changeSetId)).toMatchObject({passed:[expect.any(String)],started:expect.any(String),answerable:true});
  expect(git('rev-parse','dev')).not.toBe(tip);
  expect(await drive(m.id)).toEqual({result:{status:'integrated'},waits:[]});
  expect(commands()).toEqual(['unit','build','last']);expect(git('rev-parse','dev')).toBe(tip);expect(await runCount()).toBe(runs);
  // One candidate throughout, sealed before publication as ever.
  expect(actions.filter(a=>a!=='preserve')).toEqual(['prepare','seal','finish']);
  expect((await row(changeSetId)).detail_json.verification.checks.map((c:{reused?:true})=>Boolean(c.reused))).toEqual([true,false,false]);
 });

 it('takes a failure it asks for again as the failure it was, never as a pass',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch([['fail-build','x\n','feat: breaks the build']]);await three();const m=await accepted(changeSetId);
  const host=await journaledHost({after:argv=>{if(argv[2]==='build'){host.answers.after=null;throw new Error('host_disconnected');}}});
  await expect(advance(m.id)).rejects.toThrow('integration_verification_unanswered');
  expect((await drive(m.id)).result).toBeNull();
  expect(commands()).toEqual(['unit','build']);expect(git('rev-parse','dev')).toBe(base);expect(actions).not.toContain('finish');
 });

 it('waits for a command that is still running and does not start a second one',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await savedBatch();await configure([declared('unit'),declared('slow',1500)]);const m=await accepted(changeSetId);await journaledHost();
  const real=vi.mocked(hosts.requestHostCommand).getMockImplementation()!;let first:unknown;
  vi.mocked(hosts.requestHostCommand).mockImplementation((async(...args:Parameters<typeof real>)=>{
   if((args[1] as unknown as {command:{command:string[]}}).command.command[2]==='slow'&&!first){first=real(...args);await vi.waitFor(()=>expect(commands()).toContain('slow'),{timeout:10_000});return {sent:true,outcome:null,replayed:false,result:null,error:'host_timeout'};}
   return real(...args);
  }) as never);
  await expect(advance(m.id)).rejects.toThrow('integration_verification_unanswered');
  expect(await advance(m.id)).toMatchObject({status:'integrated'});await first;expect(commands()).toEqual(['unit','slow']);
 });

 it('starts over in a clean candidate, without an Agent, when the Host itself stopped during a command',async ctx=>{
  if(!db.available)return ctx.skip();
  const {tip,changeSetId}=await savedBatch();await three();const m=await accepted(changeSetId),runs=await runCount(),host=await journaledHost();
  host.answers.after=argv=>{if(argv[2]!=='build')return;host.answers.after=null;
   // A new daemon process finds only that the command had started.
   for(const {path,receipt:r} of journalFiles())if(JSON.stringify(r.result??{}).length>2&&r.updated_at===journalFiles().map(f=>f.receipt.updated_at).sort().at(-1))writeFileSync(path,JSON.stringify({...r,status:'in_progress',result:null}));
   host.restart();throw new Error('host_disconnected');};
  const first=(await row(changeSetId)).attempt_id;
  expect(await drive(m.id)).toEqual({result:{status:'integrated'},waits:['integration_verification_unanswered','integration_candidate_replaced']});
  // What passed before is not carried over: `build` may need what `unit` left, and recipes do not say.
  expect(commands()).toEqual(['unit','build','unit','build','last']);expect((await row(changeSetId)).attempt_id).not.toBe(first);
  expect(await runCount()).toBe(runs);expect(git('rev-parse','dev')).toBe(tip);
 });

 it('stops for the person, not with an Agent, when every attempt is interrupted; the next click merges',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,tip,changeSetId}=await savedBatch(),m=await accepted(changeSetId),runs=await runCount();let down=true;
  // An older Host: no identity, so a lost answer stays unknown.
  hooks.beforeCommand=argv=>{if(down&&argv[2]==='build')throw new Error('host_disconnected');};
  expect(await drive(m.id)).toEqual({result:{status:'failed'},waits:['integration_candidate_replaced','integration_candidate_replaced']});
  expect((await row(changeSetId)).detail_json).toMatchObject({error:'integration_verification_interrupted'});expect(await state(changeSetId)).toBe('blocked');
  expect(await runCount()).toBe(runs);expect(git('rev-parse','dev')).toBe(base);expect(actions).not.toContain('finish');
  down=false;await accepted(changeSetId);expect((await drive(m.id)).result).toMatchObject({status:'integrated'});expect(git('rev-parse','dev')).toBe(tip);
 });

 it.each(['commands','their order','host','age','target','source access'] as const)('does not use the interrupted round once this changed: %s',async what=>{
  if(!db.available)return;
  const {changeSetId}=await savedBatch();await three();const m=await accepted(changeSetId),host=await journaledHost();
  host.answers.after=argv=>{if(argv[2]==='build'){host.answers.after=null;throw new Error('host_disconnected');}};
  await expect(advance(m.id)).rejects.toThrow('integration_verification_unanswered');const first=(await row(changeSetId)).attempt_id;
  if(what==='commands')await configure([declared('unit'),declared('other'),declared('last')]);
  if(what==='their order')await configure([declared('build'),declared('unit'),declared('last')]);
  if(what==='host')await db.pool.query("UPDATE hosts SET daemon_version='1.0.1' WHERE id=$1",[HOST]);
  if(what==='age')await db.pool.query(`UPDATE task_merges SET detail_json=jsonb_set(detail_json,'{verification_receipt,at}',to_jsonb((now()-interval '31 minutes')::text))`);
  if(what==='target')await commit('m.txt','m\n','target moved');
  if(what==='source access'){await db.pool.query("UPDATE runs SET has_context_taint=true,context_taint_json='{\"legacy\":true}'::jsonb");}
  const target=git('rev-parse','dev'),end=await drive(m.id);
  if(what==='source access'){expect(end.result).toMatchObject({status:'failed'});expect(commands()).toEqual(['unit','build']);expect(git('rev-parse','dev')).toBe(target);return;}
  expect(end.result).toMatchObject({status:'integrated'});expect((await row(changeSetId)).attempt_id).not.toBe(first);
  const list=what==='commands'?['unit','other','last']:what==='their order'?['build','unit','last']:['unit','build','last'];
  expect(commands().slice(-3)).toEqual(list);
  if(what==='target')expect(end.waits).toContain('integration_target_moved');else expect(end.waits).toEqual(['integration_candidate_replaced']);
 });

 it('gives a command that ran out of time one more round, then to the Agent with its output',async ctx=>{
  if(!db.available)return ctx.skip();
  const {base,changeSetId}=await savedBatch();await configure([declared('unit'),{command:declared('slow',60_000),timeout_seconds:1}]);
  const m=await accepted(changeSetId);await journaledHost();
  const end=await drive(m.id);
  expect(end).toEqual({result:null,waits:['integration_candidate_replaced','integration_background_agent_running']});
  expect(commands()).toEqual(['unit','slow','unit','slow']);expect(git('rev-parse','dev')).toBe(base);
 });

 it('takes over the preparation of an Agent that timed out while verifying by itself, once per click',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await conversationTurn([['fail-unit','x\n','feat: breaks unit'],['n.txt','n\n','feat: n']]);const m=await accepted(changeSetId);
  expect((await drive(m.id)).result).toBeNull();expect(commands()).toEqual(['unit']);
  const agent=async()=>String((await row(changeSetId)).detail_json.background_merge_run_id);
  const first=await agent(),turn=await openTurn({runId:first,changeSetId});
  expect((await turn.act('prepare')).progress).toMatchObject({status:'prepared'});turn.git('rm','-q','fail-unit');turn.git('commit','-qm','fix: unit');
  const prepared=await turn.act('prepare');expect(prepared.progress,JSON.stringify(prepared)).toMatchObject({status:'prepared'});await turn.end('failed','run_timed_out');
  const runs=await runCount();
  expect(await drive(m.id)).toMatchObject({result:{status:'integrated'},waits:['integration_resolution_prepared']});
  expect(commands()).toEqual(['unit','unit','build']);expect(await runCount()).toBe(runs);expect(git('ls-tree','--name-only','dev').split('\n')).not.toContain('fail-unit');
 });

 it('keeps a failed check after timeout takeover without looping back to another Agent',async ctx=>{
  if(!db.available)return ctx.skip();
  const {changeSetId}=await conversationTurn([['fail-unit','x\n','feat: breaks unit']]);
  const m=await accepted(changeSetId),target=git('rev-parse','dev');
  await drive(m.id);
  const turn=await openTurn({runId:(await row(changeSetId)).detail_json.background_merge_run_id,changeSetId});
  expect((await turn.act('prepare')).progress).toMatchObject({status:'prepared'});
  await turn.end('failed','run_timed_out');
  const runs=await runCount();
  expect(await drive(m.id)).toEqual({result:{status:'verification_failed'},waits:['integration_resolution_prepared']});
  expect((await row(changeSetId)).detail_json).toMatchObject({background_merge_taken_over:true,error:'integration_verification_failed'});
  expect(await state(changeSetId)).toBe('blocked');
  expect(await runCount()).toBe(runs);
  expect(commands()).toEqual(['unit','unit']);expect(git('rev-parse','dev')).toBe(target);
 });
});
