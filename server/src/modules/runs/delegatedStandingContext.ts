import type { Queryable } from "../routeUtils/common.js";
import type { AgentRunRecord } from "./runRepositoryTypes.js";
import { recordValue } from "./runRepositoryHelpers.js";

/** The first placement may fork after a continuation was requested. Omit
 * the prefix only on the exact claimed session in the same reserved tree.
 * Keep the canonical prompt intact for any later fresh attempt. */
export async function checkDelegatedStandingContext(db: Queryable, run: AgentRunRecord): Promise<void> {
  const override = recordValue(run.model_override_json);
  const host = recordValue(override.host_thread);
  if (!host.identity_prefix_chars) return;
  const write = recordValue(override.delegated_write);
  const review = recordValue(override.delegated_review);
  const inherited = recordValue(write.resume_workspace);
  const held = host.runtime_session_id && !host.runtime_session_launch && (await db.query(
    `SELECT 1 FROM host_threads t
       JOIN execution_workspaces w ON w.space_id=t.space_id AND w.id=t.execution_workspace_json->>'id'
         AND w.generation::text=t.execution_workspace_json->>'generation' AND w.state='ready'
      WHERE t.space_id=$1 AND t.id=$2 AND t.dispatch_lock_id=$3 AND t.vendor_session_id=$4
        AND t.identity_digest=$5 AND t.status='active' AND t.last_run_id=$3
        AND NOT (t.retired_vendor_session_ids ? t.vendor_session_id)
        AND ((w.id=$6 AND w.generation=$7 AND EXISTS (
          SELECT 1 FROM execution_workspace_runs b WHERE b.space_id=$1 AND b.run_id=$3
            AND b.workspace_id=w.id AND b.access_mode='write'))
          OR ($8 AND EXISTS (SELECT 1 FROM execution_workspace_reviews b
            WHERE b.space_id=$1 AND b.run_id=$3 AND b.workspace_id=w.id AND b.generation=w.generation)))
      FOR NO KEY UPDATE OF t`,
    [run.space_id, run.host_task_thread_id, run.id, host.runtime_session_id, host.identity_digest,
      inherited.id ?? null, inherited.generation ?? null,
      review.session === "resume_requested"],
  )).rows.length > 0;
  if (host.identity_sent !== !held) {
    await db.query(`UPDATE runs SET model_override_json=jsonb_set(model_override_json,
      '{host_thread,identity_sent}',to_jsonb($3::boolean)) WHERE space_id=$1 AND id=$2 AND status='queued'`,
    [run.space_id, run.id, !held]);
  }
}
