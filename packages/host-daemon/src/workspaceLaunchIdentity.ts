import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {HostWorkspaceLaunchReportSchema,type ExecutionWorkspaceRef,type HostWorkspaceLaunchReport} from '@rainver/protocol';
import {syncExistingDurable,writeJsonDurable} from './durableFile.js';
import {configDir} from './config.js';
import {readJson} from './taskWorktree.js';
import {workspaceRunKey} from './worktreeIdentity.js';

export async function reserveWorkspaceLaunch(locationId:string,key:string,floor=0){
 const path=join(configDir(),'workspace-sequences',locationId,`${key}.json`),counter=await readJson(path);
 const sequence=Math.max(Number(counter?.sequence??0),floor)+1;
 if(!Number.isSafeInteger(sequence)||sequence>2147483647)throw new Error('workspace_sequence_exhausted');
 await writeJsonDurable(path,{sequence});return sequence;
}

// Kept beside the launch receipts so the same owner/release checks govern expiry.
export const firstLaunchPath=(runId:string,ref:ExecutionWorkspaceRef)=>join(configDir(),'workspace-launches',`${workspaceRunKey(runId,ref)}:first.json`);

export async function readFirstWorkspaceLaunch(runId:string,ref:ExecutionWorkspaceRef,locationId:string){
 const path=firstLaunchPath(runId,ref);
 const text=await readFile(path,'utf8').catch((error:NodeJS.ErrnoException)=>{
  if(error.code==='ENOENT')return null;
  throw new Error('workspace_first_launch_identity_missing');
 });
 if(text===null)return null;
 let payload:unknown;
 try{payload=JSON.parse(text);}catch{throw new Error('workspace_first_launch_identity_missing');}
 const parsed=HostWorkspaceLaunchReportSchema.safeParse(payload);
 if(!parsed.success||parsed.data.id!==ref.id||parsed.data.generation!==ref.generation
   ||parsed.data.workspace_location_id!==locationId||parsed.data.launch_sequence===undefined
   ||parsed.data.launch_sequence<=(ref.launch_sequence_floor??0)
   ||!await syncExistingDurable(path).catch(()=>false))throw new Error('workspace_first_launch_identity_missing');
 return {sequence:parsed.data.launch_sequence,start_commit:parsed.data.start_commit};
}

const launchPath=(runId:string,ref:ExecutionWorkspaceRef,sequence?:number)=>
 join(configDir(),'workspace-launches',`${workspaceRunKey(runId,ref,sequence)}.json`);

async function receiptNames(directory:string){
 return readdir(directory).catch((error:NodeJS.ErrnoException)=>{
  if(error.code==='ENOENT')return [];
  throw error;
 });
}

export function workspaceLaunchSequence(runKey:string|undefined,runId:string,ref:ExecutionWorkspaceRef){
 const prefix=`${workspaceRunKey(runId,ref)}:s`;
 if(!runKey?.startsWith(prefix))return null;
 const suffix=runKey.slice(prefix.length);
 const sequence=Number(suffix);
 return /^[1-9][0-9]*$/.test(suffix)&&sequence<=2147483647?sequence:null;
}

/** Recover a first start from surviving receipts for this exact binding. */
export async function recoverFirstWorkspaceLaunch(runId:string,ref:ExecutionWorkspaceRef,locationId:string){
 const key=workspaceRunKey(runId,ref),dir=join(configDir(),'workspace-launches');
 const names=(await receiptNames(dir)).filter(name=>name===`${key}.json`||name.startsWith(`${key}:s`)&&name.endsWith('.json'));
 const floor=ref.launch_sequence_floor??0;
 const proofs=[];
 for(const name of names){
  const path=join(dir,name);
  const parsed=HostWorkspaceLaunchReportSchema.safeParse(await readJson(path));
  if(!parsed.success)continue;
  const report=parsed.data,sequence=report.launch_sequence;
  if(report.id!==ref.id||report.generation!==ref.generation||report.workspace_location_id!==locationId
   ||sequence===undefined||sequence<=floor||name!==`${key}.json`&&workspaceLaunchSequence(name.slice(0,-5),runId,ref)!==sequence)continue;
  const first=report.first_launch??(report.first_launch===undefined&&sequence===floor+1?{sequence,start_commit:report.start_commit}:null);
  if(first&&first.sequence>floor&&first.sequence<=sequence&&(first.sequence<sequence||first.start_commit===report.start_commit))
   proofs.push({first,path});
 }
 const proof=proofs[0];
 if(proof&&proofs.every(({first})=>first.sequence===proof.first.sequence&&first.start_commit===proof.first.start_commit)
   &&await syncExistingDurable(proof.path))return {first:proof.first,prior:true};
 const prior=names.length>0||(await receiptNames(join(configDir(),'task-runs'))).some(name=>
  name===`${key}.json`||name.startsWith(`${key}:s`)&&name.endsWith('.json'));
 return {first:null,prior};
}

/** Publish an interrupted launch, preserving any immutable receipt already written. */
export async function recoverWorkspaceLaunch(runId:string,ref:ExecutionWorkspaceRef,report:HostWorkspaceLaunchReport&{launch_sequence:number}){
 const path=launchPath(runId,ref,report.launch_sequence);
 if(await syncExistingDurable(path)){
  const exact=HostWorkspaceLaunchReportSchema.safeParse(await readJson(path));
  if(!exact.success||exact.data.id!==report.id||exact.data.generation!==report.generation
   ||exact.data.workspace_location_id!==report.workspace_location_id||exact.data.launch_sequence!==report.launch_sequence
   ||exact.data.start_commit!==report.start_commit||exact.data.branch!==report.branch)return;
  await writeJsonDurable(launchPath(runId,ref),exact.data);
 }else await writeWorkspaceLaunch(runId,ref,report);
}

export async function writeFirstWorkspaceLaunch(runId:string,ref:ExecutionWorkspaceRef,report:HostWorkspaceLaunchReport){
 await writeJsonDurable(firstLaunchPath(runId,ref),report);
}

export async function writeWorkspaceLaunch(runId:string,ref:ExecutionWorkspaceRef,report:HostWorkspaceLaunchReport&{launch_sequence:number}){
 // Immutable per-launch evidence precedes the backwards-compatible latest pointer.
 await writeJsonDurable(launchPath(runId,ref,report.launch_sequence),report);
 await writeJsonDurable(launchPath(runId,ref),report);
}

export async function readWorkspaceLaunch(runId:string,ref:ExecutionWorkspaceRef,sequence?:number){
 const directory=join(configDir(),'workspace-launches'),base=workspaceRunKey(runId,ref);
 const latest=await readJson(join(directory,`${base}.json`));
 const number=sequence??(typeof latest?.launch_sequence==='number'?latest.launch_sequence:undefined);
 const versioned=number===undefined?null:await readJson(join(directory,`${workspaceRunKey(runId,ref,number)}.json`));
 const parsed=HostWorkspaceLaunchReportSchema.safeParse(versioned??latest);
 if(!parsed.success||parsed.data.id!==ref.id||parsed.data.generation!==ref.generation||sequence!==undefined&&parsed.data.launch_sequence!==sequence)return null;
 return {report:parsed.data,runKey:versioned?workspaceRunKey(runId,ref,number):base};
}
