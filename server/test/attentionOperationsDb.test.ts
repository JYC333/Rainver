import {waitForBlockedBy} from './support/lockWait.js';
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentAttentionQuerySchema, ATTENTION_SCOPE_CHANGED } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedAttentionRun } from "./support/agentAttentionSeeds.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { AgentAttentionRepository } from "../src/modules/agentAttention/repository.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { loadWorks, changeReadState, recordViews } from "../src/modules/agentAttention/readStateService.js";
import { boundWork } from "../src/modules/agentAttention/readModel.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { agentAttentionModule } from "../src/modules/agentAttention/index.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
let app:ReturnType<typeof buildModuleServer>;
afterEach(async()=>{__setAuthIdentityForTests(null);await app?.close();});
const db = useTestDatabase(import.meta.url,{max:5});
const user = randomUUID(), space = randomUUID(), project = randomUUID();
const now = new Date().toISOString();
beforeEach(async()=>{
  if (!db.available) return;
  await resetTables(db.pool,['spaces','users'],{cascade:true});
  await seedSpaceOwnerProject(db.pool,{space,owner:user,project,spaceType:'team'});
  const personal=randomUUID();
  await db.pool.query("INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'Personal','personal',now(),now())",[personal]);
  await db.pool.query("INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'owner','active',now(),now())",[randomUUID(),personal,user]);
  __setAuthIdentityForTests({spaceId:space,userId:user});
  app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[agentAttentionModule]);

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

const headers=(key:string)=>({'idempotency-key':key});
const read=(input:import('@rainver/protocol').AgentAttentionReadRequest,key:string)=>app.inject({method:'PATCH',url:'/api/v1/me/agent-attention/read-state',headers:headers(key),payload:input});
async function conversation(){
 const id=await run(),session=randomUUID(),message=randomUUID();
 const {agent_id}=(await db.pool.query('SELECT agent_id FROM runs WHERE id=$1',[id])).rows[0];
 await db.pool.query("INSERT INTO sessions(id,space_id,user_id,agent_id,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())",[session,space,user,agent_id]);
 await db.pool.query('UPDATE runs SET session_id=$2 WHERE id=$1',[id,session]);
 await db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
 VALUES($1,$2,$3,$4,'assistant','Ready','{}',1,'/',$5,$6)`,[message,space,session,agent_id,id,now]);
 await db.pool.query('UPDATE sessions SET head_message_id=$2 WHERE id=$1',[session,message]);
 return {space_id:space,session_id:session,message_ids:[message]};
}
describe('attention core canonical writes (real PG)',()=>{
 it('read replay retains a later manual unread decision',async()=>{
  const input=await request(),first=await read(input,'read');expect(first.statusCode).toBe(200);
  const state=first.json().data.state;expect(state.state_version).toBe(1);
  expect((await read(input,'read')).json()).toEqual(first.json());
  const later=await read({...input,state_version:1,action:'unread'},'unread');expect(later.statusCode).toBe(200);
  expect((await read(input,'read')).json()).toEqual(first.json());
  expect((await page()).items[0]!.read_states[0]).toMatchObject({manual_unread:true,state_version:2});
 });
 it('view POST has real effects and replays without reading a later unread again',async()=>{
  const input=await conversation(),send=()=>app.inject({method:'POST',url:'/api/v1/me/agent-attention/views',headers:headers('views'),payload:input});
  const first=await send();expect(first.statusCode).toBe(200);expect(first.json().data.read_count).toBe(1);
  const item=(await page()).items[0]!,state=first.json().data.read_states[0];
  await changeReadState(db.pool,user,{identity:item.identity,space_id:space,subject:state.subject,state_version:1,action:'unread'});
  expect((await send()).json()).toEqual(first.json());
  expect((await page()).items[0]!.read_states[0]).toMatchObject({manual_unread:true,state_version:2});
 });
 it('source membership withdrawal withholds the old read receipt',async()=>{
  const input=await request();expect((await read(input,'withdraw')).statusCode).toBe(200);
  await db.pool.query("UPDATE space_memberships SET status='left' WHERE space_id=$1 AND user_id=$2",[space,user]);
  expect((await read(input,'withdraw')).statusCode).toBe(404);
 });
 it('source membership withdrawal withholds the old views receipt',async()=>{
  const input=await conversation(),send=()=>app.inject({method:'POST',url:'/api/v1/me/agent-attention/views',headers:headers('withdraw-views'),payload:input});
  expect((await send()).statusCode).toBe(200);
  await db.pool.query("UPDATE space_memberships SET status='left' WHERE space_id=$1 AND user_id=$2",[space,user]);
  expect((await send()).statusCode).toBe(404);
 });
 it('late audit failure rolls back read and receipt and same key recovers',async()=>{
  const input=await request();
  await db.pool.query("CREATE FUNCTION refuse_attention_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$");
  await db.pool.query('CREATE CONSTRAINT TRIGGER refuse_attention_audit AFTER INSERT ON policy_decision_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_attention_audit()');
  try{expect((await read(input,'rollback')).statusCode).toBe(503);
   expect((await page()).items[0]!.read_states[0]!.state_version).toBe(0);
  }finally{await db.pool.query('DROP TRIGGER refuse_attention_audit ON policy_decision_records');await db.pool.query('DROP FUNCTION refuse_attention_audit()');}
  expect((await read(input,'rollback')).statusCode).toBe(200);
 });
 it('canonical read writer waits on source membership withdrawal and refuses',async()=>{
  const input=await request(),client=await db.pool.connect();let pending:Promise<unknown>|undefined;
  try{
   await client.query('BEGIN');const pid=(await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await client.query("UPDATE space_memberships SET status='left' WHERE space_id=$1 AND user_id=$2",[space,user]);
   const result=changeReadState(db.pool,user,input).then(()=>({ok:true}),error=>({ok:false,status:error.statusCode}));pending=result;
   await waitForBlockedBy(db.pool,pid);
   expect((await db.pool.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))',[pid])).rows.length).toBeGreaterThan(0);
   await client.query('COMMIT');expect(await result).toMatchObject({ok:false});
  }finally{await client.query('ROLLBACK');client.release();await pending;}
 });
 /** One caller-owned write transaction that runs `interrupt` from another connection just before `at`. */
 async function interrupted(at:(sql:string)=>boolean,interrupt:()=>Promise<unknown>,work:(tx:Queryable)=>Promise<unknown>){
  const client=await db.pool.connect();let done=false;
  try{
   await client.query('BEGIN');
   return await work({query:async(sql:string,params?:readonly unknown[])=>{
    if(!done&&at(sql)){done=true;await interrupt();}
    return client.query(sql,params as unknown[]);
   }} as Queryable);
  }finally{await client.query('ROLLBACK');client.release();expect(done).toBe(true);}
 }
 const sibling=async(session:string)=>{const id=await run();await db.pool.query('UPDATE runs SET session_id=$2 WHERE id=$1',[id,session]);return id;};
 const reply=(session:string,id:string)=>db.pool.query(`INSERT INTO messages(id,space_id,session_id,sender_agent_id,role,content,metadata_json,path_depth,branch_path,run_id,created_at)
  SELECT gen_random_uuid(),space_id,$1,agent_id,'assistant','Later','{}',0,'/',id,now() FROM runs WHERE id=$2`,[session,id]);
 it('refuses facts outside the locked scope: a Run or reply that arrived meanwhile',async()=>{
  const input=await conversation(),silent=await sibling(input.session_id);
  // Named, so a reader may ask again instead of taking it for a refusal of its access.
  const changed={statusCode:409,responseBody:{code:ATTENTION_SCOPE_CHANGED}};
  const send=(tx:Queryable)=>recordViews(tx,user,input);
  // Between discovery and the first lock.
  await expect(interrupted(sql=>sql.includes('FOR SHARE'),()=>sibling(input.session_id),send)).rejects.toMatchObject(changed);
  // Between the confirmation under the locks and the facts.
  await expect(interrupted(sql=>sql.includes('WITH readable'),()=>reply(input.session_id,silent),send)).rejects.toMatchObject(changed);
  expect(await recordViews(db.pool,user,input)).toMatchObject({read_count:1});
 });
 it('refuses a view whose membership ends between discovery and the locks',async()=>{
  const input=await conversation();
  await expect(interrupted(sql=>sql.includes('FOR SHARE'),
   ()=>db.pool.query("UPDATE space_memberships SET status='left' WHERE space_id=$1 AND user_id=$2",[space,user]),
   tx=>recordViews(tx,user,input))).rejects.toMatchObject({statusCode:expect.any(Number)});
  expect((await db.pool.query('SELECT 1 FROM agent_attention_read_states')).rows).toEqual([]);
 });
 it('records one decision for concurrent views of the same reply',async()=>{
  const input=await conversation();
  const receipts=await Promise.all(Array.from({length:8},()=>recordViews(db.pool,user,input)));
  expect(receipts.map(r=>r.read_count).sort()).toEqual([0,0,0,0,0,0,0,1]);
  for(const receipt of receipts)expect(receipt.read_states[0]).toMatchObject({unread:false,state_version:1});
 });
 it('locks a pending authorization and a stopped merge before accepting a decision on either',async()=>{
  const id=await run('waiting_for_review'),task=randomUUID(),authorization=randomUUID(),merge=randomUUID();
  await db.pool.query(`INSERT INTO tasks(id,space_id,project_id,title,status,created_by_user_id,owner_user_id,created_at,updated_at)
   VALUES($1,$2,$3,'Shared task','in_progress',$4,$4,now(),now())`,[task,space,project,user]);
  await db.pool.query("INSERT INTO task_runs(id,space_id,task_id,run_id,role,created_at) VALUES($1,$2,$3,$4,'executes',now())",[randomUUID(),space,task,id]);
  await db.pool.query("UPDATE runs SET instructed_by_user_id=$2,error_json=jsonb_build_object('authorization_request_id',$3::text) WHERE id=$1",[id,user,authorization]);
  // The policy record, event actor and Location these rows normally name are outside this read model.
  const seed=await db.pool.connect();
  try{
   await seed.query('BEGIN');await seed.query('SET LOCAL session_replication_role=replica');
   await seed.query(`INSERT INTO authorization_requests(id,space_id,run_id,agent_id,instructed_by_user_id,policy_decision_record_id,action_id,policy_action,reason,requested_at)
    SELECT $1,space_id,id,agent_id,$2,gen_random_uuid(),'fixture','fixture','Needs approval',now() FROM runs WHERE id=$3`,[authorization,user,id]);
   await seed.query(`INSERT INTO task_merges(id,space_id,task_id,workspace_location_id,basis,status,requested_by_user_id,created_at,updated_at)
    VALUES($1,$2,$3,gen_random_uuid(),'fixture','failed',$4,now(),now())`,[merge,space,task,user]);
   await seed.query(`INSERT INTO project_work_events(id,space_id,project_id,event_kind,subject_type,subject_id,actor_id,occurred_at,data_json,created_at)
    VALUES(gen_random_uuid(),$1,$2,'task.merge_blocked','task',$3,gen_random_uuid(),now(),jsonb_build_object('merge_id',$4::text,'reason','failed'),now())`,[space,project,task,merge]);
   await seed.query('COMMIT');
  }finally{await seed.query('ROLLBACK');seed.release();}
  const item=(await loadWorks(db.pool,user)).find(w=>w.identity.source_id===task)!;
  expect(item.read_states.map(s=>s.subject.kind)).toEqual(['authorization','task_merge']);
  for(const {subject} of item.read_states){
   const client=await db.pool.connect();
   try{
    await client.query('BEGIN');
    expect(await changeReadState(client as unknown as Queryable,user,{identity:item.identity,space_id:space,subject,state_version:0,action:'read'})).toMatchObject({unread:false,state_version:1});
    for(const [table,row] of [['authorization_requests',authorization],['task_merges',merge]] as const)
     await expect(db.pool.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE NOWAIT`,[row])).rejects.toMatchObject({code:'55P03'});
   }finally{await client.query('ROLLBACK');client.release();}
  }
 });
});
