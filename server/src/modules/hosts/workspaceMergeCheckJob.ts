import type {ServerConfig} from '../../config.js';
import {tryWithSessionBoundAdvisoryLock} from '../../db/advisoryLock.js';
import {JobDeferredError,JobRetryError,type JobEnvelopeForHandler} from '../jobs/handlerRegistry.js';
import {canWriteProject} from '../projects/access.js';
import {workspaceReference,type ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {workspaceContributorsReadableSql} from '../projectFolders/workspaceContributors.js';
import {boundedConflicts,mergeCheckApplicableSql,mergeCheckRecord,writeMergeCheck,type StoredMergeCheck} from '../projectFolders/workspaceMergeCheck.js';
import {workspaceHostFailureIsTemporary} from '../projectFolders/workspacePolicy.js';
import type {Queryable} from '../routeUtils/common.js';
import {agentGitIdentity} from '../runs/agentGitIdentity.js';
import type {HostConnectionRegistry} from './connectionRegistry.js';
import {workspaceLocationFrame} from './workspaceLocation.js';

/** Asks the Host once per saved point. A Run may be active: only saved commits are read. */
export async function advanceMergeCheck(pool:Queryable,config:ServerConfig,job:JobEnvelopeForHandler,hosts:HostConnectionRegistry){
 const changeId=String(job.payload.change_set_id??''),userId=job.user_id;
 if(!userId)return {skipped:true};
 // In order, so an older answer never replaces a newer one.
 const held=await tryWithSessionBoundAdvisoryLock(pool,`workspace-merge-check:${changeId}`,db=>check(db,config,job,changeId,userId,hosts));
 if(!held.acquired)throw new JobDeferredError('workspace_merge_check_running',1000);
 return held.value;
}

async function check(db:Queryable,config:ServerConfig,job:JobEnvelopeForHandler,changeId:string,userId:string,hosts:HostConnectionRegistry){
 const w=(await db.query<ExecutionWorkspaceRow&{source_commit:string;batch_base:string;permitted:boolean;capable:boolean|null}>(`SELECT w.*,c.source_commit,c.base_commit AS batch_base,
   (h.kind<>'remote' OR h.owner_user_id=$3) AND ${workspaceContributorsReadableSql('c','$3')} AS permitted,(h.capabilities_json->>'workspace_merge_preview')::boolean AS capable
  FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id JOIN hosts h ON h.id=w.execution_host_id
  WHERE c.id=$1 AND c.space_id=$2 AND ${mergeCheckApplicableSql}`,[changeId,job.space_id,userId])).rows[0];
 if(!w)return {skipped:true};
 const subject={source_commit:w.source_commit,base_commit:w.batch_base,target_ref:w.target_ref!};
 const settle=async(result:Partial<StoredMergeCheck>&Pick<StoredMergeCheck,'state'>)=>
  await writeMergeCheck(db,changeId,mergeCheckRecord(subject,result))?{state:result.state}:{superseded:true};
 if(!w.permitted||!await canWriteProject(db,w.space_id,w.project_id,userId))return settle({state:'unavailable',reason:'access_changed'});
 if(!w.capable)return settle({state:'unavailable',reason:'host_update_required'});
 // Before the Host reads the target: a publication recorded after this moment is newer than the answer.
 const checked_at=(await db.query<{at:string}>('SELECT to_json(clock_timestamp())#>>\'{}\' AS at')).rows[0]!.at;
 let reply:Awaited<ReturnType<typeof hosts.requestTaskBranch<'workspace_integration'>>>|null=null,error:string|null=null;
 try{
  // Never materialized under this name: the frame's identity only has to be one no candidate uses.
  const ref={...workspaceReference(w),integration_id:changeId};
  reply=await hosts.requestTaskBranch(w.execution_host_id,'workspace_integration',{action:'preview',workspace:{...await workspaceLocationFrame(db,w,ref,config.workspaceRoot,userId),execution_workspace:ref},
   ...subject,author:agentGitIdentity(null,null),message:'Conflict check'});
  if(!reply.ok)error=reply.error??'integration_preview_failed';
 }catch(failure){error=failure instanceof Error?failure.message:String(failure);}
 if(error&&workspaceHostFailureIsTemporary(error)&&job.attempts<job.max_attempts)throw new JobRetryError(error,30_000);
 if(error||!reply)return settle({state:'unavailable',checked_at,reason:workspaceHostFailureIsTemporary(error)?'host_unavailable':/^[a-z_]{1,100}$/.test(error??'')?error:'check_failed'});
 const target_commit=reply.onto_commit;
 if(reply.outcome==='conflict')return settle({state:'conflict',checked_at,target_commit,...boundedConflicts(reply.conflicted_files),stopped_commit:reply.stopped_commit??null});
 if(reply.outcome==='rebased')return settle({state:'clean',checked_at,target_commit});
 if(reply.outcome==='no_changes')return settle({state:'already_in_target',checked_at,target_commit});
 return settle({state:'unavailable',checked_at,reason:'check_failed'});
}
