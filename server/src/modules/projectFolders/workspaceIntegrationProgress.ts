import {HARD_TERMINAL_RUN_STATUSES} from '../runs/orchestrationResults.js';

/** Once the Host has prepared a candidate, the owning Run must verify it before
 * asking the Host to publish. Pending Host requests have their own lifecycle. */
export const workspaceVerificationPauseSql=`(
 SELECT CASE WHEN verifier.status='waiting_for_review' THEN 'review_required' ELSE 'needs_attention' END
 FROM runs verifier WHERE verifier.id=c.completion_basis AND verifier.space_id=c.space_id
  AND verifier.status IN ('waiting_for_review',${HARD_TERMINAL_RUN_STATUSES.map(status=>`'${status}'`).join(',')})
  AND c.state='integrating' AND c.verification_json->'native_progress'->>'status'='prepared'
)`;

/** The failed attempt still owns an automatic continuation. Project this
 * as ongoing work until that Run finishes or takes over the attempt. */
export const workspaceContinuationActiveSql=`m.status IN ('failed','conflict') AND EXISTS (
 SELECT 1 FROM runs continuation
 WHERE continuation.id=m.detail_json->>'native_target_retry_run_id' AND continuation.space_id=m.space_id
   AND continuation.status NOT IN (${HARD_TERMINAL_RUN_STATUSES.map(status=>`'${status}'`).join(',')})
)`;

/** Why every Run bound to batch `c` (not only the one a surface reads it
 * through) refuses a person's background merge: the background-merge
 * admission and the batch read model share this rule. NULL when none does. */
export const workspaceMergeBlockerSql=`(
 SELECT CASE WHEN bool_or(bound_run.status='waiting_for_review') THEN 'run_waiting_for_review'
  WHEN bool_or(bound_run.status IN ('queued','running','cancelling','waiting_for_dependency')) THEN 'run_active'
  WHEN bool_or(bound.checkpoint_state<>'saved') THEN 'checkpoint_pending' END
 FROM execution_workspace_runs bound JOIN runs bound_run ON bound_run.id=bound.run_id AND bound_run.space_id=bound.space_id
 WHERE bound.change_set_id=c.id AND bound.space_id=c.space_id
)`;

/** The background Run can save into the next turn. A check-only attempt
 * keeps its native request on the batch but no longer owns that Run. */
export const preparedResolutionSql=`(
 m.detail_json->'publication'->>'strategy'='rebase'
 AND m.detail_json->'publication'->>'chain_tip'=m.source_commit
 AND c.base_commit=m.base_commit AND c.source_commit=m.source_commit
 AND EXISTS (SELECT 1 FROM execution_workspace_runs saved JOIN runs preparer ON preparer.id=saved.run_id AND preparer.space_id=saved.space_id
  WHERE saved.workspace_id=c.workspace_id AND saved.space_id=c.space_id
    AND saved.run_id=COALESCE(m.detail_json->>'background_merge_run_id',
     CASE WHEN m.detail_json->>'reconcile_only'='true' AND preparer.contract_snapshot_json->>'workspace_merge_change_set_id'=c.id
       THEN c.verification_json->'native_request'->>'run_id' END)
    AND saved.checkpoint_state='saved' AND saved.checkpoint_commit=c.source_commit
    AND preparer.status IN (${HARD_TERMINAL_RUN_STATUSES.map(status=>`'${status}'`).join(',')}))
)`;
