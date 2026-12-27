import { endPendingCoreConsentRequests } from "../../policy/consentRequestLifecycle.js";
import type { Queryable } from "../../routeUtils/common.js";
import { GMAIL_CONSENT_IDS } from "./gmailAgentReadGrants.js";

/**
 * Ends every active consent on a connection (opt-out, disconnect, reconnect, re-authorization, forget) — on-demand
 * reads and digests alike, and with them the digests — and every pending request that would have written one, inside the caller's connection writer transaction.
 * History rows stay; an ended request is never approved later (`endPendingCoreConsentRequests`).
 *
 * `ownerStopped` is for the owner's own explicit stop only — disconnecting, turning Agent reads off, turning the
 * Project's Gmail off: rules a Google refusal ended earlier (`gmail_reauth_required`, owed a new card) are then given up
 * too, durably (their code becomes `gmail_digest_consent_ended`), so reconnecting and turning reads on later does not make
 * them owed again. A reconnect or re-authorization also ends consents here but never passes it: what a refusal ended
 * stays owed after a plain reconnect. Nothing is revived either way.
 */
export async function endGmailAgentReadGrants(db: Queryable, input: {
  spaceId: string; ownerUserId: string; connectionId: string; projectId?: string; reason?: "gmail_reauth_required"; ownerStopped?: boolean;
  /** The mailbox itself went away (disconnected): its standing Project offers stay, and the Project rules on them wait (ADR 0040 §4). */
  connectionLost?: boolean;
}): Promise<void> {
  if (input.ownerStopped && !input.connectionLost) {
    // An explicit Project/mailbox stop also ends its standing offers. Toggling reads
    // back on keeps the same generation, so checking generation alone cannot do this.
    const { endGrant } = await import("../../projectResources/grants.js");
    const offers = (await db.query<import("../../projectResources/grants.js").GrantRow>(
      `SELECT * FROM project_resource_grants
        WHERE space_id=$1 AND owner_user_id=$2 AND resource_kind='gmail_mailbox' AND resource_id=$3 AND status='active'
          AND ($4::varchar IS NULL OR project_id=$4) ORDER BY id FOR UPDATE`,
      [input.spaceId, input.ownerUserId, input.connectionId, input.projectId ?? null])).rows;
    for (const grant of offers) await endGrant(db, grant, "revoked", "owner_revoked", input.ownerUserId);
  }
  if (input.ownerStopped) {
    // A deliberate stop (reads off, a Project stop or a disconnect) gives up what an earlier Google refusal ended: nothing is owed.
    await db.query(`UPDATE gmail_digests SET last_error_code='gmail_digest_consent_ended',updated_at=now()
        WHERE space_id=$1 AND owner_user_id=$2 AND gmail_connection_id=$3 AND status='ended' AND last_error_code='gmail_reauth_required'
          AND ($4::varchar IS NULL OR project_id=$4)`,
      [input.spaceId, input.ownerUserId, input.connectionId, input.projectId ?? null]);
  }
  await db.query(
    `UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),revoked_by_user_id=$2,updated_at=now()
      WHERE space_id=$1 AND data_owner_user_id=$2 AND connection_id=$3 AND plugin_id=ANY($4::varchar[]) AND status='active'
        AND ($5::varchar IS NULL OR project_id=$5)`,
    [input.spaceId, input.ownerUserId, input.connectionId, [...GMAIL_CONSENT_IDS], input.projectId ?? null],
  );
  // Their digests stop with them (a digest's authority is its consent); history stays. A daily check in progress and the
  // next one end too (`GMAIL_CATCH_UP_END_SET`, inlined: that module reaches this one through the connection writers).
  const digestEndReason = input.reason ?? "gmail_digest_consent_ended";
  // A Project's own rules outlive the mailbox's consents (ADR 0040 §4): a lost connection (a disconnect, Google's refusal,
  // a reconnect re-issuing consents) makes them wait for the same account to come back; the owner withdrawing reads or the
  // Project's Gmail pauses them until an editor resumes them under a live offer. Their results stay.
  const { suspendProjectRule } = await import("./gmailProjectRules.js");
  const { WAIT_AUTHORIZATION, WAIT_CONNECTION } = await import("./gmailProjectRuleAuthority.js");
  const projectRules = (await db.query<{ id: string }>(
    `SELECT id FROM gmail_digests WHERE space_id=$1 AND owner_user_id=$2 AND gmail_connection_id=$3 AND status<>'ended' AND ownership='project'
        AND ($4::varchar IS NULL OR project_id=$4) ORDER BY id`,
    [input.spaceId, input.ownerUserId, input.connectionId, input.projectId ?? null])).rows;
  for (const rule of projectRules) {
    await suspendProjectRule(db, rule.id, input.ownerStopped && !input.connectionLost ? WAIT_AUTHORIZATION : WAIT_CONNECTION);
  }
  const endedDigests = (await db.query<{ id: string }>(
    `UPDATE gmail_digests SET status='ended',ended_at=now(),next_run_at=NULL,retry_not_before=NULL,mail_recovery_after=NULL,mail_recovery_message_ids=NULL,catch_up_next_at=NULL,catch_up_started_at=NULL,last_error_code=$4,updated_at=now()
      WHERE space_id=$1 AND owner_user_id=$2 AND gmail_connection_id=$3 AND status<>'ended' AND ownership<>'project' AND ($5::varchar IS NULL OR project_id=$5)
      RETURNING id`,
    [input.spaceId, input.ownerUserId, input.connectionId, digestEndReason, input.projectId ?? null])).rows.map((row) => row.id);
  await (await import("./gmailApplicationCatchUp.js")).closeStoppedCatchUpRuns(db, endedDigests);
  const { endActiveUsesForSubjects } = await import("../../projectResources/grantAuthority.js");
  await endActiveUsesForSubjects(db, {
    spaceId: input.spaceId, subjectKind: "gmail_digest", subjectIds: endedDigests, reason: digestEndReason,
    actorUserId: input.reason === "gmail_reauth_required" ? null : input.ownerUserId,
  });
  await endPendingCoreConsentRequests(db, input);
  // Read delegations of this mailbox end with them (ADR 0035 §4); nothing revives them.
  const { endGmailConnectionDelegations } = await import("./gmailDelegations.js");
  await endGmailConnectionDelegations(db, input);
}
