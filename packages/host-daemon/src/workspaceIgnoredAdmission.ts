import {constants} from 'node:fs';
import {open,opendir,lstat,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {acquireLocationLeases,releaseLocationLeases} from './locationLease.js';

/** The daemon/owner CLI kernel lease excludes other processes. Within it the
 * existing FIFO lease serializes every manifest mutation for this Location,
 * including a preservation until its transaction commits or rolls back. No
 * directory timestamp stands in for the state of a child manifest. */
export async function acquireIgnoredAdmission(config:string,location:string){
 const key=`ignored-quota/${config}/${location}`,id=randomUUID();
 if(await acquireLocationLeases([key],{runId:id,launchId:id},()=>{})!=='acquired')throw new Error('workspace_ignored_quota_cancelled');
 return ()=>releaseLocationLeases([key],id);
}
const ACTIVE='-preserved-ignored',RETIRED='-retired-ignored';
const ACTIVE_LIMIT=128,SCAN_LIMIT=512;
/** The other name of a snapshot under the active suffix. */
export const retiredName=(base:string)=>base.slice(0,-ACTIVE.length)+RETIRED;
export const exists=(path:string)=>lstat(path).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
/** Gives a snapshot another name in its directory, under the admission lease. False
 * if that name is taken: then both stay as they are, and the caller decides what that
 * means. Syncing the directory is the caller's. `confirm` runs right before the rename, for the
 * caller to see that it is still the directory it means: if it throws, nothing is renamed.
 * Node has no rename that never replaces, so the name is looked at right before.
 * Whoever holds the lease cannot come in between. For anyone else, the kernel
 * still refuses to replace a file or a directory with content; an empty
 * directory made in just that moment is replaced. Claiming the name with a
 * `mkdir` would close that, but a crash would leave the claim behind, which
 * nothing can tell from an unknown neighbour. */
export async function moveToFreeName(base:string,target:string,confirm:()=>Promise<unknown>):Promise<boolean>{
 if(await exists(target))return false;
 await confirm();
 try{await rename(base,target);return true;}
 catch(e){if(['ENOTEMPTY','EEXIST','ENOTDIR'].includes((e as NodeJS.ErrnoException).code??''))return false;throw e;}
}
/** What admission asks about a snapshot under the active suffix. */
export interface AdmissionSnapshots {
 /** What it is by its manifest: a rolled-back shell uses no slot, everything else one. A verified
  * retired one can give that up, and is described by what tells it from anything that is there
  * later. If this throws, it is unknown. */
 look(base:string):Promise<{shell?:boolean;retired?:string}>;
 /** Gives that one its retired name, under which it uses no slot. False if that name is taken, or
  * if something else is there by now. Syncing the directory is the caller's. */
 migrate(base:string,retired:string):Promise<boolean>;
}
/** The number of active snapshots, saturated at 128, under the admission lease.
 * One attempt reads at most 512 manifests under the active suffix, in whatever
 * order the file system lists them. If those already fill the quota, that is the
 * answer and nothing is changed. Otherwise verified legacy retired ones get their
 * own suffix, and a failure of that is the caller's to see. Each is looked at again
 * for that, one after the other: of all that were read only a short description is
 * kept, and no file is left open. One that changed since stays, and keeps its slot.
 * If more are left, the count is unknown and nothing is admitted:
 * - `workspace_ignored_scan_pending` if some were renamed, durably. The next
 *   attempt then has fewer to read, so repeating it ends.
 * - `workspace_ignored_quota_inventory_limit` if none was, as when interrupted
 *   rollbacks left that many shells. Repeating it alone changes nothing: it is a
 *   block that the owner sees, and lifts through `ignored list` and `discard`.
 * Nothing is remembered between attempts; each one asks the disk again. */
export async function ignoredAdmissionCount(locationDir:string,snapshots:AdmissionSnapshots){
 const h=await open(locationDir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{
  const retired:Array<{base:string;known:string}>=[];let scanned=0,count=0,more=false;
  for await(const {name} of await opendir(`/proc/self/fd/${h.fd}`)){
   if(!name.endsWith(ACTIVE))continue;
   if(scanned===SCAN_LIMIT){more=true;break;}
   scanned++;
   const base=join(locationDir,name),seen:Awaited<ReturnType<AdmissionSnapshots['look']>>=await snapshots.look(base).catch(()=>({}));
   if(seen.shell)continue;
   if(seen.retired!==undefined)retired.push({base,known:seen.retired});
   // A corrupt/unknown manifest consumes one active slot and remains visible
   // to ignored list/governance; it cannot poison unrelated free capacity.
   else if(++count===ACTIVE_LIMIT)break;
  }
  // A retired snapshot whose new name is taken stays where it is, and keeps its slot.
  const movable:typeof retired=[];
  for(const one of retired){
   if(count===ACTIVE_LIMIT)break;
   if(await exists(retiredName(one.base)))count++;else movable.push(one);
  }
  // Settled before anything is renamed: a migration that fails must not hide a full quota.
  if(count===ACTIVE_LIMIT)return ACTIVE_LIMIT;
  // And the reading is over: what a directory still lists while its entries are renamed is up to the file system.
  let migrated=0;
  try{
   for(const {base,known} of movable){
    if(await snapshots.migrate(base,known))migrated++;
    // Its new name was taken since the look above, or it is not the one that was read any more.
    else if(++count===ACTIVE_LIMIT)break;
   }
  // Also if none counts as migrated: something else may have been renamed instead of one.
  }finally{if(movable.length)await h.sync();}
  if(count===ACTIVE_LIMIT)return ACTIVE_LIMIT;
  if(more)throw new Error(migrated?'workspace_ignored_scan_pending':'workspace_ignored_quota_inventory_limit');
  return count;
 }finally{await h.close();}
}
