import type { GmailDigestRuntimeBinding } from "@rainver/protocol";
import { type Queryable } from "../../routeUtils/common.js";

/** The rule version an automation Run `r` was started for, in SQL (as `gmailDigestRunContext`). */
export const APPLICATION_RULE_VERSION_SQL = `(r.contract_snapshot_json #>> '{workflow_input_json,gmail_digest,rule_version}')`;
/**
 * An automation Run `r` of digest `d` started under the card and model choice now in force, in SQL: its rule version
 * is the accepted card's, its contract names the binding's chosen model, and both the contract and binding prove
 * the conversation launch mode (`applicationRunUnderCurrentRule`).
 */
export const APPLICATION_RUN_CURRENT_SQL = `(${APPLICATION_RULE_VERSION_SQL}=d.proposal_id
  AND (r.contract_snapshot_json #>> '{workflow_input_json,gmail_digest,pinned_model}')=(d.runtime_binding->>'pinned_model')
  AND (r.contract_snapshot_json #> '{workflow_input_json,gmail_digest,conversation_launch}')='true'::jsonb
  AND (r.contract_snapshot_json #> '{workflow_input_json,gmail_digest,model_channel}') IS NULL
  AND (d.runtime_binding->'conversation_launch')='true'::jsonb)`;

export function applicationRunUnderCurrentRule(
  context: { rule_version: string | null; pinned_model: string | null; conversation_launch: boolean },
  digest: { proposal_id: string; runtime_binding: GmailDigestRuntimeBinding | null },
): boolean {
  return context.rule_version !== null && context.rule_version === digest.proposal_id && context.conversation_launch
    && digest.runtime_binding?.conversation_launch === true
    && context.pinned_model !== null && context.pinned_model === (digest.runtime_binding?.pinned_model ?? null);
}

/**
 * Ends a digest's running delivery without changing its messages or counting a mail attempt.
 * With `keepCurrentRule`, only ends a Run whose contract does not match the current card and launch choice.
 */
export async function stopDigestDelivery(db: Queryable, digestId: string, code = "gmail_digest_unavailable", keepCurrentRule = false): Promise<void> {
  await db.query(
    `UPDATE gmail_digest_deliveries dl SET status='failed',error_code=$2,finished_at=clock_timestamp()
     FROM gmail_digests d
     WHERE d.id=dl.digest_id AND dl.digest_id=$1 AND dl.status='running'
       AND (NOT $3::boolean OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=dl.run_id AND ${APPLICATION_RUN_CURRENT_SQL}))`,
    [digestId, code, keepCurrentRule]);
}
