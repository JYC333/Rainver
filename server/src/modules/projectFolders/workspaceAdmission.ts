import type {ServerConfig} from '../../config.js';
import type {RunRecord} from '../runs/runRepositoryTypes.js';
import type {Queryable} from '../routeUtils/common.js';
import {resolveWorkspaceScope} from '../hosts/workspaceScopes.js';
import {sharedHostConnectionRegistry,type HostConnectionRegistry} from '../hosts/connectionRegistry.js';
import {ensureExecutionWorkspace,ensurePrimaryExecutionWorkspace,isolatedWorkspaceContract} from './executionWorkspaces.js';
import {JobDeferredError} from '../jobs/handlerRegistry.js';
import {workspaceHostFailureIsTemporary} from './workspacePolicy.js';

/** The same canonical grants feed admission and dispatch; aliases never widen access. */
export async function canonicalExecutionWorkspaceScopes(db:Queryable,run:RunRecord,hostId:string,workspaceLocationId:string|null,
 access:ReadonlyArray<{workspace_location_id:string;access_mode:'read'|'write'}>,workspaceRoot:string,registry:HostConnectionRegistry=sharedHostConnectionRegistry){
 const normalizedScopes=new Map<string,Awaited<ReturnType<typeof resolveWorkspaceScope>>>();
 const canonicalGrants=new Map<string,'read'|'write'>();
 const originalGrants=[...(workspaceLocationId?[{id:workspaceLocationId,access:(run.contract_snapshot_json as {workspace_access?:string}).workspace_access==='read'?'read' as const:'write' as const}]:[]),...access.map(a=>({id:a.workspace_location_id,access:(run.contract_snapshot_json as {workspace_access?:string}).workspace_access==='read'?'read' as const:a.access_mode}))];
 for(const grant of originalGrants){
  const scope=await resolveWorkspaceScope(db,run.space_id,run.project_id!,hostId,grant.id,originalGrants.map(g=>g.id),workspaceRoot,registry,run.session_id);
  const rootGrant=originalGrants.find(g=>g.id===scope.locationId);
  if(grant.access==='write'&&rootGrant?.access!=='write')throw new Error('workspace_subdirectory_requires_writable_repository_root');
  const previous=canonicalGrants.get(scope.locationId);
  if(previous&&previous!==grant.access)throw new Error('workspace_alias_permissions_conflict');
  canonicalGrants.set(scope.locationId,grant.access);normalizedScopes.set(grant.id,scope);
 }
 return {normalizedScopes,canonicalGrants};
}

export type ExecutionWorkspaceScopes = Awaited<ReturnType<typeof canonicalExecutionWorkspaceScopes>>;

/** Reserve the same bindings dispatch will use while the Run is still queued. */
export async function admitExecutionWorkspaces(db:Queryable,run:RunRecord,port:{hostId?:string;workspaceLocationId?:string|null;workspaceAccess?:ReadonlyArray<{workspace_location_id:string;access_mode:'read'|'write'}>},config:ServerConfig,registry?:HostConnectionRegistry){
 const {hostId,workspaceLocationId,workspaceAccess=[]}=port;
 if(!hostId||!run.project_id||!isolatedWorkspaceContract(run.contract_snapshot_json)
  ||(run.contract_snapshot_json as {workspace_integration_id?:string}).workspace_integration_id)return;
 if(!workspaceLocationId&&!workspaceAccess.length)return;
 const scopes=await canonicalExecutionWorkspaceScopes(db,run,hostId,workspaceLocationId??null,workspaceAccess,config.workspaceRoot,registry)
  .catch(error=>{
   if(error instanceof Error&&workspaceHostFailureIsTemporary(error.message))throw new JobDeferredError(error.message,10_000);
   throw error;
  });
 const primary=workspaceLocationId?scopes.normalizedScopes.get(workspaceLocationId)!.locationId:null;
 if(primary)await ensurePrimaryExecutionWorkspace(db,run,hostId,primary);
 for(const [locationId,grant] of scopes.canonicalGrants){
  if(locationId!==primary)await ensureExecutionWorkspace(db,run,hostId,locationId,grant);
 }
 return scopes;
}
