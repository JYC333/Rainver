import type { ExecutionWorkspaceRef } from "@rainver/protocol";

export interface ExecutionWorkspaceRow {
 id:string;space_id:string;project_id:string;workspace_location_id:string;execution_host_id:string;
 baseline_mode?:'committed'|'snapshot'|null;
 retention_json?:Record<string,unknown>;
 owner_kind:'conversation'|'task'|'delegation';session_id:string|null;task_id:string|null;delegation_id:string|null;
 parent_workspace_id:string|null;generation:number;revision:number;state:string;base_commit:string|null;head_commit:string|null;target_ref:string|null;
}
export { isolatedWorkspaceContract } from "../runs/workspaceContract.js";
export function workspaceReference(w:ExecutionWorkspaceRow):ExecutionWorkspaceRef {
 return {id:w.id,generation:w.generation,...(w.head_commit??w.base_commit?{base_commit:(w.head_commit??w.base_commit)!}:{}),...(w.target_ref?{target_ref:w.target_ref}:{})};
}
