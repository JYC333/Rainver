import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {useTestDatabase} from './support/testDatabase.js';
import {resetTables} from './support/resetTables.js';
import {seedAgentWithVersion,seedServerHost,seedSpaceMember,seedSpaceOwnerProject} from './support/domainSeeds.js';
import {buildModuleServer} from './support/moduleServer.js';
import {loadConfig} from '../src/config.js';
import {__setAuthIdentityForTests} from '../src/modules/auth/identity.js';
import {agentsModule} from '../src/modules/agents/index.js';
import {agentRolesModule} from '../src/modules/agentRoles/index.js';
import {systemActionsModule} from '../src/modules/systemActions/index.js';

const db=useTestDatabase(import.meta.filename,{max:6});
let personal:string,team:string,user:string,member:string,project:string,app:ReturnType<typeof buildModuleServer>;
const as=(spaceId:string,userId:string)=>__setAuthIdentityForTests({spaceId,userId});
const inject=(method:'POST'|'PATCH'|'PUT',url:string,payload:object,key:string|null=randomUUID())=>app.inject({method,url,payload,headers:key?{'idempotency-key':key}:{}});
const call=(id:string,input:object,key:string=randomUUID())=>inject('POST','/api/v1/actions/'+id,input,key);
const rows=async(sql:string,params:unknown[]=[])=>(await db.pool.query(sql,params)).rows;

beforeEach(async()=>{
 await resetTables(db.pool,['spaces','users'],{cascade:true});
 personal=randomUUID();team=randomUUID();user=randomUUID();member=randomUUID();project=randomUUID();
 await seedSpaceOwnerProject(db.pool,{space:personal,owner:user,project:randomUUID(),spaceType:'personal'});
 await db.pool.query("INSERT INTO spaces(id,name,type,created_by_user_id,created_at,updated_at) VALUES($1,'Team','team',$2,now(),now())",[team,user]);
 await db.pool.query("INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'owner','active',now(),now())",[randomUUID(),team,user]);
 await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Team project','active',now(),now())",[project,team,user]);
 await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,created_at,updated_at) VALUES($1,$2,$3,$4,'owner',now(),now()) ON CONFLICT DO NOTHING",[randomUUID(),team,project,user]).catch(()=>undefined);
 await seedSpaceMember(db.pool,{space:team,user:member});
 app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[agentsModule,agentRolesModule,systemActionsModule]);
 as(team,user);
});
afterEach(async()=>{__setAuthIdentityForTests(null);await app.close();});

describe('Agent definition operations (real PostgreSQL)',()=>{
 it('creates in the Personal Space through formal and generic entries with one key, and keeps the definition policies it was sent',async()=>{
  await db.pool.query('UPDATE spaces SET created_by_user_id=$1 WHERE id=$2',[user,personal]);
  const key=randomUUID(),body={name:'  Writer  ',description:'Drafts',system_prompt:'Write plainly.',tool_policy_json:{domains:['notes']},schedule_config_json:{cron:null}};
  const formal=await inject('POST','/api/v1/agents',body,key);
  expect(formal.statusCode,formal.body).toBe(201);
  const receipt=formal.json().data as {id:string;space_id:string;agent_id:string};
  expect(receipt.space_id).toBe(personal);
  expect((await call('agent.create',body,key)).json()).toEqual(formal.json());
  expect((await call('agent.create',{...body,name:'Other'},key)).json().error.code).toBe('idempotency_key_reused');
  expect(await rows('SELECT name,visibility,space_id FROM agents WHERE id=$1',[receipt.id])).toEqual([{name:'Writer',visibility:'private',space_id:personal}]);
  expect((await rows('SELECT av.tool_policy_json FROM agents a JOIN agent_versions av ON av.id=a.current_version_id WHERE a.id=$1',[receipt.id]))[0].tool_policy_json).toEqual({domains:['notes']});
  // Retired deployment fields and unknown keys never reach the writer.
  as(personal,user);
  expect(await rows('SELECT note_access FROM agents WHERE id=$1',[receipt.id])).toEqual([{note_access:'write'}]);
  const grant={agent_id:receipt.id,note_grant:{mode:'read',folder_id:null,revision:0}};
  const result=await call('agent.update',grant);
  expect(result.statusCode,result.body).toBe(200);
  expect((await call('agent.update',grant)).statusCode).toBe(409);
  expect(await rows('SELECT note_access FROM agents WHERE id=$1',[receipt.id])).toEqual([{note_access:'read'}]);
  as(team,user);
  expect((await call('agent.create',{name:'X',runtime_key:'codex'})).statusCode).toBe(422);
  expect((await call('agent.create',{name:'   '})).json().error.code).toBe('operation_invalid_input');
  expect((await rows('SELECT count(*)::int AS n FROM agents WHERE owner_user_id=$1',[user]))[0].n).toBe(1);
 });

 it('places Project creation in its Space for writers only',async()=>{
  const created=await call('agent.create',{name:'Project agent',project_id:project});
  expect(created.statusCode,created.body).toBe(201);
  expect(await rows('SELECT space_id,project_id,access_project_id,visibility FROM agents WHERE id=$1',[created.json().data.id])).toEqual([{space_id:team,project_id:null,access_project_id:project,visibility:'space_shared'}]);
  as(team,member);
  expect((await call('agent.create',{name:'Intruder',project_id:project})).statusCode).toBe(404);
  await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1",[project]);as(team,user);
  expect((await call('agent.create',{name:'Late',project_id:project})).statusCode).toBe(404);
 });

 it('applies identity and configuration in one transaction and hides another person\'s Agent',async()=>{
  const agent=randomUUID(),version=randomUUID();
  await seedAgentWithVersion(db.pool,{agent,version,space:team,owner:user});
  const bad=await inject('PATCH',`/api/v1/agents/${agent}`,{name:'Renamed',execution_constraints:{max_run_time_seconds:0}});
  expect(bad.statusCode,bad.body).toBe(422);
  expect(await rows('SELECT name,current_version_id FROM agents WHERE id=$1',[agent])).toEqual([{name:'Research Agent',current_version_id:version}]);
  const ok=await inject('PATCH',`/api/v1/agents/${agent}`,{name:'Renamed',system_prompt:'New prompt'});
  expect(ok.statusCode,ok.body).toBe(200);
  const [after]=await rows('SELECT a.name,av.system_prompt,a.current_version_id FROM agents a JOIN agent_versions av ON av.id=a.current_version_id WHERE a.id=$1',[agent]);
  expect(after).toMatchObject({name:'Renamed',system_prompt:'New prompt'});expect(after.current_version_id).not.toBe(version);
  const restored=await inject("POST",`/api/v1/agents/${agent}/versions/${version}/restore`,{});
  expect(restored.statusCode,restored.body).toBe(200);
  expect((await rows('SELECT av.system_prompt FROM agents a JOIN agent_versions av ON av.id=a.current_version_id WHERE a.id=$1',[agent]))[0].system_prompt).toBe('Test research agent.');
  const jobsBefore=(await rows('SELECT count(*)::int AS n FROM jobs WHERE space_id=$1',[team]))[0].n;
  const config=await inject('POST',`/api/v1/agents/${agent}/config`,{output_schema_json:{type:'object'}});
  expect(config.statusCode,config.body).toBe(200);
  // Config reaches a Run through its immutable AgentVersion: no derived-context refresh Job.
  expect((await rows('SELECT count(*)::int AS n FROM jobs WHERE space_id=$1',[team]))[0].n).toBe(jobsBefore);
  // The config route keeps its config-only body.
  expect((await inject('POST',`/api/v1/agents/${agent}/config`,{role_instruction:'x'})).statusCode).toBe(422);
  // A Space member may read the shared Agent but not change it.
  as(team,member);
  expect((await inject('PATCH',`/api/v1/agents/${agent}`,{name:'Hijack'})).statusCode).toBe(404);
  expect((await inject('POST',`/api/v1/agents/${agent}/config`,{system_prompt:'Hijack'})).statusCode).toBe(404);
  expect((await rows('SELECT name FROM agents WHERE id=$1',[agent]))[0].name).toBe('Renamed');
 });

 it('rejects new inapplicable resource declarations through create and the generic context policy field',async()=>{
  const context_policy_json={system_resources:{skills:[],data_packs:['unrecognized_pack']}};
  const agent=randomUUID(),version=randomUUID();
  await seedAgentWithVersion(db.pool,{agent,version,space:team,owner:user});
  expect((await call('agent.create',{name:'Invalid resources',project_id:project,context_policy_json})).statusCode).toBe(422);
  expect((await call('agent.config.update',{agent_id:agent,context_policy_json})).statusCode).toBe(422);
  expect(await rows('SELECT current_version_id FROM agents WHERE id=$1',[agent])).toEqual([{current_version_id:version}]);
 });

 it('owns Runtime Profiles under the Agent lock and refuses credentials and egress',async()=>{
  const agent=randomUUID();
  await seedAgentWithVersion(db.pool,{agent,version:randomUUID(),space:team,owner:user});
  const url=`/api/v1/agents/${agent}/runtime-profiles`;
  expect((await inject('POST',url,{name:'Cred',runtime_key:'opencode',runtime_config_json:{credential_profile_id:'secret'}})).statusCode).toBe(422);
  expect((await inject('POST',url,{name:'Cred',runtime_key:'opencode',egress_profile:'open'})).statusCode).toBe(422);
  const created=await inject('POST',url,{name:'Second',runtime_key:'opencode'});
  expect(created.statusCode,created.body).toBe(201);
  const profile=created.json().data.profile_id as string;
  const patched=await inject('PATCH',`${url}/${profile}`,{enabled:false});
  expect(patched.statusCode,patched.body).toBe(200);
  expect(await rows('SELECT name,enabled,is_default FROM agent_runtime_profiles WHERE id=$1',[profile])).toEqual([{name:'Second',enabled:false,is_default:false}]);
  // Switching a native Profile to model_provider needs a Provider and model; an explicit null clears only the named field.
  expect((await inject('PATCH',`${url}/${profile}`,{backend_mode:'model_provider'})).statusCode).toBe(422);
  expect((await inject('PATCH',`${url}/${profile}`,{runtime_policy_json:null})).statusCode).toBe(200);
  expect(await rows('SELECT name,backend_mode,enabled FROM agent_runtime_profiles WHERE id=$1',[profile])).toEqual([{name:'Second',backend_mode:'runtime_native',enabled:false}]);
  // Unsetting the only default is a deterministic conflict, rolled back and cached.
  const [current]=await rows('SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default',[agent]);
  const key=randomUUID();
  const conflict=await inject('PATCH',`${url}/${current.id}`,{is_default:false},key);
  expect(conflict.statusCode,conflict.body).toBe(409);
  const replay=await inject('PATCH',`${url}/${current.id}`,{is_default:false},key);
  expect(replay.statusCode).toBe(409);expect(replay.json().error.code).toBe(conflict.json().error.code);
  as(team,member);
  expect((await inject('POST',url,{name:'Member',runtime_key:'opencode'})).statusCode).toBe(404);
  expect((await inject('POST',`${url}/resolve-host-target`,{execution_host_id:randomUUID(),workspace_mode:'managed',runtime_key:'codex',runtime_installation:'default'})).statusCode).toBe(404);
 });

 it('lets an owner edit an existing Runtime Profile while the Agent is disabled',async()=>{
  const agent=randomUUID();
  await seedAgentWithVersion(db.pool,{agent,version:randomUUID(),space:team,owner:user});
  const [profile]=await rows('SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default',[agent]);
  const agentUrl=`/api/v1/agents/${agent}`;
  const url=`${agentUrl}/runtime-profiles`;
  const disabled=await inject('PATCH',agentUrl,{status:'disabled'});
  expect(disabled.statusCode,disabled.body).toBe(200);

  const listed=await app.inject({method:'GET',url});
  expect(listed.statusCode,listed.body).toBe(200);
  expect(listed.json()).toEqual(expect.arrayContaining([expect.objectContaining({id:profile.id})]));
  const saved=await inject('PATCH',`${url}/${profile.id}`,{name:'Ready for later'});
  expect(saved.statusCode,saved.body).toBe(200);

  const run=await inject('POST',`${agentUrl}/runs`,{prompt:'Summarize',project_id:project});
  expect(run.statusCode,run.body).toBe(409);
  expect(await rows('SELECT id FROM runs WHERE agent_id=$1',[agent])).toEqual([]);
  as(team,member);
  expect((await inject('PATCH',`${url}/${profile.id}`,{name:'Unauthorized'})).statusCode).toBe(404);
  expect(await rows('SELECT a.status,p.name FROM agents a JOIN agent_runtime_profiles p ON p.agent_id=a.id WHERE p.id=$1',[profile.id]))
    .toEqual([{status:'disabled',name:'Ready for later'}]);
 });

 it('keeps Space defaults with owners/admins and Assistant preferences with their configurer',async()=>{
  const write={runtime_key:'opencode',backend_mode:'runtime_native'};
  as(team,member);
  expect((await inject('PUT','/api/v1/agents/runtime-default',write)).statusCode).toBe(404);
  as(team,user);
  expect((await inject('PUT','/api/v1/agents/runtime-default',{...write,model_name:'x'})).statusCode).toBe(422);
  const set=await inject('PUT','/api/v1/agents/runtime-default',write);
  expect(set.statusCode,set.body).toBe(200);expect(set.json().data).toEqual({id:team,space_id:team});
  const settings=await inject('PATCH','/api/v1/agents/default-assistant/settings',{verbosity:'concise'});
  expect(settings.statusCode,settings.body).toBe(200);
  expect((await inject('PATCH','/api/v1/agents/default-assistant/settings',{default_project_id:randomUUID()})).statusCode).toBe(422);
  as(team,member);
  expect((await inject('PATCH','/api/v1/agents/default-assistant/settings',{verbosity:'detailed'})).statusCode).toBe(404);
  expect((await inject('PATCH',`/api/v1/agents/default-assistant/settings?project_id=${project}`,{verbosity:'detailed'})).statusCode).toBe(404);
 });

 it('queues a person-started Run with the server-owned origin and creates from a role',async()=>{
  const agent=randomUUID();
  await seedAgentWithVersion(db.pool,{agent,version:randomUUID(),space:team,owner:user});
  // The same request that succeeds below, plus a body origin: refused, and no Run is stored.
  expect((await inject('POST',`/api/v1/agents/${agent}/runs`,{prompt:'Summarize',project_id:project,trigger_origin:'automation'})).statusCode).toBe(422);
  expect(await rows('SELECT id FROM runs WHERE agent_id=$1',[agent])).toEqual([]);
  expect((await inject('POST',`/api/v1/agents/${agent}/run`,{prompt:'x',run_type:'system',project_id:project})).statusCode).toBe(422);
  // Without a Project the access owner places the Run in the Personal Space, where this team Agent is absent.
  expect((await inject('POST',`/api/v1/agents/${agent}/run`,{prompt:'x'})).statusCode).toBe(404);
  const run=await inject('POST',`/api/v1/agents/${agent}/runs`,{prompt:'Summarize',project_id:project});
  expect(run.statusCode,run.body).toBe(201);
  expect(await rows('SELECT trigger_origin,status,project_id,space_id FROM runs WHERE id=$1',[run.json().data.run_id])).toEqual([{trigger_origin:'manual',status:'queued',project_id:project,space_id:team}]);
  const role=await inject('POST','/api/v1/agent-roles/research_reader/agents',{name:'Reader',system_prompt:'Read carefully.'});
  expect(role.statusCode,role.body).toBe(201);
  expect(await rows(
   'SELECT name,space_id,source_role_id,source_role_version_id FROM agents WHERE id=$1',
   [role.json().data.id],
  )).toEqual([{name:'Reader',space_id:personal,source_role_id:'research_reader',source_role_version_id:'research_reader:v1'}]);
  expect((await inject('POST','/api/v1/agent-roles/absent/agents',{name:'None'})).statusCode).toBe(404);
  expect((await inject('POST','/api/v1/agent-templates/research_reader/agents',{name:'Legacy'})).statusCode).toBe(404);
 });

 it('creates from the model source the person chose, once, and from the Space default when none is named',async()=>{
  const server=randomUUID(),paired=randomUUID(),mine=randomUUID(),shared=randomUUID();
  await seedServerHost(db.pool,{id:paired,installations:{opencode:[{id:'own',version:'2.0.1',logged_in:true,options:null}]}});
  await db.pool.query("UPDATE hosts SET kind='remote',environment_kind='linux_native',owner_user_id=$2 WHERE id=$1",[paired,member]);
  await seedServerHost(db.pool,{id:server,installations:{opencode:[{id:'managed:2.0.1',version:'2.0.1',logged_in:null,options:null}]}});
  for(const [id,space] of [[mine,personal],[shared,team]]){
   await db.pool.query("INSERT INTO model_providers(id,space_id,owner_user_id,name,provider_type,capabilities_json,config_json,enabled,created_at,updated_at) VALUES($1,$2,$3,$4,'openai_compatible','{}','{}',true,now(),now())",[id,space,user,id===mine?'Mine':'Shared']);
   await db.pool.query("INSERT INTO model_provider_space_grants(id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at) VALUES($1,$2,$3,$4,$4,true,false,now(),now())",[randomUUID(),id,space,user]);
  }
  const runtime=(provider:string|null,patch:object={})=>({runtime_key:'opencode',execution_host_id:server,runtime_installation:'managed:2.0.1',model_provider_id:provider,model_name:provider?'model-a':null,...patch});
  const profiles=(agent:string)=>rows('SELECT space_id,name,execution_host_id,runtime_installation,workspace_mode,backend_mode,model_provider_id,model_name,is_default,enabled FROM agent_runtime_profiles WHERE agent_id=$1',[agent]);
  const bound={name:'Default',execution_host_id:server,runtime_installation:'managed:2.0.1',workspace_mode:'managed',backend_mode:'model_provider',model_name:'model-a',is_default:true,enabled:true};

  // The same request sent again after a lost answer is the same Agent.
  const key=randomUUID(),body={name:'Chosen',runtime:runtime(mine)};
  const first=await inject('POST','/api/v1/agents',body,key),again=await inject('POST','/api/v1/agents',body,key);
  expect(first.statusCode,first.body).toBe(201);expect(again.json()).toEqual(first.json());
  expect(await profiles(first.json().data.id)).toEqual([{...bound,space_id:personal,model_provider_id:mine}]);

  // A broken Space default stops only someone who relies on it.
  await db.pool.query("INSERT INTO space_agent_runtime_defaults(id,space_id,runtime_key,backend_mode,model_provider_id,model_name,runtime_config_json,created_at,updated_at) VALUES($1,$2,'opencode','model_provider',$3,'model-a','{}',now(),now())",[randomUUID(),team,mine]);
  expect((await call('agent.create',{name:'Default',project_id:project})).statusCode).toBe(409);
  const role=await inject('POST','/api/v1/agent-roles/research_reader/agents',{name:'Reader',project_id:project,runtime:runtime(shared)});
  expect(role.statusCode,role.body).toBe(201);
  expect(await profiles(role.json().data.id)).toEqual([{...bound,space_id:team,model_provider_id:shared}]);
  const native=await call('agent.create',{name:'Native',project_id:project,runtime:runtime(null)});
  expect(native.statusCode,native.body).toBe(201);
  expect(await profiles(native.json().data.id)).toMatchObject([{backend_mode:'runtime_native',model_provider_id:null,model_name:null}]);

  // A service of another Space, another person's Host, a copy the Host does not have and half a choice all write nothing.
  const count=async()=>(await rows('SELECT count(*)::int AS n FROM agents'))[0].n;
  const before=await count();
  for(const [input,status] of [
   [{runtime:runtime(shared)},422],[{runtime:runtime(mine),project_id:project},422],
   [{runtime:runtime(null,{execution_host_id:paired,runtime_installation:'own'})},404],
   [{runtime:runtime(null,{runtime_installation:'managed:9.9.9'})},422],
   [{runtime:runtime(mine,{model_name:null})},422],[{runtime:runtime(null,{workspace_location_id:randomUUID()})},422],
  ] as const){const refused=await call('agent.create',{name:'Refused',...input});expect([refused.statusCode,refused.body]).toEqual([status,refused.body]);}
  expect(await count()).toBe(before);
 });

 it('creates with the default that was shown only while it is that one and is installed, and never by an older copy during an upgrade',async()=>{
  const server=randomUUID(),mine=randomUUID();
  const reports=(...versions:string[])=>db.pool.query("UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1",[server,JSON.stringify({runtimes:[],versions:{},installations:{opencode:versions.map(v=>({id:`managed:${v}`,version:v,logged_in:null,options:null,health_check_protocol:'acp'}))}})]);
  const provisioned=(desired:string,installed:string|null,state:string)=>db.pool.query("INSERT INTO host_runtime_provisioning(host_id,runtime_key,desired_version,state,installed_version,attempts,created_at,updated_at) VALUES($1,'opencode',$2,$3,$4,0,now(),now()) ON CONFLICT(host_id,runtime_key) DO UPDATE SET desired_version=$2,state=$3,installed_version=$4",[server,desired,state,installed]);
  const shown=async(space=personal)=>{as(space,user);const answer=await app.inject({method:'GET',url:'/api/v1/agents/runtime-default/target'});as(team,user);expect(answer.statusCode,answer.body).toBe(200);return answer.json();};
  const expectation=({state:_state,...target}:Record<string,unknown>)=>target;
  const count=async()=>(await rows('SELECT count(*)::int AS n FROM agents'))[0].n;
  const installation=async(agent:string)=>(await rows('SELECT runtime_installation FROM agent_runtime_profiles WHERE agent_id=$1',[agent]))[0].runtime_installation;
  await seedServerHost(db.pool,{id:server,installations:{}});
  await reports('2.0.1');await provisioned('2.0.1','2.0.1','ready');

  const first=await shown();
  expect(first).toEqual({state:'ready',runtime_key:'opencode',execution_host_id:server,runtime_installation:'managed:2.0.1',model_provider_id:null,model_name:null});
  const key=randomUUID(),body={name:'Shown',expected_default_runtime:expectation(first)};
  const made=await call('agent.create',body,key);
  expect(made.statusCode,made.body).toBe(201);
  expect(await installation(made.json().data.id)).toBe('managed:2.0.1');

  // An upgrade is wanted or under way: the older copy still answers on the Host, but a new Agent would not get it.
  for(const state of ['queued','installing','failed'] as const){
   await provisioned('2.1.0','2.0.1',state);
   expect(await shown()).toMatchObject({state:state==='failed'?'failed':'preparing',runtime_installation:null});
   for(const [id,input] of [['agent.create',{}],['agent.role.instantiate',{role_id:'research_reader'}]] as const){
    const before=await count(),refused=await call(id,{...input,name:'Upgrading',expected_default_runtime:expectation(first)});
    expect([refused.statusCode,refused.json().error.metadata.code]).toEqual([409,'space_runtime_default_not_ready']);
    expect(await count()).toBe(before);
   }
  }
  // What an answer already lost had made is still found by the same command.
  expect((await call('agent.create',body,key)).json()).toEqual(made.json());
  // Ready by the books while the Host does not report the copy is not ready either.
  await provisioned('2.1.0','2.1.0','ready');
  expect(await shown()).toMatchObject({state:'preparing'});
  await reports('2.1.0');
  const upgraded=await shown();
  expect(upgraded).toMatchObject({state:'ready',runtime_installation:'managed:2.1.0'});
  const stale=await call('agent.create',{name:'Stale',expected_default_runtime:expectation(first)});
  expect([stale.statusCode,stale.json().error.metadata.code]).toEqual([409,'space_runtime_default_changed']);

  // The Space's own choice changing is the same refusal, with the Role path alike.
  await db.pool.query("INSERT INTO model_providers(id,space_id,owner_user_id,name,provider_type,capabilities_json,config_json,enabled,created_at,updated_at) VALUES($1,$2,$3,'Mine','openai_compatible','{}','{}',true,now(),now())",[mine,personal,user]);
  await db.pool.query("INSERT INTO model_provider_space_grants(id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at) VALUES($1,$2,$3,$4,$4,true,false,now(),now())",[randomUUID(),mine,personal,user]);
  await db.pool.query("INSERT INTO space_agent_runtime_defaults(id,space_id,runtime_key,backend_mode,model_provider_id,model_name,runtime_config_json,created_at,updated_at) VALUES($1,$2,'opencode','model_provider',$3,'model-a','{}',now(),now())",[randomUUID(),personal,mine]);
  const before=await count(),moved=await call('agent.role.instantiate',{role_id:'research_reader',name:'Moved',expected_default_runtime:expectation(upgraded)});
  expect([moved.statusCode,moved.json().error.metadata.code,await count()]).toEqual([409,'space_runtime_default_changed',before]);
  const now=await shown();
  expect(now).toMatchObject({state:'ready',model_provider_id:mine,model_name:'model-a'});
  const role=await call('agent.role.instantiate',{role_id:'research_reader',name:'Now',expected_default_runtime:expectation(now)});
  expect(role.statusCode,role.body).toBe(201);
  // The team's default is another Space's, and stays the product's.
  expect(await shown(team)).toMatchObject({model_provider_id:null});
  await db.pool.query('UPDATE model_providers SET enabled=false WHERE id=$1',[mine]);
  expect(await shown()).toMatchObject({state:'needs_repair'});
  expect((await call('agent.create',{name:'Broken',expected_default_runtime:expectation(now)})).json().error.metadata.code).toBe('space_runtime_default_needs_repair');
 });

 it('lets only the default itself wait for an installation: not a runtime a person named, in either way of creating',async()=>{
  const server=randomUUID();
  await seedServerHost(db.pool,{id:server,installations:{opencode:[{id:'managed:2.0.1',version:'2.0.1',logged_in:null,options:null}]}});
  await db.pool.query("INSERT INTO host_runtime_provisioning(host_id,runtime_key,desired_version,state,installed_version,attempts,created_at,updated_at) VALUES($1,'opencode','2.1.0','installing','2.0.1',1,now(),now())",[server]);
  const pending={runtime_key:'opencode',execution_host_id:server,runtime_installation:'managed:pending',model_provider_id:null,model_name:null};
  const before=(await rows('SELECT count(*)::int AS n FROM agents'))[0].n;
  for(const [id,input] of [['agent.create',{}],['agent.role.instantiate',{role_id:'research_reader'}]] as const){
   const named=await call(id,{...input,name:'Named',runtime:pending});
   expect(named.statusCode,named.body).toBe(422);
   expect((await call(id,{...input,name:'Shown',expected_default_runtime:pending})).statusCode).toBe(409);
   expect((await call(id,{...input,name:'Both',runtime:{...pending,runtime_installation:'managed:2.0.1'},expected_default_runtime:pending})).statusCode).toBe(422);
  }
  expect((await rows('SELECT count(*)::int AS n FROM agents'))[0].n).toBe(before);
  // A Profile of an existing Agent answers the same.
  const agent=randomUUID();
  await seedAgentWithVersion(db.pool,{agent,version:randomUUID(),space:personal,owner:user});
  as(personal,user);
  expect((await call('agent.runtime_profile.create',{agent_id:agent,name:'Named',runtime_key:'opencode',execution_host_id:server,workspace_mode:'managed',runtime_installation:'managed:pending'})).statusCode).toBe(422);
  // A caller that names neither (an older client, Rainver's own provisioning) is served as before and filled in later.
  for(const [id,input] of [['agent.create',{}],['agent.role.instantiate',{role_id:'research_reader'}]] as const){
   const legacy=await call(id,{...input,name:'Legacy'});
   expect(legacy.statusCode,legacy.body).toBe(201);
   expect(await rows('SELECT runtime_installation FROM agent_runtime_profiles WHERE agent_id=$1',[legacy.json().data.agent_id])).toEqual([{runtime_installation:'managed:pending'}]);
  }
 });

 it('resets a direct context only for its person and refuses during a dispatch',async()=>{
  const agent=randomUUID();
  await seedAgentWithVersion(db.pool,{agent,version:randomUUID(),space:personal,owner:user});
  as(personal,user);
  expect((await inject('POST',`/api/v1/agents/${agent}/chat/reset-context`,{})).statusCode).toBe(404);
  const thread=randomUUID();
  await db.pool.query("INSERT INTO host_threads(id,space_id,agent_id,container_kind,container_user_id,workspace_mode,status,dispatch_lock_id,created_by_user_id,created_at,updated_at,runtime_key,runtime_installation) VALUES($1,$2,$3,'direct',$4,'managed','active',$5,$4,now(),now(),'codex','default')",[thread,personal,agent,user,randomUUID()]);
  expect((await inject('POST',`/api/v1/agents/${agent}/chat/reset-context`,{})).statusCode).toBe(409);
  await db.pool.query('UPDATE host_threads SET dispatch_lock_id=NULL WHERE id=$1',[thread]);
  const reset=await inject('POST',`/api/v1/agents/${agent}/chat/reset-context`,{});
  expect(reset.statusCode,reset.body).toBe(200);
  expect(reset.json().data).toMatchObject({agent_id:agent,session_reset:true,thread_id:thread,workspace_mode:'managed'});
 });
});
