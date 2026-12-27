import type { PoolClient } from "../../db/pool.js";
import { getDbPool } from "../../db/pool.js";
import { BackupError } from "./lock.js";

export interface DatabaseSnapshot {
  /** Another connection sees the same state under this name while the transaction is open. */
  id: string;
  /** Reads in the snapshot. */
  db: PoolClient;
  serverVersion: string;
  migration: { version: string; checksum: string } | null;
  close(): Promise<void>;
}

/** One state of the whole database, for the dump and for everything the backup reads itself. The role may be one that only reads. */
export async function openSnapshot(databaseUrl: string): Promise<DatabaseSnapshot> {
  let db: PoolClient | undefined;
  try {
    db = await getDbPool(driverUrl(databaseUrl)).connect();
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // The transaction waits idle for as long as the dump takes.
    await db.query("SET LOCAL idle_in_transaction_session_timeout = 0");
    const { id, version, migrated } = (await db.query<{ id: string; version: string; migrated: boolean }>(
      "SELECT pg_export_snapshot() AS id, current_setting('server_version') AS version, to_regclass('public.server_schema_migrations') IS NOT NULL AS migrated")).rows[0]!;
    const migration = migrated
      ? (await db.query<{ version: string; checksum: string }>("SELECT version, checksum FROM server_schema_migrations ORDER BY version DESC LIMIT 1")).rows[0] ?? null
      : null;
    const client = db;
    return {
      id, db, serverVersion: version, migration,
      close: async () => client.release(await client.query("ROLLBACK").then(() => undefined, () => true)),
    };
  } catch (error) {
    db?.release(true);
    throw new BackupError(`The database could not be read; backup aborted: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `sslmode` keeps the meaning that libpq, and so `pg_dump`, gives it. */
function driverUrl(databaseUrl: string): string {
  const url = databaseUrl.replace(/^postgresql\+psycopg:/, "postgresql:");
  return /[?&]sslmode=/.test(url) && !/[?&]uselibpqcompat=/.test(url) ? `${url}&uselibpqcompat=true` : url;
}
