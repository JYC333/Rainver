import type {Queryable} from '../routeUtils/common.js';
import type {ExecutionWorkspaceRow} from '../projectFolders/executionWorkspaces.js';

// Only threads that the Host archive recovery path can actually address.
// A conversation can already have a new generation on the same Location.
export const retiredProfileThreadSql = `t.execution_workspace_json->>'id'=w.id
 AND t.execution_workspace_json->>'generation'=w.generation::text
 AND t.space_id=w.space_id AND t.execution_host_id=w.execution_host_id AND t.workspace_location_id=w.workspace_location_id
 AND t.agent_id IS NOT NULL AND t.status IN ('active','session_reset')
 AND ((t.container_kind='conversation' AND t.session_id IS NOT NULL)
   OR (t.container_kind='direct' AND t.container_user_id IS NOT NULL))`;

/** Under the workspace admission lock, persist the normal fenced archive
 * intent. A shared profile must wait for ALL its users to settle. Only the
 * Host can acknowledge the move and start the recovery clock. */
export async function archiveRetiredWorkspaceThreads(tx:Queryable,w:ExecutionWorkspaceRow){
 const result=await tx.query(`WITH candidates AS MATERIALIZED (
  SELECT t.id,t.dispatch_lock_id FROM host_threads t JOIN execution_workspaces w ON ${retiredProfileThreadSql}
  WHERE w.id=$1 AND w.generation=$2 AND w.space_id=$3 AND w.execution_host_id=$4 AND w.state='retired'
  ORDER BY t.id FOR UPDATE OF t
 )
 UPDATE host_threads t SET status='closed',
  retired_vendor_session_ids=CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids||to_jsonb(vendor_session_id) END,
  vendor_session_id=NULL,vendor_session_launch_id=NULL,
  pending_archive_at=now(),archive_generation=nextval('managed_workspace_generation_seq'),
  archive_include_workspace=false,archive_scope_confirmed=true,updated_at=now()
 FROM candidates c WHERE t.id=c.id
  AND NOT EXISTS(SELECT 1 FROM candidates WHERE dispatch_lock_id IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM candidates u JOIN runs r ON r.host_task_thread_id=u.id
    WHERE r.status NOT IN ('succeeded','failed','degraded','cancelled','orphaned'))
  AND NOT EXISTS(SELECT 1 FROM execution_workspace_runs b JOIN runs r ON r.id=b.run_id
    WHERE b.workspace_id=$1 AND r.status NOT IN ('succeeded','failed','degraded','cancelled','orphaned'))
  AND NOT EXISTS(SELECT 1 FROM execution_workspace_reviews v JOIN runs r ON r.id=v.run_id
    WHERE v.workspace_id=$1 AND r.status NOT IN ('succeeded','failed','degraded','cancelled','orphaned'))`,
 [w.id,w.generation,w.space_id,w.execution_host_id]);
 return result.rowCount??0;
}
