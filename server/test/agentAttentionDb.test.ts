import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentAttentionQuerySchema, AgentAttentionPageSchema, AgentAttentionViewResultSchema, type WorkspaceIntegrationNotice } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedAttentionRun, seedFailedTurns, seedReplies } from "./support/agentAttentionSeeds.js";
import { seedConversationMessages, seedSpaceOwnerProject, seedSpaceMember, seedRun, seedServerHost } from "./support/domainSeeds.js";
import { conversationIntegrationSummaries, integrationSessionKey } from "../src/modules/projectFolders/workspaceIntegrationSummary.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { resetTables } from "./support/resetTables.js";
import { AgentAttentionRepository, type RunFact } from "../src/modules/agentAttention/repository.js";
import { loadWorks, changeReadState, recordViews } from "../src/modules/agentAttention/readStateService.js";
import { boundWork } from "../src/modules/agentAttention/readModel.js";
import { readAttentionSnapshot } from "../src/modules/agentAttention/snapshot.js";
import { loadRunTurn } from "../src/modules/runs/turnReadModel.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { agentAttentionModule } from "../src/modules/agentAttention/index.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
afterEach(()=>__setAuthIdentityForTests(null));
const db = useTestDatabase(import.meta.url);
const user = randomUUID(), space = randomUUID(), project = randomUUID();
const now = new Date().toISOString();
beforeEach(async()=>{
  if (!db.available) return;
  await resetTables(db.pool,['spaces','users'],{cascade:true});
  await seedSpaceOwnerProject(db.pool,{space,owner:user,project});
});
async function run(status='succeeded',time=now) {
  return seedAttentionRun(db.pool,{space,owner:user,status,now:time});
}
async function page(query={}) {
  return new AgentAttentionRepository(db.pool).page((await loadWorks(db.pool,user)).map(i=>boundWork(i)),AgentAttentionQuerySchema.parse(query),now);
}
async function request() {
  await run(); const item=(await page()).items[0]!;
  return {identity:item.identity,space_id:space,subject:item.read_states[0]!.subject,state_version:0,action:'read' as const};
}
describe('Agent attention durable read model',()=>{
  it('returns an empty collection and immutable concurrent enablement baseline',async()=>{
    expect((await page()).items).toEqual([]);
    const repo=new AgentAttentionRepository(db.pool);
    const baselines=await Promise.all([repo.baseline(user),repo.baseline(user)]);
    expect(baselines[0]).toBe(baselines[1]);
  });
  it('projects terminal results and active work into protocol DTOs',async()=>{
    await run(); await run('running'); const result=await page();
    expect(result.counts.recently_finished).toBe(1); expect(result.counts.working).toBe(1);
    expect(AgentAttentionPageSchema.safeParse(result).success).toBe(true);
    const member = result.items[0]!.runs[0]!;
    expect(member.agent_name).toEqual(expect.any(String));
    expect(member.runtime_key).toEqual(expect.any(String));
    expect(member).toHaveProperty('started_at');
  });
  it('serializes version zero races and returns conflict for stale writes',async()=>{
    const input=await request();
    const writes=await Promise.allSettled([changeReadState(db.pool,user,input),changeReadState(db.pool,user,input)]);
    expect(writes.filter(w=>w.status==='fulfilled')).toHaveLength(1);
    expect((writes.find(w=>w.status==='rejected') as PromiseRejectedResult).reason.statusCode).toBe(409);
    expect((await page({view:'history'})).items[0]!.unread).toBe(false);
  });
  it('commits only matching subjects in a mixed batch and preserves a competing manual unread',async()=>{
    await run(); await run(); await run(); await run();
    const decisions=(await page()).items.map(item=>({identity:item.identity,space_id:space,
      subject:item.read_states[0]!.subject,state_version:0,action:'read' as const}));
    const [first,second,third,fourth]=decisions;
    const repo=new AgentAttentionRepository(db.pool);
    await repo.writeReads(user,[first!,second!]);
    await changeReadState(db.pool,user,{...first!,action:'unread',state_version:1});
    const changed=await repo.writeReads(user,[{...first!,state_version:1},{...second!,state_version:1},
      third!,{...fourth!,state_version:1}]);
    expect(changed.map(row=>row.work_source_id).sort()).toEqual([second!.identity.source_id,third!.identity.source_id].sort());
    const rows=await repo.readStatesForRuns(user,undefined,[]);
    expect(rows).toHaveLength(3);
    expect(rows.find(row=>row.work_source_id===first!.identity.source_id)).toMatchObject({manual_unread:true,state_version:2});
  });
  it('preserves manual unread against an old effect until a new read decision',async()=>{
    const base=await request(); const read=await changeReadState(db.pool,user,base);
    const unread=await changeReadState(db.pool,user,{...base,state_version:read.state_version,action:'unread'});
    await expect(changeReadState(db.pool,user,{...base,state_version:read.state_version})).rejects.toMatchObject({statusCode:409});
    expect(unread.manual_unread).toBe(true);
    expect((await changeReadState(db.pool,user,{...base,state_version:unread.state_version})).unread).toBe(false);
  });
  it('cannot consume a new attempt with an older callback or an older read',async()=>{
    const base=await request();
    await changeReadState(db.pool,user,base);expect((await page({view:'history'})).items[0]!.unread).toBe(false);
    base.state_version=1;
    await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
      VALUES($1,$2,$3,2,'succeeded',now(),now(),now())`,[randomUUID(),space,base.identity.source_id]);
    await expect(changeReadState(db.pool,user,base)).rejects.toMatchObject({statusCode:409});
    expect((await page()).items[0]!.unread).toBe(true);
  });
  it('keeps an old active Run among large history, with full counts and disjoint cursor pages',async()=>{
    const old=new Date(Date.parse(now)-10*86400000).toISOString();const active=await run('running',old);
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at)
      SELECT gen_random_uuid(),space_id,agent_id,agent_version_id,run_type,trigger_origin,'succeeded',mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,created_at
      FROM runs CROSS JOIN generate_series(1,130) WHERE id=$1`,[active]);
    expect((await page()).items.map(i=>i.identity.source_id)).toEqual([active]);
    const first=await page({view:'history',limit:50});expect(first.counts.idle).toBe(130);expect(first.items).toHaveLength(50);
    const second=await page({view:'history',limit:50,cursor:first.next_cursor});expect(second.counts).toEqual(first.counts);
    expect(second.items.some(i=>first.items.some(j=>j.work_key===i.work_key))).toBe(false);
    expect((await page({view:'history',group:'working'})).counts.idle).toBe(130);
  });
  it('read does not extend retention, while manual unread brings history back',async()=>{
    const old=new Date(Date.parse(now)-2*86400000).toISOString();await run('succeeded',old);
    expect((await page()).items).toHaveLength(0);const item=(await page({view:'history'})).items[0]!;
    const base={identity:item.identity,space_id:space,subject:item.read_states[0]!.subject,state_version:0,action:'unread' as const};
    await changeReadState(db.pool,user,base);expect((await page()).items).toHaveLength(1);
    await changeReadState(db.pool,user,{...base,state_version:1,action:'read'});expect((await page()).items).toHaveLength(0);
    expect((await page({view:'history'})).items[0]!.last_activity_at).toBe(old);
  });
  it('never resurrects removed sources or revoked memberships from read state',async()=>{
    const base=await request();await changeReadState(db.pool,user,base);
    await db.pool.query(`UPDATE space_memberships SET status='revoked' WHERE user_id=$1`,[user]);
    expect((await page()).items).toHaveLength(0);
    await expect(changeReadState(db.pool,user,{...base,state_version:1})).rejects.toMatchObject({statusCode:403});
    await db.pool.query(`UPDATE space_memberships SET status='active' WHERE user_id=$1`,[user]);
    await db.pool.query(`DELETE FROM runs WHERE id=$1`,[base.identity.source_id]);expect((await page()).items).toHaveLength(0);
  });
  it('distinguishes mine from all_visible and rejects a forged Space',async()=>{
    const base=await request(); const other=randomUUID();
    await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES($1,'Other','active',$2,'system',now(),now())`,[other,`${other}@test.invalid`]);
    await db.pool.query(`UPDATE runs SET owner_user_id=$1`,[other]);expect((await page()).items).toHaveLength(0);
    expect((await page({scope:'all_visible'})).items[0]!.mine).toBe(false);
    await expect(changeReadState(db.pool,user,{...base,space_id:randomUUID()})).rejects.toMatchObject({statusCode:403});
  });
});

describe('visibility, grouping and HTTP contracts',()=>{
  it('withholds a private Room even from a Space owner until current roster membership is present',async()=>{
    const id=await run();const room=randomUUID(),session=randomUUID();
    await db.pool.query(`INSERT INTO rooms(id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'Private','active',now(),now())`,[room,space,project,user]);
    await db.pool.query(`INSERT INTO sessions(id,space_id,room_id,project_id,title,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'Private thread','active',now(),now())`,[session,space,room,project]);
    await db.pool.query(`UPDATE runs SET session_id=$2,project_id=$3 WHERE id=$1`,[id,session,project]);
    await seedReplies(db.pool,[id]);
    expect((await page({scope:'all_visible'})).items).toHaveLength(0);
    await db.pool.query(`INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'owner','active',now(),now())`,[randomUUID(),space,room,user]);
    const item=(await page()).items[0]!;expect(item.identity).toEqual({kind:'session',source_id:session});
    expect(item.project_name).toBe('Research');
    await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:item.read_states[0]!.subject,state_version:0,action:'unread'});
    await db.pool.query(`UPDATE room_user_members SET status='removed' WHERE room_id=$1`,[room]);
    expect((await page({scope:'all_visible'})).items).toHaveLength(0);
  });
  it('Task execution overrides a direct Session while unrelated Sessions stay independent',async()=>{
    const id=await run();const task=randomUUID(),session=randomUUID();
    const row=(await db.pool.query(`SELECT agent_id FROM runs WHERE id=$1`,[id])).rows[0]!;
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'active',now(),now())`,[session,space,user,row.agent_id]);
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`,[id,session]);
    await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
      VALUES($1,$2,$3,'Review work','waiting_for_review',$4,$4,now(),now())`,[task,space,project,user]);
    await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at)
      VALUES($1,$2,$3,$4,'review',now())`,[randomUUID(),space,task,id]);
    const item=(await page()).items[0]!;expect(item.identity).toEqual({kind:'task',source_id:task});
    expect(item.project_name).toBe('Research');
    expect(item.group).toBe('needs_you');expect(item.runs[0]!.task_run_role).toBe('review');
    for(const read of item.read_states) await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:read.subject,state_version:0,action:'read'});
    expect((await page()).items[0]!.group).toBe('needs_you');
    expect((await db.pool.query(`SELECT status FROM tasks WHERE id=$1`,[task])).rows[0]!.status).toBe('waiting_for_review');
  });
  it('a summary-only Run cannot leak question, error, or conversation subjects',async()=>{
    const id=await run();const other=randomUUID();
    await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES($1,'Other','active',$2,'system',now(),now())`,[other,`${other}@test.invalid`]);
    await db.pool.query(`UPDATE space_memberships SET role='member' WHERE user_id=$1`,[user]);
    await db.pool.query(`UPDATE runs SET owner_user_id=$2,access_level='summary',error_json='{"authorization_request_id":"private"}' WHERE id=$1`,[id,other]);
    const item=(await page({scope:'all_visible'})).items[0]!;
    expect(item.access_level).toBe('summary');expect(item.reasons).toEqual([]);
    expect(item.unread_session_ids).toEqual([]);
    expect(item.runs[0]!.agent_name).toBeNull();
    expect(item.runs[0]!.turn_state).toBeNull();expect(item.read_states.every(s=>s.subject.kind==='run_result')).toBe(true);
  });
  it('counts only visible children without disclosing hidden member totals',async()=>{
    const a=await run(),b=await run();const session=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,title,status,created_at,updated_at)
      VALUES($1,$2,$3,'Shared work','active',now(),now())`,[session,space,user]);
    await db.pool.query(`UPDATE runs SET session_id=$1 WHERE id=ANY($2::varchar[])`,[session,[a,b]]);
    const other=randomUUID();await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES($1,'Other','active',$2,'system',now(),now())`,[other,`${other}@test.invalid`]);
    await db.pool.query(`UPDATE space_memberships SET role='member' WHERE user_id=$1`,[user]);
    await db.pool.query(`UPDATE runs SET owner_user_id=$2,visibility='private' WHERE id=$1`,[b,other]);
    const result=await page();expect(result.items).toHaveLength(1);expect(result.items[0]!.visible_run_count).toBe(1);
    expect(result.items[0]!.runs.map(r=>r.run_id)).toEqual([a]);
  });
  it('fetches across active Space memberships and filters each source independently',async()=>{
    await run();const space2=randomUUID(),owner2=randomUUID(),project2=randomUUID();
    await seedSpaceOwnerProject(db.pool,{space:space2,owner:owner2,project:project2});
    const id=randomUUID();await seedRun(db.pool,{id,space:space2,owner:owner2,agent:randomUUID(),version:randomUUID()});
    await db.pool.query(`UPDATE runs SET instructed_by_user_id=$2,status='running' WHERE id=$1`,[id,user]);
    expect((await page({scope:'all_visible'})).items).toHaveLength(1);
    await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at)
      VALUES($1,$2,$3,'member','active',now(),now())`,[randomUUID(),space2,user]);
    expect((await page()).items).toHaveLength(2);
    expect((await page({space_id:space2})).items[0]!.identity.source_id).toBe(id);
    expect((await page({space_id:space})).items).toHaveLength(1);
  });
  it('keeps queued/resource and authorization waits separate from executing work',async()=>{
    const queued=await run('queued');await run('waiting_for_review');
    await db.pool.query(`UPDATE runs SET output_json='{"waiting_for_quota":{}}' WHERE id=$1`,[queued]);
    const result=await page();expect(result.counts.waiting).toBe(1);expect(result.counts.needs_you).toBe(1);
    expect(result.items.find(i=>i.identity.source_id===queued)!.reasons[0]).toMatchObject({kind:'resource',code:'waiting_for_quota'});
  });
  it('projects a dependency wait without personal responsibility and shows working after the wait clears',async()=>{
    const dependency=await run('running'), id=await run('waiting_for_dependency');
    await db.pool.query(`UPDATE runs SET output_json=jsonb_build_object('waiting_for_results',
      jsonb_build_object('scope','run_ids','depends_on_run_ids',$2::jsonb)) WHERE id=$1`,[id,JSON.stringify([dependency])]);
    const waiting=await page();
    const item=waiting.items.find(work=>work.identity.source_id===id)!;
    expect(item.group).toBe('waiting');
    expect(waiting.counts).toMatchObject({waiting:1,working:1,needs_you:0});
    expect(item.responsible).toEqual({kind:null,id:null,display_name:null});
    expect(item.reasons).toEqual([{kind:'resource',run_id:id,code:'run_ids',dependency_run_ids:[dependency]}]);
    await db.pool.query(`UPDATE runs SET status='running',output_json=NULL WHERE id=$1`,[id]);
    const resumed=await page();
    expect(resumed.items.find(work=>work.identity.source_id===id)).toMatchObject({group:'working',reasons:[],responsible:{kind:null,id:null}});
    expect(resumed.counts).toMatchObject({waiting:0,working:2,needs_you:0});
  });
});

describe('question causality and exact reading',()=>{
  it.each(['succeeded', 'degraded'])('keeps the same Agent’s two Sessions independent while its %s question still needs an answer',async status=>{
    const asking=await run(status), working=randomUUID(), first=randomUUID(), second=randomUUID(), question=randomUUID();
    const {agent_id}=(await db.pool.query(`SELECT agent_id FROM runs WHERE id=$1`,[asking])).rows[0]!;
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,agent_id,title,status,created_at,updated_at)
      VALUES($1,$3,$4,$5,'Question thread','active',now(),now()),($2,$3,$4,$5,'Working thread','active',now(),now())`,[first,second,space,user,agent_id]);
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`,[asking,first]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,$4,'assistant','Which input should I use?','{"awaiting_answer":true}',1,'/',$5,now())`,[question,space,first,agent_id,asking]);
    await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`,[first,question]);
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,
      created_at,updated_at,execution_kind,session_id)
      SELECT $1,space_id,agent_id,agent_version_id,run_type,trigger_origin,'running',mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,
      now(),now(),execution_kind,$2 FROM runs WHERE id=$3`,[working,second,asking]);
    const result=await page();
    expect(result.items).toHaveLength(2);
    expect(result.counts).toMatchObject({needs_you:1,working:1});
    expect(result.items.find(item=>item.identity.source_id===first)).toMatchObject({identity:{kind:'session',source_id:first},group:'needs_you',
      reasons:[expect.objectContaining({kind:'awaiting_answer',message_id:question,agent_id})]});
    expect(result.items.find(item=>item.identity.source_id===second)).toMatchObject({identity:{kind:'session',source_id:second},group:'working',
      runs:[expect.objectContaining({run_id:working,agent_id})]});
  });
  it('reading a question or a failed send cannot close it; a durable dispatch on the visible branch does',async()=>{
    const id=await run();const session=randomUUID(),question=randomUUID(),reply=randomUUID();
    const row=(await db.pool.query(`SELECT agent_id FROM runs WHERE id=$1`,[id])).rows[0]!;
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'active',now(),now())`,[session,space,user,row.agent_id]);
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`,[id,session]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,$4,'assistant','Question','{"awaiting_answer":true}',1,'/',$5,now())`,[question,space,session,row.agent_id,id]);
    await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`,[session,question]);
    const item=(await page()).items[0]!;expect(item.group).toBe('needs_you');
    await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:item.read_states[0]!.subject,state_version:0,action:'read'});
    expect((await page()).items[0]!.group).toBe('needs_you');
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,user_id,role,content,parent_message_id,path_depth,branch_path,created_at)
      VALUES($1,$2,$3,$4,'user','Answer',$5,2,'/',now())`,[reply,space,session,user,question]);
    await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`,[session,reply]);
    expect((await page()).items[0]!.group).toBe('needs_you');
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,
      created_at,updated_at,execution_kind,session_id,model_override_json)
      SELECT $1,space_id,agent_id,agent_version_id,run_type,trigger_origin,'queued',mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,
      now(),now(),execution_kind,session_id,jsonb_build_object('chat_turn',jsonb_build_object('user_message_id',$2::text))
      FROM runs WHERE id=$3`,[randomUUID(),reply,id]);
    expect((await page()).items[0]!.reasons.some(r=>r.kind==='awaiting_answer')).toBe(false);
  });
  it('reading an older result leaves a newer result of the same work unread',async()=>{
    const earlier=new Date(Date.parse(now)-60_000).toISOString();
    const a=await run('succeeded',earlier),b=await run(),session=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
    await seedFailedTurns(db.pool,{space,session,user,runs:[a,b]});
    const item=(await page()).items[0]!;expect(item.read_states).toHaveLength(2);
    const older=item.read_states.find(r=>r.subject.kind==='run_result'&&r.subject.run_id===a)!;
    await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:older.subject,state_version:0,action:'read'});
    const next=(await page()).items[0]!;expect(next.unread).toBe(true);
    expect(next.read_states.filter(r=>r.unread).map(r=>r.subject.kind==='run_result'&&r.subject.run_id)).toEqual([b]);
  });
  it('reading the newest result reads earlier results of the same work, while manual unread and later results keep their own state',async()=>{
    const earlier=new Date(Date.parse(now)-60_000).toISOString(),later=new Date(Date.parse(now)+60_000).toISOString();
    const a=await run('succeeded',earlier),b=await run(),session=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
    await seedFailedTurns(db.pool,{space,session,user,runs:[a,b]});
    const item=(await page()).items[0]!;
    const subjectOf=(work:typeof item,id:string)=>work.read_states.find(r=>r.subject.kind==='run_result'&&r.subject.run_id===id)!;
    // Reading only the newest reply is enough: the older one was never written, yet it is no longer unread.
    await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:subjectOf(item,b).subject,state_version:0,action:'read'});
    let next=(await page()).items[0]!;expect(next.unread).toBe(false);expect(next.group).toBe('idle');
    expect(subjectOf(next,a)).toMatchObject({unread:false,read_at:null,state_version:0});
    // A manual unread on the older subject is an explicit decision the watermark does not override.
    await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:subjectOf(item,a).subject,state_version:0,action:'unread'});
    next=(await page()).items[0]!;expect(next.unread).toBe(true);expect(subjectOf(next,a)).toMatchObject({unread:true,manual_unread:true});
    // A result newer than the latest confirmed read stays unread.
    const c=await run('succeeded',later);await seedFailedTurns(db.pool,{space,session,user,runs:[c]});
    next=(await page()).items[0]!;expect(subjectOf(next,c).unread).toBe(true);expect(subjectOf(next,b).unread).toBe(false);
  });
});

describe('read cursor across surfaces',()=>{
  const minute=60_000;
  async function sessionWith(...runIds:string[]) {
    const session=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
    await db.pool.query(`UPDATE runs SET session_id=$1 WHERE id=ANY($2::varchar[])`,[session,runIds]);
    return session;
  }
  const failedTurns=async(...runs:string[])=>{const session=await sessionWith(...runs);await seedFailedTurns(db.pool,{space,session,user,runs});return session;};
  const ownReply=(session:string,at:string,who=user)=>seedConversationMessages(db.pool,{space,session,
    messages:[{id:randomUUID(),role:'user',userId:who,content:'Thanks',metadata:{},createdAt:at}]});
  const resultOf=(item:Awaited<ReturnType<typeof page>>['items'][number],id:string)=>item.read_states.find(r=>r.subject.kind==='run_result'&&r.subject.run_id===id)!;
  async function postMergeNotice(session: string, runId: string, change: string, outcome: WorkspaceIntegrationNotice['outcome']) {
    const details: WorkspaceIntegrationNotice = {
      schema_version:'workspace_integration_notice.v1', run_id:runId, change_set_id:change,
      integration_id:randomUUID(), attempt_id:randomUUID(), target_ref:'refs/heads/dev', outcome,
      reason:null, repair_status:'not_needed', verification_status:outcome==='integrated'?'passed':'not_run',
      checks_passed:0, checks_failed:0, candidate_ready:true, preserved:outcome!=='integrated',
    };
    const message = await new PgSessionRepository(db.pool).addExecutionSystemEvent(space,user,session,{
      event:'workspace_integration', eventKey:randomUUID(), content:'Workspace integration update', details,
    });
    expect(message).not.toBeNull();
    return message!.id;
  }
  it('reads a background merge through its displayed conversation notice and keeps silent attempts in history',async()=>{
    const merged=await run(), failed=await run('failed'), session=await sessionWith(merged,failed), change=randomUUID();
    await db.pool.query(`UPDATE runs SET trigger_origin='continuation',
      contract_snapshot_json=jsonb_build_object('workspace_merge_change_set_id',$2::text) WHERE id=ANY($1::varchar[])`,[[merged,failed],change]);
    await db.pool.query(`UPDATE run_attempts SET ended_at=$2 WHERE run_id=$1`,[failed,now]);
    const progress=await postMergeNotice(session,merged,change,'repair_started');
    const notice=await postMergeNotice(session,merged,change,'integrated');
    const unrelated=await postMergeNotice(session,merged,randomUUID(),'failed');
    const before=(await page()).items[0]!;
    expect(before).toMatchObject({unread:true,group:'recently_finished',unread_session_ids:[session]});
    expect(before.runs.map(member=>member.run_id)).toEqual(expect.arrayContaining([merged,failed]));
    expect(before.read_states).toEqual([expect.objectContaining({subject:expect.objectContaining({kind:'message',message_id:notice}),unread:true})]);
    expect([...(await readAttentionSnapshot(db.pool,user)).signals.values()].map(({notice})=>notice.kind)).toEqual(['finished']);
    expect(await recordViews(db.pool,user,{space_id:space,session_id:session,message_ids:[progress,unrelated]})).toMatchObject({read_count:0});
    expect((await page()).items[0]!.unread).toBe(true);
    expect(await recordViews(db.pool,user,{space_id:space,session_id:session,message_ids:[notice]})).toMatchObject({read_count:1});
    expect((await page()).items[0]).toMatchObject({unread:false,group:'idle',unread_session_ids:[]});
  });
  it('keeps an exact legacy merge result read when switching to the already posted conversation notice',async()=>{
    const merged=await run(), session=await sessionWith(merged), change=randomUUID();
    const notice=await postMergeNotice(session,merged,change,'integrated');
    // As it was read when the Run's own result still stood in for its notice.
    const version=(await loadRunTurn(db.pool,{spaceId:space,runId:merged,viewerUserId:user}))!.result_version!;
    await new AgentAttentionRepository(db.pool).writeReads(user,[{identity:{kind:'session',source_id:session},space_id:space,
      subject:{kind:'run_result',schema_version:1,run_id:merged,...version},state_version:0,action:'read'}]);
    await db.pool.query(`UPDATE runs SET trigger_origin='continuation',
      contract_snapshot_json=jsonb_build_object('workspace_merge_change_set_id',$2::text) WHERE id=$1`,[merged,change]);
    expect((await page()).items[0]).toMatchObject({unread:false,group:'idle',read_states:[{
      subject:{kind:'message',message_id:notice},unread:false,state_version:0,
    }]});
  });
  it('the person’s own reply reads the results before it on any surface, not the ones after',async()=>{
    const earlier=new Date(Date.parse(now)-minute).toISOString(),later=new Date(Date.parse(now)+minute).toISOString(),latest=new Date(Date.parse(now)+2*minute).toISOString();
    const a=await run('succeeded',earlier),b=await run(),session=await failedTurns(a,b);
    expect((await page()).items[0]!.unread).toBe(true);
    await ownReply(session,later);
    let item=(await page()).items[0]!;expect(item.unread).toBe(false);expect(item.group).toBe('idle');
    expect(resultOf(item,a)).toMatchObject({unread:false,read_at:null,state_version:0});
    const c=await run('succeeded',latest);await seedFailedTurns(db.pool,{space,session,user,runs:[c]});
    item=(await page()).items[0]!;expect(item.unread).toBe(true);expect(resultOf(item,c).unread).toBe(true);expect(resultOf(item,b).unread).toBe(false);
  });
  it('another person’s reply and a reply before the result read nothing',async()=>{
    const other=randomUUID();await seedSpaceOwnerProject(db.pool,{space:randomUUID(),owner:other,project:randomUUID()});
    const a=await run(),session=await failedTurns(a);
    await ownReply(session,new Date(Date.parse(now)+minute).toISOString(),other);
    await ownReply(session,new Date(Date.parse(now)-minute/2).toISOString());
    expect((await page()).items[0]!.unread).toBe(true);
  });
  it('a manual unread survives an earlier own reply and yields to a later one',async()=>{
    const a=await run('succeeded',new Date(Date.parse(now)-2*minute).toISOString()),session=await failedTurns(a);
    const item=(await page()).items[0]!;
    await ownReply(session,new Date(Date.parse(now)-minute).toISOString());
    expect((await page()).items[0]!.unread).toBe(false);
    await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:resultOf(item,a).subject,state_version:0,action:'unread'});
    expect((await page()).items[0]!).toMatchObject({unread:true});
    await ownReply(session,new Date(Date.now()+minute).toISOString());
    expect((await page()).items[0]!).toMatchObject({unread:false});
    expect(resultOf((await page()).items[0]!,a).manual_unread).toBe(false);
  });
  it('reading or replying in one Session of a Task work leaves another Session\'s reply unread',async()=>{
    const task=randomUUID(),earlier=new Date(Date.parse(now)-minute).toISOString(),later=new Date(Date.parse(now)+minute).toISOString();
    await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
      VALUES($1,$2,$3,'Two conversations','in_progress',$4,$4,now(),now())`,[task,space,project,user]);
    const replies:string[]=[],sessions:string[]=[];
    for(const at of [earlier,now]) {
      const id=await run('succeeded',at),session=await sessionWith(id),message=randomUUID();
      await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())`,[randomUUID(),space,task,id]);
      await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
        SELECT $1,$2,$3,agent_id,'assistant','Reply','{}',1,'/',id,$5 FROM runs WHERE id=$4`,[message,space,session,id,at]);
      await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`,[session,message]);
      replies.push(message);sessions.push(session);
    }
    const unread=async()=>(await page()).items[0]!.read_states.filter(r=>r.unread).map(r=>r.subject.kind==='message'&&r.subject.message_id);
    expect((await page()).items[0]!.identity).toEqual({kind:'task',source_id:task});
    expect((await unread()).sort()).toEqual([...replies].sort());
    expect((await page()).items[0]!.unread_session_ids).toEqual([...sessions].sort());
    await recordViews(db.pool,user,{space_id:space,session_id:sessions[1]!,message_ids:[replies[1]!]});
    expect(await unread()).toEqual([replies[0]]);
    expect((await page()).items[0]!.unread_session_ids).toEqual([sessions[0]]);
    await ownReply(sessions[1]!,later);
    expect(await unread()).toEqual([replies[0]]);
    await ownReply(sessions[0]!,later);
    expect(await unread()).toEqual([]);
    expect((await page()).items[0]!.unread_session_ids).toEqual([]);
  });
  it('records the exact displayed fallback result and returns the older results read through it', async () => {
    const earlier = new Date(Date.parse(now) - 60_000).toISOString();
    const older = await run('failed', earlier);
    const latest = await run('failed', now);
    const session = await failedTurns(older, latest);
    const version = (await loadRunTurn(db.pool, { spaceId: space, runId: latest, viewerUserId: user }))?.result_version;
    expect(version).toBeDefined();
    const report = { space_id: space, session_id: session, message_ids: [], run_results: [{ ...version!, run_id: latest }] };
    expect(await recordViews(db.pool, user, {
      ...report, run_results: [{ ...report.run_results[0]!, attempt_id: randomUUID() }],
    })).toEqual({ read_count: 0, read_states: [] });
    expect((await page()).items[0]!.unread_session_ids).toEqual([session]);
    const receipt = await recordViews(db.pool, user, report);
    expect(receipt.read_count).toBe(1);
    expect(receipt.read_states).toEqual([
      expect.objectContaining({ subject: expect.objectContaining({ run_id: latest }), unread: false, state_version: 1 }),
      expect.objectContaining({ subject: expect.objectContaining({ run_id: older }), unread: false, state_version: 0 }),
    ]);
    expect(await recordViews(db.pool, user, report)).toEqual({ ...receipt, read_count: 0 });
    expect((await loadWorks(db.pool, user))[0]).toMatchObject({ unread: false, unread_session_ids: [] });
  });
  it.each([false,true])('view reports return exact confirmed states for ordered manual unread, including Task-owned conversations (task=%s)',async taskOwned=>{
    const asking=await run(),session=await sessionWith(asking),message=randomUUID();
    const {agent_id}=(await db.pool.query(`SELECT agent_id FROM runs WHERE id=$1`,[asking])).rows[0]!;
    await db.pool.query(`UPDATE sessions SET agent_id=$2 WHERE id=$1`,[session,agent_id]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,$4,'assistant','The report is ready.','{}',1,'/',$5,$6)`,[message,space,session,agent_id,asking,now]);
    await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`,[session,message]);
    if(taskOwned) {
      const task=randomUUID();
      await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
        VALUES($1,$2,$3,'Conversation task','in_progress',$4,$4,now(),now())`,[task,space,project,user]);
      await db.pool.query(`INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at)
        VALUES($1,$2,$3,$4,'executes',now())`,[randomUUID(),space,task,asking]);
    }
    let item=(await page()).items[0]!;
    expect(item.read_states.map(r=>r.subject.kind)).toEqual(['message']);expect(item.unread).toBe(true);
    expect(await recordViews(db.pool,user,{space_id:space,session_id:session,message_ids:[randomUUID()]})).toEqual({read_count:0,read_states:[]});
    expect((await page()).items[0]!.unread).toBe(true);
    const viewed=await recordViews(db.pool,user,{space_id:space,session_id:session,message_ids:[message,randomUUID()]});
    expect(AgentAttentionViewResultSchema.parse(viewed)).toEqual({read_count:1,read_states:[{
      ...item.read_states[0]!,unread:false,state_version:1,read_at:expect.any(String)
    }]});
    item=(await page()).items[0]!;expect(item.unread).toBe(false);expect(item.read_states[0]).toMatchObject({unread:false,state_version:1});
    expect(await recordViews(db.pool,user,{space_id:space,session_id:session,message_ids:[message]})).toEqual({read_count:0,read_states:viewed.read_states});
    const decision={identity:item.identity,space_id:space,subject:viewed.read_states[0]!.subject,state_version:viewed.read_states[0]!.state_version,action:'unread' as const};
    await changeReadState(db.pool,user,decision);
    expect((await page()).items[0]!.unread).toBe(true);
    // The earlier report's response cannot silently overwrite a later decision.
    await expect(changeReadState(db.pool,user,decision)).rejects.toMatchObject({statusCode:409});
    expect((await page()).items[0]!.unread).toBe(true);
    const reopened=await recordViews(db.pool,user,{space_id:space,session_id:session,message_ids:[message]});
    expect(reopened).toMatchObject({read_count:1,read_states:[{subject:viewed.read_states[0]!.subject,state_version:3,unread:false,manual_unread:false}]});
    expect((await page()).items[0]!).toMatchObject({unread:false});
    await expect(recordViews(db.pool,user,{space_id:randomUUID(),session_id:session,message_ids:[message]})).rejects.toMatchObject({statusCode:403});
  });
});

describe('Agent attention HTTP boundary',()=>{
  it('validates inputs, uses session user and keeps item/read scopes exact',async()=>{
    await run();
    __setAuthIdentityForTests({spaceId:space,userId:user});
    const app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[agentAttentionModule]);
    try {
      const result=await app.inject({method:'GET',url:'/api/v1/me/agent-attention'});
      expect(result.statusCode).toBe(200);expect(AgentAttentionPageSchema.safeParse(result.json()).success).toBe(true);
      const item=result.json().items[0];
      expect((await app.inject({method:'GET',url:`/api/v1/me/agent-attention/item?space_id=${space}&kind=run&source_id=${item.identity.source_id}`})).statusCode).toBe(200);
      expect((await app.inject({method:'GET',url:`/api/v1/me/agent-attention/item?space_id=${randomUUID()}&kind=run&source_id=${item.identity.source_id}`})).statusCode).toBe(404);
      const input={identity:item.identity,space_id:space,subject:item.read_states[0].subject,state_version:0,action:'read'};
      expect((await app.inject({method:'PATCH',headers:{'idempotency-key':randomUUID()},url:'/api/v1/me/agent-attention/read-state',payload:{...input,user_id:user}})).statusCode).toBe(422);
      const patched=await app.inject({method:'PATCH',headers:{'idempotency-key':randomUUID()},url:'/api/v1/me/agent-attention/read-state',payload:input});
      expect(patched.statusCode,patched.body).toBe(200);
      const conflict=await app.inject({method:'PATCH',headers:{'idempotency-key':randomUUID()},url:'/api/v1/me/agent-attention/read-state',payload:input});
      expect(conflict.statusCode).toBe(409);expect(conflict.json().error.metadata.current.state_version).toBe(1);
      const view={space_id:space,session_id:randomUUID(),message_ids:[randomUUID()]};
      expect((await app.inject({method:'POST',headers:{'idempotency-key':randomUUID()},url:'/api/v1/me/agent-attention/views',payload:{...view,user_id:user}})).statusCode).toBe(422);
      expect((await app.inject({method:'POST',headers:{'idempotency-key':randomUUID()},url:'/api/v1/me/agent-attention/views',payload:{...view,message_ids:[]}})).statusCode).toBe(422);
      const viewed=await app.inject({method:'POST',headers:{'idempotency-key':randomUUID()},url:'/api/v1/me/agent-attention/views',payload:view});
      expect(viewed.statusCode,viewed.body).toBe(200);expect(viewed.json().data).toEqual({space_id:space,session_id:view.session_id,read_count:0,read_states:[]});
      for(const suffix of ['?limit=101','?user_id=x','?cursor=bad','?since=2026-01-01T00:00:00Z']) {
        expect((await app.inject({method:'GET',url:'/api/v1/me/agent-attention'+suffix})).statusCode).toBe(422);
      }
      expect((await app.inject({method:'GET',url:'/api/v1/me/agent-attention/stream'})).statusCode).toBe(404);
    } finally {await app.close();}
  });
});

describe('retention boundaries and query plans',()=>{
  it('retains exactly 24h read results and uses the result date for old Runs with new results',async()=>{
    const boundary=new Date(Date.parse(now)-86400000).toISOString();const older=new Date(Date.parse(boundary)-1).toISOString();
    const a=await run('succeeded',boundary);const b=await run('succeeded',older);
    const session=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at)
      VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
    await db.pool.query('UPDATE runs SET session_id=$2 WHERE id=$1',[a,session]);
    await seedReplies(db.pool,[a]);
    await db.pool.query(`INSERT INTO agent_attention_baselines(user_id,enabled_at) VALUES($1,$2)`,[user,now]);
    expect((await page()).items.map(i=>i.identity.source_id)).toContain(session);
    expect((await page()).items.map(i=>i.identity.source_id)).not.toContain(b);
    for(const item of (await page({view:'history'})).items) {
      await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:item.read_states[0]!.subject,state_version:0,action:'read'});
    }
    expect((await page()).items.map(i=>i.identity.source_id)).toEqual([session]);
    await db.pool.query(`UPDATE run_attempts SET ended_at=$2 WHERE run_id=$1`,[b,now]);
    expect((await page()).items.find(i=>i.identity.source_id===b)!.unread).toBe(true);
  });
  it('records real source and complete eligible/count/page EXPLAIN plans on a thousand-row history',async()=>{
    const id=await run('running',new Date(Date.parse(now)-3*86400000).toISOString());
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at)
      SELECT gen_random_uuid(),space_id,agent_id,agent_version_id,run_type,trigger_origin,'succeeded',mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,created_at
      FROM runs CROSS JOIN generate_series(1,1000) WHERE id=$1`,[id]);
    const plans: Array<{name:string;rows:number;planning_ms:number;execution_ms:number;shared_hits:number}> = [];
    // Observes real PostgreSQL calls; no query result or database behavior is faked.
    const measured: import('../src/modules/routeUtils/common.js').Queryable={
      async query<Row>(sql:string,params?:readonly unknown[]) {
        if(sql.includes('WITH readable') || sql.includes('WITH candidates')) {
          const explained=await db.pool.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,[...(params??[])]);
          const plan=explained.rows[0]['QUERY PLAN'][0];
          plans.push({name:sql.includes('WITH readable')?'authorized source':'eligible/count/page',rows:plan.Plan['Actual Rows'],
            planning_ms:plan['Planning Time'],execution_ms:plan['Execution Time'],shared_hits:plan.Plan['Shared Hit Blocks']});
        }
        const result=await db.pool.query(sql,[...(params??[])]);
        return {rows:result.rows as Row[],rowCount:result.rowCount};
      },
    };
    const repo=new AgentAttentionRepository(measured);
    const items=await loadWorks(measured,user);
    const result=await repo.page(items.map(i=>boundWork(i)),AgentAttentionQuerySchema.parse({view:'history'}),now);
    expect(result.counts.idle).toBe(1000);expect(result.counts.working).toBe(1);expect(plans).toHaveLength(2);
    console.info('Agent attention EXPLAIN',JSON.stringify(plans));
  });
});

describe('bounded subjects and durable source revisions',()=>{
  it('paginates children without capping visible counts or acknowledging unseen results',async()=>{
    const id=await run(),session=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`,[id,session]);
    await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at,session_id)
      SELECT gen_random_uuid(),space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at-g*interval '1 second',session_id
      FROM runs CROSS JOIN generate_series(1,104) g WHERE id=$1`,[id]);
    await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
      SELECT gen_random_uuid(),space_id,id,1,status,ended_at,created_at,updated_at FROM runs WHERE session_id=$1 AND id<>$2`,[session,id]);
    const turns=(await db.pool.query<{id:string}>('SELECT id FROM runs WHERE session_id=$1',[session])).rows.map(row=>row.id);
    await seedFailedTurns(db.pool,{space,session,user,runs:turns});
    const full=(await loadWorks(db.pool,user))[0]!;const first=boundWork(full);expect(first.visible_run_count).toBe(105);
    expect(first.runs).toHaveLength(100);expect(first.read_states).toHaveLength(100);
    const second=boundWork(full,first.runs_next_cursor!);expect(second.runs).toHaveLength(5);expect(second.read_states).toHaveLength(5);
    expect(second.runs_next_cursor).toBeNull();
    // Distinct result times: reading the oldest acknowledges nothing else; the
    // newest is the Session's chat cursor and reads the older replies before it.
    const byTime=(await db.pool.query(`SELECT id FROM runs WHERE session_id=$1 ORDER BY ended_at`,[session])).rows.map(r=>r.id as string);
    const subjectOf=(id:string)=>full.read_states.find(s=>s.subject.kind==='run_result'&&s.subject.run_id===id)!.subject;
    await changeReadState(db.pool,user,{identity:first.identity,space_id:space,subject:subjectOf(byTime[0]!),state_version:0,action:'read'});
    expect((await loadWorks(db.pool,user))[0]!.read_states.filter(s=>s.unread)).toHaveLength(104);
    await changeReadState(db.pool,user,{identity:first.identity,space_id:space,subject:subjectOf(byTime[1]!),state_version:0,action:'read'});
    expect((await loadWorks(db.pool,user))[0]!.read_states.filter(s=>s.unread)).toHaveLength(103);
    await expect(Promise.resolve().then(()=>boundWork(full,Buffer.from('{"offset":100,"key":"forged"}').toString('base64url')))).rejects.toMatchObject({statusCode:422});
  });
  it('splits work-level subjects beyond the wire cap across child pages',async()=>{
    await run();const full=(await loadWorks(db.pool,user))[0]!;
    // Not from projectWorks: everything is work-level, so only the cap bounds a page.
    const states=Array.from({length:250},(_,i)=>({...full.read_states[0]!,subject:{kind:'task' as const,schema_version:1 as const,task_id:`task-${i}`,revision:'r'}}));
    const synthetic={...full,runs:[],read_states:states};
    const sizes:number[]=[];let cursor:string|undefined;
    do { const next=boundWork(synthetic,cursor);sizes.push(next.read_states.length);cursor=next.runs_next_cursor??undefined; } while(cursor);
    expect(sizes).toEqual([100,100,50]);
  });
  it('heartbeat and output-token updates do not invent a new result or business activity',async()=>{
    const base=await request();const before=(await page()).items[0]!;await changeReadState(db.pool,user,base);
    await db.pool.query(`UPDATE runs SET output_json='{"heartbeat":true,"tokens":900}',updated_at=now()+interval '3 hours' WHERE id=$1`,[base.identity.source_id]);
    const item=(await page({view:'history'})).items[0]!;expect(item.unread).toBe(false);expect(item.last_activity_at).toBe(before.last_activity_at);
    expect(item.read_states[0]!.subject).toEqual(base.subject);
  });
  it('pending proposals stay business-pending after their subject is read',async()=>{
    const id=await run(),proposal=randomUUID();
    await db.pool.query(`INSERT INTO proposals(id,space_id,created_by_run_id,proposal_type,status,risk_level,urgency,title,payload_json,owner_user_id,created_at,updated_at)
      VALUES($1,$2,$3,'memory_create','pending','low','normal','Review change','{}',$4,now(),now())`,[proposal,space,id,user]);
    const item=(await page()).items[0]!;expect(item.group).toBe('needs_you');
    const subject=item.read_states.find(s=>s.subject.kind==='proposal')!;
    await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:subject.subject,state_version:0,action:'read'});
    expect((await db.pool.query(`SELECT status FROM proposals WHERE id=$1`,[proposal])).rows[0]!.status).toBe('pending');
    expect((await page()).items[0]!.group).toBe('needs_you');
  });
});

describe('retry reading revision',()=>{
  it('an explicit Room supersession never becomes an unread fallback Run result',async()=>{
    const id=await run(),session=randomUUID(),message=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`,[id,session]);
    await db.pool.query(`INSERT INTO messages(id,space_id,session_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
      VALUES($1,$2,$3,'assistant','Replaced','{"retry_superseded":true}',1,'/',$4,now())`,[message,space,session,id]);
    await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`,[session,message]);
    const item=(await page()).items[0]!;expect(item.read_states).toEqual([]);expect(item.unread).toBe(false);
    expect(item.runs[0]!.retry_superseded).toBe(true);
  });
  it('keeps retry_superseded when the same Run later writes a visible assistant reply',async()=>{
    const id=await run(),session=randomUUID(),superseded=randomUUID(),late=randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,created_at,updated_at) VALUES($1,$2,$3,'active',now(),now())`,[session,space,user]);
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`,[id,session]);
    // Current schema uniquely indexes one assistant row per Run. Drop that index
    // only for this cloned database so the mixed superseded+visible case is
    // asserted from the query, not from an assumption that a late reply cannot land.
    await db.pool.query(`DROP INDEX uq_messages_assistant_run`);
    try {
      await db.pool.query(`INSERT INTO messages(id,space_id,session_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
        VALUES($1,$2,$3,'assistant','Replaced','{"retry_superseded":true}',1,'/',$4,now())`,[superseded,space,session,id]);
      await db.pool.query(`INSERT INTO messages(id,space_id,session_id,role,content,metadata_json,parent_message_id,path_depth,branch_path,run_id,created_at)
        VALUES($1,$2,$3,'assistant','Late visible','{}'::jsonb,$4,2,'/',$5,now())`,[late,space,session,superseded,id]);
      await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`,[session,late]);
      const facts=await new AgentAttentionRepository(db.pool).facts(user);
      expect(facts.runs.filter(row=>row.id===id)).toEqual([expect.objectContaining({id,retry_superseded:true,message_id:late})]);
      const item=(await page()).items[0]!;
      expect(item.runs.find(row=>row.run_id===id)?.retry_superseded).toBe(true);
    } finally {
      await db.pool.query(`UPDATE sessions SET head_message_id=NULL WHERE id=$1`,[session]);
      await db.pool.query(`DELETE FROM messages WHERE id=ANY($1::varchar[])`,[[superseded,late]]);
      await db.pool.query(`CREATE UNIQUE INDEX uq_messages_assistant_run ON messages (space_id, run_id) WHERE role = 'assistant' AND run_id IS NOT NULL`);
    }
  });
});

describe('summary blocked retention',()=>{
  it('retains an old summary-only blocked member without disclosing its private human reason',async()=>{
    const id=await run('waiting_for_review',new Date(Date.parse(now)-3*86400000).toISOString());
    const other=randomUUID();await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES($1,'Other','active',$2,'system',now(),now())`,[other,`${other}@test.invalid`]);
    await db.pool.query(`UPDATE space_memberships SET role='member' WHERE user_id=$1`,[user]);
    await db.pool.query(`UPDATE runs SET owner_user_id=$2,access_level='summary' WHERE id=$1`,[id,other]);
    const item=(await page({scope:'all_visible'})).items[0]!;expect(item.group).toBe('waiting');expect(item.reasons).toEqual([]);
    expect(item.mine).toBe(false);expect((await page()).items).toHaveLength(0);
  });
});

it('hides conversation-derived group titles after archival without hiding readable Runs or standalone group titles', async () => {
  const space = randomUUID(), user = randomUUID(), project = randomUUID();
  const room = randomUUID(), session = randomUUID(), group = randomUUID(), message = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project });
  const run = await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
  const marker = 'Human message first line used as the group title';
  await db.pool.query(`INSERT INTO rooms(id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Room','active',now(),now())`, [room,space,project,user]);
  await db.pool.query(`INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'owner','active',now(),now())`, [randomUUID(),space,room,user]);
  await db.pool.query(`INSERT INTO sessions(id,space_id,room_id,project_id,title,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,NULL,'active',now(),now())`, [session,space,room,project]);
  await db.pool.query(`INSERT INTO messages(id,space_id,session_id,user_id,role,content,metadata_json,path_depth,branch_path,created_at)
    VALUES($1,$2,$3,$4,'user',$5,'{}',1,'/',now())`, [message,space,session,user,marker]);
  await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`, [session,message]);
  await db.pool.query(`INSERT INTO agent_run_groups(id,space_id,root_run_id,manager_user_id,room_id,session_id,title,goal,status,created_at,updated_at,project_id,trigger_message_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,'Work','active',now(),now(),$8,$9)`, [group,space,run,user,room,session,marker,project,message]);
  await db.pool.query(`UPDATE runs SET session_id=$2,run_group_id=$3,project_id=$4 WHERE id=$1`, [run,session,group,project]);
  __setAuthIdentityForTests({ spaceId: space, userId: user });
  const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
  const list = () => app.inject({ method: 'GET', url: '/api/v1/me/agent-attention' });
  const detail = (kind: string, id: string) => app.inject({ method: 'GET', url: `/api/v1/me/agent-attention/item?space_id=${space}&kind=${kind}&source_id=${id}` });
  try {
    const before = await list();
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().items).toHaveLength(1);
    expect(before.json().items[0]).toMatchObject({ title: marker, identity: { kind: 'session', source_id: session } });
    expect((await detail('session', session)).json().title).toBe(marker);
    // An address of one execution resolves to the whole work that owns it, with the same content.
    expect((await detail('run', run)).json()).toEqual((await detail('session', session)).json());
    expect((await detail('run', randomUUID())).statusCode).toBe(404);

    await db.pool.query(`UPDATE sessions SET status='archived' WHERE id=$1`, [session]);
    const facts = await new AgentAttentionRepository(db.pool).facts(user);
    expect(facts.runs).toHaveLength(1);
    expect(facts.runs[0]).toMatchObject({ session_readable: false, session_title: null, group_title: null });
    const after = await list();
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json().items).toHaveLength(1);
    expect(after.json().items[0]).toMatchObject({ title: 'Agent work', identity: { kind: 'run', source_id: run } });
    expect(after.json().items[0].unread_session_ids).toEqual([]);
    expect(after.body).not.toContain(marker);
    const item = await detail('run', run);
    expect(item.statusCode, item.body).toBe(200);
    expect(item.json().title).toBe('Agent work');
    expect(item.body).not.toContain(marker);
    expect((await detail('session', session)).statusCode).toBe(404);

    await db.pool.query(`UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2`, [room,user]);
    expect((await list()).json().items).toEqual([]);
    expect((await detail('run', run)).statusCode).toBe(404);

    const standalone = await seedAttentionRun(db.pool, { space, owner: user, status: 'running' });
    const standaloneGroup = randomUUID();
    await db.pool.query(`INSERT INTO agent_run_groups(id,space_id,root_run_id,manager_user_id,title,goal,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'Independent group','Work','active',now(),now())`, [standaloneGroup,space,standalone,user]);
    await db.pool.query(`UPDATE runs SET run_group_id=$2 WHERE id=$1`, [standalone,standaloneGroup]);
    expect((await list()).json().items[0]).toMatchObject({ title: 'Independent group', identity: { kind: 'agent_group', source_id: standaloneGroup } });
    expect((await detail('agent_group', standaloneGroup)).json().title).toBe('Independent group');
  } finally { await app.close(); }
});

describe('read-receipt lock budget and workspace summary query bounds', () => {
  it('avoids source reloads under the advisory lock in recordViews while preserving cursor, CAS, replay, and revocation', async () => {
    const roomId = (await db.pool.query<{ id: string }>(
      `SELECT id FROM rooms WHERE space_id=$1 AND is_mainline=true LIMIT 1`, [space])).rows[0]!.id;
    const sessionId = randomUUID();
    const baseTime = Date.now();
    await db.pool.query(
      `INSERT INTO sessions(id,space_id,project_id,room_id,title,status,created_at,updated_at)
       VALUES($1,$2,$3,$4,'Receipt Perf','active',now(),now())`,
      [sessionId, space, project, roomId],
    );

    const baseRun = await run('succeeded');
    await db.pool.query(`UPDATE runs SET project_id=$2,session_id=$3 WHERE id=$1`, [baseRun, project, sessionId]);
    const agentId = (await db.pool.query<{ agent_id: string }>(`SELECT agent_id FROM runs WHERE id=$1`, [baseRun])).rows[0]!.agent_id;

    const messageIds: string[] = [];
    let prevMsgId: string | null = null;
    for (let i = 0; i < 6; i++) {
      const runId = i === 0 ? baseRun : randomUUID();
      const at = new Date(baseTime - (10 - i) * 60_000).toISOString();
      if (i > 0) {
        await db.pool.query(
          `INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,
            project_id,session_id,visibility,access_level,execution_kind,created_at,updated_at,ended_at)
           SELECT $1,space_id,agent_id,agent_version_id,run_type,'manual','succeeded',mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,owner_user_id,
            $2,$3,'space_shared','full','agent',$4,$4,$4 FROM runs WHERE id=$5`,
          [runId, project, sessionId, at, baseRun],
        );
        await db.pool.query(
          `INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at)
           VALUES($1,$2,$3,1,'succeeded',$4,$4,$4)`,
          [randomUUID(), space, runId, at],
        );
      } else {
        await db.pool.query(`UPDATE runs SET created_at=$2,updated_at=$2,ended_at=$2 WHERE id=$1`, [runId, at]);
        await db.pool.query(`UPDATE run_attempts SET ended_at=$2,created_at=$2,updated_at=$2 WHERE run_id=$1`, [runId, at]);
      }
      const msgId = randomUUID();
      await db.pool.query(
        `INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,parent_message_id,path_depth,branch_path,run_id,created_at)
         VALUES($1,$2,$3,$4,'assistant','Reply','{}'::jsonb,$5,$6,'/',$7,$8)`,
        [msgId, space, sessionId, agentId, prevMsgId, i + 1, runId, at],
      );
      prevMsgId = msgId;
      messageIds.push(msgId);
    }
    await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`, [sessionId, prevMsgId]);

    const grantId = randomUUID();
    await db.pool.query(`INSERT INTO content_access_grants(id,space_id,resource_type,resource_id,grantee_user_id,
      access_level,granted_by_user_id,created_at,updated_at) VALUES ($1,$2,'run',$3,$4,'full',$4,now(),now())`,
      [grantId,space,baseRun,user]);
    let afterLock = false;
    const beforeLockTags: string[] = [];
    const afterLockTags: string[] = [];
    const conn = await db.pool.connect();
    try {
      await conn.query("BEGIN");
      const observed: Queryable = {
        async query<Row>(sql: string, params?: readonly unknown[]) {
          if (sql.includes("pg_advisory_xact_lock")) afterLock = true;
          const tag = sql.includes("FROM content_access_grants WHERE space_id=$1") && sql.includes("FOR SHARE") ? "lockGrants"
            : sql.includes("WITH readable") ? "facts.runs"
            : sql.includes("WITH candidates AS MATERIALIZED") ? "targetRunIds.neighbors"
            : sql.includes("FROM agent_run_groups g JOIN runs member") ? "targetRunIds.seed"
            : sql.includes("INSERT INTO agent_attention_read_states") ? "writeRead"
            : sql.includes("FROM agent_attention_read_states") ? "readStates"
            : "other";
          (afterLock ? afterLockTags : beforeLockTags).push(tag);
          const res = await conn.query(sql, [...(params ?? [])]);
          return { rows: res.rows as Row[], rowCount: res.rowCount };
        },
      };
      const receipt = await recordViews(observed, user, {
        space_id: space,
        session_id: sessionId,
        message_ids: messageIds.slice(-3),
      });
      expect(receipt.read_count).toBe(3);
      expect(receipt.read_states).toHaveLength(6);
      expect(receipt.read_states.slice(0,3).every(s => !s.unread && s.state_version === 1)).toBe(true);
      expect(receipt.read_states.slice(3).every(s => !s.unread && s.state_version === 0)).toBe(true);
      // A competing revocation or Run edit cannot slip past the batch.
      await expect(db.pool.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT", [baseRun]))
        .rejects.toMatchObject({ code: "55P03" });
      await expect(db.pool.query("SELECT id FROM content_access_grants WHERE id=$1 FOR UPDATE NOWAIT", [grantId]))
        .rejects.toMatchObject({ code: "55P03" });
    } finally {
      await conn.query("ROLLBACK");
      conn.release();
    }

    // Zero heavy source/lineage queries run while holding pg_advisory_xact_lock.
    expect(afterLockTags.filter((t) => t === "facts.runs")).toHaveLength(0);
    expect(afterLockTags.filter((t) => t.startsWith("targetRunIds."))).toHaveLength(0);
    expect(afterLockTags.filter((t) => t === "readStates")).toHaveLength(1);
    expect(afterLockTags.filter((t) => t === "writeRead")).toHaveLength(1);
    // Discovery and confirmation under the locks read ids only. The facts are read once, after the last lock.
    expect(beforeLockTags.filter((t) => t === "targetRunIds.seed")).toHaveLength(2);
    expect(beforeLockTags.filter((t) => t === "facts.runs")).toHaveLength(1);
    expect(beforeLockTags.indexOf("facts.runs")).toBeGreaterThan(beforeLockTags.lastIndexOf("lockGrants"));
    expect(beforeLockTags.filter((t) => t === "readStates")).toHaveLength(0);

    expect(beforeLockTags.filter(t => t === "lockGrants")).toHaveLength(1);

    // HTTP POST /views + idempotent replay + manual unread CAS + membership revocation.
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentAttentionModule]);
    __setAuthIdentityForTests({ spaceId: space, userId: user });
    try {
      const idemKey = randomUUID();
      const first = await app.inject({
        method: "POST",
        url: "/api/v1/me/agent-attention/views",
        headers: { "idempotency-key": idemKey },
        payload: { space_id: space, session_id: sessionId, message_ids: [messageIds[messageIds.length - 1]!] },
      });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().data).toMatchObject({ read_count: 1 });
      expect(first.json().data.read_states).toHaveLength(6);

      const replay = await app.inject({
        method: "POST",
        url: "/api/v1/me/agent-attention/views",
        headers: { "idempotency-key": idemKey },
        payload: { space_id: space, session_id: sessionId, message_ids: [messageIds[messageIds.length - 1]!] },
      });
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().data).toEqual(first.json().data);

      const work = (await loadWorks(db.pool, user)).find((w) => w.identity.source_id === sessionId)!;
      const newestState = work.read_states.find(
        (s) => s.subject.kind === "message" && s.subject.message_id === messageIds[messageIds.length - 1],
      )!;
      const unreadState = await changeReadState(db.pool, user, {
        space_id: space,
        identity: work.identity,
        subject: newestState.subject,
        state_version: 1,
        action: "unread",
      });
      expect(unreadState).toMatchObject({ unread: true, manual_unread: true, state_version: 2 });

      const reViewed = await app.inject({
        method: "POST",
        url: "/api/v1/me/agent-attention/views",
        headers: { "idempotency-key": randomUUID() },
        payload: { space_id: space, session_id: sessionId, message_ids: [messageIds[messageIds.length - 1]!] },
      });
      expect(reViewed.statusCode, reViewed.body).toBe(200);
      expect(reViewed.json().data.read_count).toBe(1);
      expect(reViewed.json().data.read_states[0]).toMatchObject({ unread: false, manual_unread: false, state_version: 3 });

      await db.pool.query(`UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2`, [space, user]);
      const revoked = await app.inject({
        method: "POST",
        url: "/api/v1/me/agent-attention/views",
        headers: { "idempotency-key": randomUUID() },
        payload: { space_id: space, session_id: sessionId, message_ids: [messageIds[messageIds.length - 1]!] },
      });
      expect(revoked.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('batches workspace contributor checks in conversationIntegrationSummaries and hides unreadable delegated contributors', async () => {
    const otherUser = randomUUID();
    await seedSpaceMember(db.pool, { space, user: otherUser, now });
    const roomId = (await db.pool.query<{ id: string }>(
      `SELECT id FROM rooms WHERE space_id=$1 AND is_mainline=true LIMIT 1`, [space])).rows[0]!.id;
    const hostId = randomUUID();
    const folderId = randomUUID();
    const locationId = randomUUID();
    await seedServerHost(db.pool, { id: hostId, now });
    await db.pool.query(
      `INSERT INTO project_folders(id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at)
       VALUES($1,$2,$3,'repo','code','active',false,false,$4,$4)`,
      [folderId, space, project, now],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations(id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at)
       VALUES($1,$2,$3,$4,'server','/repo',true,'active',$5,$5)`,
      [locationId, space, folderId, hostId, now],
    );

    const baseRun = await run('succeeded');
    await db.pool.query(`UPDATE runs SET project_id=$2 WHERE id=$1`, [baseRun, project]);
    const agentId = (await db.pool.query<{ agent_id: string }>(`SELECT agent_id FROM runs WHERE id=$1`, [baseRun])).rows[0]!.agent_id;

    const sessionMergedVisible = randomUUID();
    const sessionSupersededByUser = randomUUID();
    const sessionHiddenContributor = randomUUID();
    const sessionOpenUnchanged = randomUUID();
    const sessions: Array<[string, string]> = [];
    for (const [sid, title] of [
      [sessionMergedVisible, "Visible merged"],
      [sessionSupersededByUser, "Superseded merged"],
      [sessionHiddenContributor, "Hidden contributor"],
      [sessionOpenUnchanged, "Open unchanged"],
    ] as const) {
      sessions.push([space, sid]);
      await db.pool.query(
        `INSERT INTO sessions(id,space_id,project_id,room_id,title,status,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,'active',$6,$6)`,
        [sid, space, project, roomId, title, now],
      );
    }

    const baseTime = Date.now();
    const seedConversationWorkspace = async (
      sid: string,
      opts: { batches: number; openUnchanged?: boolean; newerUserMsg?: boolean; hideDelegatedChild?: boolean },
    ) => {
      const wsId = randomUUID();
      const t0 = new Date(baseTime - 30 * 60_000).toISOString();
      await db.pool.query(
        `INSERT INTO execution_workspaces(id,space_id,project_id,workspace_location_id,execution_host_id,owner_kind,session_id,generation,state,target_ref,base_commit,head_commit,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,'conversation',$6,1,'ready','refs/heads/main','aaaa','bbbb',$7,$7)`,
        [wsId, space, project, locationId, hostId, sid, t0],
      );
      let lastRunId = baseRun;
      let prevMsgId: string | null = null;
      let depth = 0;
      for (let i = 0; i < opts.batches; i++) {
        const runId = randomUUID();
        lastRunId = runId;
        const at = new Date(baseTime - (20 - i) * 60_000).toISOString();
        await db.pool.query(
          `INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,
            project_id,session_id,visibility,access_level,execution_kind,created_at,updated_at,ended_at)
           SELECT $1,space_id,agent_id,agent_version_id,run_type,'manual','succeeded',mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,owner_user_id,
            $2,$3,'space_shared','full','agent',$4,$4,$4 FROM runs WHERE id=$5`,
          [runId, project, sid, at, baseRun],
        );
        const csId = randomUUID();
        await db.pool.query(
          `INSERT INTO workspace_change_sets(id,workspace_id,space_id,generation,sequence,originating_run_id,root_run_id,base_commit,source_commit,state,created_at,updated_at)
           VALUES($1,$2,$3,1,$4,$5,$5,'aaaa','bbbb','integrated',$6,$6)`,
          [csId, wsId, space, i + 1, runId, at],
        );
        await db.pool.query(
          `INSERT INTO execution_workspace_runs(space_id,workspace_id,run_id,change_set_id,checkpoint_state,created_at) VALUES($1,$2,$3,$4,'saved',$5)`,
          [space, wsId, runId, csId, at],
        );
        await db.pool.query(
          `INSERT INTO task_merges(id,space_id,workspace_id,change_set_id,workspace_location_id,basis,generation,attempt_id,source_commit,base_commit,target_ref,status,requested_by_user_id,task_commit,merged_commit,onto_commit,detail_json,created_at,updated_at,completed_at)
           VALUES($1,$2,$3,$4,$5,'fixture',1,$6,'bbbb','aaaa','refs/heads/main','merged',$7,'bbbb','cccc','aaaa','{}'::jsonb,$8,$8,$8)`,
          [randomUUID(), space, wsId, csId, locationId, randomUUID(), user, at],
        );
        const msgId = randomUUID();
        depth++;
        await db.pool.query(
          `INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,parent_message_id,path_depth,branch_path,run_id,created_at)
           VALUES($1,$2,$3,$4,'assistant','Done','{}'::jsonb,$5,$6,'/',$7,$8)`,
          [msgId, space, sid, agentId, prevMsgId, depth, runId, at],
        );
        prevMsgId = msgId;
      }
      if (opts.openUnchanged) {
        await db.pool.query(
          `INSERT INTO workspace_change_sets(id,workspace_id,space_id,generation,sequence,originating_run_id,root_run_id,base_commit,source_commit,state,created_at,updated_at)
           VALUES($1,$2,$3,1,99,$4,$4,'aaaa','aaaa','open',$5,$5)`,
          [randomUUID(), wsId, space, lastRunId, new Date(baseTime).toISOString()],
        );
      }
      if (opts.newerUserMsg) {
        const msgId = randomUUID();
        depth++;
        await db.pool.query(
          `INSERT INTO messages(id,space_id,session_id,user_id,role,content,metadata_json,parent_message_id,path_depth,branch_path,created_at)
           VALUES($1,$2,$3,$4,'user','Later prompt','{}'::jsonb,$5,$6,'/',$7)`,
          [msgId, space, sid, user, prevMsgId, depth, new Date(baseTime).toISOString()],
        );
        prevMsgId = msgId;
      }
      if (prevMsgId) await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`, [sid, prevMsgId]);

      if (opts.hideDelegatedChild) {
        const grpId = randomUUID();
        await db.pool.query(
          `INSERT INTO agent_run_groups(id,space_id,project_id,room_id,session_id,trigger_message_id,manager_agent_id,manager_user_id,title,goal,status,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,'G','Goal','succeeded',$9,$9)`,
          [grpId, space, project, roomId, sid, prevMsgId, agentId, user, new Date(baseTime).toISOString()],
        );
        const childRunId = randomUUID();
        await db.pool.query(
          `INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,
            project_id,session_id,run_group_id,parent_run_id,root_run_id,visibility,access_level,execution_kind,created_at,updated_at,ended_at)
           SELECT $1,space_id,agent_id,agent_version_id,run_type,'delegation','succeeded',mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,$2,$2,
            $3,$4,$5,$6,$6,'private','full','agent',$7,$7,$7 FROM runs WHERE id=$8`,
          [childRunId, otherUser, project, sid, grpId, lastRunId, new Date(baseTime).toISOString(), baseRun],
        );
        const delId = randomUUID();
        await db.pool.query(
          `INSERT INTO run_delegations(id,space_id,group_id,parent_run_id,child_run_id,requesting_agent_id,target_agent_id,requested_by_user_id,status,instruction,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$6,$7,'succeeded','child',$8,$8)`,
          [delId, space, grpId, lastRunId, childRunId, agentId, otherUser, new Date(baseTime).toISOString()],
        );
        const childWsId = randomUUID();
        await db.pool.query(
          `INSERT INTO execution_workspaces(id,space_id,project_id,workspace_location_id,execution_host_id,owner_kind,delegation_id,parent_workspace_id,generation,state,target_ref,base_commit,head_commit,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,'delegation',$6,$7,1,'ready','refs/heads/main','aaaa','bbbb',$8,$8)`,
          [childWsId, space, project, locationId, hostId, delId, wsId, new Date(baseTime).toISOString()],
        );
        await db.pool.query(
          `INSERT INTO workspace_change_sets(id,workspace_id,space_id,generation,sequence,originating_run_id,root_run_id,base_commit,source_commit,state,created_at,updated_at)
           VALUES($1,$2,$3,1,1,$4,$5,'aaaa','bbbb','integrated',$6,$6)`,
          [randomUUID(), childWsId, space, childRunId, lastRunId, new Date(baseTime).toISOString()],
        );
      }
    };

    await seedConversationWorkspace(sessionMergedVisible, { batches: 4, openUnchanged: true });
    await seedConversationWorkspace(sessionSupersededByUser, { batches: 4, newerUserMsg: true });
    await seedConversationWorkspace(sessionHiddenContributor, { batches: 2, hideDelegatedChild: true });
    await seedConversationWorkspace(sessionOpenUnchanged, { batches: 0, openUnchanged: true });
    await db.pool.query("ANALYZE");

    let planNode: Record<string, unknown> | null = null;
    const observer: Queryable = {
      async query<Row>(sql: string, params?: readonly unknown[]) {
        const exp = await db.pool.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, [...(params ?? [])]);
        planNode = exp.rows[0]["QUERY PLAN"][0].Plan as Record<string, unknown>;
        const res = await db.pool.query(sql, [...(params ?? [])]);
        return { rows: res.rows as Row[], rowCount: res.rowCount };
      },
    };
    const summaries = await conversationIntegrationSummaries(observer, user, sessions);

    expect(summaries.get(integrationSessionKey(space, sessionMergedVisible))).toMatchObject({
      status: "merged",
      active: false,
    });
    expect(summaries.has(integrationSessionKey(space, sessionSupersededByUser))).toBe(false);
    expect(summaries.has(integrationSessionKey(space, sessionHiddenContributor))).toBe(false);
    expect(summaries.has(integrationSessionKey(space, sessionOpenUnchanged))).toBe(false);

    const workspaceRunLoops: number[] = [];
    const visit = (node: Record<string, unknown>) => {
      if (node["Relation Name"] === "execution_workspace_runs") {
        workspaceRunLoops.push(Number(node["Actual Loops"] ?? 0));
      }
      const children = node.Plans as Record<string, unknown>[] | undefined;
      if (Array.isArray(children)) for (const child of children) visit(child);
    };
    visit(planNode!);
    expect(workspaceRunLoops.length).toBeGreaterThan(0);
    expect(Math.max(...workspaceRunLoops)).toBeLessThanOrEqual(1);
  });
});

/** Copies of one seeded Run, inserted in one statement. */
async function copies(count: number) {
  const seed = await seedAttentionRun(db.pool, { space, owner: user });
  await db.pool.query(`INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,created_at,updated_at,execution_kind,ended_at)
    SELECT gen_random_uuid(),space_id,agent_id,agent_version_id,run_type,trigger_origin,'succeeded',mode,runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,visibility,now(),now(),execution_kind,now()
    FROM runs CROSS JOIN generate_series(1,$2::int) WHERE id=$1`, [seed, count - 1]);
}
const databaseOrder = async () => (await db.pool.query<{ id: string }>('SELECT id FROM runs ORDER BY id')).rows.map(run => run.id);
const readFacts = async (previousRuns?: readonly RunFact[]) =>
  (await new AgentAttentionRepository(db.pool).facts(user, undefined, 'display', { previousRuns })).runs;

describe('Agent Attention Run facts', () => {
  it('returns every Run in order and replaces only what changed, was added or was removed', async () => {
    await copies(6);
    const cold = await readFacts();
    expect(cold.map(run => run.id)).toEqual(await databaseOrder());

    // Nothing changed: the one row returned carries the order alone.
    const same = await readFacts(cold);
    expect(same).toHaveLength(6);
    same.forEach((run, index) => expect(run).toBe(cold[index]));

    // The changed row is neither first nor last, and one held Run is gone.
    await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1", [cold[3]!.id]);
    await db.pool.query('DELETE FROM runs WHERE id=$1', [cold[1]!.id]);
    const added = await seedAttentionRun(db.pool, { space, owner: user });
    const next = await readFacts(cold);
    expect(next.map(run => run.id)).toEqual(await databaseOrder());
    expect(next.find(run => run.id === cold[3]!.id)).toMatchObject({ status: 'failed' });
    expect(next.filter(run => !cold.includes(run)).map(run => run.id).sort()).toEqual([cold[3]!.id, added].sort());

    await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE user_id=$1", [user]);
    expect(await readFacts(next)).toEqual([]);
    expect(await readFacts()).toEqual([]);
  });

  it('does not write a copy of the whole order for every Run of a cold read', async () => {
    await copies(3000);
    await db.pool.query('ANALYZE');
    const issued: { sql: string; params: unknown[] }[] = [];
    const capturing = { query: (sql: string, params: unknown[]) => { issued.push({ sql, params }); return db.pool.query(sql, params); } } as unknown as Queryable;
    const { runs } = await new AgentAttentionRepository(capturing).facts(user);
    expect(runs.map(run => run.id)).toEqual(await databaseOrder());
    const facts = issued.find(query => query.sql.includes('AS fact_ids'))!;
    const plan = await db.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${facts.sql}`, facts.params);
    // One order is about 120 kB here, and 3,000 copies of it about 350 MB. The
    // facts themselves may spill; 32 MB is far above them and far below that.
    expect(plan.rows[0]['QUERY PLAN'][0].Plan['Temp Written Blocks'] * 8192).toBeLessThan(32 * 1024 * 1024);
  });
});
