/**
 * Waking a Gmail mailbox sync: a push, a monitor change, a reconnect or the
 * Sources heartbeat. Every path marks the request on the cursor row and
 * queues at most one `gmail_mailbox_sync` Job per connection — and every path
 * honours the row's durable retry floor (`retry_not_before`, set by a failed
 * sync): before it, the request mark is kept but nothing is queued, and the
 * heartbeat queues it once the floor has passed. The sync's own claim checks
 * the same floor, so a Job queued earlier cannot start Google requests early.
 * A floor without a failure is the quota's pace or Google's own wait (`quota_hold`, `gmailSyncPace.ts`).
 *
 * Kept apart from `gmailMonitors.ts` so the connection installer can use it
 * without an import cycle. Locks only the sync row, so it composes with any
 * caller already holding the owner mutex.
 */
import { PgJobQueueRepository } from "../../jobs/repository.js";
import { withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import { GMAIL_SYNC_LIMITS, historyIdGreater } from "./gmailSyncContract.js";

export const GMAIL_SYNC_JOB = "gmail_mailbox_sync" as const;

/**
 * Whether connection `$conn` needs its mailbox sync: an active monitor, or an active application-update
 * automation (ADR 0034), which records every new inbox message without monitor criteria — one that waits on its mailbox
 * or offer (`waiting_on`), or on a mailbox whose Agent reads are off, reads nothing and so asks for no sync.
 */
export function gmailSyncWantedSql(conn: string): string {
  return `(EXISTS (SELECT 1 FROM gmail_monitor_rules r WHERE r.gmail_connection_id=${conn} AND r.status='active')
    OR EXISTS (SELECT 1 FROM gmail_digests sw_d JOIN gmail_connections sw_c ON sw_c.id=sw_d.gmail_connection_id
      WHERE sw_d.gmail_connection_id=${conn} AND sw_d.kind='application' AND sw_d.status='active' AND sw_d.waiting_on IS NULL AND sw_c.agent_read_enabled))`;
}

/**
 * Whether connection `$conn` needs the frequent scheduled check (`gmailCheckIntervalMs`): an active monitor, or an active
 * application automation without a catch-up check of its own. A mailbox whose only rules have one (`gmailApplicationCatchUp.ts`)
 * still syncs on every push, retry and catch-up check, and on its watch's own schedule (`gmailIdleIntervalMs`), also
 * after a one-time or ended rule's last check; one rule with frequent checks keeps them for the whole mailbox, so no other
 * rule is checked less often.
 */
export function gmailSyncPollWantedSql(conn: string): string {
  return `(EXISTS (SELECT 1 FROM gmail_monitor_rules r WHERE r.gmail_connection_id=${conn} AND r.status='active')
    OR EXISTS (SELECT 1 FROM gmail_digests sw_d JOIN gmail_connections sw_c ON sw_c.id=sw_d.gmail_connection_id
      WHERE sw_d.gmail_connection_id=${conn} AND sw_d.kind='application' AND sw_d.status='active' AND sw_d.waiting_on IS NULL AND sw_c.agent_read_enabled AND sw_d.local_time IS NULL
      -- A catch-up rule replaces the frequent checks also after its last slot: only the owner's card brings them back.
      AND sw_d.catch_up_schedule IS NULL))`;
}

// The heartbeat uses this as a candidate filter; enqueue checks it again
// under the cursor lock because a concurrent wake-up can queue the same mailbox.
function activeSyncJobSql(space: string, connection: string, jobType: string): string {
  return `SELECT 1 FROM jobs j
    WHERE j.space_id=${space} AND j.job_type=${jobType}
      AND j.payload_json->>'connection_id'=${connection}
      AND j.status IN ('pending','claimed','running')`;
}

/**
 * Error codes a reconnect makes stale: they described the connection's authority or its old stored credential, not
 * Google's load on the mailbox. A reconnect stores a new credential (with a fresh access token) under this instance's
 * current key, so an unreadable credential or a failed renewal of the old one no longer applies, and Google just
 * accepted this instance's OAuth client to issue it. Their retry wait and failure count go with them.
 */
const AUTHORITY_ERROR_CODES = ["gmail_authority_revoked", "gmail_reauth_required", "gmail_connection_inactive", "gmail_connection_changed", "gmail_not_configured",
  "gmail_credential_unreadable", "gmail_oauth_client_rejected", "gmail_refresh_unavailable"];

/** What an authenticated push says about itself (`gmailPush.ts`); neither value is ever stored as a cursor. */
export interface GmailPushNotice { publishedAtMs: number | null; historyId: string | null }

/**
 * Mark a request and queue one sync Job unless one is waiting or running or
 * the retry floor has not passed. Returns whether a Job was queued.
 *
 * A push also proves delivery works: `last_push_at` is when this server
 * received it, `last_push_published_at` when Google published it. It counts
 * only if it was published within `pushFreshMs` (a draining queue proves
 * nothing) and later than the last one counted, judged by Google's two publish
 * times alone: the delay of the earlier push and a difference between the two
 * clocks never hide a new one, and a replay is never new, also after a
 * reconnect, a restart of monitoring or of this server.
 * A push for a change the cursor has already passed (a duplicate, or one a
 * scheduled check overtook) asks for no sync.
 */
export async function requestGmailMailboxSync(db: Queryable, connectionId: string, reason: "push" | "monitor" | "schedule", push: GmailPushNotice | null = null): Promise<boolean> {
  const row = (await db.query<{ space_id: string; owner_user_id: string; waiting: boolean; state: string; history_id: string | null; record_history_id: string | null }>(
    `SELECT space_id,owner_user_id,state,history_id,record_history_id,(retry_not_before IS NOT NULL AND retry_not_before>clock_timestamp()) AS waiting
       FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1 FOR UPDATE`, [connectionId])).rows[0];
  if (!row) return false;
  if (reason === "push" && push?.publishedAtMs != null) {
    await db.query(`UPDATE gmail_mailbox_sync_states SET last_push_at=clock_timestamp(),last_push_published_at=$2::timestamptz,push_unconfirmed_since=NULL,updated_at=clock_timestamp()
      WHERE gmail_connection_id=$1 AND $2::timestamptz>clock_timestamp()-$3*interval '1 millisecond'
        AND $2::timestamptz<clock_timestamp()+interval '5 minutes' AND (last_push_published_at IS NULL OR $2::timestamptz>last_push_published_at)`,
      [connectionId, new Date(push.publishedAtMs).toISOString(), GMAIL_SYNC_LIMITS.pushFreshMs]);
  }
  if (reason === "push" && push?.historyId && row.state === "ok" && row.record_history_id === null
    && row.history_id !== null && !historyIdGreater(push.historyId, row.history_id)) return false;
  if (reason !== "schedule") {
    // What asked for it, kept with the request (a push wins over a rule's own request): the mail the sync then finds
    // records it as what found it (`found_by`), so a round's trigger is its mail's, never guessed afterwards.
    await db.query(`UPDATE gmail_mailbox_sync_states SET sync_requested_at=clock_timestamp(),
        sync_requested_by=CASE WHEN $2='push' THEN 'push' ELSE COALESCE(sync_requested_by,'monitor') END,updated_at=clock_timestamp() WHERE gmail_connection_id=$1`, [connectionId, reason]);
  }
  // Backing off: the mark stays, the heartbeat queues the sync once the floor has passed.
  if (row.waiting) return false;
  const queued = await db.query(`${activeSyncJobSql("$1", "$3", "$2")} LIMIT 1`,
    [row.space_id, GMAIL_SYNC_JOB, connectionId]);
  if (queued.rows.length) return false;
  await new PgJobQueueRepository(db).enqueue({ job_type: GMAIL_SYNC_JOB, space_id: row.space_id, user_id: row.owner_user_id, payload: { connection_id: connectionId }, max_attempts: 1 });
  return true;
}

/** Heartbeat: due cursors (schedule elapsed or a request pending, retry floor passed) whose connection is active and has an active monitor. */
export async function enqueueDueGmailMailboxSyncs(db: Queryable, limit = 50): Promise<number> {
  const due = (await db.query<{ gmail_connection_id: string }>(
    `SELECT s.gmail_connection_id FROM gmail_mailbox_sync_states s
       JOIN gmail_connections c ON c.id=s.gmail_connection_id AND c.status='active'
      WHERE (s.next_poll_at<=clock_timestamp() OR s.sync_requested_at IS NOT NULL)
        AND (s.retry_not_before IS NULL OR s.retry_not_before<=clock_timestamp())
        AND (s.lease_until IS NULL OR s.lease_until<clock_timestamp())
        AND ${gmailSyncWantedSql("s.gmail_connection_id")}
        AND NOT EXISTS (${activeSyncJobSql("s.space_id", "s.gmail_connection_id", "$2")})
      ORDER BY s.next_poll_at, s.gmail_connection_id LIMIT $1`, [limit, GMAIL_SYNC_JOB])).rows;
  let queued = 0;
  for (const row of due) {
    if (await withQueryableTransaction(db, (tx) => requestGmailMailboxSync(tx, row.gmail_connection_id, "schedule"))) queued += 1;
  }
  return queued;
}

/**
 * Inside the reconnect transaction (same account, row now `active`): a sync
 * parked for lost authority resumes now instead of after its parked interval.
 * Authority error codes and their backoff are cleared; a Google rate-limit or
 * quota floor is not (reconnecting does not change Google's load), and the
 * request then waits for it. The cursor is kept. A sync still holding a lease
 * from the old generation is superseded: the lease is dropped, so that sync
 * can neither settle nor record its failure (or retry floor) afterwards, and
 * the resumed sync need not wait for it to expire. The watch and the push
 * evidence belonged to the old authorization: the next sync asks for a new
 * watch and waits for its push. Only the last publish time stays, so that an
 * earlier push sent again proves nothing. An unfinished scan also continues:
 * its position and message ids belong to the same Google account.
 */
export async function resumeGmailSyncAfterReconnect(db: Queryable, connectionId: string): Promise<void> {
  const row = (await db.query<{ gmail_connection_id: string }>(
    `UPDATE gmail_mailbox_sync_states
        SET last_error_code=CASE WHEN last_error_code = ANY($2::varchar[]) THEN NULL ELSE last_error_code END,
            retry_not_before=CASE WHEN last_error_code = ANY($2::varchar[]) THEN NULL ELSE retry_not_before END,
            failure_count=CASE WHEN last_error_code = ANY($2::varchar[]) THEN 0 ELSE failure_count END,
            watch_retry_at=NULL,watch_checked_at=NULL,watch_error_code=NULL,watch_failure_count=0,
            last_push_at=NULL,push_unconfirmed_since=NULL,monitoring_since=clock_timestamp(),
            lease_id=NULL,lease_until=NULL,
            next_poll_at=LEAST(next_poll_at,clock_timestamp()),updated_at=clock_timestamp()
      WHERE gmail_connection_id=$1
        AND ${gmailSyncWantedSql("$1")}
      RETURNING gmail_connection_id`, [connectionId, AUTHORITY_ERROR_CODES])).rows[0];
  if (row) await requestGmailMailboxSync(db, connectionId, "monitor");
}

/**
 * The cursor row a monitor needs. When the connection had no other active
 * monitor, monitoring (re)starts from `baseline`: the current mailbox position
 * plus only mail received since `activeSince`, never the inbox's history
 * (`restart`). `resumed` is the wider case, also when the cursor is kept for a
 * recovery: nothing was checked and pushes were ignored meanwhile, so health is
 * judged from now and the watch is asked again and has to prove itself. A
 * further rule on a mailbox already monitored changes neither.
 */
export async function ensureGmailSyncState(db: Queryable, input: { connectionId: string; spaceId: string; ownerUserId: string; restart: boolean; resumed?: boolean; now: string }): Promise<void> {
  await db.query(
    `INSERT INTO gmail_mailbox_sync_states (gmail_connection_id,space_id,owner_user_id,history_id,state,recovery_after,recovery_partial,
       sync_requested_at,next_poll_at,failure_count,monitoring_since,created_at,updated_at)
     VALUES ($1,$2,$3,NULL,'baseline',NULL,false,$4,$4,0,$4,$4,$4)
     ON CONFLICT (gmail_connection_id) DO UPDATE SET
       state=CASE WHEN $5 THEN 'baseline' ELSE gmail_mailbox_sync_states.state END,
       recovery_after=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.recovery_after END,
       record_history_id=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.record_history_id END,
       record_offset=CASE WHEN $5 THEN 0 ELSE gmail_mailbox_sync_states.record_offset END,
       recovery_partial=CASE WHEN $5 THEN false ELSE gmail_mailbox_sync_states.recovery_partial END,
       scan_history_id=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.scan_history_id END,
       scan_message_ids=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.scan_message_ids END,
       monitoring_since=CASE WHEN $6 THEN $4 ELSE gmail_mailbox_sync_states.monitoring_since END,
       watch_checked_at=CASE WHEN $6 THEN NULL ELSE gmail_mailbox_sync_states.watch_checked_at END,
       last_push_at=CASE WHEN $6 THEN NULL ELSE gmail_mailbox_sync_states.last_push_at END,
       push_unconfirmed_since=CASE WHEN $6 THEN NULL ELSE gmail_mailbox_sync_states.push_unconfirmed_since END,
       sync_requested_at=$4,next_poll_at=LEAST(gmail_mailbox_sync_states.next_poll_at,$4::timestamptz),updated_at=$4`,
    [input.connectionId, input.spaceId, input.ownerUserId, input.now, input.restart, input.restart || input.resumed === true],
  );
}
