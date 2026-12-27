import {randomUUID} from 'node:crypto';
import type {Queryable} from '../routeUtils/common.js';
import {withQueryableTransaction} from '../routeUtils/common.js';
import {workspaceReference,type ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';
import {sharedHostConnectionRegistry,type HostConnectionRegistry} from './connectionRegistry.js';
import {workspaceLocationFrame} from './workspaceLocation.js';
import {lockUnchangedIdleWorkspace} from './workspaceReconcileFence.js';
import {refreshCleanupSummary} from './workspaceCleanupSummary.js';
import {assessWorkspaceRetention,recordRetention} from './workspaceRetention.js';

/** What the Host saw just now, bound to the exact materialization it looked at. */
export interface WorkspaceSourceCheck {workspace_id:string;generation:number;materialization_epoch:number;present:boolean}

/**
 * Ask the Host whether a change's own workspace branch or tree exists right now.
 * A stale missing record is corrected on the way. No answer (offline, refused,
 * unusable Location) is `undefined`, never a confirmation. Holds no transaction
 * while the Host is asked and changes nothing on it.
 */
export async function confirmWorkspaceSource(db:Queryable,changeSetId:string,workspaceRoot:string,hosts:HostConnectionRegistry=sharedHostConnectionRegistry):Promise<WorkspaceSourceCheck|undefined>{
 const w=(await db.query<ExecutionWorkspaceRow&{materialization_epoch:number}>('SELECT w.* FROM execution_workspaces w JOIN workspace_change_sets c ON c.workspace_id=w.id WHERE c.id=$1',[changeSetId])).rows[0];
 if(!w)return undefined;
 const reply=await workspaceLocationFrame(db,w,workspaceReference(w),workspaceRoot)
  .then(workspace=>hosts.requestTaskBranch(w.execution_host_id,'execution_workspace_command',{workspace,action:'inspect',operation_id:randomUUID(),retain_branch:true}))
  .catch(()=>undefined);
 const inventory=reply?.ok?reply.inventory:undefined;
 if(!inventory)return undefined;
 const present=inventory.branch||inventory.worktree;
 if(present)await withQueryableTransaction(db,async tx=>{
  if(!await lockUnchangedIdleWorkspace(tx,w))return;
  await tx.query('UPDATE execution_workspaces SET inventory_json=$2::jsonb WHERE id=$1',[w.id,JSON.stringify(inventory)]);
  await refreshCleanupSummary(tx,w.id);
  await recordRetention(tx,w.id,{...await assessWorkspaceRetention(tx,w.id)});
 });
 return {workspace_id:w.id,generation:w.generation,materialization_epoch:w.materialization_epoch,present};
}
