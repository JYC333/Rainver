import type { Pool, PoolClient } from "pg";

export const TEMPLATE_PREFIX = "rainver_test_tpl_";
/** Longer than any run, so a template some checkout still clones is never dropped. */
const TEMPLATE_MAX_IDLE_MS = 24 * 60 * 60 * 1000;

/** Records on the template itself that a run is about to clone it. */
export async function markTemplateUsed(db: Pool | PoolClient, name: string, now = Date.now()): Promise<void> {
  await db.query(`COMMENT ON DATABASE "${name.replaceAll('"', '""')}" IS '${Math.trunc(now)}'`);
}

/**
 * Checkouts with different migrations share the one container, each with its own
 * template. Drops those no run used for a day; one without a mark is just being made.
 */
export async function dropIdleTemplates(db: Pool | PoolClient, now = Date.now()): Promise<string[]> {
  const { rows } = await db.query<{ datname: string; used: string }>(
    `SELECT datname, shobj_description(oid, 'pg_database') AS used FROM pg_database
      WHERE starts_with(datname, $1) AND shobj_description(oid, 'pg_database') ~ '^[0-9]+$'`, [TEMPLATE_PREFIX]);
  const idle = rows.filter((row) => now - Number(row.used) > TEMPLATE_MAX_IDLE_MS).map((row) => row.datname);
  for (const name of idle) await db.query(`DROP DATABASE IF EXISTS "${name.replaceAll('"', '""')}"`);
  return idle;
}
