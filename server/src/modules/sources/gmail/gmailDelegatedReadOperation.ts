import { projectReadAccessSql } from "../../access/contentAccessSql.js";
import { canReadProject } from "../../projects/access.js";
import type { Queryable } from "../../routeUtils/common.js";

export interface Delegation { id: string; owner_user_id: string; gmail_connection_id: string; connection_generation: number; project_id: string; query_scope: string | null; mailbox_email: string }

/**
 * The live shares of other people's mailboxes that reach the member in this Project, Project-wide first, then
 * newest; no lock unless asked. A share of the member's own mailbox never counts: their own mail is read under
 * their own authorization (`source.gmail.mail.read`). The owner must still read the Project. With `mailbox`, only
 * that mailbox's shares are returned and locked (the release holds only its owner's mutex).
 */
export async function liveDelegations(db: Queryable, input: { spaceId: string; granteeUserId: string; projectId: string; mailbox?: string; lock?: boolean }): Promise<Delegation[]> {
  return (await db.query<Delegation>(
    `SELECT d.id,d.owner_user_id,d.gmail_connection_id,d.connection_generation,d.project_id,d.query_scope,c.mailbox_email
       FROM gmail_read_delegations d JOIN gmail_connections c ON c.id=d.gmail_connection_id AND c.space_id=d.space_id AND c.owner_user_id=d.owner_user_id
       JOIN users o ON o.id=d.owner_user_id AND o.status='active'
       JOIN space_memberships om ON om.space_id=d.space_id AND om.user_id=d.owner_user_id AND om.status='active'
      WHERE d.space_id=$1 AND (d.grantee_user_id=$2 OR (d.grantee_user_id IS NULL AND (d.member_user_ids IS NULL OR $2=ANY(d.member_user_ids)))) AND d.owner_user_id<>$2 AND d.project_id=$3 AND d.status='active'
        AND c.status='active' AND c.agent_read_enabled AND c.generation=d.connection_generation
        AND ($4::text IS NULL OR lower(c.mailbox_email)=$4)
        AND ${projectReadAccessSql("d.space_id", "d.project_id", "d.owner_user_id")}
      ORDER BY (d.grantee_user_id IS NULL) DESC,d.created_at DESC,d.id${input.lock ? " FOR UPDATE OF d" : ""}`,
    [input.spaceId, input.granteeUserId, input.projectId, input.mailbox ?? null])).rows;
}

/** The Project of the member's active conversation (private to them, a Room or the mainline) they still read. */
export async function memberProjectConversation(db: Queryable, input: { spaceId: string; sessionId: string; member: string }): Promise<string | null> {
  const session = (await db.query<{ project_id: string }>(
    `SELECT s.project_id FROM sessions s WHERE s.id=$1 AND s.space_id=$2 AND s.status='active' AND s.project_id IS NOT NULL AND (s.room_id IS NOT NULL OR s.user_id=$3)`,
    [input.sessionId, input.spaceId, input.member])).rows[0];
  return session && await canReadProject(db, input.spaceId, session.project_id, input.member) ? session.project_id : null;
}

/**
 * Whether a member may be offered the tool in this conversation now (snapshot): some live share of someone else's
 * mailbox reaches them in its Project. Mailbox choice (ambiguity) and the audience are decided at the call.
 */
export async function gmailDelegatedReadAvailable(db: Queryable, input: { spaceId: string; userId: string; sessionId: string | null }): Promise<boolean> {
  if (!input.sessionId) return false;
  const projectId = await memberProjectConversation(db, { spaceId: input.spaceId, sessionId: input.sessionId, member: input.userId });
  return !!projectId && hasDelegatedProjectMail(db, input.spaceId, projectId, input.userId);
}

/** Only for an already authorized Project reader. Never return a mailbox, owner or query scope. */
export async function hasDelegatedProjectMail(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<boolean> {
  return (await liveDelegations(db, { spaceId, granteeUserId: userId, projectId })).length > 0;
}
