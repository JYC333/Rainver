import {randomUUID} from 'node:crypto';
import {LaunchWorkspaceSchema,HostLaunchWorkspaceAccessSchema,type ExecutionWorkspaceRef,type HostLaunchWorkspaceAccess} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import {JobDeferredError} from '../jobs/handlerRegistry.js';
import {runOutputResult} from '../runs/orchestrationResults.js';
import type {RunRecord} from '../runs/repository.js';
import type {ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {workspaceHostFailureIsTemporary} from '../projectFolders/workspacePolicy.js';
import type {HostConnectionRegistry} from './connectionRegistry.js';
import {enqueueWorkspaceCleanup} from './workspaceCleanup.js';
import {workspaceLocationFrame} from './workspaceLocation.js';
import {executionWorkspaceMountRef} from './workspaceScopes.js';

/**
 * Where a candidate's commands run: the mounts its Run was frozen with, the
 * candidate in place of the workspace itself and, for a merge, read-only
 * mirrors of the attached workspaces. `attached` names all of it for the
 * subject of a verification receipt, so an earlier result counts only for the
 * same layout. Without a merge to own the mirrors, attachments are refused.
 */
export async function workspaceVerificationLayout(db:Queryable,hosts:HostConnectionRegistry,input:{
 w:ExecutionWorkspaceRow;origin:RunRecord;ref:ExecutionWorkspaceRef;attemptId:string;requesterId:string;mergeId:string|null;workspaceRoot?:string;
}){
 const {w,origin,ref,attemptId,requesterId,mergeId,workspaceRoot}=input;
 const output=runOutputResult(origin.output_json);
 const frozenPrimary=LaunchWorkspaceSchema.safeParse(output.execution_workspace_location);
 const frozenAttachments=HostLaunchWorkspaceAccessSchema.array().safeParse(output.execution_workspace_access);
 if(!frozenPrimary.success||!frozenAttachments.success)return {error:'workspace_verification_layout_missing'};
 const primary=frozenPrimary.data,mounts=frozenAttachments.data;
 const matches=(mount:{workspace_location_id:string;execution_workspace?:ExecutionWorkspaceRef},workspace:ExecutionWorkspaceRow)=>mount.workspace_location_id===workspace.workspace_location_id&&mount.execution_workspace?.id===workspace.id&&mount.execution_workspace.generation===workspace.generation;
 const originalPrimary=primary.kind==='location'?primary:null;
 const candidateMount=originalPrimary&&matches(originalPrimary,w)?originalPrimary:mounts.find(mount=>matches(mount,w));
 if(!candidateMount)return {error:'workspace_verification_layout_missing'};
 const candidateRef=executionWorkspaceMountRef(ref,candidateMount.execution_workspace?.cwd_subpath);
 const candidateFrame=await workspaceLocationFrame(db,w,candidateRef,workspaceRoot);
 const verificationMounts:HostLaunchWorkspaceAccess[]=[];
 // Candidate aliases retain their actual mount identities, including an
 // explicit root scope which must clear a prior alias's cwd_subpath.
 for(const mount of mounts.filter(mount=>matches(mount,w)))verificationMounts.push({...candidateFrame,mount_location_id:mount.mount_location_id??mount.workspace_location_id,execution_workspace:executionWorkspaceMountRef(ref,mount.execution_workspace?.cwd_subpath),access_mode:'write'});
 const attachments=(await db.query<ExecutionWorkspaceRow & {checkpoint_commit:string|null;checkpoint_state:string;launch_reference_json:ExecutionWorkspaceRef|null}>(`SELECT other.*,b.checkpoint_commit,b.checkpoint_state,b.launch_reference_json FROM execution_workspace_runs b JOIN execution_workspaces other ON other.id=b.workspace_id WHERE b.run_id=$1 AND other.id<>$2`,[origin.id,w.id])).rows;
 if(attachments.length&&!mergeId)return {error:'workspace_verification_attachments_unsupported'};
 for(const attachment of attachments){
  if(attachment.checkpoint_state!=='saved'||!attachment.checkpoint_commit)return {error:'workspace_attachment_checkpoint_missing'};
  const aliases=mounts.filter(mount=>matches(mount,attachment));
  if(originalPrimary&&matches(originalPrimary,attachment))aliases.push({...originalPrimary,mount_location_id:origin.workspace_location_id??originalPrimary.workspace_location_id,access_mode:'read'});
  if(!aliases.length)return {error:'workspace_verification_layout_missing'};
  const mirrorRef={id:attachment.id,generation:attachment.generation,integration_id:attemptId};
  const mirrorFrame=await workspaceLocationFrame(db,attachment,mirrorRef,workspaceRoot);
  // Intent precedes Host allocation. A lost reply cannot orphan the mirror.
  const manifest=(await db.query<{cleanup_json:Record<string,unknown>}>('SELECT cleanup_json FROM execution_workspaces WHERE id=$1',[attachment.id])).rows[0]?.cleanup_json;
  if(!manifest?.[attemptId])await enqueueWorkspaceCleanup(db,attachment,mirrorRef,attachment.checkpoint_commit,false,requesterId,mergeId!);
  const copied=await hosts.requestTaskBranch(attachment.execution_host_id,'execution_workspace_command',{workspace:mirrorFrame,action:'mirror',expected_commit:attachment.checkpoint_commit,operation_id:randomUUID(),retain_branch:true});
  if(!copied.ok){
   if(workspaceHostFailureIsTemporary(copied.error))throw new JobDeferredError(copied.error!,30000);
   return {error:copied.error??'workspace_verification_mirror_unavailable'};
  }
  for(const alias of aliases)verificationMounts.push({...mirrorFrame,mount_location_id:alias.mount_location_id??alias.workspace_location_id,execution_workspace:executionWorkspaceMountRef(mirrorRef,alias.execution_workspace?.cwd_subpath),access_mode:'read'});
 }
 const mounted=(mount:HostLaunchWorkspaceAccess)=>[mount.mount_location_id,mount.execution_workspace?.cwd_subpath??null,mount.access_mode];
 const attached=[candidateRef.cwd_subpath??null,...[w,...attachments].map(owner=>JSON.stringify([owner.id,owner.generation,'checkpoint_commit' in owner?owner.checkpoint_commit:null,
  ...verificationMounts.filter(mount=>mount.execution_workspace?.id===owner.id).map(mounted)])).sort()];
 return {candidateFrame,mounts:verificationMounts,attached};
}
