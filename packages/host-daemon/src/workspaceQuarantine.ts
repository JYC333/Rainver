import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,opendir,realpath,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {runLocationGit} from '@rainver/folder-read';
import type {WorkspaceQuarantineReview} from '@rainver/protocol';
import {configDir} from './config.js';
import {readDeclarations,validateDeclaredTree} from './workspaceIgnored.js';

const stamp=/^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z-[0-9a-f]{8}$/;
type Scope={dir:string;location:string;key:string;repo:string;tip:string|null;live:string};
const limit=new Error('workspace_quarantine_scan_limit');

async function identity(scope:Scope,name:string){
 const st=await lstat(join(scope.dir,name),{bigint:true});
 if(!st.isDirectory())throw new Error('workspace_quarantine_identity');
 return createHash('sha256').update(JSON.stringify([scope.location,name,scope.tip,String(st.dev),String(st.ino),String(st.ctimeNs)])).digest('hex');
}

async function regular(path:string,remaining:number){
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const st=await handle.stat();
  if(!st.isFile()||st.size>remaining||st.size>32*1024*1024)throw limit;
  const bytes=await handle.readFile();
  if(bytes.length!==st.size)throw limit;
  return {bytes,mode:st.mode&0o100?'100755':'100644'};
 }finally{await handle.close();}
}

/** Never run Git in an old directory. Compare raw Git blobs (no filters),
 * including executable bits, to one immutable saved tip. A partial removal
 * may lack files, but no surviving file may be different or unaccounted for. */
async function prove(scope:Scope,root:string,review:WorkspaceQuarantineReview){
 if(!scope.tip||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(scope.tip))return;
 const tree=await runLocationGit(['ls-tree','-rz',scope.tip],scope.repo,10000,{maxOutputBytes:8*1024*1024});
 if(tree.code!==0||!tree.stdout.endsWith('\0'))return;
 const tracked=new Map<string,string>();
 for(const entry of tree.stdout.slice(0,-1).split('\0')){
  const tab=entry.indexOf('\t');
  if(tab<0||entry.includes('\ufffd'))return;
  tracked.set(entry.slice(tab+1),entry.slice(0,tab));
 }
 const declared=await readDeclarations(configDir(),scope.location);
 let remaining=256*1024*1024,entries=20000;
 const budget={remaining:100000};
 async function walk(dir:string,prefix:string,depth:number):Promise<boolean>{
  if(depth>64)throw limit;
  if(await realpath(dir)!==dir)return false;
  for await(const item of await opendir(dir)){
   if(--entries<0)throw limit;
   const rel=prefix+item.name,path=join(dir,item.name);
   if(item.isDirectory()){
    if(item.name==='node_modules')continue;
    if(declared.includes(rel)){
     await validateDeclaredTree(path,rel,0,budget,false);
     continue;
    }
    if(!await walk(path,rel+'/',depth+1))return false;
    continue;
   }
   if(!item.isFile())return false;
   if(rel==='.git'){
    // Only the managed worktree pointer, never a nested Git repository.
    const pointer=(await regular(path,4096)).bytes;
    if(!pointer.toString().startsWith('gitdir: ')||!pointer.equals((await regular(join(scope.live,'.git'),4096)).bytes))return false;
    continue;
   }
   const expected=tracked.get(rel);
   if(!expected)return false;
   const {bytes,mode}=await regular(path,remaining);
   remaining-=bytes.length;
   const hash=createHash(scope.tip!.length===40?'sha1':'sha256').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
   if(expected!==mode+' blob '+hash)return false;
   review.verified_files++;
  }
  return true;
 }
 if(await walk(root,'',0)&&review.verified_files>0)review.status='duplicate';
}

/** Only the oldest canonical whole directory is offered. Tokens confer no
 * path authority. Re-enumerate and repeat the proof under the workspace lease. */
export async function reviewQuarantine(scope:Scope){
 let name='';
 const prefix=scope.key+'-';
 for await(const item of await opendir(scope.dir)){
  if(item.isDirectory()&&item.name.startsWith(prefix)&&stamp.test(item.name.slice(prefix.length))&&(!name||item.name<name))name=item.name;
 }
 if(!name)return;
 const [,date,h,m,s,ms]=stamp.exec(name.slice(prefix.length))!;
 const created_at=date+'T'+h+':'+m+':'+s+'.'+ms+'Z';
 if(!Number.isFinite(Date.parse(created_at)))return;
 const token=await identity(scope,name);
 const review:WorkspaceQuarantineReview={token,created_at,verified_files:0,status:'review'};
 const path=join(scope.dir,name);
 try{await prove(scope,path,review);}catch(error){review.status=error===limit?'limit':'review';}
 if(await identity(scope,name)!==token)return;
 return {review,async resolve(action:'restore_quarantine'|'cleanup_quarantine',destination?:string){
  if(await identity(scope,name)!==token)throw new Error('workspace_quarantine_changed');
  if(action==='restore_quarantine'&&destination){
   // Private recovery folder, never an overlay on a checkout or a Git operation.
   const target=join(destination,token);
   if(await lstat(target).catch(e=>{if(e.code!=='ENOENT')throw e;return null;}))throw new Error('workspace_recovery_exists');
   await rename(path,target);
  }else if(action==='cleanup_quarantine'&&review.status==='duplicate'){
   // Isolate the reviewed inode under another canonical whole name.
   // A concurrent replacement or interrupted proof stays protected. A new
   // directory at the original path never inherits the deletion decision.
   const staged=name.slice(0,-8)+randomUUID().slice(0,8);
   const moved=join(scope.dir,staged);
   if(await lstat(moved).catch(e=>{if(e.code!=='ENOENT')throw e;return null;}))throw new Error('workspace_quarantine_changed');
   const before=await lstat(path,{bigint:true});
   if(await identity(scope,name)!==token)throw new Error('workspace_quarantine_changed');
   await rename(path,moved);
   const after=await lstat(moved,{bigint:true});
   if(before.dev!==after.dev||before.ino!==after.ino)throw new Error('workspace_quarantine_changed');
   const fresh:WorkspaceQuarantineReview={...review,token:await identity(scope,staged),verified_files:0,status:'review'};
   await prove(scope,moved,fresh);
   if(fresh.status!=='duplicate'||fresh.verified_files!==review.verified_files||await identity(scope,staged)!==fresh.token)
    throw new Error('workspace_quarantine_changed');
   await rm(moved,{recursive:true});
  }else throw new Error('workspace_quarantine_review_required');
 }};
}
