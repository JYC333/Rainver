import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {unfinishedWorkspaceFacts} from '../src/modules/runs/workspaceRunReply.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {useWorkspaceMergeFixture,HOST,OWNER,PROJECT,SPACE,accepted,actions,advance,commands,commit,configure,conversationTurn,declared,git,hooks,openTurn,row,runCount,state} from './support/workspaceMergeFixture.js';

/**
 * After a conflict: the Agent resolves and prepares, the Job verifies and
 * publishes. Real PostgreSQL, a real repository, the daemon's own native
 * prepare in the workspace's worktree and its controlled candidate.
 */
const db=useWorkspaceMergeFixture(import.meta.filename);
/** Advances as the redelivered Job does until it settles or an Agent holds the attempt. */
async function drive(id:string){
 const waits:string[]=[];
 for(let i=0;i<20;i++)try{return {result:await advance(id),waits};}catch(error){
  waits.push((error as Error).message);
  if(waits.at(-1)==='integration_background_agent_running')return {result:null,waits};
 }
 throw new Error(waits.join());
}
const agentRun=async(changeSetId:string)=>String((await row(changeSetId)).detail_json.background_merge_run_id);
/** A saved batch that conflicts with the target, clicked and handed to its Agent, which has started. */
async function handedOver(files:Array<[string,string,string]>=[['a.txt','agent\n','feat: edit a'],['b.txt','b\n','feat: b']]){
 const {changeSetId}=await conversationTurn(files);const target=await commit('a.txt','target\n','target edit');
 const m=await accepted(changeSetId);
 expect((await drive(m.id)).result).toBeNull();expect(actions).toEqual(['prepare','preserve']);expect(commands()).toEqual([]);
 const runId=await agentRun(changeSetId);
 return {id:m.id as string,changeSetId,target,runId,turn:await openTurn({runId,changeSetId})};
}
type Handed=Awaited<ReturnType<typeof handedOver>>;
async function resolve({turn}:Pick<Handed,'turn'>,text='target and agent\n'){
 const stopped=await turn.act('prepare');expect(stopped.progress,JSON.stringify(stopped)).toMatchObject({status:'conflict',conflicted_files:['a.txt']});
 await writeFile(join(turn.root,'a.txt'),text);
 const prepared=await turn.act('prepare');expect(prepared.progress,JSON.stringify(prepared)).toMatchObject({status:'prepared'});
 return String(prepared.progress.commit);
}

describe('merge continued by the system after an Agent resolved its conflict (real PG and Git)',()=>{
 it('verifies the prepared resolution with the declared commands and publishes it, without another Run',async ctx=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();
  const prompt=String((await new PgRunRepository(db.pool).getRun(SPACE,h.runId))!.prompt);
  expect(prompt).toContain('["a.txt"]');expect(prompt).toContain('do not publish');expect(prompt).not.toContain('then publish with that evidence');
  const tip=await resolve(h);
  // The Agent cannot publish on its own word here, and is told why.
  const refused=await h.turn.act('publish',{verification:{commit:tip,checks:[{command:'pnpm test',summary:'Passed'}],note:'Checked'}});
  expect(refused.reply).toMatchObject({http_status:409,body:{error:{metadata:{code:'integration_system_verifies'}}}});expect(refused.progress).toMatchObject({status:'prepared'});
  const {workspaceActionApplicability}=await import('../src/modules/projectFolders/workspaceActionRules.js'),{runActor}=await import('../src/modules/systemActions/operations/actor.js');
  const offered=await workspaceActionApplicability(db.pool,h.changeSetId,await runActor(db.pool,(await new PgRunRepository(db.pool).getRun(SPACE,h.runId))!));
  expect(offered.find(a=>a.action==='publish')).toMatchObject({available:false,blocker:'integration_system_verifies'});expect(offered.find(a=>a.action==='prepare')).toMatchObject({available:true});
  // While the Run is open nothing is verified or published.
  await expect(advance(h.id)).rejects.toThrow('integration_background_agent_running');expect(commands()).toEqual([]);
  await h.turn.end();actions.length=0;const runs=await runCount();
  expect(await drive(h.id)).toMatchObject({result:{status:'integrated'},waits:['integration_resolution_prepared']});
  expect(actions).toEqual(['prepare','seal','finish']);expect(commands()).toEqual(['unit','build']);expect(await runCount()).toBe(runs);
  expect(git('rev-parse','dev')).toBe(tip);expect(git('log','--reverse','--format=%s',`${h.target}..dev`).split('\n')).toEqual(['feat: edit a','feat: b']);expect(git('show','dev:a.txt')).toBe('target and agent');
  const merged=await row(h.changeSetId);
  expect(merged).toMatchObject({status:'merged',merged_commit:tip,detail_json:{background_merge_auto:true,verification:{status:'passed'}}});
  expect(merged.detail_json.verification.execution).not.toBe('agent_native');expect(await state(h.changeSetId)).toBe('integrated');
 });

 it('continues after a timeout from the prepared resolution without a new Run, checking everything itself',async ctx=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();const tip=await resolve(h);await h.turn.end('failed','run_timed_out');
  const runs=await runCount();
  expect(await drive(h.id)).toMatchObject({result:{status:'integrated'},waits:['integration_resolution_prepared']});
  expect(await runCount()).toBe(runs);expect(commands()).toEqual(['unit','build']);expect(git('rev-parse','dev')).toBe(tip);
 });

 it('gives a timeout inside an open conflict back to one Agent, which continues in place; its result returns to the system',async ctx=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();
  expect((await h.turn.act('prepare')).progress).toMatchObject({status:'conflict'});await writeFile(join(h.turn.root,'a.txt'),'half done\n');
  await h.turn.end('failed','run_timed_out');actions.length=0;
  expect(await drive(h.id)).toMatchObject({result:null});expect(actions).toEqual([]);expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(h.target);
  const next=await agentRun(h.changeSetId);expect(next).not.toBe(h.runId);
  expect((await row(h.changeSetId)).detail_json).toMatchObject({system_verifies:true,background_merge_retries:1});
  const second=await openTurn({runId:next,changeSetId:h.changeSetId});
  const prepared=await second.act('prepare');expect(prepared.progress,JSON.stringify(prepared)).toMatchObject({status:'prepared'});
  await second.end();
  expect(await drive(h.id)).toMatchObject({result:{status:'integrated'}});expect(git('show','dev:a.txt')).toBe('half done');
 });

 it.for(['timed out','succeeded'] as const)('never publishes around edits made after the preparation when the Run %s',async(how,ctx)=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();await resolve(h);await h.turn.write('a.txt','changed again\n',how==='succeeded'?'fix: later':undefined);
  await (how==='succeeded'?h.turn.end():h.turn.end('failed','run_timed_out'));
  expect(await drive(h.id)).toMatchObject({result:null,waits:['integration_background_agent_running']});
  expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(h.target);
  const next=await openTurn({runId:await agentRun(h.changeSetId),changeSetId:h.changeSetId});
  expect((await next.act('prepare')).progress).toMatchObject({status:'prepared'});await next.end();
  expect(await drive(h.id)).toMatchObject({result:{status:'integrated'}});expect(git('show','dev:a.txt')).toBe('changed again');
 });

 it('stops for the person after a cancellation; a new click verifies the kept resolution without an Agent',async ctx=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();const tip=await resolve(h);await h.turn.end('cancelled');
  expect(await drive(h.id)).toMatchObject({result:{skipped:true}});
  expect(await row(h.changeSetId)).toMatchObject({status:'failed',detail_json:{error:'integration_current_run_ended'}});expect(commands()).toEqual([]);expect(git('rev-parse','dev')).toBe(h.target);
  const runs=await runCount();await accepted(h.changeSetId);
  expect((await row(h.changeSetId)).detail_json.background_merge_auto).toBe(true);
  expect(await drive(h.id)).toMatchObject({result:{status:'integrated'}});expect(await runCount()).toBe(runs);expect(git('rev-parse','dev')).toBe(tip);
 });

 it('verifies on the moved target when it moved meanwhile, and hands a new conflict back a bounded number of times',async ctx=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();await resolve(h);await h.turn.end();
  // An unrelated move: replayed again by the program.
  const moved=await commit('t.txt','t\n','unrelated');
  hooks.beforeCommand=async()=>{hooks.beforeCommand=null;await commit('a.txt','target again\n','conflicts again');};
  expect(await drive(h.id)).toMatchObject({result:null,waits:['integration_resolution_prepared','integration_target_moved','integration_background_agent_running']});
  expect(git('merge-base','--is-ancestor',moved,'dev')).toBe('');
  let detail=(await row(h.changeSetId)).detail_json;expect(detail).toMatchObject({system_verifies:true,background_merge_handoffs:2});
  const second=await openTurn({runId:detail.background_merge_run_id,changeSetId:h.changeSetId});await resolve({turn:second},'second resolution\n');await second.end();
  await commit('a.txt','and again\n','conflicts once more');
  expect((await drive(h.id)).result).toBeNull();detail=(await row(h.changeSetId)).detail_json;
  // From here one Agent finishes the merge itself; no further round trip.
  expect(detail.system_verifies).toBeUndefined();
  expect(String((await new PgRunRepository(db.pool).getRun(SPACE,detail.background_merge_run_id))!.prompt)).toContain('then publish with that evidence');
 });

 it('returns a resolution that fails the checks to the Agent with their output, and publishes nothing',async ctx=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();await resolve(h);await h.turn.write('fail-unit','','wip');expect((await h.turn.act('prepare')).progress).toMatchObject({status:'prepared'});await h.turn.end();
  expect((await drive(h.id)).result).toBeNull();expect(commands()).toEqual(['unit']);expect(git('rev-parse','dev')).toBe(h.target);
  const {detail_json:detail}=await row(h.changeSetId);expect(detail.system_verifies).toBeUndefined();expect(detail).not.toHaveProperty('publication');
  expect(String((await new PgRunRepository(db.pool).getRun(SPACE,detail.background_merge_run_id))!.prompt)).toContain('unit is broken');
 });

 it('asks for current checks and authority: changed commands run as they are now, lost access publishes nothing',async ctx=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();await resolve(h);await h.turn.end();await configure([declared('unit'),declared('added')]);
  hooks.beforeAction=async action=>{if(action==='finish'){hooks.beforeAction=null;expect(commands()).toEqual(['unit','added']);}};
  expect(await drive(h.id)).toMatchObject({result:{status:'integrated'}});expect(commands()).toEqual(['unit','added']);
 });
 it.for(['the Project','the Host','the Host update','the spending limit'] as const)('does not continue once %s no longer allows it',async(what,ctx)=>{
  if(!db.available)return ctx.skip();
  const h=await handedOver();
  if(what==='the spending limit')expect((await h.turn.act('prepare')).progress).toMatchObject({status:'conflict'});else await resolve(h);
  await (what==='the spending limit'?h.turn.end('failed','run_timed_out'):h.turn.end());
  if(what==='the Project'){
   const other=randomUUID();await db.pool.query("INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES($1::varchar,'Other','active',$1::varchar||'@test.invalid','system',now(),now())",[other]);
   await db.pool.query('UPDATE projects SET owner_user_id=$2 WHERE id=$1',[PROJECT,other]);await db.pool.query("UPDATE space_memberships SET role='guest' WHERE user_id=$1",[OWNER]);
  }
  if(what==='the Host')await db.pool.query("UPDATE hosts SET status='revoked',capabilities_json=capabilities_json-'native_workspace_integration' WHERE id=$1",[HOST]);
  if(what==='the Host update')await db.pool.query("UPDATE hosts SET capabilities_json=capabilities_json-'controlled_workspace_rebase' WHERE id=$1",[HOST]);
  if(what==='the spending limit')await db.pool.query("UPDATE runs SET contract_snapshot_json=contract_snapshot_json||'{\"max_cost\":0}' WHERE id=$1",[h.runId]);
  const runs=await runCount();expect(await drive(h.id)).toMatchObject({result:{skipped:true}});
  expect(await row(h.changeSetId)).toMatchObject({status:'failed'});expect(await state(h.changeSetId)).toBe('blocked');
  expect(commands()).toEqual([]);expect(await runCount()).toBe(runs);expect(git('rev-parse','dev')).toBe(h.target);
 });
 it('counts a prepared batch as this Run\'s finished part only when the system verifies it',()=>{
  const fact=(status:string,system_verifies:boolean)=>({change_set_id:'c',state:'integrating',target_ref:null,progress:{status,action:'prepare',error:null,commit:null},system_verifies});
  expect(unfinishedWorkspaceFacts([fact('prepared',true)])).toEqual([]);expect(unfinishedWorkspaceFacts([fact('prepared',false)])).toHaveLength(1);expect(unfinishedWorkspaceFacts([fact('conflict',true)])).toHaveLength(1);
 });
});
