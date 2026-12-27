import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {HostExecutionWorkspaceCommandSchema,HostWorkspaceLaunchReportSchema,type ExecutionWorkspaceRef} from '@rainver/protocol';
import {saveConfig} from '../src/config.js';
import {checkpointExecutionWorkspace,prepareExecutionWorkspace} from '../src/executionWorkspace.js';
import {checkLocationRepository,prepareTaskWorktree,readRunRecord,taskLeaseKey,withTaskHeld,type LocationRepository} from '../src/taskWorktree.js';
import {firstLaunchPath,readWorkspaceLaunch,reserveWorkspaceLaunch} from '../src/workspaceLaunchIdentity.js';
import {publicWorkspaceLaunchError} from '../src/workspaceScope.js';
import {workspaceRunKey,workspaceWorktreeKey} from '../src/worktreeIdentity.js';

const locationId='test-location',author={name:'Agent',email:'agent@example.test'};
let sandbox:string,locationRoot:string,repo:LocationRepository,workspace:ExecutionWorkspaceRef,runId:string;
const git=(...args:string[])=>execFileSync('git',args,{cwd:locationRoot,encoding:'utf8'}).trim();
const launch=(run=runId)=>prepareExecutionWorkspace(repo,locationId,workspace,run);
const checkpoint=(launchSequence?:number,run=runId)=>
 checkpointExecutionWorkspace({locationRoot,locationId,workspace,runId:run,launchSequence,author,message:'Save workspace'});

beforeEach(async()=>{
 sandbox=await realpath(await mkdtemp(join(tmpdir(),'rainver-launch-')));
 locationRoot=join(sandbox,'repo');
 await mkdir(locationRoot);
 process.env.RAINVER_HOST_CONFIG_DIR=join(sandbox,'host');
 await saveConfig({server_url:'http://localhost:1',host_id:'host',trust:'trusted',token:'test',workspaces:{[locationId]:locationRoot}});
 git('init','-q','-b','dev');
 git('-c','user.name=Person','-c','user.email=person@example.test','commit','--allow-empty','-qm','Initial');
 const checked=await checkLocationRepository(locationRoot);
 if(checked.kind!=='repository')throw new Error('Expected fixture repository');
 repo=checked.repo;
 workspace={id:randomUUID(),generation:1,launch_sequence_floor:0};
 runId=randomUUID();
});

afterEach(async()=>{
 delete process.env.RAINVER_HOST_CONFIG_DIR;
 await rm(sandbox,{recursive:true,force:true});
});

it.each(['malformed','invalid schema','zero sequence','overflow sequence'])('publicly classifies a %s first-launch receipt',async(kind)=>{
 const first=await launch();
 const path=firstLaunchPath(runId,workspace);
 const original=await readFile(path,'utf8');
 const report=JSON.parse(original);
 const corrupted=kind==='malformed'?'{private diagnostic':
  JSON.stringify(kind==='invalid schema'?{...report,start_commit:'private diagnostic'}:
   {...report,launch_sequence:kind==='zero sequence'?0:2147483648});
 await writeFile(path,corrupted);
 await expect(launch().catch(publicWorkspaceLaunchError)).resolves.toBe('workspace_first_launch_identity_missing');
 expect((await readWorkspaceLaunch(runId,workspace))?.report.launch_sequence).toBe(first.launchSequence);
 await writeFile(path,original);
 expect(await launch()).toMatchObject({launchSequence:2,firstLaunch:{sequence:1,start_commit:first.startCommit}});
});

it('bounds both launch sequence fields and checkpoint requests on the wire',async()=>{
 await launch();
 const report=JSON.parse(await readFile(firstLaunchPath(runId,workspace),'utf8'));
 const command={type:'execution_workspace_command',request_id:'request',operation_id:randomUUID(),action:'checkpoint',
  workspace:{kind:'location',workspace_location_id:locationId,execution_workspace:workspace},retain_branch:true,run_id:runId,author};
 for(const [sequence,valid] of [[2147483647,true],[2147483648,false]] as const){
  expect(HostWorkspaceLaunchReportSchema.safeParse({...report,launch_sequence:sequence}).success).toBe(valid);
  expect(HostWorkspaceLaunchReportSchema.safeParse({...report,first_launch:{sequence,start_commit:report.start_commit}}).success).toBe(valid);
  expect(HostExecutionWorkspaceCommandSchema.safeParse({...command,launch_sequence:sequence}).success).toBe(valid);
 }
});

it('refuses an old checkpoint after takeover stops before publishing the latest launch',async()=>{
 const otherRun=randomUUID();
 const other=await launch(otherRun);
 const otherSaved=await checkpoint(other.launchSequence,otherRun);
 expect(otherSaved).toMatchObject({ok:true,commit:other.startCommit});

 const first=await launch();
 await writeFile(join(first.root,'code.txt'),'leftover code\n');
 const key=workspaceWorktreeKey(workspace);
 const lease=taskLeaseKey(locationId,key);
 const firstKey=workspaceRunKey(runId,workspace,first.launchSequence);
 const second=await withTaskHeld(lease,async()=>{
  const sequence=await reserveWorkspaceLaunch(locationId,key);
  const newOwner=await prepareTaskWorktree(repo,locationId,key,workspaceRunKey(runId,workspace,sequence),{keepTree:true});
  // This is the state before prepareExecutionWorkspace updates the latest pointer.
  expect(await checkpoint(first.launchSequence)).toMatchObject({ok:false,error:'task_busy'});
  return newOwner;
 });
 expect(second).not.toBeNull();
 expect((await readWorkspaceLaunch(runId,workspace))?.report.launch_sequence).toBe(first.launchSequence);
 expect(await readRunRecord(firstKey)).toMatchObject({settled_by:'leftovers',commit:second!.startCommit});
 expect(await checkpoint(first.launchSequence)).toMatchObject({ok:false,error:'workspace_checkpoint_launch_moved',commit:null});
 expect((await readWorkspaceLaunch(runId,workspace))?.report.launch_sequence).toBe(first.launchSequence+1);
 expect(await checkpoint(other.launchSequence,otherRun)).toEqual(otherSaved);

 const recovered=await launch();
 expect(recovered).toMatchObject({launchSequence:first.launchSequence+2,firstLaunch:{sequence:first.launchSequence,start_commit:first.startCommit}});
 await writeFile(join(recovered.root,'guide.txt'),'new guide\n');
 const saved=await checkpoint(recovered.launchSequence);
 expect(saved).toMatchObject({ok:true});
 expect(await checkpoint(recovered.launchSequence)).toEqual(saved);
 expect(await checkpoint(first.launchSequence)).toMatchObject({ok:false,error:'workspace_checkpoint_launch_moved'});
 expect(git('show',`${saved.commit}:code.txt`)).toBe('leftover code');
 expect(git('show',`${saved.commit}:guide.txt`)).toBe('new guide');
});

it('recovers the first start when preparation stopped before writing the first receipt',async()=>{
 const {setDurableIoForTest}=await import('../src/durableFile.js');
 const restore=setDurableIoForTest({async rename(from,to){
  if(to===firstLaunchPath(runId,workspace))throw new Error('interrupted first receipt');
  await (await import('node:fs/promises')).rename(from,to);
 }});
 try{await expect(launch()).rejects.toThrow('interrupted first receipt');}
 finally{restore();}
 const initial=git('rev-parse','HEAD');
 const {executionWorkspacePath}=await import('../src/executionWorkspace.js');
 const tree=await executionWorkspacePath(locationRoot,locationId,workspace);
 await writeFile(join(tree,'code.txt'),'before restart\n');
 const retry=await launch();
 expect(retry.firstLaunch).toEqual({sequence:1,start_commit:initial});
 expect(retry.startCommit).not.toBe(initial);
});

it('uses the versioned receipt when the first record and latest pointer are lost after a save',async()=>{
 const first=await launch();
 await writeFile(join(first.root,'code.txt'),'before restart\n');
 expect(await checkpoint(first.launchSequence)).toMatchObject({ok:true});
 await rm(firstLaunchPath(runId,workspace));
 await rm(join(process.env.RAINVER_HOST_CONFIG_DIR!,'workspace-launches',`${workspaceRunKey(runId,workspace)}.json`));
 const retry=await launch();
 expect(retry.firstLaunch).toEqual({sequence:first.launchSequence,start_commit:first.startCommit});
 expect(retry.startCommit).not.toBe(first.startCommit);
});
