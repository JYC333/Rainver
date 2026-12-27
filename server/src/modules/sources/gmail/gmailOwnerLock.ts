import type { Queryable } from "../../routeUtils/common.js";

/**
 * The Gmail owner's transaction-scoped mutex, taken after the person pin and
 * before any attempt, connection or
 * credential row. Re-entrant in one transaction; a hash collision only adds
 * serialization, never a cycle (a transaction takes one such key).
 */
export async function lockGmailOwner(db: Queryable, identity: { spaceId?: string; userId: string }): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`gmail-owner:${identity.userId}`]);
}

/** The database's actual time, read once after the caller's locks are held (text keeps microseconds). */
export async function gmailLockedNow(db: Queryable): Promise<string> {
  return (await db.query<{ now: string }>(`SELECT clock_timestamp()::text AS now`)).rows[0]!.now;
}
