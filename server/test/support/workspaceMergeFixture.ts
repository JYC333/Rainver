import {canonicalRunOutput} from '../../src/modules/runs/orchestrationResults.js';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {mkdtemp,mkdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach,beforeEach,expect,vi} from 'vitest';
import {useTestDatabase} from './testDatabase.js';
import {resetTables} from './resetTables.js';
import {seedAgentWithVersion,seedRun,seedSpaceOwnerProject} from './domainSeeds.js';
import { loadRuntimeConfig as loadConfig } from './runtimeConfig.js';
import {PgRunRepository} from '../../src/modules/runs/repository.js';
import {PgRoomRepository} from '../../src/modules/rooms/repository.js';
import {sharedHostConnectionRegistry as hosts} from '../../src/modules/hosts/connectionRegistry.js';

/**
 * Merging one conversation's saved changes, end to end on real PostgreSQL and a real repository: the
 * Operation Core admits it, the integration Job drives the daemon's own Git and
 * command code, the verification engine runs the Folder's commands, and the
 * target receives the batch's commits — without a model Run unless one is needed.
 */
export const SPACE='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',OWNER='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',PROJECT='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const FOLDER='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',LOCATION='11111111-1111-4111-8111-111111111111',MACHINE='22222222-2222-4222-8222-222222222222',PROFILE='99999999-9999-4999-8999-999999999999';
export const HOST='33333333-3333-4333-8333-333333333333',AGENT='55555555-5555-4555-8555-555555555555',VERSION='66666666-6666-4666-8666-666666666666',CONVERSATION='88888888-8888-4888-8888-888888888888';
const CAPABILITIES={execution_workspaces:{version:2},native_workspace_integration:true,native_workspace_rebase:true,controlled_workspace_rebase:true,workspace_merge_preview:true,installations:{claude_code:[{id:'own',version:'1.0.0',logged_in:true}]}};
export let db:ReturnType<typeof useTestDatabase>;
export let repo='',log='',actions:string[]=[];
let sandbox='',previousConfigDir:string|undefined;
/** Set by a test to act between the Job's steps. */
export const hooks:{beforeAction:((action:string)=>Promise<unknown>|unknown)|null;beforeCommand:((argv:string[])=>unknown)|null}={beforeAction:null,beforeCommand:null};
export const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim();
export const config=()=>loadConfig({SERVER_DATABASE_URL:db.connectionUri});
export const commands=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').filter(Boolean):[];
export async function commit(file:string,text:string,message:string){await writeFile(join(repo,file),text);git('add',file);git('commit','-qm',message);return git('rev-parse','HEAD');}
/** The Folder's commands: each logs that it really ran and fails when the tree says so. */
export const declared=(name:string,ms?:number)=>['node','verify.mjs',name,log,...(ms?[String(ms)]:[])];
export async function configure(test:unknown[],build:unknown[]=[]){
 await db.pool.query('DELETE FROM project_folder_execution_configs WHERE project_folder_id=$1',[FOLDER]);
 await db.pool.query(`INSERT INTO project_folder_execution_configs (id,space_id,project_folder_id,test_commands_json,build_commands_json,forbidden_paths_json,created_at,updated_at)
  VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,'[]',now(),now())`,[randomUUID(),SPACE,FOLDER,JSON.stringify(test),JSON.stringify(build)]);
}

/** Registers the fixture's database and per-test repository for one test file. */
export function useWorkspaceMergeFixture(filename:string){
db=useTestDatabase(filename);
beforeEach(async()=>{
 if(!db.available)return;
 await resetTables(db.pool,['jobs','sessions','workspace_locations','project_folders','agents','agent_versions','rooms','projects','hosts','machines','space_memberships','users','spaces'],{cascade:true});
 const {now}=await seedSpaceOwnerProject(db.pool,{space:SPACE,owner:OWNER,project:PROJECT,now:new Date().toISOString()});
 const room=(await db.pool.query<{id:string}>('SELECT id FROM rooms WHERE space_id=$1 AND is_mainline=true LIMIT 1',[SPACE])).rows[0]!.id;
 await db.pool.query(`INSERT INTO sessions (id,space_id,project_id,room_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',$5,$5)`,[CONVERSATION,SPACE,PROJECT,room,now]);
 await db.pool.query(`INSERT INTO project_folders (id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at) VALUES ($1,$2,$3,'repo','code','active',false,false,$4,$4)`,[FOLDER,SPACE,PROJECT,now]);
 await db.pool.query(`INSERT INTO machines (id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES ($1,$2,'Test machine','desktop',$3,$3)`,[MACHINE,OWNER,now]);
 await db.pool.query(`INSERT INTO hosts (id,owner_user_id,machine_id,name,kind,environment_kind,status,last_heartbeat_at,daemon_version,capabilities_json,created_at,updated_at)
  VALUES ($1,$2,$3,'Test host','remote','linux_native','online',now(),'1.0.0',$5::jsonb,$4,$4)`,[HOST,OWNER,MACHINE,now,JSON.stringify(CAPABILITIES)]);
 await db.pool.query(`INSERT INTO workspace_locations (id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at)
  VALUES ($1,$2,$3,$4,'remote','/workspace/repo',true,'active',$5,$5)`,[LOCATION,SPACE,FOLDER,HOST,now]);
 await seedAgentWithVersion(db.pool,{agent:AGENT,version:VERSION,space:SPACE,owner:OWNER,now});
 await new PgRoomRepository(db.pool).addAgentMember({space_id:SPACE,room_id:room,agent_id:AGENT,role:'member'});
 await db.pool.query(`INSERT INTO agent_runtime_profiles (id,space_id,agent_id,name,runtime_key,backend_mode,execution_host_id,workspace_location_id,workspace_mode,runtime_installation,runtime_config_json,runtime_policy_json,enabled,is_default,created_at,updated_at)
  VALUES ($1,$2,$3,'Conversation backend','claude_code','runtime_native',$4,$5,'location','own','{}','{}',true,false,now(),now())`,[PROFILE,SPACE,AGENT,HOST,LOCATION]);
 sandbox=await realpath(await mkdtemp(join(tmpdir(),'rainver-automatic-')));repo=join(sandbox,'repo');log=join(sandbox,'commands.log');await mkdir(repo);
 previousConfigDir=process.env.RAINVER_HOST_CONFIG_DIR;process.env.RAINVER_HOST_CONFIG_DIR=join(sandbox,'host');await mkdir(process.env.RAINVER_HOST_CONFIG_DIR);
 // Not literals: the daemon's sources type-check in their own package, outside the server's rootDir.
 const daemon=(file:string)=>import(fileURLToPath(new URL(`../../../packages/host-daemon/src/${file}.ts`,import.meta.url)));
 await (await daemon('config')).saveConfig({server_url:'http://127.0.0.1:9',host_id:HOST,trust:'trusted',token:'fixture',workspaces:{[LOCATION]:repo}});
 const {executeWorkspaceIntegration}=await daemon('workspaceIntegration'),{executeWorkspaceCommand}=await daemon('executionWorkspace'),{runHostCommand}=await daemon('commandRun');
 actions=[];hooks.beforeAction=null;hooks.beforeCommand=null;
 vi.spyOn(hosts,'requestTaskBranch').mockImplementation((async(_host:string,type:string,frame:{action:string})=>{
  if(type==='execution_workspace_command')return executeWorkspaceCommand(repo,{...frame,type,request_id:randomUUID()});
  actions.push(frame.action);await hooks.beforeAction?.(frame.action);
  return executeWorkspaceIntegration(repo,{...frame,type,request_id:randomUUID()});
 }) as never);
 vi.spyOn(hosts,'runHostCommand').mockImplementation((async(_host:string,frame:{command:string[]})=>{
  await hooks.beforeCommand?.(frame.command);
  const result=await runHostCommand({...frame,request_id:randomUUID()});return {...result,ok:result.error===null};
 }) as never);
 git('init','-q','-b','dev');git('config','user.name','Person');git('config','user.email','person@example.test');
 await writeFile(join(repo,'verify.mjs'),"import {appendFileSync,existsSync} from 'node:fs';\nconst [,,name,log,ms]=process.argv;appendFileSync(log,name+'\\n');if(ms)await new Promise(r=>setTimeout(r,Number(ms)));\nif(existsSync(`fail-${name}`)){console.error(`Error: ${name} is broken`);process.exit(1);}\n");
 git('add','.');await commit('a.txt','a\n','initial');
 await configure([declared('unit')],[declared('build')]);
});
afterEach(async()=>{vi.restoreAllMocks();if(previousConfigDir===undefined)delete process.env.RAINVER_HOST_CONFIG_DIR;else process.env.RAINVER_HOST_CONFIG_DIR=previousConfigDir;if(sandbox)await rm(sandbox,{recursive:true,force:true});});
return db;
}

/**
 * A Host that keeps each verification command's result under its identity, through the daemon's own journal.
 * `restart` is a new daemon process: what it knows is what is on disk. `answers` may lose or delay an answer.
 */
export async function journaledHost(answers:{after?:((argv:string[])=>unknown)|null}={}){
 const {runJournaledHostCommand,resetHostCommandJournalForTest}=await daemonModule('hostCommandJournal'),{runHostCommand}=await daemonModule('commandRun');
 await db.pool.query(`UPDATE hosts SET capabilities_json=capabilities_json||'{"verification_command_receipts":1}' WHERE id=$1`,[HOST]);
 vi.spyOn(hosts,'isOnline').mockReturnValue(true);
 const sends=vi.spyOn(hosts,'requestHostCommand').mockImplementation((async(_host:string,frame:{command:{command:string[]}})=>{
  const request_id=randomUUID(),none={sent:true,outcome:null,replayed:false,result:null};
  try{
   const reply=await runJournaledHostCommand({...frame,type:'host_command',request_id,command:{...frame.command,request_id}},(inner:{command:string[]},sink:{send(f:unknown):void})=>{
    void (async()=>{await hooks.beforeCommand?.(inner.command);sink.send({type:'command_result',request_id,...await runHostCommand(inner)});})();
   },{send(){}});
   await answers.after?.(frame.command.command);
   return {sent:true,...reply};
  }catch(error){return {...none,error:(error as Error).message};}
 }) as never);
 return {sends,answers,restart:()=>resetHostCommandJournalForTest()};
}

/** A finished conversation turn whose commits are saved in an open batch. */
export async function savedBatch(files:Array<[string,string,string]>=[['f1.txt','1\n','feat: one'],['f2.txt','2\n','feat: two']],session=CONVERSATION){
 const {ensureExecutionWorkspace}=await import('../../src/modules/projectFolders/executionWorkspaces.js');
 const base=git('rev-parse','dev');git('checkout','-q','-b','saved');const chain:string[]=[];
 for(const f of files)chain.push(await commit(...f));
 git('checkout','-q','dev');const tip=chain.at(-1)??base;
 const id=randomUUID();await seedRun(db.pool,{id,space:SPACE,owner:OWNER,agent:AGENT,version:VERSION,existingAgent:true});
 await db.pool.query(`UPDATE runs SET status='succeeded',ended_at=now(),project_id=$2,project_folder_id=$6,session_id=$3,workspace_location_id=$4,instructed_by_user_id=$5,contract_snapshot_json='{"execution_workspace_version":1}',
  runtime_key='claude_code',runtime_profile_id=$7,requested_runtime_profile_id=$7,permission_snapshot_json=$8::jsonb WHERE id=$1`,[id,PROJECT,session,LOCATION,OWNER,FOLDER,PROFILE,
  JSON.stringify({tool_grants:['workspace.change.get','workspace.change.complete','workspace.integration.retry'].map(action_id=>({action_id}))})]);
 const run=(await new PgRunRepository(db.pool).getRun(SPACE,id))!,w=await ensureExecutionWorkspace(db.pool,run,HOST,LOCATION);
 await db.pool.query("UPDATE execution_workspaces SET state='ready',head_commit=$2,base_commit=$3,target_ref='refs/heads/dev' WHERE id=$1",[w.workspace.id,tip,base]);
 await db.pool.query("UPDATE execution_workspace_runs SET start_commit=$2,checkpoint_commit=$3,checkpoint_state='saved' WHERE run_id=$1",[id,base,tip]);
 await db.pool.query("UPDATE workspace_change_sets SET base_commit=$2,source_commit=$3 WHERE id=$1",[w.changeSetId,base,tip]);
 await db.pool.query('UPDATE runs SET output_json=$2::jsonb WHERE id=$1',[id,JSON.stringify(canonicalRunOutput({success:true,outputText:'',outputJson:{execution_workspace_location:{kind:'location',workspace_location_id:LOCATION,execution_workspace:w.ref},execution_workspace_access:[]}}))]);
 return {base,chain,tip,changeSetId:w.changeSetId!,runId:id};
}
export async function click(changeSetId:string){
 const {operationRuntime}=await import('../../src/modules/systemActions/operations/runtime.js'),{sessionActor}=await import('../../src/modules/systemActions/operations/actor.js');
 const engine=await operationRuntime(config()),{revision}=(await db.pool.query('SELECT revision FROM workspace_change_sets WHERE id=$1',[changeSetId])).rows[0];
 return engine.execute('workspace.change.complete',{change_set_id:changeSetId,expected_revision:revision,summary:'Merge saved changes',background:true},sessionActor({spaceId:SPACE,userId:OWNER}),randomUUID(),randomUUID());
}
export const accepted=async(changeSetId:string)=>{const r=await click(changeSetId);expect(r.http_status,JSON.stringify(r.body)).toBe(200);return row(changeSetId);};
export const row=async(changeSetId:string)=>(await db.pool.query('SELECT * FROM task_merges WHERE change_set_id=$1',[changeSetId])).rows[0];
export const state=async(changeSetId:string)=>(await db.pool.query('SELECT state FROM workspace_change_sets WHERE id=$1',[changeSetId])).rows[0].state;
export const runCount=async()=>Number((await db.pool.query('SELECT count(*) FROM runs')).rows[0].count);
export async function advance(mergeId:string){
 const {advanceWorkspaceIntegration}=await import('../../src/modules/hosts/workspaceIntegrations.js');
 return advanceWorkspaceIntegration(db.pool,config(),mergeId,SPACE);
}
/** The attempt now belongs to one queued Run of the original Agent; nothing was published. */
export async function expectAgentTookOver(changeSetId:string,target:string){
 const merge=await row(changeSetId),runId=merge.detail_json.background_merge_run_id;
 expect(merge).toMatchObject({status:'queued',onto_commit:null,task_commit:null});
 expect(merge.detail_json.background_merge_auto).toBeUndefined();expect(merge.detail_json.publication).toBeUndefined();
 expect(merge.detail_json.publication_plan).toMatchObject({strategy:'rebase'});
 const run=(await new PgRunRepository(db.pool).getRun(SPACE,runId))!;
 expect(run).toMatchObject({status:'queued',agent_id:AGENT,session_id:CONVERSATION,instructed_by_user_id:OWNER});
 expect(await runCount()).toBe(2);expect(git('rev-parse','dev')).toBe(target);
 await expect(advance(merge.id)).rejects.toThrow('integration_background_agent_running');
 return String(run.prompt);
}

async function seedTurn(id:string,user=OWNER){
 await seedRun(db.pool,{id,space:SPACE,owner:OWNER,agent:AGENT,version:VERSION,existingAgent:true});
 await db.pool.query(`UPDATE runs SET status='running',project_id=$2,project_folder_id=$6,session_id=$3,workspace_location_id=$4,instructed_by_user_id=$5,contract_snapshot_json='{"execution_workspace_version":1}',
  runtime_key='claude_code',runtime_profile_id=$7,requested_runtime_profile_id=$7,permission_snapshot_json=$8::jsonb WHERE id=$1`,[id,PROJECT,CONVERSATION,LOCATION,user,FOLDER,PROFILE,
  JSON.stringify({tool_grants:['workspace.change.get','workspace.change.complete','workspace.integration.retry'].map(action_id=>({action_id}))})]);
 return (await new PgRunRepository(db.pool).getRun(SPACE,id))!;
}
export const daemonModule=(file:string)=>import(fileURLToPath(new URL(`../../../packages/host-daemon/src/${file}.ts`,import.meta.url)));
/**
 * An Agent at work in the workspace's own worktree, holding the Host's lease as a live launch does: a new
 * conversation turn, or (`runId`, `changeSetId`) the queued Run of a merge. `act` is `workspace.change.complete` through the
 * Operation Core and the daemon's own native Git; `end` settles the Run and saves through the real checkpoint.
 */
export async function openTurn(options:{runId?:string;retryRunId?:string;changeSetId?:string;access?:'read'|'write';user?:string}={}){
 const {ensureExecutionWorkspace}=await import('../../src/modules/projectFolders/executionWorkspaces.js'),{checkpointWorkspaceRun}=await import('../../src/modules/hosts/workspaceCheckpoints.js');
 const {operationRuntime}=await import('../../src/modules/systemActions/operations/runtime.js'),{runActor}=await import('../../src/modules/systemActions/operations/actor.js');
 const {prepareExecutionWorkspace}=await daemonModule('executionWorkspace'),{checkLocationRepository,taskLeaseKey}=await daemonModule('taskWorktree'),{workspaceWorktreeKey}=await daemonModule('worktreeIdentity'),{acquireLocationLeases,releaseLocationLeases}=await daemonModule('locationLease');
 const runs=new PgRunRepository(db.pool);
 if(options.runId){
  const {PgRouteDecisionRepository}=await import('../../src/modules/routing/repository.js');
  await new PgRouteDecisionRepository(db.pool).routeRun((await runs.getAgentRun(SPACE,options.runId))!);
  expect(await runs.claimRunExecution({space_id:SPACE,run_id:options.runId,started_at:new Date().toISOString()})).toMatchObject({outcome:'started'});
 }
 const existingRun=options.retryRunId??options.runId;
 const run=existingRun?(await runs.getRun(SPACE,existingRun))!:await seedTurn(randomUUID(),options.user);
 const w=await ensureExecutionWorkspace(db.pool,run,HOST,LOCATION,options.access??'write');
 const tree=await prepareExecutionWorkspace((await checkLocationRepository(repo)).repo,LOCATION,{...w.ref,target_ref:'refs/heads/dev'},run.id);
 const lease=taskLeaseKey(LOCATION,workspaceWorktreeKey(w.ref)),launch=randomUUID();
 await acquireLocationLeases([lease],{runId:run.id,launchId:launch},()=>{throw new Error('unexpected queue');});
 const work=(...args:string[])=>execFileSync('git',args,{cwd:tree.root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 // A merge's Run works on that merge's batch; what it edits afterwards belongs to its own turn.
 const changeSetId=options.changeSetId??w.changeSetId!;
 const act=async(action:'checkpoint'|'prepare'|'publish',extra:Record<string,unknown>={})=>{
  const {revision}=(await db.pool.query('SELECT revision FROM workspace_change_sets WHERE id=$1',[changeSetId])).rows[0];
  const reply=await (await operationRuntime(config())).execute('workspace.change.complete',{change_set_id:changeSetId,expected_revision:revision,summary:'Merge saved changes',action,...extra},await runActor(db.pool,(await runs.getRun(SPACE,run.id))!),randomUUID(),randomUUID());
  const progress=(await db.pool.query("SELECT verification_json->'native_progress' AS p FROM workspace_change_sets WHERE id=$1",[changeSetId])).rows[0].p;
  return {reply,progress};
 };
 const release=()=>releaseLocationLeases([lease],launch);
 return {runId:run.id,changeSetId,ownChangeSetId:w.changeSetId!,workspaceId:w.workspace.id,root:tree.root as string,git:work,act,release,
  async launchReport(){
   const {readWorkspaceLaunch}=await daemonModule('workspaceLaunchIdentity');
   return (await readWorkspaceLaunch(run.id,w.ref,tree.launchSequence)).report as import('@rainver/protocol').HostWorkspaceLaunchReport;
  },
  async write(file:string,text:string,message?:string){await writeFile(join(tree.root,file),text);if(message){work('add',file);work('commit','-qm',message);}},
  async save(){release();await checkpointWorkspaceRun(db.pool,run.id,SPACE,hosts);},
  async end(status='succeeded',errorCode?:string){
   release();
   if(status!=='succeeded')await db.pool.query("UPDATE runs SET status=$2,ended_at=now(),error_json=$3::jsonb WHERE id=$1",[run.id,status,JSON.stringify(errorCode?{error_code:errorCode}:{})]);
   await checkpointWorkspaceRun(db.pool,run.id,SPACE,hosts);
   if(status==='succeeded')await db.pool.query("UPDATE runs SET status='succeeded',ended_at=now(),output_json=$2::jsonb WHERE id=$1",[run.id,JSON.stringify(canonicalRunOutput({success:true,outputText:'',outputJson:{execution_workspace_location:{kind:'location',workspace_location_id:LOCATION,execution_workspace:w.ref},execution_workspace_access:[]}}))]);
  }};
}
/** One finished conversation turn in the workspace's own worktree, saved through the real Host checkpoint. */
export async function conversationTurn(files:Array<[string,string,string]>,options:{access?:'read'|'write';user?:string}={}){
 const turn=await openTurn(options);
 for(const file of files)await turn.write(...file);
 await turn.end();
 return {runId:turn.runId,changeSetId:turn.changeSetId,workspaceId:turn.workspaceId};
}
/** The waiting Jobs of this type, run as the server's worker would; the durable row of the last one. */
export async function runJobs(type:string,limit=10){
 const {JobHandlerRegistry}=await import('../../src/modules/jobs/handlerRegistry.js'),{JobWorker}=await import('../../src/modules/jobs/worker.js'),{PgJobQueueRepository}=await import('../../src/modules/jobs/repository.js');
 const {registerExecutionWorkspaceJobs}=await import('../../src/modules/hosts/executionWorkspaceJobs.js');
 const registry=new JobHandlerRegistry();registerExecutionWorkspaceJobs(registry,config(),hosts);
 const worker=new JobWorker(new PgJobQueueRepository(db.pool),registry,`test-${randomUUID()}`,[type]);
 for(let i=0;i<limit;i++){
  await db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE job_type=$1 AND status='pending' AND attempts=0",[type]);
  if((await worker.processOne()).status==='idle')break;
 }
 return (await db.pool.query('SELECT status,error,result_json AS result,attempts FROM jobs WHERE job_type=$1 ORDER BY updated_at DESC LIMIT 1',[type])).rows[0];
}
