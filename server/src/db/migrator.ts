/**
 * server migration runner.
 *
 * Runtime PostgreSQL schema evolution is applied through explicit ops
 * commands. `server/migrations/` is an append-only chain: the frozen
 * `0000_baseline.sql` followed by one numbered file per schema change,
 * generated from `server/src/db/schema/` by `pnpm run schema:generate`
 * (see `server/migrations/README.md`). Deployments carry data, so a change is
 * normally a new file, never an edit to one that has been applied. The explicit
 * pre-publication squash/conversion workflow is documented in ADR 0025; this
 * ordinary runner never converts history implicitly.
 *
 * Design:
 * - Migrations are ordered `.sql` files named `NNNN_name.sql` under a directory;
 *   lexicographic filename order is apply order.
 * - Applied migrations are tracked in `public.server_schema_migrations`
 *   with a content checksum, so re-applying is a no-op and editing an
 *   already-applied migration fails loudly rather than silently diverging.
 * - The whole run holds one session-level **advisory lock**, so two server
 *   instances starting at once cannot apply the same migration twice.
 * - Each migration runs in its own transaction. After a migration's SQL we
 *   `RESET search_path` and reference the tracking table fully-qualified, so a
 *   migration that changes `search_path` — any migration may, and the runner
 *   does not read the SQL to find out — cannot break version recording.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";

/** Arbitrary, stable 64-bit key for the migration advisory lock. */
export const MIGRATION_LOCK_KEY = 7263123498012n;

const MIGRATIONS_TABLE = "public.server_schema_migrations";

export interface MigrationFile {
  /** Numeric-ish prefix used for ordering + identity, e.g. `0001`. */
  version: string;
  /** Human label after the first underscore, e.g. `baseline`. */
  name: string;
  path: string;
  sql: string;
  /** SHA-256 of the file contents; detects post-apply edits. */
  checksum: string;
}

interface MigrateResult {
  /** Versions applied by this call (empty if already up to date). */
  applied: string[];
  /** Every known migration version, in order. */
  all: string[];
}

interface MigrationStatus {
  version: string;
  name: string;
  applied: boolean;
  /** Whether this one may only be applied with the applications stopped. */
  maintenance: boolean;
}

/**
 * The marker a migration carries when the running release cannot survive it.
 *
 * Most migrations are compatible with the code already running and apply on an
 * ordinary start or a UI update. A migration that drops something the running
 * server still reads is not: applying it under a live server breaks that
 * server, so it is applied only by the offline maintenance path (ADR 0016 §10). The distinction is compatibility with the running version, not
 * whether a database changes.
 */
const MAINTENANCE_MARKER = "-- rainver:maintenance";

export function requiresMaintenance(sql: string): boolean {
  return sql.split("\n", 20).some((line) => line.trim() === MAINTENANCE_MARKER);
}

const MIGRATION_FILE_RE = /^(\d+)_(.+)\.sql$/;

/** Load + checksum the ordered migration files in `dir`. */
export function loadMigrations(dir: string): MigrationFile[] {
  const files = readdirSync(dir)
    .filter((f) => MIGRATION_FILE_RE.test(f))
    .sort();
  const seenVersions = new Map<string, string>();
  return files.map((file) => {
    const match = MIGRATION_FILE_RE.exec(file)!;
    const version = match[1];
    const previous = seenVersions.get(version);
    if (previous) {
      throw new Error(
        `duplicate migration version ${version}: ${previous} and ${file}. ` +
          "Migration version prefixes must be unique.",
      );
    }
    seenVersions.set(version, file);
    const path = join(dir, file);
    const sql = readFileSync(path, "utf8");
    return {
      version,
      name: match[2],
      path,
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    };
  });
}

async function ensureMigrationsTable(client: PoolClient): Promise<void> {
  await client.query("RESET search_path");
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
       version    text PRIMARY KEY,
       name       text NOT NULL,
       checksum   text NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
}

async function appliedMap(
  client: PoolClient,
): Promise<Map<string, { name: string; checksum: string }>> {
  const res = await client.query<{ version: string; name: string; checksum: string }>(
    `SELECT version, name, checksum FROM ${MIGRATIONS_TABLE}`,
  );
  const out = new Map<string, { name: string; checksum: string }>();
  for (const row of res.rows) out.set(row.version, { name: row.name, checksum: row.checksum });
  return out;
}

function assertAppliedChecksums(
  files: MigrationFile[],
  done: Map<string, { name: string; checksum: string }>,
): void {
  for (const file of files) {
    const previous = done.get(file.version);
    if (previous && previous.checksum !== file.checksum) {
      throw new Error(
        `migration ${file.version}_${file.name} was already applied with different ` +
          `content (checksum mismatch). Applied migrations are immutable: restore the ` +
          `committed file and express the change as a new numbered migration ` +
          `(pnpm run schema:generate -- --name <name>).`,
      );
    }
  }
}

/**
 * Apply all pending migrations in `dir`. Idempotent. Throws if an
 * already-applied migration's content changed (checksum mismatch).
 */
export async function migrate(
  pool: Pool,
  dir: string,
  opts: { log?: (msg: string) => void; skipMaintenance?: boolean } = {},
): Promise<MigrateResult> {
  const log = opts.log ?? (() => {});
  const files = loadMigrations(dir);
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY.toString()]);
    await ensureMigrationsTable(client);
    const done = await appliedMap(client);
    assertAppliedChecksums(files, done);

    for (const file of files) {
      // skipMaintenance keeps the release that is still running and skips
      // maintenance migrations. Production migration commands leave this false
      // and apply every pending file.
      if (opts.skipMaintenance && requiresMaintenance(file.sql)) continue;
      if (done.has(file.version)) continue;

      log(`applying migration ${file.version}_${file.name}`);
      await client.query("BEGIN");
      try {
        await client.query(file.sql);
        // A migration may have changed search_path; reset before touching the
        // fully-qualified tracking table.
        await client.query("RESET search_path");
        await client.query(
          `INSERT INTO ${MIGRATIONS_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`,
          [file.version, file.name, file.checksum],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
      applied.push(file.version);
    }
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY.toString()])
      .catch(() => {});
    client.release();
  }

  return { applied, all: files.map((f) => f.version) };
}

/**
 * The pending migrations that refuse an ordinary start or UI update — what
 * `migrateCli maintenance-pending` prints and both callers stop on. A
 * database with nothing applied is a fresh install: no running release can
 * break, so its whole chain is an ordinary first migration.
 */
export function pendingMaintenance(rows: readonly MigrationStatus[]): MigrationStatus[] {
  if (!rows.some((row) => row.applied)) return [];
  return rows.filter((row) => !row.applied && row.maintenance);
}

/** Read migration status without requiring schema creation privileges. */
export async function status(pool: Pool, dir: string): Promise<MigrationStatus[]> {
  const files = loadMigrations(dir);
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ journal: string | null }>(
      "SELECT to_regclass($1) AS journal",
      [MIGRATIONS_TABLE],
    );
    const done = rows[0]?.journal ? await appliedMap(client) : new Map();
    assertAppliedChecksums(files, done);
    return files.map((f) => ({
      version: f.version,
      name: f.name,
      applied: done.has(f.version),
      maintenance: requiresMaintenance(f.sql),
    }));
  } finally {
    client.release();
  }
}
