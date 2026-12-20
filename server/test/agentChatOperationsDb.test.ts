import { recallNote } from '../src/modules/agents/noteRecall.js'
import { withTransaction } from '../src/db/tx.js'
import { PgKnowledgeRepository } from '../src/modules/knowledge/repository.js'
import { updateSpaceRetrievalSettings } from '../src/modules/retrieval/settings.js'
import { PgProjectAgentRepository } from "../src/modules/projects/projectAgents.js";
import { seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {ensureDefaultRuntimeProfile,seedAgentWithVersion,seedSpaceMember,seedSpaceOwnerProject} from './support/domainSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import {loadConfig} from '../src/config.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {agentsModule} from '../src/modules/agents/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';
import {PgRouteDecisionRepository} from '../src/modules/routing/repository.js';
import {PgRunRepository} from '../src/modules/runs/repository.js';
import {COMPLETED_TURN_NOT_RETRIED,loadRunTurn} from '../src/modules/runs/turnReadModel.js';

/** Direct conversation turns through the core: one transaction for the session,
 * message, Run and Job; Host work is a frozen request the dispatch performs. */
const db=useTestDatabase(import.meta.filename,{max:6});
let space:string,owner:string,project:string,agent:string,hostId:string,app:ReturnType<typeof buildModuleServer>;
const send=(payload:Record<string,unknown>,key:string=randomUUID(),agentId=agent)=>app.inject({method:'POST',url:`/api/v1/agents/${agentId}/chat`,payload,headers:{'idempotency-key':key}});
const count=async(table:string)=>(await db.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE space_id=$1`,[space])).rows[0].n as number;

it('grants scoped note tools in an owned private chat without account access',async()=>{
 await db.pool.query('UPDATE spaces SET created_by_user_id=$1 WHERE id=$2',[owner,space])
 await db.pool.query("UPDATE agents SET visibility='private',note_access='write' WHERE id=$1",[agent])
 const started=await send({message:'Find my notes'})
 expect(started.statusCode,started.body).toBeLessThan(300)
 const row=(await db.pool.query('SELECT permission_snapshot_json,model_override_json FROM runs WHERE id=$1',[started.json().data.run_id])).rows[0]
 expect(row.model_override_json.note_grant_revision).toBe(0)
 const tools=row.permission_snapshot_json.tool_grants.map((g:{action_id:string})=>g.action_id)
 expect(tools).toEqual(expect.arrayContaining(['conversation.notes.read','knowledge.note.create','knowledge.note.update']))
 expect(tools).not.toContain('personal.account.read')
})

it.each(['off','read'])('continues an unread %s chat and retires only an exposed pointer',async mode=>{
 await db.pool.query('UPDATE spaces SET created_by_user_id=$1 WHERE id=$2',[owner,space])
 await db.pool.query("UPDATE agents SET visibility='private',note_access=$2 WHERE id=$1",[agent,mode])
 const started=await send({message:'Hello',restore_workspace:mode==='off'})
 expect(started.statusCode,started.body).toBe(202)
 const {session_id,run_id}=started.json().data
 const settle=async(id:string,vendor='clean')=>{
  await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1",[id])
  await db.pool.query(`UPDATE host_threads SET dispatch_lock_id=NULL,vendor_session_id=$3,
   last_session_id=$1,status='active' WHERE id=(SELECT host_task_thread_id FROM runs WHERE id=$2)`,
   [session_id,id,vendor])
 }
 await settle(run_id)
 const next=async()=>{
  const sent=await send({session_id,message:'Continue'})
  expect(sent.statusCode,sent.body).toBe(202)
  return (await db.pool.query('SELECT id,model_override_json AS model FROM runs WHERE id=$1',[sent.json().data.run_id])).rows[0]
 }
 const second=await next()
 expect(second.model.workspace.container.kind).toBe(mode==='off'?'direct':'conversation')
 expect(second.model.host_thread.runtime_session_id).toBe('clean')
 if(mode==='read'){
  await updateSpaceRetrievalSettings(db.pool,space,{external_egress_enabled:true})
  await new PgKnowledgeRepository(db.pool).createNote({spaceId:space,userId:owner},{
   title:'Orchard',visibility:'private',plain_text:'Pear harvest',
  })
  const launchId=randomUUID()
  const queued=(await new PgRunRepository(db.pool).getAgentRun(space,second.id))!
  await new PgRouteDecisionRepository(db.pool).routeRun(queued)
  await db.pool.query("UPDATE runs SET status='running' WHERE id=$1",[second.id])
  await db.pool.query("UPDATE run_attempts SET status='running',launch_id=$2 WHERE run_id=$1 AND attempt_number=1",
   [second.id,launchId])
  const row=(await new PgRunRepository(db.pool).getAgentRun(space,second.id))!
  const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri})
  const recalled=await withTransaction(db.pool,tx=>recallNote(tx,{...row,model_override_json:{
   ...second.model,chat_turn:{assigned_task:'Orchard'},
  }},config,{launchId,providerId:null},()=>true))
  expect(recalled).toContain('Pear harvest')
  await settle(second.id)
  const entitled=await next()
  expect(entitled.model.host_thread).toMatchObject({fresh:false,runtime_session_id:'clean'})
  await settle(entitled.id)
  await db.pool.query("UPDATE agents SET note_access='off',note_grant_revision=note_grant_revision+1 WHERE id=$1",[agent])
  const disabled=await next()
  expect(disabled.model.workspace.container.kind).toBe('direct')
  expect(disabled.model.host_thread.runtime_session_id).toBeNull()
  await settle(disabled.id,'ordinary')
  await db.pool.query("UPDATE agents SET note_access='read',note_grant_revision=note_grant_revision+1 WHERE id=$1",[agent])
  expect((await next()).model.host_thread).toMatchObject({fresh:true,runtime_session_id:null})
 }
})

beforeEach(async()=>{
 await resetTables(db.pool,['spaces','users','hosts','machines','jobs'],{cascade:true});
 space=randomUUID();owner=randomUUID();project=randomUUID();agent=randomUUID();hostId=randomUUID();
 await seedSpaceOwnerProject(db.pool,{space,owner,project,spaceType:'personal'});
 await db.pool.query("INSERT INTO machines(id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES($1,$2,'Desk','desktop',now(),now())",[hostId,owner]);
 await db.pool.query(`INSERT INTO hosts(id,owner_user_id,machine_id,name,kind,environment_kind,status,capabilities_json,last_heartbeat_at,created_at,updated_at)
  VALUES($1,$2,$1,'Desk','remote','linux_native','online',$3::jsonb,now(),now(),now())`,[hostId,owner,JSON.stringify({execution_workspaces:{version:2},runtimes:[],versions:{},installations:{opencode:[{id:'managed:1.0.0',version:'1.0.0',logged_in:true,health_check_protocol:'acp',options:{config_options:[],prompt_capabilities:{image:true,embedded_context:false,resource_link:true}}}]}})]);
 await seedAgentWithVersion(db.pool,{space,owner,agent,version:randomUUID(),seedDefaultRuntimeProfile:false});
 await ensureDefaultRuntimeProfile(db.pool,{agent,space,runtimeKey:'opencode',executionHostId:hostId,runtimeInstallation:'managed:1.0.0',workspaceMode:'managed'});
 app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[agentsModule,systemActionsModule]);
 __setAuthIdentityForTests({spaceId:space,userId:owner});
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app.close();});

describe('direct Agent turns (real PostgreSQL)',()=>{
 it('commits the session, message, Run and Job together and replays the receipt without a second turn',async()=>{
  const key=randomUUID(),body={message:'  Plan the week  ',restore_workspace:true};
  const first=await send(body,key);
  expect(first.statusCode,first.body).toBe(202);
  const receipt=first.json().data as {run_id:string;session_id:string;user_message_id:string;space_id:string;status:string};
  expect(receipt).toMatchObject({space_id:space,status:'queued',event_stream_url:`/api/v1/runs/${receipt.run_id}/turn/stream`});
  const replay=await app.inject({method:'POST',url:'/api/v1/actions/agent.chat.send',payload:{...body,agent_id:agent},headers:{'idempotency-key':key}});
  expect(replay.json()).toEqual(first.json());
  expect([await count('messages'),await count('runs')]).toEqual([1,1]);
  const run=(await db.pool.query("SELECT status,trigger_origin,model_override_json FROM runs WHERE id=$1",[receipt.run_id])).rows[0];
  expect(run).toMatchObject({status:'queued',trigger_origin:'manual'});
  // The restore is a frozen request for the Host dispatch, not Host IO in this transaction.
  expect(run.model_override_json.chat_turn).toMatchObject({assigned_task:'Plan the week',user_message_id:receipt.user_message_id,restore_managed_workspace:{include_workspace:true}});
  expect((await db.pool.query("SELECT payload_json->>'run_id' AS run FROM jobs WHERE space_id=$1 AND job_type='agent_run'",[space])).rows).toEqual([{run:receipt.run_id}]);
  // The same conversation refuses an overlapping turn as a conflict, writing nothing.
  const overlap=await send({message:'Again',session_id:receipt.session_id});
  expect(overlap.statusCode,overlap.body).toBe(409);
  expect(await count('messages')).toBe(1);
 });

 it('rolls the whole turn back when its Job cannot be written',async()=>{
  await db.pool.query("CREATE FUNCTION refuse_chat_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'job refused'; END $$");
  await db.pool.query("CREATE TRIGGER refuse_chat_job BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION refuse_chat_job()");
  try{
   const refused=await send({message:'Hello'});
   expect(refused.statusCode).toBe(500);
   expect([await count('sessions'),await count('messages'),await count('runs')]).toEqual([0,0,0]);
  }finally{await db.pool.query('DROP TRIGGER refuse_chat_job ON jobs');await db.pool.query('DROP FUNCTION refuse_chat_job()');}
 });

 it('hides invisible Agents and sessions and refuses empty or foreign-context turns before writing',async()=>{
  const stranger=randomUUID();
  await seedSpaceMember(db.pool,{space,user:stranger});
  const first=(await send({message:'Mine'})).json().data as {session_id:string;run_id:string};
  await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1",[first.run_id]);
  expect((await send({message:''})).statusCode).toBe(422);
  expect((await send({message:'Elsewhere',session_id:first.session_id,project_id:project})).statusCode).toBe(409);
  __setAuthIdentityForTests({spaceId:space,userId:stranger});
  // The Agent is shared in the Space, but the session is the owner's.
  expect((await send({message:'Peek',session_id:first.session_id})).statusCode).toBe(404);
  const retry=await app.inject({method:'POST',url:`/api/v1/agents/${agent}/chat/retry`,payload:{run_id:first.run_id},headers:{'idempotency-key':randomUUID()}});
  expect(retry.statusCode).toBe(404);
  await db.pool.query("UPDATE agents SET visibility='private' WHERE id=$1",[agent]);
  expect((await send({message:'Hi'})).statusCode).toBe(404);
  expect(await count('messages')).toBe(1);
 });

 it('retries a failed turn once per key with its original message, keeping the restore request',async()=>{
  const first=(await send({message:'Draft',restore_workspace:true})).json().data as {session_id:string;run_id:string;user_message_id:string};
  const retry=(key:string)=>app.inject({method:'POST',url:`/api/v1/agents/${agent}/chat/retry`,payload:{run_id:first.run_id},headers:{'idempotency-key':key}});
  expect((await retry(randomUUID())).statusCode).toBe(409);
  await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1",[first.run_id]);
  await db.pool.query("UPDATE conversation_runtime_sessions SET active_turn_user_id=NULL,active_turn_claimed_at=NULL WHERE session_id=$1",[first.session_id]).catch(()=>undefined);
  await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL WHERE agent_id=$1",[agent]);
  const key=randomUUID(),retried=await retry(key);
  expect(retried.statusCode,retried.body).toBe(202);
  const data=retried.json().data as {run_id:string;retry_of_run_id:string;user_message_id:string};
  expect(data).toMatchObject({retry_of_run_id:first.run_id,user_message_id:first.user_message_id});
  expect((await retry(key)).json()).toEqual(retried.json());
  expect((await db.pool.query("SELECT model_override_json->'chat_turn' AS turn FROM runs WHERE id=$1",[data.run_id])).rows[0].turn).toMatchObject({retry_of_run_id:first.run_id,restore_managed_workspace:{include_workspace:true}});
  expect(await count('runs')).toBe(2);
 });

 it.each(['runtime_model_handoff_required','runtime_timeout'])('retries a failed turn with the appropriate saved model (%s)',async errorCode=>{
  const first=(await send({message:'Draft'})).json().data as {session_id:string;run_id:string;user_message_id:string};
  const model=(value:string)=>[{id:'model',category:'model',type:'select',value}];
  await db.pool.query(`UPDATE runs SET status='failed',error_json=jsonb_build_object('error_code',$2::text),
   model_override_json=model_override_json||jsonb_build_object('acp_session_config',$3::jsonb) WHERE id=$1`,
   [first.run_id,errorCode,JSON.stringify(model('gpt-5.6-sol'))]);
  await db.pool.query('UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE session_id=$1',
   [first.session_id,JSON.stringify(model('gpt-6.2-sol'))]);
  await db.pool.query('UPDATE host_threads SET dispatch_lock_id=NULL WHERE agent_id=$1',[agent]);
  const retry=await app.inject({method:'POST',url:`/api/v1/agents/${agent}/chat/retry`,payload:{run_id:first.run_id},headers:{'idempotency-key':randomUUID()}});
  expect(retry.statusCode,retry.body).toBe(202);
  expect(retry.json().data.user_message_id).toBe(first.user_message_id);
  const replaced=await new PgRunRepository(db.pool).getRun(space,retry.json().data.run_id);
  expect(replaced?.model_override_json).toMatchObject({acp_session_config:model(errorCode==='runtime_model_handoff_required'?'gpt-6.2-sol':'gpt-5.6-sol')});
  expect(await count('messages')).toBe(1);
 });

 it('retries only the newest failure of a turn, and nothing once a retry of it succeeded',async()=>{
  const first=(await send({message:'Draft'})).json().data as {session_id:string;run_id:string;user_message_id:string};
  const retry=(runId:string,key:string=randomUUID())=>app.inject({method:'POST',url:`/api/v1/agents/${agent}/chat/retry`,payload:{run_id:runId},headers:{'idempotency-key':key}});
  const settle=async(runId:string,status:'failed'|'succeeded')=>{
   // A Run only succeeds on the runtime it was routed to.
   if(status==='succeeded')await new PgRouteDecisionRepository(db.pool).routeRun((await new PgRunRepository(db.pool).getAgentRun(space,runId))!);
   await db.pool.query('UPDATE runs SET status=$2 WHERE id=$1',[runId,status]);
   // Its reply is published, which is what hands the conversation's turn back.
   if(status==='succeeded')await db.pool.query("INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,created_at) VALUES($1,$2,$3,0,'chat_completed','succeeded',now())",[randomUUID(),space,runId]);
   await db.pool.query('UPDATE host_threads SET dispatch_lock_id=NULL WHERE agent_id=$1',[agent]);
  };
  const replaced=(response:Awaited<ReturnType<typeof retry>>)=>{
   expect(response.statusCode,response.body).toBe(409);
   expect(response.json().error.message).toBe('This failed Run has already been replaced by a retry');
  };
  await settle(first.run_id,'failed');
  const firstKey=randomUUID(),second=await retry(first.run_id,firstKey);
  expect(second.statusCode,second.body).toBe(202);
  const secondRun=second.json().data.run_id as string;
  // The first retry failed in turn: the chain's newest failure is retried, never the Run it replaced.
  await settle(secondRun,'failed');
  replaced(await retry(first.run_id));
  // A receipt that was lost is still replayed by its own key, without another Run.
  expect((await retry(first.run_id,firstKey)).json()).toEqual(second.json());
  const third=await retry(secondRun);
  expect(third.statusCode,third.body).toBe(202);
  const thirdRun=third.json().data.run_id as string;
  expect(third.json().data).toMatchObject({retry_of_run_id:secondRun,user_message_id:first.user_message_id});
  // The turn succeeded: no Run of the settled chain executes again, including while the conversation is idle.
  await settle(thirdRun,'succeeded');
  replaced(await retry(first.run_id));
  replaced(await retry(secondRun));
  expect((await retry(thirdRun)).statusCode).toBe(409);
  expect(await count('runs')).toBe(3);
  expect((await db.pool.query("SELECT run_id,metadata_json->'retry_run_ids' AS retries FROM messages WHERE id=$1",[first.user_message_id])).rows[0])
   .toEqual({run_id:first.run_id,retries:[secondRun,thirdRun]});
  // An unrelated later turn does not reopen the earlier chain either.
  const later=await send({message:'Next',session_id:first.session_id});
  expect(later.statusCode,later.body).toBe(202);
  await settle(later.json().data.run_id,'succeeded');
  replaced(await retry(first.run_id));
  expect(await count('runs')).toBe(4);
 });

 it('never re-executes a Run that completed, whether its reply was delivered, undecided or failed to publish',async()=>{
  const retry=(runId:string)=>app.inject({method:'POST',url:`/api/v1/agents/${agent}/chat/retry`,payload:{run_id:runId},headers:{'idempotency-key':randomUUID()}});
  // The same projection the turn stream sends the person.
  const turnOf=async(runId:string)=>(await loadRunTurn(db.pool,{spaceId:space,runId,viewerUserId:owner},()=>false))?.state;
  const complete=(runId:string,status:'succeeded'|'failed',index:number)=>db.pool.query(
   "INSERT INTO run_events(id,space_id,run_id,event_index,event_type,status,created_at) VALUES($1,$2,$3,$4,'chat_completed',$5,now())",[randomUUID(),space,runId,index,status]);
  const finish=async(runId:string,status:'succeeded'|'degraded')=>{
   await new PgRouteDecisionRepository(db.pool).routeRun((await new PgRunRepository(db.pool).getAgentRun(space,runId))!);
   await db.pool.query("UPDATE runs SET status=$2 WHERE id=$1",[runId,status]);
   await db.pool.query('UPDATE host_threads SET dispatch_lock_id=NULL WHERE agent_id=$1',[agent]);
  };
  const refused=async(runId:string)=>{
   const response=await retry(runId);
   expect(response.statusCode,response.body).toBe(409);
   expect(response.json().error.message).toBe(COMPLETED_TURN_NOT_RETRIED);
  };
  const delivered=(await send({message:'Delivered'})).json().data as {session_id:string;run_id:string};
  await finish(delivered.run_id,'degraded');
  // Its reply is published, which hands the conversation's turn back: the conversation is idle, and only the
  // Run's own outcome stands between it and a second execution of its instruction.
  await complete(delivered.run_id,'succeeded',0);
  expect(await turnOf(delivered.run_id)).toBe('done');
  await refused(delivered.run_id);
  // Degraded before its reply was decided: the turn still reads as working, and it is not retried either.
  const undecided=await send({message:'Undecided',session_id:delivered.session_id});
  expect(undecided.statusCode,undecided.body).toBe(202);
  const undecidedRun=undecided.json().data.run_id as string;
  await finish(undecidedRun,'degraded');
  expect(await turnOf(undecidedRun)).toBe('working');
  await refused(undecidedRun);
  // Its reply then failed to publish: the turn reads failed, but what the Run did stays done, so it never runs again.
  await complete(undecidedRun,'failed',0);
  expect(await turnOf(undecidedRun)).toBe('failed');
  await refused(undecidedRun);
  // The same for a succeeded Run whose finalization kept failing until it was completed as failed.
  const unpublished=await send({message:'Unpublished',session_id:delivered.session_id});
  expect(unpublished.statusCode,unpublished.body).toBe(202);
  const unpublishedRun=unpublished.json().data.run_id as string;
  await finish(unpublishedRun,'succeeded');
  await complete(unpublishedRun,'failed',0);
  expect(await turnOf(unpublishedRun)).toBe('failed');
  await refused(unpublishedRun);
  expect(await count('runs')).toBe(3);
 });

 it('starts one Run when the same failed turn is retried twice at once',async()=>{
  // Two clicks, two tabs: different keys, so neither is a replay. The conversation lock serializes them,
  // and the second finds the Run already replaced (or the conversation's turn taken) rather than starting again.
  const first=(await send({message:'Draft'})).json().data as {session_id:string;run_id:string};
  await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1",[first.run_id]);
  await db.pool.query('UPDATE host_threads SET dispatch_lock_id=NULL WHERE agent_id=$1',[agent]);
  const retry=()=>app.inject({method:'POST',url:`/api/v1/agents/${agent}/chat/retry`,payload:{run_id:first.run_id},headers:{'idempotency-key':randomUUID()}});
  const responses=await Promise.all([retry(),retry()]);
  expect(responses.map(response=>response.statusCode).sort(),responses.map(response=>response.body).join('\n')).toEqual([202,409]);
  expect(await count('runs')).toBe(2);
  expect((await db.pool.query("SELECT count(*)::int AS n FROM runs WHERE model_override_json->'chat_turn'->>'retry_of_run_id'=$1",[first.run_id])).rows[0].n).toBe(1);
 });
});


describe('reusable Project Agent turns (real PostgreSQL)', () => {
 it('makes a Project chat turn owner-only once the person allows Gmail reads there, and Space-shared otherwise', async () => {
  await seedMainlineRoomsForAllProjects(db.pool);
  await new PgProjectAgentRepository(db.pool).upsertActive({spaceId: space, projectId: project, agentId: agent, userId: owner});
  const visibility = async (res: Awaited<ReturnType<typeof send>>) => {
   expect(res.statusCode, res.body).toBe(202);
   return (await db.pool.query("SELECT visibility FROM runs WHERE id=$1", [res.json().data.run_id])).rows[0].visibility;
  };
  expect(await visibility(await send({message:'Plan', project_id: project}))).toBe('space_shared');
  // ADR 0033: with an active, opted-in Gmail connection the Agent may read mail here, so the Run is the owner's alone.
  const credential = randomUUID();
  await db.pool.query("INSERT INTO credentials(id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,metadata_json,created_at,updated_at) VALUES($1,$2,$3,'Gmail','gmail_oauth','enc:x','[]'::jsonb,'{}'::jsonb,now(),now())", [credential, space, owner]);
  await db.pool.query(`INSERT INTO gmail_connections(id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,granted_scopes,connected_at,agent_read_enabled,created_at,updated_at)
   VALUES($1,$2,$3,'sub-1','me@example.test',$4,'active',1,'[]'::jsonb,now(),true,now(),now())`, [randomUUID(), space, owner, credential]);
  expect(await visibility(await send({message:'Summarize my mail', project_id: project}))).toBe('private');
 });

 it('dispatches and retries in the selected Project, then refuses both after original Agent access is revoked', async () => {
  const projectOwner = randomUUID(), projectB = randomUUID();
  await seedSpaceMember(db.pool, {space, user: projectOwner});
  await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1", [space]);
  await db.pool.query("UPDATE projects SET owner_user_id=$2 WHERE id=$1", [project, projectOwner]);
  await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), space, project, owner]);
  await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Second','active',now(),now())", [projectB, space, owner]);
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query("UPDATE agents SET access_project_id=$2 WHERE id=$1", [agent, project]);
  for (const projectId of [project, projectB]) await new PgProjectAgentRepository(db.pool).upsertActive({spaceId: space, projectId, agentId: agent, userId: owner});
  const a = await send({message:'First Project', project_id: project});
  const b = await send({message:'Second Project', project_id: projectB});
  expect(a.statusCode,a.body).toBe(202);
  expect(b.statusCode,b.body).toBe(202);
  const first = b.json().data as {session_id: string; run_id: string; user_message_id: string};
  const runScope = async (id: string) => (await db.pool.query("SELECT project_id,host_task_thread_id FROM runs WHERE id=$1", [id])).rows[0];
  const scopeA = await runScope(a.json().data.run_id), scopeB = await runScope(first.run_id);
  expect(scopeA.project_id).toBe(project);
  expect(scopeB.project_id).toBe(projectB);
  expect(scopeA.host_task_thread_id).not.toBe(scopeB.host_task_thread_id);
  const folder = randomUUID(), location = randomUUID();
  await db.pool.query(`INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,protected,system_managed,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Project A folder','active','code',false,false,now(),now())`, [folder, space, project, owner]);
  await db.pool.query(`INSERT INTO workspace_locations(id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'remote','/workspace/project-a',true,'active',now(),now())`, [location, space, folder, hostId]);
  await db.pool.query("UPDATE agent_runtime_profiles SET workspace_mode='location', workspace_location_id=$2 WHERE agent_id=$1", [agent, location]);
  const catalog = await app.inject({method:'GET', url:`/api/v1/agents/${agent}/conversation-backends?session_id=${first.session_id}&project_id=${projectB}`});
  expect(catalog.statusCode, catalog.body).toBe(200);
  expect(catalog.json().options).toEqual([expect.objectContaining({usable:true, workspace_mode:'managed', workspace_location_id:null})]);

  await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1", [first.run_id]);
  await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL WHERE id=$1", [scopeB.host_task_thread_id]);
  const retry = () => app.inject({method:'POST',url:`/api/v1/agents/${agent}/chat/retry`,payload:{run_id:first.run_id},headers:{'idempotency-key':randomUUID()}});
  const retried = await retry();
  expect(retried.statusCode,retried.body).toBe(202);
  const retriedRunId = retried.json().data.run_id as string;
  expect(await runScope(retriedRunId)).toEqual(scopeB);
  const retriedRun = (await new PgRunRepository(db.pool).getAgentRun(space, retriedRunId))!;
  const routed = await new PgRouteDecisionRepository(db.pool).routeRun(retriedRun);
  expect(routed.runtime_profile_snapshot_json).toMatchObject({execution_host_id:hostId, workspace_mode:'managed', workspace_location_id:null});
  expect(retried.json().data.user_message_id).toBe(first.user_message_id);
  await db.pool.query("UPDATE runs SET status='failed' WHERE id=$1", [retried.json().data.run_id]);
  await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL WHERE id=$1", [scopeB.host_task_thread_id]);
  const before = [await count('runs'),await count('messages')];
  await db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, owner]);
  expect((await retry()).statusCode).toBe(404);
  expect((await send({message:'Cannot use old access',project_id:projectB})).statusCode).toBe(404);
  expect([await count('runs'),await count('messages')]).toEqual(before);
 });
});
