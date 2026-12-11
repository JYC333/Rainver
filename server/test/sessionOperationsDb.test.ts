import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedRun,seedSpaceMember,seedSpaceOwnerProject} from './support/domainSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import {loadConfig} from '../src/config.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {PgSessionRepository} from '../src/modules/sessions/repository.js';
import {sessionsModule} from '../src/modules/sessions/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';

/** Direct conversation commands through the operation core. */
const db=useTestDatabase(import.meta.filename,{max:6});
let personal:string,team:string,user:string,member:string,project:string,app:ReturnType<typeof buildModuleServer>;
const send=(method:'POST'|'DELETE',url:string,payload:object={},key:string=randomUUID())=>app.inject({method,url,payload,headers:{'idempotency-key':key}});

beforeEach(async()=>{
 await resetTables(db.pool,['spaces','users'],{cascade:true});
 personal=randomUUID();team=randomUUID();user=randomUUID();member=randomUUID();project=randomUUID();
 await seedSpaceOwnerProject(db.pool,{space:personal,owner:user,project:randomUUID(),spaceType:'personal'});
 await db.pool.query("INSERT INTO spaces(id,name,type,created_by_user_id,created_at,updated_at) VALUES($1,'Team','team',$2,now(),now())",[team,user]);
 await db.pool.query("INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'owner','active',now(),now())",[randomUUID(),team,user]);
 await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Team project','active',now(),now())",[project,team,user]);
 await seedSpaceMember(db.pool,{space:team,user:member});
 app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[sessionsModule,systemActionsModule]);
 __setAuthIdentityForTests({spaceId:team,userId:user});
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app.close();});

describe('direct session commands (real PostgreSQL)',()=>{
 it('polls only integration notices from the same visible transcript window',async()=>{
  const created=await send('POST','/api/v1/sessions',{project_id:project,title:'Notice window'});
  expect(created.statusCode, created.body).toBe(201);
  const id=created.json().data.session_id;
  const url=`/api/v1/sessions/${id}/messages`;
  const repo=new PgSessionRepository(db.pool);
  const notice=await repo.addExecutionSystemEvent(team,user,id,{event:'workspace_integration',eventKey:'1',content:'Integrated',details:{}});
  expect(notice).not.toBeNull();
  const body='A saved conversation paragraph. '.repeat(150);
  for(let i=0;i<10;i++) expect((await send('POST',url,{content:body})).statusCode).toBe(201);
  const full=await app.inject({url});
  expect(full.json()).toHaveLength(11);
  const filtered=await app.inject({url:url+'?view=workspace_integration'});
  expect(filtered.json()).toEqual(full.json().filter((row:{id:string})=>row.id===notice!.id));
  expect((await app.inject({url:url+'?limit=10&view=workspace_integration'})).json()).toEqual([]);
  expect((await app.inject({url:url+'?view=unknown'})).statusCode).toBe(422);
  __setAuthIdentityForTests({spaceId:team,userId:member});
  expect((await app.inject({url:url+'?view=workspace_integration'})).statusCode).toBe(404);
 });
 it('reads the authorized assistant reply by Run even when newer messages fill the page',async()=>{
  const repo=new PgSessionRepository(db.pool);
  const session=await repo.createSession(team,user,{projectId:project});
  const run=randomUUID();
  await seedRun(db.pool,{id:run,space:team,owner:user,agent:randomUUID(),version:randomUUID()});
  const reply=await repo.addAssistantMessageForRun(team,user,session.id,run,{content:'Saved reply'});
  expect(reply).not.toBeNull();
  await repo.addMessage(team,user,session.id,{role:'user',content:'Newer instruction'});
  const url=`/api/v1/sessions/${session.id}/messages?limit=1`;
  expect((await app.inject({url})).json()[0].content).toBe('Newer instruction');
  const exact=url+'&reply_to_run='+run;
  expect((await app.inject({url:exact})).json()).toMatchObject([{id:reply!.id,run_id:run,role:'assistant'}]);
  expect((await app.inject({url:url+'&reply_to_run='+randomUUID()})).json()).toEqual([]);
  expect((await app.inject({url:exact+'&view=workspace_integration'})).statusCode).toBe(422);
  __setAuthIdentityForTests({spaceId:team,userId:member});
  expect((await app.inject({url:exact})).statusCode).toBe(404);
 });
 it('refuses the reserved WeChat session marker as invalid input',async()=>{
  const response=await send('POST','/api/v1/actions/session.create',{title:'Notes',metadata:{wechat_personal:true}});
  expect(response.statusCode,response.body).toBe(422);
  expect(response.json().error.code).toBe('operation_invalid_input');
  expect((await db.pool.query('SELECT id FROM sessions WHERE user_id=$1',[user])).rows).toEqual([]);
 });
 it('places, writes, reflects and deletes a conversation with one key per intent',async()=>{
  const key=randomUUID(),created=await send('POST','/api/v1/sessions',{title:'Notes'},key);
  expect(created.statusCode,created.body).toBe(201);
  const {session_id:sessionId,space_id:spaceId}=created.json().data;
  expect(spaceId).toBe(personal);
  expect((await send('POST','/api/v1/actions/session.create',{title:'Notes'},key)).json()).toEqual(created.json());
  expect((await db.pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id=$1',[user])).rows[0].n).toBe(1);
  __setAuthIdentityForTests({spaceId:personal,userId:user});
  expect((await send('POST',`/api/v1/sessions/${sessionId}/messages`,{content:''})).statusCode).toBe(422);
  expect((await send('POST',`/api/v1/sessions/${sessionId}/messages`,{content:'x',role:'assistant'})).statusCode).toBe(422);
  const message=await send('POST',`/api/v1/sessions/${sessionId}/messages`,{content:'Remember I prefer short replies'});
  expect(message.statusCode,message.body).toBe(201);
  expect((await db.pool.query('SELECT role,content FROM messages WHERE id=$1',[message.json().data.message_id])).rows).toEqual([{role:'user',content:'Remember I prefer short replies'}]);
  const reflected=await send('POST',`/api/v1/sessions/${sessionId}/reflect`);
  expect(reflected.statusCode,reflected.body).toBe(200);
  expect(reflected.json().data.proposals_created).toBe(1);
  // The reflection is a private proposal awaiting the person, never an applied Memory.
  expect((await db.pool.query("SELECT proposal_type,status FROM proposals WHERE space_id=$1",[personal])).rows).toEqual([{proposal_type:'memory_create',status:'pending'}]);
  const deleted=await send('DELETE',`/api/v1/sessions/${sessionId}`);
  expect(deleted.statusCode,deleted.body).toBe(200);
  expect((await db.pool.query('SELECT status FROM sessions WHERE id=$1',[sessionId])).rows[0].status).toBe('archived');
  expect((await send('DELETE',`/api/v1/sessions/${sessionId}`)).statusCode).toBe(404);
 });

 it('places Project sessions for writers only and hides another person\'s conversation',async()=>{
  const created=await send('POST','/api/v1/sessions',{project_id:project,title:'Project chat'});
  expect(created.statusCode,created.body).toBe(201);
  expect(created.json().data.space_id).toBe(team);
  const sessionId=created.json().data.session_id;
  __setAuthIdentityForTests({spaceId:team,userId:member});
  expect((await send('POST','/api/v1/sessions',{project_id:project})).statusCode).toBe(404);
  expect((await send('POST',`/api/v1/sessions/${sessionId}/messages`,{content:'Peek'})).statusCode).toBe(404);
  expect((await send('POST',`/api/v1/sessions/${sessionId}/reflect`)).statusCode).toBe(404);
  expect((await send('DELETE',`/api/v1/sessions/${sessionId}`)).statusCode).toBe(404);
  expect((await db.pool.query('SELECT count(*)::int AS n FROM messages WHERE session_id=$1',[sessionId])).rows[0].n).toBe(0);
 });
});
