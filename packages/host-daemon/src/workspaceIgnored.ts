import {acquireIgnoredAdmission,exists,ignoredAdmissionCount,moveToFreeName,retiredName,type AdmissionSnapshots} from './workspaceIgnoredAdmission.js';
import {constants} from 'node:fs';
import {lstat,mkdir,open,opendir,rename,rm,rmdir,type FileHandle} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {basename,dirname,join} from 'node:path';
import {runLocationGit,looksSecretLikePath} from '@rainver/folder-read';
import {syncDurableHeld,writeJsonDurable,writeJsonDurableHeld,type HeldDirectory} from './durableFile.js';
import {workspaceFilePage,sweepWorkspaceFilePage} from './workspaceFilePages.js';

let fault:((stage:'journal'|'moved'|'preserved')=>Promise<void>)|undefined;
/** Deterministic filesystem boundary injection, restored by the test. */
export function setIgnoredFaultForTest(next:typeof fault){const old=fault;fault=next;return ()=>{fault=old;};}
const LIMIT=1024*1024*1024;
const SEGMENT=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
interface Manifest {version:2;location_id:string;workspace_key:string;original_root:string;paths:string[];state:'preserving'|'preserved'|'rolled_back'|'frozen';retention:'owner_review'|'owner_confirmed_rebuildable';declared_at?:string;bytes:number;retired_paths?:string[];retired_at?:string;build_paths?:string[];blocked_reason?:string}
const missing=(e:unknown)=>(e as NodeJS.ErrnoException).code==='ENOENT';
const notDirectory=(e:unknown)=>['ENOTDIR','ELOOP'].includes((e as NodeJS.ErrnoException).code??'');
const fdPath=(h:FileHandle)=>`/proc/self/fd/${h.fd}`;
async function directory(path:string){return open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);}
async function sync(path:string){const h=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|(/^\/proc\/self\/fd\/\d+$/.test(path)?0:constants.O_NOFOLLOW));try{await h.sync();}finally{await h.close();}}
/** Null only if there is no manifest. One that is there and is not an object is as invalid as any other. */
async function readManifest(base:string):Promise<Manifest|null>{
 try{const dir=await directory(base);try{return await readManifestIn(dir);}finally{await dir.close();}}catch(e){if(missing(e))return null;throw e;}
}
async function readManifestIn(dir:FileHandle):Promise<Manifest|null>{const text=await manifestText(dir);return text===null?null:parseManifest(text);}
function parseManifest(text:string):Manifest{
 const m=JSON.parse(text);if(!m||typeof m!=='object'||Array.isArray(m))throw new Error('workspace_ignored_manifest_invalid');
 return m;
}
async function manifestText(dir:FileHandle):Promise<string|null>{const m=await openManifest(dir);await m?.file.close();return m?.text??null;}
/** A manifest: its file, open, so that no other one can be taken for it, and what it says. */
interface ManifestFile {file:FileHandle;text:string}
/** The manifest in a directory, or null for none. It is a regular file:
 * a link is not followed, and a FIFO is refused without waiting for a writer. */
async function openManifest(dir:FileHandle):Promise<ManifestFile|null>{
 const file=await open(join(fdPath(dir),'manifest.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(e=>{if(missing(e))return null;throw e;});
 if(!file)return null;
 try{return {file,text:await manifestBytes(file)};}catch(e){await file.close();throw e;}
}
/** All of it, wherever the handle was read or written last. */
async function manifestBytes(file:FileHandle):Promise<string>{
 const info=await file.stat();if(!info.isFile()||info.size>2*1024*1024)throw new Error('workspace_ignored_manifest_invalid');
 const bytes=Buffer.alloc(info.size);let length=0;
 while(length<bytes.length){const {bytesRead}=await file.read(bytes,length,bytes.length-length,length);if(!bytesRead)break;length+=bytesRead;}
 return bytes.toString('utf8',0,length);
}
/** The directory of a snapshot, held open: so it stays the same one whatever happens
 * to its name. `path` is the name it has. Files go into and out of `files`, and the
 * manifest is written, through the handle. The manifest is held as well, from when it was
 * read, or synced and given its name. The snapshot is ours to write or to rename only as
 * long as both have their names, and the manifest says what it did: a copy is another one,
 * which nobody synced. Each step looks right before it does something, and fails with
 * `workspace_ignored_identity` if it is not ours any more. */
interface HeldSnapshot extends HeldDirectory {
 path:string;readonly files:string;
 /** As it was when the directory was opened, or recorded last. Null for none. */
 manifest():Manifest|null;
 ours():Promise<boolean>;
 /** Tells it, with its manifest, from anything that has its name once this is closed. An inode
  * number can be given out again and a text copied, but what is new or was changed has a new ctime. */
 fingerprint():Promise<string>;
 record(manifest:Manifest):Promise<void>;
 /** Makes the manifest that it holds durable. */
 settle():Promise<void>;
 /** Gives it another name in the same directory. False if that is taken. Syncing the directory is the caller's.
  * With a `fingerprint` from before it was opened here, only as long as it still has that one too. */
 move(path:string,fingerprint?:string):Promise<boolean>;
 /** Never fails: nothing depends on it. */
 close():Promise<void>;
}
async function hold(path:string):Promise<HeldSnapshot>{
 const handle=await directory(path);
 try{
  let last=await openManifest(handle);
  // A write that failed may have come far enough to give its file the name, or not.
  let known=[last];
  const lost=()=>new Error(IDENTITY);
  const at=(path:string)=>lstat(path).catch(e=>{if(missing(e))return null;throw e;});
  const isAt=async(file:FileHandle,path:string)=>{const now=await at(path),own=await file.stat();return now?.ino===own.ino&&now.dev===own.dev;};
  /** The manifest that is there, or null for none, if this is still ours. */
  const confirm=async():Promise<ManifestFile|null>=>{
   const name=join(fdPath(handle),'manifest.json');let there:ManifestFile|null|undefined;
   for(const m of known)if(m?await isAt(m.file,name):!await at(name))there=m;
   if(there===undefined||there&&await manifestBytes(there.file).catch(e=>{if(e.message==='workspace_ignored_manifest_invalid')return null;throw e;})!==there.text||!await isAt(handle,held.path))throw lost();
   return there;
  };
  const release=async(files:Array<ManifestFile|null>)=>{await Promise.allSettled(files.map(m=>m?.file.close()));};
  const changed=(e:NodeJS.ErrnoException)=>{throw e.code==='EEXIST'||e.message==='durable_directory_changed'?lost():e;};
  const held:HeldSnapshot={handle,path,files:join(fdPath(handle),'files'),
   manifest:()=>last&&parseManifest(last.text),
   ours:()=>unlessLost(confirm()),
   async fingerprint(){
    const of=async(h:FileHandle)=>{const {dev,ino,ctimeNs}=await h.stat({bigint:true});return [dev,ino,ctimeNs].join(':');};
    return [await of(handle),...last?[await of(last.file),createHash('sha256').update(last.text).digest('hex')]:[]].join(' ');
   },
   async record(manifest){
    const text=JSON.stringify(manifest),replace=await confirm()!==null;
    await writeJsonDurableHeld(held,'manifest.json',manifest,{replace,async publishing(file){await confirm();known=[...known,{file,text}];}}).catch(changed);
    last=known.at(-1)!;await release(known.slice(0,-1));known=[last];
   },
   async settle(){
    const there=await confirm();if(!there)throw lost();
    await syncDurableHeld(held,'manifest.json',there.file).catch(changed);
   },
   async move(to,fingerprint){
    const same=async()=>{await confirm();if(fingerprint!==undefined&&await held.fingerprint()!==fingerprint)throw lost();};
    if(!await moveToFreeName(held.path,to,same))return false;
    // From here on it is found under its new name, also by a rollback.
    held.path=to;return true;
   },
   async close(){await release(known);await handle.close().catch(()=>{});}};
  return held;
 }catch(e){await handle.close();throw e;}
}
const IDENTITY='workspace_ignored_identity';
/** False if a snapshot was not ours any more, so that nothing was done to what is there instead. */
const unlessLost=(step:Promise<unknown>)=>step.then(()=>true,e=>{if((e as Error).message===IDENTITY)return false;throw e;});
/** Null only if nothing has the name. */
const holdExisting=(path:string)=>hold(path).catch(e=>{if(missing(e))return null;throw e;});
/** Whose snapshot a manifest describes. */
type Owner=Pick<Manifest,'location_id'|'workspace_key'|'original_root'>;
const sameOwner=(a:Owner,b:Owner)=>a.location_id===b.location_id&&a.workspace_key===b.workspace_key&&a.original_root===b.original_root;
async function realDir(path:string,create=false){
 if(create)await mkdir(path,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 const h=await directory(path);await h.close();
}
/** Git folds fully ignored directories. node_modules is never enumerated. The
 * bounded list describes roots, not every generated js/d.ts/map below them. */
async function ignored(root:string){
 const r=await runLocationGit(['ls-files','--others','--ignored','--exclude-standard','--directory','-z'],root,30_000,{maxOutputBytes:128*1024});
 if(r.code!==0||r.incomplete)throw new Error('workspace_uncaptured_ignored');
 const paths=r.stdout.split('\0').filter(Boolean).map(p=>p.replace(/\/$/,'')) .filter(p=>!p.split('/').includes('node_modules'));
 if(paths.length>2000||paths.some(p=>p.split('/').some(s=>!s||s==='.'||s==='..')))throw new Error('workspace_uncaptured_ignored');
 // Git may report overlapping folded roots. A manifest must move each inode
 // once, especially when splitting an ancestor around nested dependencies.
 const roots:string[]=[];
 for(const path of [...new Set(paths)].sort((a,b)=>a.length-b.length||a.localeCompare(b)))
  if(!roots.some(root=>within(path,root)))roots.push(path);
 return roots;
}
/** Open every ancestor without following links, and keep it open through rename
 * and rollback. Linux fd-relative paths bind rename to these directory inodes. */
async function parent(root:string,path:string,create=false){
 const handles:FileHandle[]=[];let h=await directory(root);handles.push(h);
 try{
  for(const segment of path.split('/').slice(0,-1)){
   const next=join(fdPath(h),segment);
   if(create)await mkdir(next,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
   h=await directory(next);handles.push(h);
  }
  return {path:join(fdPath(h),path.split('/').at(-1)!),handles,async check(){
   let visible=root;
   for(let i=0;i<handles.length;i++){
    const a=await handles[i]!.stat(),b=await lstat(visible);
    if(!b.isDirectory()||a.ino!==b.ino||a.dev!==b.dev)throw new Error('workspace_ignored_path_changed');
    visible=join(visible,path.split('/')[i]!);
   }
  },async close(){for(const handle of handles.reverse())await handle.close();}};
 }catch(e){for(const handle of handles.reverse())await handle.close();throw e;}
}
/** Streaming accounting/fsync: bounded depth and bytes; links remain links.
 * A nested dependency tree is opaque, rather than millions of file visits. */
async function durableSize(path:string,depth=0):Promise<number>{
 if(depth>64)throw new Error('workspace_ignored_depth');
 const st=await lstat(path);
 if(st.isSymbolicLink())return st.size;
 if(st.isFile()){
  const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const now=await h.stat();if(now.ino!==st.ino||now.dev!==st.dev)throw new Error('workspace_ignored_path_changed');await h.sync();return now.size;}finally{await h.close();}
 }
 if(!st.isDirectory())throw new Error('workspace_uncaptured_ignored');
 const h=await directory(path);let total=0;
 try{
  const stream=await opendir(fdPath(h));
  for await(const entry of stream){
   // A dependency directory is disposable under the existing Host policy.
   if(entry.name==='node_modules')throw new Error('workspace_ignored_nested_dependencies');
   total+=await durableSize(join(fdPath(h),entry.name),depth+1);
   if(total>LIMIT)throw new Error('workspace_ignored_quota');
  }
  await h.sync();return total;
 }finally{await h.close();}
}
/** Git folds ignored ancestors such as server/server/. Split only the paths
 * containing dependency directories, so the existing disposable node_modules
 * rule applies at every depth without losing unknown siblings. Never enter a
 * dependency tree or follow a symlink; unchanged build roots stay folded. */
async function splitDependencyRoots(root:string,paths:string[]):Promise<string[]>{
 let remaining=100000;
 const visit=async(path:string,physical:string,depth:number):Promise<{paths:string[];split:boolean}>=>{
  if(depth>64||--remaining<0)throw new Error('workspace_ignored_scan_limit');
  if(path.split('/').at(-1)==='node_modules')return {paths:[],split:true};
  const st=await lstat(physical);
  if(!st.isDirectory()||st.isSymbolicLink())return {paths:[path],split:false};
  const h=await directory(physical);let split=false;const children:string[]=[];
  try{for await(const entry of await opendir(fdPath(h))){
   const child=await visit(path+'/'+entry.name,join(fdPath(h),entry.name),depth+1);
   split ||= child.split;children.push(...child.paths);
  }}finally{await h.close();}
  if(split&&children.length>2000)throw new Error('workspace_ignored_scan_limit');
  return {paths:split?children:[path],split};
 };
 const result:string[]=[];
 for(const path of paths){const p=await parent(root,path);try{result.push(...(await visit(path,p.path,0)).paths);}finally{await p.close();}}
 if(result.length>2000)throw new Error('workspace_ignored_scan_limit');
 return result;
}
async function preservationRoots(root:string,prefixes:string[]){
 return splitDependencyRoots(root,await splitDeclaredRoots(root,await ignored(root),prefixes));
}
export interface IgnoredTransaction {commit():Promise<void>;rollback():Promise<void>}
/** The snapshot of a workspace's ignored files, in three steps under one lease:
 * what an earlier attempt left is identified, and resolved or removed; a new
 * directory is made, which nothing else can have made; and the commit confirms
 * at its very end that the key still has this snapshot, and only this one.
 * The lease keeps other Host writers out. Anything else may write at any time: it
 * is noticed by these checks, never deleted, and written into only if it takes a
 * name in the moment between a check and the call after it.
 * One stable manifest per generation. Retry first rolls an interrupted move
 * back; no UUID directories or copies accumulate. Unknown assets never expire.
 * Caller rolls back if the final dirty check or the commit fails, before retiring
 * the tree: until then the transaction holds the lease and the only copy. */
export async function preserveIgnoredWorkspaceFiles(root:string,config:string,location:string,key:string):Promise<IgnoredTransaction>{
 const release=await acquireIgnoredAdmission(config,location);
 try{
  const tx=await preserveIgnoredFilesHeld(root,config,location,key);
  // It ends once: after that its handles are closed and the lease may be another's.
  let ended=false;
  return {async commit(){if(ended)throw new Error('workspace_ignored_transaction_ended');await tx.commit();ended=true;release();},
   async rollback(){if(ended)return;ended=true;try{await tx.rollback();}finally{release();}}};
 }catch(e){release();throw e;}
}
async function preserveIgnoredFilesHeld(root:string,config:string,location:string,key:string):Promise<IgnoredTransaction>{
 if(process.platform!=='linux'||!SEGMENT.test(location)||!SEGMENT.test(key))throw new Error('workspace_uncaptured_ignored');
 await realDir(root);await realDir(config);
 const container=join(config,'task-worktrees-quarantine');await realDir(container,true);
 const locationDir=join(container,location);await realDir(locationDir,true);
 // What an earlier attempt left is under either name.
 const found=await holdExisting(await ignoredBase(locationDir,key)).catch(e=>{throw notDirectory(e)?new Error('workspace_ignored_identity'):e;});
 let replay=false;
 try{
  const prior=found?.manifest()??null,owner:Owner={location_id:location,workspace_key:key,original_root:root};
  if(prior&&!sameOwner(prior,owner))throw new Error('workspace_ignored_identity');
  if(prior?.state==='frozen')throw new Error('workspace_ignored_owner_review');
  if(!found||prior?.state!=='preserved')return await prepareSnapshot(found,prior,owner,config,locationDir);
  // Commit may have survived a crash before worktree removal. Empty source is
  // the exact replay case; a new ignored file requires owner reconciliation.
  if((await preservationRoots(root,await readDeclarations(config,location))).length)throw new Error('workspace_ignored_owner_review');
  replay=true;
  // Confirmed like a new one, but not this transaction's to change: a rollback only lets go of it.
  return {rollback:()=>found.close(),async commit(){
   await found.settle();
   await confirmSnapshot(found,locationDir,key);await found.close();
  }};
 }finally{if(!replay)await found?.close();}
}
/** The last step of every commit, after which its caller removes the source: the key
 * reaches this very directory, under one name only, and with the very manifest that was
 * committed and synced. */
async function confirmSnapshot(held:HeldSnapshot,locationDir:string,key:string){
 if(await ignoredBase(locationDir,key)!==held.path||!await held.ours())throw new Error('workspace_ignored_identity');
}
/** Takes the active name, which nothing has, with a new directory. It can only be opened
 * by its name, so what is open then has to prove that it is new: nothing is in it. If
 * something else came to have the name, it is refused before anything is written there. */
async function takeSnapshot(path:string,owner:Owner):Promise<HeldSnapshot>{
 const identity=(e:unknown)=>{throw missing(e)||notDirectory(e)||(e as NodeJS.ErrnoException).code==='EEXIST'?new Error('workspace_ignored_identity'):e;};
 await mkdir(path,{mode:0o700}).catch(identity);
 const held=await hold(path).catch(identity);
 try{
  for await(const _ of await opendir(fdPath(held.handle)))throw new Error('workspace_ignored_identity');
  await mkdir(held.files,{mode:0o700}).catch(identity);
  // Its inode number may be that of an earlier one, whose entry was synced.
  await sync(dirname(path));
  return held;
 }catch(e){
  try{if((e as Error).message!=='workspace_ignored_identity')await removeLeftover(held,owner);}finally{await held.close();}
  throw e;
 }
}
/** Resolves what an earlier attempt left in `found`, and makes a new snapshot. That is
 * always under the active name, where admission counts it. */
async function prepareSnapshot(found:HeldSnapshot|null,prior:Manifest|null,owner:Owner,config:string,locationDir:string):Promise<IgnoredTransaction>{
 const {location_id:location,workspace_key:key,original_root:root}=owner;
 const active=activeName(locationDir,key),retired=retiredName(active);
 const blocked=join(locationDir,`${key}-blocked-ignored.json`);
 const recordBlocked=async(error:unknown)=>writeJsonDurable(blocked,{version:2,...owner,paths:[],state:'rolled_back',retention:'owner_review',bytes:0,blocked_reason:String(error)});
 // Recovery uses exactly the journal's source/destination pairs. A collision
 // is preserved and frozen for owner recovery, never overwritten.
 if(found&&prior?.state==='preserving')await restoreManifest(found,prior);
 else if(prior&&prior.state!=='rolled_back')throw new Error('workspace_ignored_manifest_invalid');
 const declarations=await readDeclarations(config,location);
 const paths=await preservationRoots(root,declarations);
 if(!paths.length)return {async commit(){},async rollback(){}};
 // Only what is known to be ours is removed. No preparation starts under the retired
 // name, so without a manifest that is refused even when empty: nothing says whose it is.
 if(found&&await exists(found.path)){
  if(found.path===retired&&!prior||!await removeLeftover(found,owner))throw new Error('workspace_ignored_identity');
  await sync(locationDir);
 }
 let count:number;try{count=await ignoredAdmissionCount(locationDir,admissionSnapshots(location));}catch(e){await recordBlocked(e);throw e;}
 if(count>=128){await recordBlocked('workspace_ignored_quota');throw new Error('workspace_ignored_quota');}
 await rm(blocked,{force:true});
 const held=await takeSnapshot(active,owner);
 let manifest:Manifest={version:2,...owner,paths,state:'preserving',retention:'owner_review',bytes:0};
 const record=(next:Partial<Manifest>)=>held.record(manifest={...manifest,...next});
 const moves:Array<{source:Awaited<ReturnType<typeof parent>>;destination:Awaited<ReturnType<typeof parent>>;moved:boolean;inode:number;dev:number}>=[];
 // Only read from, so closing them settles nothing and must not fail what is settled.
 const close=async()=>{await Promise.allSettled([...moves.flatMap(m=>[m.source.close(),m.destination.close()]),held.close()]);};
 const rollback=async()=>{
  try{
   try{
    for(const m of [...moves].reverse())if(m.moved){
     if(await lstat(m.source.path).catch(e=>{if(missing(e))return null;throw e;}))throw new Error('workspace_ignored_restore_collision');
     await rename(m.destination.path,m.source.path);m.moved=false;
     await sync(dirname(m.source.path));await sync(dirname(m.destination.path));
    }
   }catch(e){await unlessLost(record({state:'frozen'}));throw e;}
   // The source has everything back. If something else has the name or the manifest now, it is left alone.
   if(await unlessLost(record({state:'rolled_back'}))){await removeLeftover(held,owner);await sync(locationDir);}
  }finally{await close();}
 };
 try{
  for(const path of paths){
   const source=await parent(root,path);
   let destination:Awaited<ReturnType<typeof parent>>;
   try{destination=await parent(held.files,path,true);}catch(e){await source.close();throw e;}
   const st=await lstat(source.path);moves.push({source,destination,moved:false,inode:st.ino,dev:st.dev});
   if(declarations.some(prefix=>within(path,prefix))){
    // Explicit directory-root authority: same-filesystem move, bounded root
    // count and finite retention, without scanning/copying a multi-GiB cache.
    await validateDeclaredTree(source.path,path);
    (manifest.retired_paths??=[]).push(path);
    if(declarations.some(prefix=>basename(prefix)==='dist'&&within(path,prefix)))
     (manifest.build_paths??=[]).push(path);
   }else manifest.bytes+=await durableSize(source.path);
   if(manifest.bytes>LIMIT)throw new Error('workspace_ignored_quota');
  }
  await record({});await fault?.('journal');
  for(const m of moves){
   await m.source.check();await m.destination.check();
   const st=await lstat(m.source.path);if(st.ino!==m.inode||st.dev!==m.dev)throw new Error('workspace_ignored_path_changed');
   await rename(m.source.path,m.destination.path);m.moved=true;await fault?.('moved');
   await sync(dirname(m.source.path));await sync(dirname(m.destination.path));
   await m.source.check();await m.destination.check();
  }
  await fault?.('preserved');
  for(const path of manifest.retired_paths??[]){const p=await parent(held.files,path);try{await p.check();await validateDeclaredTree(p.path,path);}finally{await p.close();}}
  if((await preservationRoots(root,declarations)).length)throw new Error('workspace_uncaptured_ignored');
  return {rollback,async commit(){
   await confirmSnapshot(held,locationDir,key);
   await record({state:'preserved',...(manifest.retired_paths?.length?{retired_at:new Date().toISOString()}:{})});
   if(manifest.paths.every(p=>manifest.retired_paths?.includes(p))){
    if(!await held.move(retired))throw new Error('workspace_ignored_identity_ambiguous');
    await sync(locationDir);
   }
   await rm(blocked,{force:true});
   // Last, as all of the above takes time. Nothing after this can fail.
   await confirmSnapshot(held,locationDir,key);await close();}};
 }catch(e){await rollback();
  // Admission failures remain discoverable without consuming active quota.
  if(String(e).includes('quota')||String(e).includes('scan_limit')||String(e).includes('sensitive_prefix')){await recordBlocked(e);}
  throw e;}
}
/** How admission sees the snapshots of a Location. Each is held only while it is looked at or renamed. */
const admissionSnapshots=(location:string):AdmissionSnapshots=>({
 async look(base){
  const held=await hold(base);
  try{
   const m=held.manifest();
   if(m?.state==='rolled_back')return {shell:true};
   if(m?.state!=='preserved')return {};
   validateRetiredManifest(m,location,basename(base));
   const retired=Number.isFinite(Date.parse(m.retired_at??''))&&m.paths.every(p=>m.retired_paths!.includes(p));
   return retired?{retired:await held.fingerprint()}:{};
  }finally{await held.close();}
 },
 async migrate(base,retired){
  // What cannot be held as a snapshot is not the one that was.
  const held=await hold(base).catch(e=>{if(missing(e)||notDirectory(e)||(e as Error).message==='workspace_ignored_manifest_invalid')return null;throw e;});
  if(!held)return false;
  try{
   // Afterwards too: what took its name right before the rename was renamed instead, and is not known to be retired.
   return await held.move(retiredName(base),retired)&&await held.ours();
  }catch(e){if(missing(e)||(e as Error).message===IDENTITY)return false;throw e;}
  finally{await held.close();}
 },
});
/** Removes what an attempt of this owner leaves that ended before its journal was
 * written, or after it was rolled back: empty directories, its manifest and what a
 * crash left of writing one. True if the directory is gone then. If there is
 * anything else, it is not known to be ours: false, and everything is kept.
 * Nothing is removed recursively, so what appears meanwhile is kept as well. */
async function removeLeftover(held:HeldSnapshot,owner:Owner):Promise<boolean>{
 const h=held.handle;
 // As `writeJsonDurableHeld` names it. It holds the start of a manifest, however little.
 const start=Buffer.from(JSON.stringify({version:2,location_id:owner.location_id,workspace_key:owner.workspace_key,original_root:owner.original_root}).slice(0,-1));
 const temporary=/^manifest\.json\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
 const unfinished=async(name:string)=>{
  const f=await open(join(fdPath(h),name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
   if(!(await f.stat()).isFile())return false;
   const {bytesRead,buffer}=await f.read(Buffer.alloc(start.length),0,start.length,0);
   return start.subarray(0,bytesRead).equals(buffer.subarray(0,bytesRead));
  }finally{await f.close();}
 };
 const rolledBack=async()=>{const m=await readManifestIn(h).catch(()=>null);return m?.state==='rolled_back'&&sameOwner(m,owner);};
 let remaining=100000;
 const visit=async(dir:FileHandle,remove:boolean):Promise<boolean>=>{
  const directories:string[]=[],records:string[]=[];
  for await(const e of await opendir(fdPath(dir))){
   if(--remaining<0)return false;
   if(e.isDirectory()&&(dir!==h||e.name==='files'))directories.push(e.name);
   else if(dir===h&&e.isFile()&&(e.name==='manifest.json'?await rolledBack():temporary.test(e.name)&&await unfinished(e.name)))records.push(e.name);
   else return false;
  }
  for(const name of directories){
   const path=join(fdPath(dir),name),child=await directory(path);
   try{if(!await visit(child,remove))return false;}finally{await child.close();}
   if(remove)await rmdir(path);
  }
  // The manifest last: until then it says whose the rest is.
  if(remove)for(const name of records.sort().reverse())await rm(join(fdPath(dir),name));
  return true;
 };
 try{
  if(!await visit(h,false)||!await visit(h,true))return false;
  // Empty now, and so may be what has its name instead.
  const now=await lstat(held.path),own=await h.stat();if(now.ino!==own.ino||now.dev!==own.dev)return false;
  await rmdir(held.path);return true;
 }catch(e){if(missing(e)||notDirectory(e)||['ENOTEMPTY','EEXIST'].includes((e as NodeJS.ErrnoException).code??''))return false;throw e;}
}
async function restoreManifest(held:HeldSnapshot,m:Manifest,target=m.original_root){
 if(!Array.isArray(m.paths)||m.paths.some(p=>typeof p!=='string'||p.split('/').some(s=>!s||s==='.'||s==='..')))throw new Error('workspace_ignored_manifest_invalid');
 try{
  for(const path of [...m.paths].reverse()){
   const source=await parent(held.files,path),destination=await parent(target,path,true);
   try{
    if(!await lstat(source.path).catch(e=>{if(missing(e))return null;throw e;}))continue;
    await source.check();await destination.check();
    if(await lstat(destination.path).catch(e=>{if(missing(e))return null;throw e;}))throw new Error('workspace_ignored_restore_collision');
    await rename(source.path,destination.path);await sync(dirname(source.path));await sync(dirname(destination.path));
   }finally{await source.close();await destination.close();}
  }
  await held.record({...m,state:'rolled_back'});
 }catch(e){await unlessLost(held.record({...m,state:'frozen'}));throw e;}
 // What the manifest does not list is not ours to remove. Then the shell stays, for its owner.
 await removeLeftover(held,m);await sync(dirname(held.path));
}
/** Local Host owner governance; never remotely accepts arbitrary filesystem
 * paths. The key is copied from list. Destructive actions require an explicit
 * CLI acknowledgement. Rebuildable releases join the existing retired sweep. */
export async function governIgnored(config:string,location:string,action:string,key?:string,confirmed=false,destination?:string,page:{after?:string;limit?:number}={}){
 const release=action==='list'?()=>{}:await acquireIgnoredAdmission(config,location);
 try{return await governIgnoredHeld(config,location,action,key,confirmed,destination,page);}finally{release();}
}
async function governIgnoredHeld(config:string,location:string,action:string,key?:string,confirmed=false,destination?:string,page:{after?:string;limit?:number}={}){
 if(!SEGMENT.test(location)||key&&!SEGMENT.test(key))throw new Error('workspace_ignored_identity');
 const dir=join(config,'task-worktrees-quarantine',location);await realDir(config);await realDir(dirname(dir));await realDir(dir);
 if(action==='list'){
  const listed=key?{names:[`${key}-blocked-ignored.json`,`${key}-preserved-ignored`,`${key}-retired-ignored`],next:undefined}:await workspaceFilePage(dir,page.after,page.limit);
  const items:Record<string,unknown>[]=[],errors:Array<{name:string;error:string}>=[];
  for(const name of listed.names){try{
   if(key&&name!==`${key}-preserved-ignored`&&name!==`${key}-blocked-ignored.json`&&name!==`${key}-retired-ignored`)continue;
   if(name.endsWith('-blocked-ignored.json')){
    const h=await open(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{
     const st=await h.stat();if(!st.isFile()||st.size>2*1024*1024)throw new Error('workspace_ignored_manifest_invalid');
     items.push({...JSON.parse(await h.readFile('utf8')),key:name.slice(0,-'-blocked-ignored.json'.length)});
    }finally{await h.close();}
   }else if(/-(?:preserved|retired)-ignored$/.test(name)){
    const m=await readManifest(join(dir,name));if(m)items.push({...m,key:name.replace(/-(?:preserved|retired)-ignored$/,'')});
   }
  }catch(e){if(missing(e))continue;errors.push({name,error:e instanceof SyntaxError?'invalid_json':e instanceof Error?e.message:'read_failed'});}}
  return {items,errors,next:listed.next??null};
 }
 if(!key)throw new Error('workspace key required');
 const base=await ignoredBase(dir,key);
 if(action==='discard'&&confirmed&&!await lstat(base).catch(e=>{if(missing(e))return null;throw e;})){await rm(join(dir,`${key}-blocked-ignored.json`),{force:true});await sync(dir);return {discarded:true};}
 const held=await hold(base);
 try{
  const m=held.manifest();
  const legacy=m&&key.startsWith(`${m.workspace_key}-`)&&/^[0-9a-f-]{36}$/.test(key.slice(m.workspace_key.length+1));
  if(!m||m.location_id!==location||m.workspace_key!==key&&!legacy)throw new Error('workspace_ignored_identity');
  // CLI holds the same cross-process lock as the daemon for every mutation.
  if(m.state==='preserving')throw new Error('interrupted transaction: resume Host cleanup first');
  if(action==='restore'){const target=destination??m.original_root;await realDir(target);await restoreManifest(held,m,target);return {restored:true};}
  if(!confirmed)throw new Error('explicit --confirm-discard or --confirm-rebuildable required');
  if(action==='discard'){await rm(base,{recursive:true});await sync(dir);return {discarded:true};}
  if(action==='rebuildable'){
   if(m.state!=='preserved')throw new Error('only a completed snapshot can expire');
   const stamp=new Date().toISOString().replace(/[:.]/g,'-');
   // The legacy retention matcher requires an eight-hex nonce, not a UUID.
   const target=join(dir,`${key}-${stamp}-00000000-retired`);
   await held.record({...m,retention:'owner_confirmed_rebuildable',declared_at:new Date().toISOString()});
   if(!await held.move(target))throw new Error('workspace_ignored_identity_ambiguous');
   await sync(dir);
   // That name alone lets everything under it expire.
   if(!await held.ours())throw new Error('workspace_ignored_identity');
   return {expires_after_days:30};
  }
  throw new Error('usage: ignored <list|restore|discard|rebuildable> --location <location> [--key <key>]');
 }finally{await held.close();}
}

/** Restore only after Git has re-created the same physical worktree. */
export async function resumeIgnoredWorkspace(config:string,location:string,key:string,root:string){
 const release=await acquireIgnoredAdmission(config,location);
 try{return await resumeIgnoredHeld(config,location,key,root);}finally{release();}
}
async function resumeIgnoredHeld(config:string,location:string,key:string,root:string){
 const base=await ignoredBase(join(config,'task-worktrees-quarantine',location),key);
 await realDir(config);for(const dir of [join(config,'task-worktrees-quarantine'),join(config,'task-worktrees-quarantine',location)]){try{await realDir(dir);}catch(e){if(missing(e))return;throw e;}}
 const held=await holdExisting(base);if(!held)return;
 try{
  const m=held.manifest();if(!m)return;
  if(m.location_id!==location||m.workspace_key!==key||m.original_root!==root)throw new Error('workspace_ignored_identity');
  if(m.state==='frozen')throw new Error('workspace_ignored_owner_review');
  if(m.state!=='rolled_back')await restoreManifest(held,m);
  else {await removeLeftover(held,m);await sync(dirname(base));}
 }finally{await held.close();}
}
const within=(path:string,prefix:string)=>path===prefix||path.startsWith(prefix+'/');
function validPrefix(path:string){
 if(looksSecretLikePath(path)||!path||path.length>1024||path.includes('\\')||path.split('/').some(s=>!s||s==='.'||s==='..'||s.startsWith('.')||/^(?:credentials?|secrets?|id_rsa|id_ed25519)$/i.test(s)))throw new Error('workspace_ignored_sensitive_prefix');
}
export async function readDeclarations(config:string,location:string):Promise<string[]>{
 const path=join(config,'ignored-rebuildable',location+'.json');
 try{const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{
  const value=JSON.parse(await h.readFile('utf8'));if(!Array.isArray(value)||value.length>128)throw new Error('invalid declarations');
  value.forEach(validPrefix);return value;
 }finally{await h.close();}}catch(e){if(missing(e))return [];throw e;}
}
/** Owner supplies an exact relative directory prefix; names never imply consent.
 * Ancestors and the root must be real directories, and sensitive descendants
 * are refused even inside an otherwise declared generated directory. */
export async function declareIgnoredRoot(config:string,location:string,root:string,prefix:string,confirmed:boolean){
 if(!confirmed)throw new Error('explicit --confirm-rebuildable required');
 if(!SEGMENT.test(location))throw new Error('workspace_ignored_identity');validPrefix(prefix);
 const p=await parent(root,prefix);try{await p.check();const h=await directory(p.path);await h.close();await validateDeclaredTree(p.path,prefix);}finally{await p.close();}
 const dir=join(config,'ignored-rebuildable');await realDir(config);await realDir(dir,true);
 const values=await readDeclarations(config,location);if(!values.includes(prefix))values.push(prefix);
 if(values.length>128)throw new Error('workspace_ignored_quota');
 await writeJsonDurable(join(dir,location+'.json'),values);return {prefix,continuous:true,expires_after_days:basename(prefix)==='dist'?1:30};
}
// These regular build stamps can occur inside an explicitly declared dist
// tree. They never establish a declaration or relax credential checks.
const buildStamp=/(?:^|\/)dist\/(?:\.tsbuildinfo|\.lock-sha256|\.official-plugins-build\.lock|official-plugins\/\.build-inputs\.json)$/u;
export async function validateDeclaredTree(path:string,relative:string,depth=0,budget={remaining:100000},durable=true){
 if(depth>64||--budget.remaining<0)throw new Error('workspace_ignored_scan_limit');
 const st=await lstat(path);if(st.isSymbolicLink()||relative.split('/').at(-1)!.startsWith('.')&&(!st.isFile()||!buildStamp.test(relative)))throw new Error('workspace_ignored_sensitive_prefix');
 if(st.isFile()){if(!durable)return;const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const current=await h.stat();if(current.ino!==st.ino||current.dev!==st.dev)throw new Error('workspace_ignored_path_changed');await h.sync();}finally{await h.close();}return;}
 if(!st.isDirectory())throw new Error('workspace_ignored_sensitive_prefix');
 const h=await directory(path);try{for await(const e of await opendir(fdPath(h))){
  if(looksSecretLikePath(e.name)||/^(?:credentials?|secrets?|id_rsa|id_ed25519)$/i.test(e.name))throw new Error('workspace_ignored_sensitive_prefix');
  await validateDeclaredTree(join(fdPath(h),e.name),relative+'/'+e.name,depth+1,budget,durable);
 }if(durable)await h.sync();}finally{await h.close();}
}
async function splitDeclaredRoots(root:string,paths:string[],prefixes:string[]):Promise<string[]>{
 const result:string[]=[];
 const visit=async(path:string)=>{
  if(result.length>=2000)throw new Error('workspace_uncaptured_ignored');
  if(prefixes.some(p=>within(p,path)&&p!==path)){
   const p=await parent(root,path);try{const h=await directory(p.path);try{for await(const e of await opendir(fdPath(h)))await visit(path+'/'+e.name);}finally{await h.close();}}finally{await p.close();}
  }else result.push(path);
 };
 for(const path of paths)await visit(path);return result;
}
/** Called by the existing retired-quarantine sweep. Only the exact roots
 * explicitly authorized at capture expire; unknown siblings never do. */
function validateRetiredManifest(m:Manifest,location:string,name:string){
 const safePath=(p:unknown):p is string=>typeof p==='string'&&p.length>0&&p.length<=1024&&!p.includes('\\')&&!p.split('/').some(s=>!s||s==='.'||s==='..');
 if(m.version!==2||m.location_id!==location||!SEGMENT.test(m.workspace_key)||!['-preserved-ignored','-retired-ignored'].some(suffix=>name===m.workspace_key+suffix)||m.retention!=='owner_review'
  ||!Array.isArray(m.paths)||m.paths.length>2000||!m.paths.every(safePath)||new Set(m.paths).size!==m.paths.length
  ||!Array.isArray(m.retired_paths)||!m.retired_paths.every(p=>safePath(p)&&m.paths.includes(p))
  ||m.paths.some((p,i)=>m.paths.some((other,j)=>i!==j&&within(p,other))))throw new Error('workspace_ignored_manifest_invalid');
 // Validate the entire grant before the first side effect. A malformed later
 // path must never turn a partly valid manifest into deletion authority.
 m.retired_paths.forEach(validPrefix);
}
export async function sweepRetiredIgnored(config:string,location:string,now:number,log:(line:string)=>void=()=>{}){
 const release=await acquireIgnoredAdmission(config,location);
 try{return await sweepRetiredIgnoredHeld(config,location,now,log);}finally{release();}
}
async function sweepRetiredIgnoredHeld(config:string,location:string,now:number,log:(line:string)=>void){
 const dir=join(config,'task-worktrees-quarantine',location);
 return sweepWorkspaceFilePage(dir,'ignored-'+location,async name=>{
  if(!/-(?:preserved|retired)-ignored$/.test(name))return;
  const e={name};
  try{
   const base=join(dir,e.name),m=await readManifest(base);
   if(!m||m.state!=='preserved'||!m.retired_paths?.length)return;
   validateRetiredManifest(m,location,e.name);
   const retiredAt=Date.parse(m.retired_at??'');
   if(!Number.isFinite(retiredAt))throw new Error('workspace_ignored_manifest_invalid');
   // New captures record explicit build grants. Older grants retain their original term.
   if(now-retiredAt<86400_000)return;
   if(m.build_paths!==undefined&&(!Array.isArray(m.build_paths)||!m.build_paths.every(p=>m.retired_paths!.includes(p)&&p.split('/').includes('dist'))))
    throw new Error('workspace_ignored_manifest_invalid');
   const removed=new Set<string>();
   for(const path of m.retired_paths){
    if(now-retiredAt<30*86400_000&&!m.build_paths?.includes(path))continue;
    try{
     const p=await parent(join(base,'files'),path);
     try{await p.check();await rm(p.path,{recursive:true,force:true});await sync(dirname(p.path));}finally{await p.close();}
     removed.add(path);
    }catch(error){
     // A crash may have removed the root before recording progress. Ancestor
     // absence also proves this authorized root absent; other errors retain it.
     if(missing(error))removed.add(path);
     else log(`ignored quarantine ${location}/${e.name}: retired root retained (${(error as NodeJS.ErrnoException).code??'validation_failed'})`);
    }
   }
   if(!removed.size)return;
   const paths=m.paths.filter(p=>!removed.has(p));
   const next={...m,paths,build_paths:m.build_paths?.filter(p=>!removed.has(p)),retired_paths:m.retired_paths.filter(p=>!removed.has(p))};
   await writeJsonDurable(join(base,'manifest.json'),next);
   // Remove empty ancestors only. Never recursively remove a snapshot shell:
   // unknown siblings, even absent from the manifest, are owner assets.
   for(const path of removed){
    const parts=path.split('/');parts.pop();
    while(parts.length){await rmdir(join(base,'files',...parts)).catch(()=>{});parts.pop();}
   }
   if(!paths.length){
    await rmdir(join(base,'files')).catch(error=>{if(!missing(error))throw error;});
    const entries=[];for await(const entry of await opendir(base)){entries.push(entry.name);if(entries.length>1)break;}
    if(entries.length!==1||entries[0]!=='manifest.json')throw new Error('workspace_ignored_unknown_content');
    await rm(join(base,'manifest.json'));await rmdir(base);await sync(dir);
   }
  }catch(error){log(`ignored quarantine ${location}/${e.name}: retained (${error instanceof SyntaxError?'invalid_json':error instanceof Error?error.message:'read_failed'})`);}
 },log,256,config,8);
}

const activeName=(dir:string,key:string)=>join(dir,key+'-preserved-ignored');
/** Where the snapshot of a key is, or would be. */
async function ignoredBase(dir:string,key:string){
 const active=activeName(dir,key),retired=retiredName(active);
 const a=await exists(active),r=await exists(retired);
 if(a&&r)throw new Error('workspace_ignored_identity_ambiguous');
 return r?retired:active;
}
