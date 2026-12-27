import type { Queryable } from "../../routeUtils/common.js";
import { DIGEST_CONVERSATION_SQL, GMAIL_DIGEST_LIVE_CONSENT_SQL, GMAIL_DIGEST_PURPOSE_SQL } from "./gmailDigestRunAdmission.js";

/**
 * Where the digest read exists: the conversation of a Project — the owner's
 * private one, a Room or the mainline — that an active digest of theirs
 * delivers into. Its Runs are admitted only in the scheduled scenario
 * (ADR 0030) with the digest's live consent and an audience inside the
 * Project, on the conversation's own runtime.
 */
export async function gmailDigestReadAvailable(db: Queryable, input: { spaceId: string; userId: string; sessionId: string | null }): Promise<boolean> {
  if (!input.sessionId) return false;
  return (await db.query(
    `SELECT 1 FROM gmail_digests d JOIN sessions s ON s.id=d.session_id AND s.space_id=d.space_id
       JOIN plugin_data_grants g ON g.id=d.grant_id AND g.project_id=d.project_id AND g.connection_id=d.gmail_connection_id
         AND g.purpose=${GMAIL_DIGEST_PURPOSE_SQL}
       JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id AND c.owner_user_id=g.data_owner_user_id
      WHERE d.space_id=$1 AND d.owner_user_id=$2 AND d.session_id=$3 AND d.status='active'
        AND ${DIGEST_CONVERSATION_SQL} AND ${GMAIL_DIGEST_LIVE_CONSENT_SQL} LIMIT 1`,
    [input.spaceId, input.userId, input.sessionId])).rows.length > 0;
}

/** Whether a digest's consent still admits a physical Gmail send now (checked before every send). */
export async function gmailDigestConsentLive(db: Queryable, input: { spaceId: string; ownerUserId: string; grantId: string; lock?: boolean }): Promise<boolean> {
  return (await db.query(
    `SELECT 1 FROM plugin_data_grants g JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id AND c.owner_user_id=g.data_owner_user_id
      WHERE ${GMAIL_DIGEST_LIVE_CONSENT_SQL} AND g.id=$3${input.lock ? " FOR SHARE OF g" : ""}`, [input.spaceId, input.ownerUserId, input.grantId])).rows.length > 0;
}
