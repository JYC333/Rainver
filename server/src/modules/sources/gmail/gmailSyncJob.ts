/**
 * The `gmail_mailbox_sync` Job: one sync of one connection
 * (`gmailMailboxSync.ts`) and the few follow-ups already asked for when it
 * ends — a push that arrived meanwhile, or the rest of a backlog — so they do
 * not wait for the heartbeat. The follow-ups are bounded, and stop at once
 * when the cursor row carries a retry or quota floor. New mail starts the
 * application updates that wait for it after each sync. Its payload is the
 * connection id only. The sync
 * records its own outcome, backoff and follow-up on the cursor row, so the
 * Job never retries by itself (`max_attempts: 1`); an unexpected crash leaves
 * a lease that expires and the heartbeat queues the next sync.
 */
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import type { JobHandlerRegistry } from "../../jobs/handlerRegistry.js";
import { syncGmailMailbox } from "./gmailMailboxSync.js";
import { GMAIL_SYNC_JOB } from "./gmailMonitors.js";
import { startDueGmailDigests } from "./gmailDigests.js";
import { GMAIL_SYNC_LIMITS } from "./gmailSyncContract.js";

export function registerGmailMailboxSyncJob(registry: JobHandlerRegistry, config: ServerConfig): void {
  if (!config.databaseUrl) return;
  registry.register(GMAIL_SYNC_JOB, async (job) => {
    const connectionId = typeof job.payload.connection_id === "string" ? job.payload.connection_id : "";
    if (!/^[A-Za-z0-9-]{1,36}$/.test(connectionId)) return { status: "invalid" };
    const db = getDbPool(config.databaseUrl!);
    const run = async () => {
      const outcome = await syncGmailMailbox(config, db, connectionId);
      if (outcome.status === "synced" && (outcome.newMatches > 0 || outcome.applicationRecoveryCompleted)) {
        await startDueGmailDigests(db, config, 20, connectionId);
      }
      return outcome;
    };
    let outcome = await run();
    let newMatches = outcome.status === "synced" ? outcome.newMatches : 0;
    for (let round = 0; round < GMAIL_SYNC_LIMITS.followUpsPerJob && outcome.status === "synced"; round += 1) {
      if (!(await db.query(`SELECT 1 FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1 AND sync_requested_at IS NOT NULL
        AND (retry_not_before IS NULL OR retry_not_before<=clock_timestamp())`, [connectionId])).rows.length) break;
      outcome = await run();
      if (outcome.status === "synced") newMatches += outcome.newMatches;
    }
    // Ids, counts and fixed codes only: no header, subject or address reaches the Job result.
    return outcome.status === "synced" ? { status: outcome.status, new_matches: newMatches, more: outcome.more }
      : outcome.status === "failed" ? { status: outcome.status, code: outcome.code } : { status: outcome.status };
  });
}
