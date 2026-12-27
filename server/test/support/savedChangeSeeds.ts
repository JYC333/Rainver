import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { seedServerHost } from "./domainSeeds.js";

/** A repository of the Project on a server Host, for Agent work saved on a branch. */
export async function seedProjectRepository(pool: Pool, input: { space: string; project: string }): Promise<{ host: string; location: string }> {
  const host = randomUUID(), folder = randomUUID(), location = randomUUID();
  await seedServerHost(pool, { id: host });
  await pool.query(`INSERT INTO project_folders (id, space_id, project_id, name, kind, status, protected, system_managed, created_at, updated_at) VALUES ($1,$2,$3,'repo','code','active',false,false,now(),now())`, [folder, input.space, input.project]);
  await pool.query(`INSERT INTO workspace_locations (id, space_id, project_folder_id, execution_host_id, execution_host_kind, display_path, execution_ready, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'server','/workspace/repo',true,'active',now(),now())`, [location, input.space, folder, host]);
  return { host, location };
}

/** A conversation turn's change, saved on its branch and not merged. */
export async function seedSavedChange(pool: Pool, input: { space: string; project: string; host: string; location: string; run: string; session: string; generation?: number }): Promise<string> {
  const workspace = randomUUID(), change = randomUUID(), base = "a".repeat(40), source = "b".repeat(40);
  await pool.query(`INSERT INTO execution_workspaces (id, space_id, project_id, workspace_location_id, execution_host_id, owner_kind, session_id, state, base_commit, head_commit, target_ref, generation) VALUES ($1,$2,$3,$4,$5,'conversation',$6,'ready',$7,$8,'refs/heads/dev',$9)`,
    [workspace, input.space, input.project, input.location, input.host, input.session, base, source, input.generation ?? 1]);
  await pool.query(`INSERT INTO workspace_change_sets (id, workspace_id, space_id, generation, sequence, originating_run_id, root_run_id, base_commit, source_commit, state) VALUES ($1,$2,$3,1,1,$4,$4,$5,$6,'open')`, [change, workspace, input.space, input.run, base, source]);
  await pool.query(`INSERT INTO execution_workspace_runs (run_id, workspace_id, space_id, change_set_id, checkpoint_state) VALUES ($1,$2,$3,$4,'saved')`, [input.run, workspace, input.space, change]);
  return change;
}

/** It reached `dev`, with the merge receipt, this long ago. */
export async function landSavedChange(pool: Pool, input: { change: string; user: string; ago?: string }): Promise<void> {
  await pool.query(`UPDATE workspace_change_sets SET state='integrated' WHERE id=$1`, [input.change]);
  await pool.query(`INSERT INTO task_merges (id, space_id, workspace_id, change_set_id, workspace_location_id, basis, generation, source_commit, base_commit, target_ref, status, requested_by_user_id, merged_commit, created_at, updated_at, completed_at)
    SELECT $1, c.space_id, c.workspace_id, c.id, w.workspace_location_id, 'fixture', 1, c.source_commit, c.base_commit, w.target_ref, 'merged', $2, $3, now(), now(), now() - $4::interval
      FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id WHERE c.id=$5`, [randomUUID(), input.user, "c".repeat(40), input.ago ?? "0", input.change]);
}
