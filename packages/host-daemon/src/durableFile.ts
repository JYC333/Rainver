import {link,lstat,mkdir,open,rename,rm,stat,type FileHandle} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname,join,relative,isAbsolute,sep} from 'node:path';
import {configDir} from './config.js';

/**
 * Write-ahead records whose acknowledgement other machines rely on (workspace
 * ref operations, source keepers, materialization epochs, release journals).
 * `rename` alone is atomic against a crash of this process, not against power
 * loss: the new name and its bytes may still sit in the page cache. A durable
 * write therefore fsyncs the temporary file, renames it, then fsyncs the
 * parent directory, and makes every directory between the record and the
 * Host's config directory durable in its own parent. That chain is synced on
 * every write and replay until it once succeeded in this process (for the same
 * directory inode), not only when this write created it: an earlier `mkdir`
 * whose parent fsync failed leaves a directory a retry would otherwise trust.
 * The config directory itself is the trusted, pre-existing boundary; nothing
 * above it is synced. Any failure throws, so the caller never acknowledges a
 * record that may not survive. Ordinary receipts keep `writeJson`.
 *
 * Limits: this relies on the filesystem honouring fsync of files and
 * directories (ext4/xfs/apfs do; some network or virtual filesystems do not).
 */
export interface DurableIo {
 syncFile(handle:{sync():Promise<void>},path:string):Promise<void>;
 syncDirectory(path:string):Promise<void>;
 rename(from:string,to:string):Promise<void>;
 /** Gives a file a second name, and never replaces what has that name. */
 link(from:string,to:string):Promise<void>;
}
const realIo:DurableIo={
 syncFile:(handle)=>handle.sync(),
 async syncDirectory(path){
  const handle=await open(path,'r');
  try{await handle.sync();}finally{await handle.close();}
 },
 rename:(from,to)=>rename(from,to),
 link:(from,to)=>link(from,to),
};
let io:DurableIo=realIo;
/** Tests only: observe or fail individual sync/rename steps. Returns the restore function. */
export function setDurableIoForTest(next:Partial<DurableIo>){
 const prior=io;
 io={...realIo,...next};
 return ()=>{io=prior;};
}

/** Directories whose chain up to the config directory was synced, by path → inode. */
const durableChains=new Map<string,string>();
/** Tests only: forget which directory chains were already made durable (a fresh process). */
export function resetDurableDirectoriesForTest(){durableChains.clear();}
const inode=(s:{dev:number|bigint;ino:number|bigint})=>`${s.dev}:${s.ino}`;

/** The names between the config directory and `dir`. Throws unless `dir` is in it. */
async function belowConfig(dir:string):Promise<number>{
 const root=configDir(),rel=relative(root,dir);
 if(rel.startsWith('..')||isAbsolute(rel))throw new Error('durable_path_outside_config');
 if(!await stat(root).then(s=>s.isDirectory(),()=>false))throw new Error('durable_config_root_missing');
 return rel?rel.split(sep).length:0;
}
/** Fsync the entry of `dir`, whose inode is `id`, and of each ancestor in its parent, deepest first. */
async function durableChain(dir:string,id:string,depth:number){
 if(durableChains.get(dir)===id)return;
 for(let current=dir;depth>0;current=dirname(current),depth--)await io.syncDirectory(dirname(current));
 durableChains.set(dir,id);
}
/**
 * Create `dir` (0700) below the config directory and make it and every
 * ancestor up to that boundary durable, whether this call or an earlier,
 * failed one created it.
 */
async function durableDirectory(dir:string){
 const depth=await belowConfig(dir);
 await mkdir(dir,{recursive:true,mode:0o700});
 await durableChain(dir,inode(await stat(dir)),depth);
}

/**
 * A directory the caller holds open, and the path it should have. A record in it
 * is written, synced and removed through the handle, so it never gets into another
 * directory that took the path. The path is only for the chain above it: if that is
 * another directory's by now, or nobody's, this throws and creates nothing.
 * Linux only: there, `/proc/self/fd` reaches a directory by its handle.
 */
export interface HeldDirectory {readonly handle:FileHandle;readonly path:string}
const heldPath=(held:HeldDirectory)=>`/proc/self/fd/${held.handle.fd}`;
async function durableHeld(held:HeldDirectory){
 const depth=await belowConfig(held.path),id=inode(await held.handle.stat());
 const named=await lstat(held.path).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return null;throw error;});
 if(!named||inode(named)!==id)throw new Error('durable_directory_changed');
 await durableChain(held.path,id,depth);
}

/** Write `value` as JSON so that, once this resolves, the record survives power loss. */
export async function writeJsonDurable(path:string,value:unknown):Promise<void>{
 const dir=dirname(path);
 await durableDirectory(dir);
 await store(dir,path,JSON.stringify(value),true);
}
/** The same for plain text, whatever its length: V8 cannot always make one JSON string of a very long one. */
export async function writeTextDurable(path:string,text:string):Promise<void>{
 const dir=dirname(path);
 await durableDirectory(dir);
 await store(dir,path,text,true);
}
/**
 * The same for the record `name` in a directory the caller holds. Without `replace`
 * it is a new one, and whatever has the name already is kept: this fails with `EEXIST`.
 * `publishing` runs right before the record gets the name, after the slow part, for the
 * caller to see once more that it may: if it throws, nothing changes. Otherwise it takes
 * the synced file, open, to tell it from any other with the same bytes later. The caller
 * closes it then, also if this fails.
 */
export async function writeJsonDurableHeld(held:HeldDirectory,name:string,value:unknown,{replace,publishing}:{replace:boolean;publishing:(file:FileHandle)=>Promise<void>}):Promise<void>{
 await durableHeld(held);
 await store(heldPath(held),join(heldPath(held),name),JSON.stringify(value),replace,publishing);
}
async function store(dir:string,path:string,text:string,replace:boolean,publishing?:(file:FileHandle)=>Promise<void>){
 const temporary=`${path}.${randomUUID()}.tmp`;
 let pending=true;
 try{
  const handle=await open(temporary,publishing?'wx+':'wx',0o600);
  let taken=false;
  try{
   await handle.writeFile(text,'utf8');
   await io.syncFile(handle,temporary);
   if(publishing){await publishing(handle);taken=true;}
  }finally{if(!taken)await handle.close();}
  if(replace)await io.rename(temporary,path);
  else{await io.link(temporary,path);await rm(temporary);}
  pending=false;
  await io.syncDirectory(dir);
 }finally{
  if(pending)await rm(temporary,{force:true});
 }
}

/**
 * Before acknowledging an existing record (a replay, or a value equal to the one
 * a write would store), make sure it is durable: an earlier write that failed
 * after its rename, before its directory sync, or before its new directory's
 * parent sync, leaves a visible record that power loss may still discard. An
 * equal value is therefore never a reason to skip this barrier. Returns
 * whether the record exists.
 */
export async function syncExistingDurable(path:string):Promise<boolean>{
 if(!await fsyncExistingFile(path))return false;
 // Its directory may be one an earlier write created and failed to sync in its parent.
 await durableDirectory(dirname(path));
 await io.syncDirectory(dirname(path));
 return true;
}
/**
 * The same for the record `name` in a directory the caller holds, through the `file`
 * that the caller opened and checked. What has the name by now is not opened again.
 */
export async function syncDurableHeld(held:HeldDirectory,name:string,file:FileHandle):Promise<void>{
 await io.syncFile(file,join(heldPath(held),name));
 await durableHeld(held);
 await io.syncDirectory(heldPath(held));
}

/** fsync an existing file through the (test-observable) durable I/O layer; false when it does not exist. */
export async function fsyncExistingFile(path:string):Promise<boolean>{
 const handle=await open(path,'r').catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return null;throw error;});
 if(!handle)return false;
 try{await io.syncFile(handle,path);}finally{await handle.close();}
 return true;
}
/** fsync a directory through the durable I/O layer. */
export function fsyncDirectory(path:string):Promise<void>{return io.syncDirectory(path);}

/**
 * Remove a record so that, once this resolves, its absence survives power
 * loss: the unlink is followed by an fsync of its directory (and that
 * directory's chain). An already absent file is not a reason to skip the
 * barrier — a prior unlink whose directory sync failed leaves exactly that
 * state — so a retry always syncs again. Any failure throws.
 */
export async function removeDurable(path:string):Promise<void>{
 await rm(path,{force:true});
 await durableDirectory(dirname(path));
 await io.syncDirectory(dirname(path));
}
