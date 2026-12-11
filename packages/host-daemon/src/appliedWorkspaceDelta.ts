import {mkdtemp,rm} from 'node:fs/promises';
import {closeSync,openSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runLocationGit} from '@rainver/folder-read';

const MAX_PATCH_BYTES=256*1024*1024;

/** Conservative content proof for cherry-picked/manually applied changes.
 * Git checks the whole reverse patch against a private index of the committed
 * target. Neither the real index nor working files are touched. An incomplete
 * diff or a failed proof falls back to the ordinary merge/conflict workflow. */
export async function workspaceDeltaAlreadyApplied(root:string,base:string,source:string,target:string):Promise<boolean>{
 const scratch=await mkdtemp(join(tmpdir(),'rainver-adoption-'));
 try{
  const patch=join(scratch,'change.patch'),env={GIT_INDEX_FILE:join(scratch,'index')};
  const fd=openSync(patch,'wx',0o600);
  let size=0;
  try{
   const diff=await runLocationGit(['diff','--binary','--full-index','--no-ext-diff','--no-textconv','--no-renames',base,source,'--'],root,120000,{onStdout(chunk){
    size+=chunk.length;
    if(size>MAX_PATCH_BYTES)return false;
    try{
     for(let offset=0;offset<chunk.length;){
      const written=writeSync(fd,chunk,offset,chunk.length-offset);
      if(!written)return false;
      offset+=written;
     }
     return true;
    }catch{return false;}
   }});
   if(diff.code!==0||diff.incomplete||diff.stopped)return false;
  }finally{closeSync(fd);}
  if(!size)return true;
  const read=await runLocationGit(['read-tree',target],root,30000,{env});
  if(read.code!==0||read.incomplete)return false;
  const proof=await runLocationGit(['apply','--reverse','--cached','--check','--whitespace=nowarn',patch],root,120000,{env,maxOutputBytes:4096});
  return proof.code===0&&!proof.incomplete;
 }finally{await rm(scratch,{recursive:true,force:true});}
}
