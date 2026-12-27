import { type Queryable } from "../../routeUtils/common.js";
import { GMAIL_CATCH_UP_END_SET } from "./gmailApplicationCatchUp.js";

export async function endDigest(db: Queryable, digestId: string, code: string): Promise<void> {
  // A Project rule outlives what it depends on (ADR 0040 §4): losing it suspends the rule and keeps it and its results.
  const { isProjectRule, suspendProjectRule, PROJECT_RULE_STOPPED } = await import("./gmailProjectRules.js");
  if (code !== PROJECT_RULE_STOPPED && await isProjectRule(db, digestId)) {
    await suspendProjectRule(db, digestId, code === "gmail_digest_consent_ended" ? "gmail_resource_authorization_ended" : code);
    return;
  }
  const ended = (await db.query<{ space_id: string }>(
    `UPDATE gmail_digests SET status='ended',ended_at=now(),next_run_at=NULL,mail_recovery_after=NULL,mail_recovery_message_ids=NULL,${GMAIL_CATCH_UP_END_SET},last_error_code=$2,updated_at=now()
      WHERE id=$1 AND status<>'ended' RETURNING space_id`, [digestId, code])).rows[0];
  await (await import("./gmailApplicationCatchUp.js")).closeStoppedCatchUpRuns(db, [digestId]);
  if (ended) {
    const { endActiveUsesForSubjects } = await import("../../projectResources/grantAuthority.js");
    await endActiveUsesForSubjects(db, { spaceId: ended.space_id, subjectKind: "gmail_digest", subjectIds: [digestId], reason: code, actorUserId: null });
  }
}
