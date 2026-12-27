import type { HostConnectionRegistry } from "./connectionRegistry.js";
import { workspaceLocationFrame } from "./workspaceLocation.js";
import { JobDeferredError } from "../jobs/handlerRegistry.js";
import type { ExecutionWorkspaceRow } from "../projectFolders/workspaceContract.js";
import { workspaceHostFailureIsTemporary } from "../projectFolders/workspacePolicy.js";
import type { Queryable } from "../routeUtils/common.js";

/** Host git runner for a workspace's Location (no worktree), as the submission freeze uses it. */
export async function hostLocationGit(db:Queryable,w:ExecutionWorkspaceRow,runId:string,hosts:HostConnectionRegistry,workspaceRoot?:string,userId?:string){
 const {execution_workspace:_,...source}=await workspaceLocationFrame(db,w,{id:w.id,generation:w.generation},workspaceRoot,userId);
 return async(argv:string[])=>{
  const result=await hosts.runHostCommand(w.execution_host_id,{run_id:runId,workspace:source,command:['git',...argv],timeout_seconds:30});
  if(!result.ok&&workspaceHostFailureIsTemporary(result.error))throw new JobDeferredError(result.error!,30000);
  return result.ok&&result.exit_code===0&&!result.timed_out?result.stdout:null;
 };
}
