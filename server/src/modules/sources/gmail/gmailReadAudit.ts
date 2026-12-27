/**
 * The owner-read audit of released Gmail content (`gmail_read_audit_events`):
 * the owner's own list (`GET /api/v1/sources/gmail/read-audit`) and its
 * retention. Rows are written by the readers themselves (Agent, digest and
 * delegated reads) in their release transaction; this module only reads and
 * prunes them. Ids, counts and flags only, never mail content.
 */
import type { GmailReadAuditList } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { withGmailReadTransaction, type GmailPageScope } from "./gmailReadDeadline.js";

type Identity = { spaceId: string; userId: string };

/** The caller's own owner-read audit in the active Space, newest first. */
export async function listGmailReadAudit(db: Queryable, identity: Identity): Promise<GmailReadAuditList["events"]> {
  const rows = (await db.query<{
    id: string; gmail_connection_id: string | null; project_id: string | null; operation: GmailReadAuditList["events"][number]["operation"];
    item_count: number; truncated: boolean; accessed_at: string | Date;
  }>(
    `SELECT id,gmail_connection_id,project_id,operation,item_count,truncated,accessed_at
       FROM gmail_read_audit_events WHERE owner_user_id=$1 AND space_id=$2 ORDER BY accessed_at DESC, id LIMIT 100`,
    [identity.userId, identity.spaceId],
  )).rows;
  return rows.map((r) => ({
    id: r.id, connection_id: r.gmail_connection_id, project_id: r.project_id, operation: r.operation,
    item_count: r.item_count, truncated: r.truncated, accessed_at: new Date(r.accessed_at).toISOString(),
  }));
}

/**
 * The list endpoint's entry point. Plain SELECTs still wait behind table locks
 * (an `ACCESS EXCLUSIVE` lock blocks them), so the list runs in one bounded page
 * transaction: lock/statement timeouts, the page deadline and cancel on abort.
 */
export function listGmailReadAuditBounded(scope: GmailPageScope, identity: Identity) {
  return withGmailReadTransaction(scope, (tx) => listGmailReadAudit(tx, identity));
}

/** Retention for the owner-read audit, on the content-access-log retention setting. */
export async function pruneGmailReadAudit(db: Queryable, cutoffIso: string): Promise<number> {
  return (await db.query(`DELETE FROM gmail_read_audit_events WHERE accessed_at < $1`, [cutoffIso])).rowCount ?? 0;
}
