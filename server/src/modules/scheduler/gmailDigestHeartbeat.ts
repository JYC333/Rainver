import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import { expireDueProjectResourceGrants } from "../projectResources/grants.js";
import { startDueGmailDigests } from "../sources/gmail/gmailDigests.js";

/** Expired offers end with their tasks before the heartbeat admits more work. */
export async function runGmailDigestHeartbeat(pool: Pool, config: ServerConfig, limit = 20, connectionId?: string): Promise<number> {
  if (!connectionId) {
    await withTransaction(pool, tx => expireDueProjectResourceGrants(tx));
  }
  return startDueGmailDigests(pool, config, limit, connectionId);
}
