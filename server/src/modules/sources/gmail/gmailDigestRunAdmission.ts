import type { DigestRow } from "./gmailDigests.js";
import { gmailDigestRunContext } from "../../runs/gmailDigestContract.js";
import type { GmailDigestKind, GmailDigestRuntimeBinding } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { roomAudience } from "../../access/roomAudience.js";
import { audienceWithinProject, runAudience } from "../../plugins/runAudience.js";
import { PgProjectAgentRepository } from "../../projects/projectAgents.js";
import { GMAIL_PROJECT_CONVERSATION_SQL } from "./gmailAgentReadAvailability.js";
import { liveGmailConsentSql } from "./gmailConsentSql.js";
import { APPLICATION_RUN_CURRENT_SQL, applicationRunUnderCurrentRule } from "./gmailDigestRunContract.js";

import { GMAIL_DIGEST_CONSENT_ID } from '../../plugins/coreDataToolDescriptors.js';
export { GMAIL_DIGEST_CONSENT_ID } from '../../plugins/coreDataToolDescriptors.js';
export const GMAIL_DIGEST_LIVE_CONSENT_SQL = liveGmailConsentSql(GMAIL_DIGEST_CONSENT_ID, `IN ('daily_digest','rule_digest','application_update')`);
export const DIGEST_CONVERSATION_SQL = `s.project_id=d.project_id AND ${GMAIL_PROJECT_CONVERSATION_SQL}`;

/** The consent purpose of digest `d`'s kind, in SQL (the same mapping as `gmailDigestPurpose`). */
export const GMAIL_DIGEST_PURPOSE_SQL = `CASE d.kind WHEN 'daily' THEN 'daily_digest' WHEN 'rule' THEN 'rule_digest' ELSE 'application_update' END`;

/**
 * Whether a digest may deliver into its conversation now — the one effective-audience rule for a digest,
 * used when it is drafted and confirmed, when a delivery starts, when its Run is claimed, before every Gmail
 * send, at read release and at settlement: still an ordinary conversation of the Project, the owner reads
 * it through its own gate (a Room's `roomAudience`, never added by this check), and every reader reads the
 * Project (`audienceWithinProject`).
 *
 * The readers of a private conversation are its owner alone. Those of a Room or the mainline are
 * everyone its Room turn is shown to: the Project readers the Room admits (`roomAudience`), plus
 * every active roster row. That includes a person removed from the Project, because removal keeps their
 * Room row and a Room Run's grantees come from that roster. With `runId` it also includes
 * the delivery Run's own audience (`runAudience`: its visibility, owner and grantees), and the Run must be
 * the owner's turn in this conversation (owner-only in a private one). So the scheduler, the claim, the
 * release gate and settlement see the same readers and cannot disagree about who will read the reply.
 * `lock` takes the Session `FOR UPDATE`.
 */
export async function gmailDigestConversationAdmits(db: Queryable, input: {
  spaceId: string; ownerUserId: string; projectId: string; sessionId: string; runId?: string; lock?: boolean;
  /**
   * Application updates (ADR 0034): only the owner's own private conversation of the Project. A Room or
   * the mainline never qualifies, even while nobody else reads it: its history is shown to whoever joins
   * later, so a reply stored there would not stay the owner's.
   */
  ownerOnly?: boolean;
}): Promise<{ roomId: string | null; isMainline: boolean; readers: string[] } | null> {
  const session = (await db.query<{ room_id: string | null; project_id: string; is_mainline: boolean | null }>(
    `SELECT s.room_id,s.project_id,r.is_mainline FROM sessions s LEFT JOIN rooms r ON r.id=s.room_id AND r.space_id=s.space_id
      WHERE s.id=$3 AND s.space_id=$1 AND s.project_id=$4 AND ${GMAIL_PROJECT_CONVERSATION_SQL}${input.lock ? " FOR UPDATE OF s" : ""}`,
    [input.spaceId, input.ownerUserId, input.sessionId, input.projectId])).rows[0];
  if (!session || (input.ownerOnly && session.room_id)) return null;
  const readers = new Set<string>();
  if (session.room_id) {
    for (const id of await roomAudience(db, input.spaceId, { id: session.room_id, project_id: session.project_id, is_mainline: !!session.is_mainline })) readers.add(id);
    // The owner must read the Room themselves (its own gate: roster and Project readability, or a mainline's
    // Project readers) — never be added to its readers by this check.
    if (!readers.has(input.ownerUserId)) return null;
    // The roster as the Room Run's grantees are taken from it (`listActiveRoomUserIds`), without the Project filter.
    for (const row of (await db.query<{ user_id: string }>(`SELECT user_id FROM room_user_members WHERE space_id=$1 AND room_id=$2 AND status='active'`,
      [input.spaceId, session.room_id])).rows) readers.add(row.user_id);
  } else {
    // A private conversation's one reader is its owner (`GMAIL_PROJECT_CONVERSATION_SQL` matched them).
    readers.add(input.ownerUserId);
  }
  if (input.runId) {
    const run = (await db.query<{ visibility: string; owner_user_id: string | null; instructed_by_user_id: string | null; session_id: string | null; project_id: string | null }>(
      `SELECT visibility,owner_user_id,instructed_by_user_id,session_id,project_id FROM runs WHERE id=$1 AND space_id=$2`, [input.runId, input.spaceId])).rows[0];
    if (!run || run.instructed_by_user_id !== input.ownerUserId || run.session_id !== input.sessionId || run.project_id !== input.projectId) return null;
    if (!session.room_id && (run.visibility !== "private" || run.owner_user_id !== input.ownerUserId)) return null;
    for (const id of await runAudience(db, { spaceId: input.spaceId, visibility: run.visibility, ownerUserId: run.owner_user_id, sessionId: run.session_id, runId: input.runId })) readers.add(id);
  }
  if (input.ownerOnly && (readers.size !== 1 || !readers.has(input.ownerUserId))) return null;
  if (!await audienceWithinProject(db, input.spaceId, input.projectId, [...readers])) return null;
  return { roomId: session.room_id, isMainline: !!session.is_mainline, readers: [...readers].sort() };
}

/** The refusal code of a conversation that no longer admits a digest of this kind. */
export function gmailDigestAudienceCode(kind: GmailDigestKind): "gmail_digest_audience_outside_project" | "gmail_digest_audience_not_owner" {
  return kind === "application" ? "gmail_digest_audience_not_owner" : "gmail_digest_audience_outside_project";
}

/**
 * Whether this Run may read for its digest now: it is the running delivery of an active digest whose consent
 * still admits (`liveGmailDigestConsents`), and its conversation and audience still admit the digest
 * (`gmailDigestConversationAdmits` with the Run). Checked when the Run is claimed and before every Gmail send.
 * The refusal code says which failed so the delivery settles with that code.
 */
export async function gmailDigestRunAdmits(db: Queryable, input: { spaceId: string; ownerUserId: string; runId: string }): Promise<
  { ok: true; grantId: string } | { ok: false; code: "gmail_digest_unavailable" | "gmail_digest_rule_changed" | "gmail_digest_audience_outside_project" | "gmail_digest_audience_not_owner" | typeof GMAIL_DIGEST_AGENT_REMOVED_CODE }> {
  // An automation Run of another card, of none recorded before an upgrade, without the chosen model in its contract,
  // or started for an isolated launch (ADR 0036 §11) is refused as a rule change — at its claim too — so its settlement
  // counts no attempt on its mail (ADR 0034 §1, §7; ADR 0037).
  const automation = (await db.query<{ proposal_id: string; runtime_binding: GmailDigestRuntimeBinding | null; contract_snapshot_json: unknown }>(
    `SELECT d.proposal_id,d.runtime_binding,r.contract_snapshot_json FROM gmail_digest_deliveries dl JOIN gmail_digests d ON d.id=dl.digest_id
       JOIN runs r ON r.id=dl.run_id AND r.space_id=d.space_id
      WHERE dl.run_id=$1 AND dl.status='running' AND d.space_id=$2 AND d.kind='application'`, [input.runId, input.spaceId])).rows[0];
  if (automation) {
    const context = gmailDigestRunContext(automation);
    if (!context || !applicationRunUnderCurrentRule(context, automation)) return { ok: false, code: "gmail_digest_rule_changed" };
  }
  const grant = (await liveGmailDigestConsents(db, input))[0];
  if (!grant) return { ok: false, code: "gmail_digest_unavailable" };
  const digest = (await db.query<{ project_id: string; session_id: string; kind: GmailDigestKind; agent_id: string | null }>(
    `SELECT d.project_id,d.session_id,d.kind,r.agent_id FROM gmail_digest_deliveries dl JOIN gmail_digests d ON d.id=dl.digest_id
       JOIN runs r ON r.id=dl.run_id AND r.space_id=d.space_id WHERE dl.run_id=$1 AND dl.status='running' AND d.space_id=$2`,
    [input.runId, input.spaceId])).rows[0];
  if (!digest) return { ok: false, code: "gmail_digest_audience_outside_project" };
  const conversation = await gmailDigestConversationAdmits(db, { ...input, projectId: digest.project_id, sessionId: digest.session_id, ownerOnly: digest.kind === "application" });
  if (!conversation) return { ok: false, code: gmailDigestAudienceCode(digest.kind) };
  if (digest.kind === "application" && !await gmailDigestAgentAdmitted(db, { spaceId: input.spaceId, projectId: digest.project_id, agentId: digest.agent_id }))
    return { ok: false, code: GMAIL_DIGEST_AGENT_REMOVED_CODE };
  return { ok: true, grantId: grant.id };
}

/** An application automation whose Agent the Project no longer admits: it starts nothing and releases no mail. */
export const GMAIL_DIGEST_AGENT_REMOVED_CODE = "gmail_digest_agent_not_in_project" as const;

/**
 * Whether the Project admits an application automation's Agent now — on its Agent list, or its own Assistant — as the
 * start, the claim, every Gmail send and the release of an application automation require (ADR 0036 §6). Its Agent is
 * chosen on the card among the Project's, never the conversation's own, so a private chat's keep-going rule (an Agent
 * removed from the list keeps an admitted conversation) does not keep it running. A summary (daily or rule digest)
 * runs on its conversation's own Agent and keeps that conversation's admission, as it is drafted and accepted
 * (`queueUnattendedPrivateTurn` `projectAdmission`). `lock` holds the link `FOR SHARE`, so a removal waits for the caller.
 */
export async function gmailDigestAgentAdmitted(db: Queryable, input: { spaceId: string; projectId: string; agentId: string | null; lock?: boolean }): Promise<boolean> {
  if (!input.agentId) return false;
  return new PgProjectAgentRepository(db).projectUsesAgent({ spaceId: input.spaceId, projectId: input.projectId, agentId: input.agentId, lock: input.lock });
}

/**
 * The consent admitting this Run's read: the Run is the running delivery of an
 * active digest of the owner, in that digest's conversation, and the digest's
 * consent still admits (`LIVE_SQL`). `lock` takes the consent `FOR SHARE`.
 */
export async function liveGmailDigestConsents(db: Queryable, input: { spaceId: string; ownerUserId: string; runId: string; lock?: boolean }): Promise<{ id: string; expanded_json: unknown }[]> {
  return (await db.query<{ id: string; expanded_json: unknown }>(
    `SELECT g.id,g.expanded_json FROM gmail_digest_deliveries dl
       JOIN gmail_digests d ON d.id=dl.digest_id AND d.space_id=$1 AND d.owner_user_id=$2 AND d.status='active'
       JOIN runs r ON r.id=dl.run_id AND r.space_id=d.space_id AND r.session_id=d.session_id
         AND r.project_id=d.project_id AND r.instructed_by_user_id=$2
         -- An application automation's Run carries the rule version (the accepted card) it was started for;
         -- a later card changes the rule and every Run of the earlier version stops reading (ADR 0034).
         AND (d.kind<>'application' OR ${APPLICATION_RUN_CURRENT_SQL})
       -- A private conversation's delivery is owner-only; a Room's has the Room's audience, which the
       -- caller checks is inside the Project (pluginDataFacts, audienceWithinProject).
       JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id AND ${DIGEST_CONVERSATION_SQL}
         AND (s.room_id IS NOT NULL OR (r.visibility='private' AND r.owner_user_id=$2))
       JOIN plugin_data_grants g ON g.id=d.grant_id AND g.project_id=d.project_id AND g.connection_id=d.gmail_connection_id
         AND g.purpose=${GMAIL_DIGEST_PURPOSE_SQL}
       JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id AND c.owner_user_id=g.data_owner_user_id
      WHERE dl.run_id=$3 AND dl.status='running' AND ${GMAIL_DIGEST_LIVE_CONSENT_SQL}${input.lock ? " FOR SHARE OF g" : ""}`,
    [input.spaceId, input.ownerUserId, input.runId])).rows;
}

/**
 * Whether an application automation's own consent still admits it now: live (`LIVE_SQL`: active, the owner's, the
 * connection active, opted in and at its generation, the owner an active member who reads the Project) and for exactly
 * this automation's Project, mailbox and purpose — never another Project's consent. `lock` takes it `FOR SHARE`.
 */
export async function applicationDigestConsentLive(db: Queryable, digest: Pick<DigestRow, "space_id" | "owner_user_id" | "grant_id" | "project_id" | "gmail_connection_id">, lock = false): Promise<boolean> {
  if (!digest.grant_id) return false;
  return (await db.query(
    `SELECT 1 FROM plugin_data_grants g JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id AND c.owner_user_id=g.data_owner_user_id
      WHERE ${GMAIL_DIGEST_LIVE_CONSENT_SQL} AND g.id=$3 AND g.project_id=$4 AND g.connection_id=$5 AND g.purpose='application_update'${lock ? " FOR SHARE OF g" : ""}`,
    [digest.space_id, digest.owner_user_id, digest.grant_id, digest.project_id, digest.gmail_connection_id])).rows.length > 0;
}
