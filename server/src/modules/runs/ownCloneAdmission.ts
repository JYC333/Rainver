import { isolatedWorkspaceContract } from "./workspaceContract.js";

/**
 * Whether this Run may start clones of its own Agent. A clone needs a session
 * and a workspace of its own, which only a delegation in a project folder gets;
 * a managed workspace holds one session per Agent, the one its Agent is using.
 * A clone starts no clones.
 */
export function mayStartOwnClone(run: {
  contract_snapshot_json?: unknown; workspace_location_id?: string | null; delegation_id?: string | null;
}): boolean {
  return !run.delegation_id && Boolean(run.workspace_location_id) && isolatedWorkspaceContract(run.contract_snapshot_json);
}
