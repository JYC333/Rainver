import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import Fastify from 'fastify';
import {PROJECT_WATCH_LIMIT,ProjectUpdateFrameSchema,projectWatch,type ProjectUpdateFrame} from '@rainver/protocol';
import type {ModuleContext} from '../src/gateway/routeRegistry.js';
import {registerProjectLiveUpdates,subscribeProjectUpdates,type ProjectLiveChange} from '../src/modules/projects/liveUpdates.js';
import {loadConfig} from '../src/config.js';
import {__setAuthIdentityForTests,__setAuthRepositoryForTests,type AuthRepository} from '../src/modules/auth/identity.js';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedConversationMessages,seedProjectMainlineRoom,seedSpaceOwnerProject,seedSpaceMember,seedRun} from './support/domainSeeds.js';
const db=useTestDatabase(import.meta.filename);
const space=randomUUID(),owner=randomUUID(),viewer=randomUUID(),project=randomUUID(),other=randomUUID();
const stops:Array<()=>Promise<void>>=[];
const sql=(text:string,values:unknown[]=[])=>db.pool.query(text,values);
beforeEach(async()=>{
 if(!db.available)return;
 await resetTables(db.pool,['projects','space_memberships','users','spaces'],{cascade:true});
 await seedSpaceOwnerProject(db.pool,{space,owner,project,spaceType:'team'});
 await seedSpaceMember(db.pool,{space,user:viewer});
 await sql("INSERT INTO project_members(id,project_id,space_id,user_id,role,status,created_at,updated_at) VALUES(gen_random_uuid(),$1,$2,$3,'viewer','active',now(),now())",[project,space,viewer]);
});
afterEach(async()=>{vi.useRealTimers();for(const stop of stops.splice(0))await stop();__setAuthIdentityForTests(null);__setAuthRepositoryForTests(null)});
const create=async()=>{const id=randomUUID();await sql("INSERT INTO tasks(id,space_id,project_id,title,created_at,updated_at) VALUES($1,$2,$3,'Task',now(),now())",[id,space,project]);return id};
/** Everything the shared listener hears, in order. */
const listen=async()=>{const heard:ProjectLiveChange[]=[];stops.push(await subscribeProjectUpdates(db.pool,{change:change=>{heard.push(change)},disconnected:()=>{}}));return heard};
const settled=()=>new Promise(resolve=>setTimeout(resolve,60));
/** A Room of `project` the viewer sits in, with one conversation. */
const conversation=async()=>{
 const id=randomUUID(),room=(await sql('SELECT id FROM rooms WHERE project_id=$1',[project])).rows[0].id as string;
 await sql("INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES(gen_random_uuid(),$1,$2,$3,'member','active',now(),now()) ON CONFLICT DO NOTHING",[space,room,viewer]);
 await sql("INSERT INTO sessions(id,space_id,project_id,room_id,title,status,created_at,updated_at) VALUES($1,$2,$3,$4,'Talk','active',now(),now())",[id,space,project,room]);
 return {id,room};
};
const say=(session:string)=>{const id=randomUUID();return seedConversationMessages(db.pool,{space,session,messages:[{id,role:'user',content:'private words',userId:owner}]}).then(()=>id)};

/** Freezes a conversation to the owner, as an invitation that keeps history back does. */
const freeze=async({id,room}:{id:string;room:string})=>{
 await sql('INSERT INTO room_conversation_audiences(session_id,space_id,room_id,project_id,created_at) VALUES($1,$2,$3,$4,now())',[id,space,room,project]);
 await sql('INSERT INTO room_conversation_audience_members(session_id,space_id,user_id,created_at) VALUES($1,$2,$3,now())',[id,space,owner]);
};
/** A server with the real route, its viewer signed in, and one frame reader per opened stream. */
const serve=async()=>{
 __setAuthIdentityForTests({userId:viewer,spaceId:space,sessionToken:viewer} as never);
 __setAuthRepositoryForTests({getCurrentUser:async()=>({id:viewer,email:'viewer@test.invalid',display_name:'Viewer',avatar_url:null,is_instance_admin:false,created_at:new Date().toISOString(),last_login_at:null})} as unknown as AuthRepository);
 const app=Fastify();registerProjectLiveUpdates(app,{config:loadConfig({SERVER_DATABASE_URL:db.connectionUri})} as ModuleContext);
 const address=await app.listen({host:'127.0.0.1',port:0}),controller=new AbortController();
 stops.push(async()=>{controller.abort();await app.close()});
 const open=async(...projects:string[])=>{
  const query=projects.map(id=>`watch=${encodeURIComponent(projectWatch(space,id))}`).join('&');
  const response=await fetch(`${address}/api/v1/me/project-updates/stream?${query}`,{signal:controller.signal});
  const reader=response.body!.getReader(),decoder=new TextDecoder();let buffered='',raw='';
  const next=async():Promise<ProjectUpdateFrame|null>=>{for(;;){
   const end=buffered.indexOf('\n\n');
   if(end<0){const part=await reader.read();if(part.done)return null;const text=decoder.decode(part.value,{stream:true});raw+=text;buffered+=text;continue}
   const value=buffered.slice(0,end);buffered=buffered.slice(end+2);
   if(value.startsWith(':'))continue;
   return ProjectUpdateFrameSchema.parse(JSON.parse(value.split('\ndata: ')[1]!));
  }};
  return {response,next,raw:()=>raw};
 };
 return {app,open};
};
const ready=(id:string)=>({type:'ready',space_id:space,project_id:id});
const changed=(id:string,conversations:string[]=[],whole=!conversations.length)=>({type:'changed',space_id:space,project_id:id,project:whole,conversations});
const denied=(id:string)=>({type:'denied',space_id:space,project_id:id});

it('notifies after commit for new/changed/deleted Tasks, never rollback; shares LISTEN',async ctx=>{
 if(!db.available)return ctx.skip();
 const before=db.pool.totalCount,heard=await listen(),count=db.pool.totalCount;
 await listen();
 expect(db.pool.totalCount).toBe(count);expect(count).toBeLessThanOrEqual(before+1);
 const tx=await db.pool.connect();await tx.query('BEGIN');
 await tx.query("UPDATE projects SET name='Uncommitted' WHERE id=$1",[project]);
 await settled();expect(heard).toEqual([]);
 await tx.query('ROLLBACK');tx.release();
 const whole={space_id:space,project_id:project};
 const task=await create();await expect.poll(()=>heard).toEqual([whole]);
 await sql("UPDATE tasks SET status='done' WHERE id=$1",[task]);await expect.poll(()=>heard).toEqual([whole,whole]);
 await sql('DELETE FROM tasks WHERE id=$1',[task]);await expect.poll(()=>heard).toEqual([whole,whole,whole]);
});
it('notifies Run status changes but excludes streamed output and heartbeat writes',async ctx=>{
 if(!db.available)return ctx.skip();
 const run=randomUUID();await seedRun(db.pool,{id:run,space,owner,agent:randomUUID(),version:randomUUID()});
 await sql("UPDATE runs SET project_id=$2,session_id=$3,status='running' WHERE id=$1",[run,project,(await conversation()).id]);
 const heard=await listen();
 for(let n=0;n<20;n++)await sql("UPDATE runs SET output_json=$2::jsonb,updated_at=now() WHERE id=$1",[run,JSON.stringify({text:'stream '+n})]);
 await settled();expect(heard).toEqual([]);
 await sql("UPDATE runs SET status='succeeded',ended_at=now() WHERE id=$1",[run]);
 await expect.poll(()=>heard.length).toBe(1);
});
it('names the conversation whose messages, queue, discussion, title or waiting turn moved, by id alone',async ctx=>{
 if(!db.available)return ctx.skip();
 const {id,room}=await conversation(),named={space_id:space,project_id:project,session_id:id};
 const direct=randomUUID();await sql("INSERT INTO sessions(id,space_id,user_id,project_id,title,status,created_at,updated_at) VALUES($1,$2,$3,$4,'Direct','active',now(),now())",[direct,space,owner,project]);
 const run=randomUUID();await seedRun(db.pool,{id:run,space,owner,agent:randomUUID(),version:randomUUID()});
 await sql("UPDATE runs SET project_id=$2,session_id=$3,status='queued' WHERE id=$1",[run,project,id]);
 const heard=await listen(),hears=async(what:string,write:()=>Promise<unknown>)=>{
  heard.length=0;await write();await expect.poll(()=>heard.length,{message:what}).toBeGreaterThan(0);await settled();
  expect(new Set(heard.map(change=>JSON.stringify(change))),what).toEqual(new Set([JSON.stringify(named)]));
 };
 let message='';
 await hears('a message',async()=>{message=await say(id)});
 await hears('its edit',()=>sql("UPDATE messages SET content='other words' WHERE id=$1",[message]));
 await hears('a queued message',()=>sql("INSERT INTO room_queued_messages(id,space_id,room_id,session_id,user_id,content,created_at,updated_at) VALUES(gen_random_uuid(),$1,$2,$3,$4,'later',now(),now())",[space,room,id,owner]));
 await hears('a discussion',()=>sql("INSERT INTO room_discussions(id,space_id,room_id,session_id,opened_by_user_id,origin_message_id,kind,round_cap,created_at,updated_at) VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,'explicit',3,now(),now())",[space,room,id,owner,message]));
 await hears('the title',()=>sql("UPDATE sessions SET title='Renamed' WHERE id=$1",[id]));
 await hears('a turn held for quota',()=>sql(`UPDATE runs SET output_json='{"waiting_for_quota":{"until":"soon"}}' WHERE id=$1`,[run]));
 await hears('its release',()=>sql("UPDATE runs SET output_json='{}' WHERE id=$1",[run]));
 heard.length=0;
 await sql('UPDATE sessions SET updated_at=now() WHERE id=$1',[id]);await say(direct);
 await settled();expect(heard).toEqual([]);
});
it('moves the Project, without naming the conversation, when who may read it changes',async ctx=>{
 if(!db.available)return ctx.skip();
 const talk=await conversation(),{id,room}=talk,whole=JSON.stringify({space_id:space,project_id:project});
 const heard=await listen(),moves=async(what:string,write:()=>Promise<unknown>)=>{
  heard.length=0;await write();await expect.poll(()=>heard.length,{message:what}).toBeGreaterThan(0);await settled();
  expect(new Set(heard.map(change=>JSON.stringify(change))),what).toEqual(new Set([whole]));
 };
 await moves('a frozen audience',()=>freeze(talk));
 await moves('its members',()=>sql('DELETE FROM room_conversation_audience_members WHERE session_id=$1',[id]));
 await moves('the roster',()=>sql("UPDATE room_user_members SET status='removed' WHERE room_id=$1 AND user_id=$2",[room,viewer]));
 await moves('an archived conversation',()=>sql("UPDATE sessions SET status='archived' WHERE id=$1",[id]));
 await moves('an archived Room',()=>sql("UPDATE rooms SET status='archived' WHERE id=$1",[room]));
 heard.length=0;await sql("UPDATE space_memberships SET status='removed' WHERE user_id=$1",[viewer]);
 await expect.poll(()=>heard).toEqual([{space_id:space,user_id:viewer}]);
});
it('streams several Projects at once, content-free, and drops only the one the viewer lost',async ctx=>{
 if(!db.available)return ctx.skip();
 const second=randomUUID();
 await sql("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Second','active',now(),now())",[second,space,owner]);
 await seedProjectMainlineRoom(db.pool,{space,project:second,owner});
 await sql("INSERT INTO project_members(id,project_id,space_id,user_id,role,status,created_at,updated_at) VALUES(gen_random_uuid(),$1,$2,$3,'viewer','active',now(),now())",[second,space,viewer]);
 const {id}=await conversation(),stream=await (await serve()).open(project,second,other);
 expect(stream.response.status).toBe(200);expect(stream.response.headers.get('content-type')).toContain('text/event-stream');
 expect([await stream.next(),await stream.next(),await stream.next()]).toEqual([denied(other),ready(project),ready(second)]);
 await create();expect(await stream.next()).toEqual(changed(project));
 await say(id);expect(await stream.next()).toEqual(changed(project,[id]));
 await sql("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2",[project,viewer]);
 expect(await stream.next()).toEqual(denied(project));
 // Its later changes are not announced; the Project still read is.
 await create();await sql("UPDATE projects SET name='Renamed' WHERE id=$1",[second]);
 expect(await stream.next()).toEqual(changed(second));
 expect(stream.raw()).not.toContain('private words');
 // Losing the Space ends what is left.
 await sql("UPDATE space_memberships SET status='removed' WHERE user_id=$1",[viewer]);
 expect(await stream.next()).toEqual(denied(second));expect(await stream.next()).toBeNull();
});
it('never tells the id of a conversation the viewer does not read',async ctx=>{
 if(!db.available)return ctx.skip();
 const frozen=await conversation(),open=await conversation();
 await freeze(frozen);
 const stream=await (await serve()).open(project);expect(await stream.next()).toEqual(ready(project));
 await say(frozen.id);await say(open.id);
 expect(await stream.next()).toEqual(changed(project,[open.id]));
 // Whoever is frozen out hears that the Project moved, not which conversation.
 await freeze(open);await say(open.id);
 expect(await stream.next()).toEqual(changed(project));
 expect(stream.raw()).not.toContain(frozen.id);
});
it('refuses a malformed or oversized watch list, and ends when nothing watched is readable',async ctx=>{
 if(!db.available)return ctx.skip();
 const {app,open}=await serve(),url='/api/v1/me/project-updates/stream';
 for(const query of ['','?watch=nothing',`?${Array.from({length:PROJECT_WATCH_LIMIT+1},()=>`watch=${space}:${randomUUID()}`).join('&')}`])expect((await app.inject({url:url+query})).statusCode).toBe(422);
 const stream=await open(other);expect(await stream.next()).toEqual(denied(other));expect(await stream.next()).toBeNull();
});
it('ends when the session is signed out',async ctx=>{
 if(!db.available)return ctx.skip();
 const stream=await (await serve()).open(project);expect(await stream.next()).toEqual(ready(project));
 __setAuthRepositoryForTests({resolveIdentity:async()=>({ok:false,reason:'denied',statusCode:401,body:''})} as unknown as AuthRepository);__setAuthIdentityForTests(null);
 await create();expect(await stream.next()).toEqual(denied(project));expect(await stream.next()).toBeNull();
});
it('says every half minute that it is there, also when a check is under way at that moment',async ctx=>{
 if(!db.available)return ctx.skip();
 vi.useFakeTimers({toFake:['setInterval','clearInterval']});
 const {open}=await serve(),stream=await open(project),beats=()=>stream.raw().split(': heartbeat').length-1;
 expect(await stream.next()).toEqual(ready(project));
 // Nothing but a comment: read on until the next frame, which a change brings.
 vi.advanceTimersByTime(30_000);await create();expect(await stream.next()).toEqual(changed(project));expect(beats()).toBe(1);
 // The identity service answers slowly: this change is still being checked when the heartbeat is due.
 let answer!:()=>void,asked!:()=>void;const checking=new Promise<void>(resolve=>{asked=resolve}),slow=new Promise<void>(resolve=>{answer=resolve});
 __setAuthIdentityForTests((async()=>{asked();await slow;return {userId:viewer,spaceId:space,sessionToken:viewer}}) as never);
 await create();await checking;
 vi.advanceTimersByTime(30_000);expect(beats()).toBe(1);
 answer();expect(await stream.next()).toEqual(changed(project));
 await create();expect(await stream.next()).toEqual(changed(project));expect(beats()).toBe(2);
});
it('ends an active stream when the server shuts down instead of holding its LISTEN connection',async ctx=>{
 if(!db.available)return ctx.skip();
 const {app,open}=await serve(),stream=await open(project);expect(await stream.next()).toEqual(ready(project));
 await app.close();expect(await stream.next()).toBeNull();
});
