import {inOperationWork} from "./operationTransaction.js";
/**
 * Single owner of the `pg` driver for server database access.
 *
 * In bundled compose modes, `SERVER_DATABASE_URL` points at the
 * Postgres owner/app role generated from POSTGRES_* because server is
 * the sole backend.
 */

import { Pool, type PoolClient, type PoolConfig } from "pg";
import { admitCheckouts } from "./admission.js";
import { measureAcquisition } from "./poolStats.js";

type PoolKind = "main" | "audit" | "plugin_control" | "gmail_read_control";

/**
 * Server-side backstop on every canonical connection: PostgreSQL ends a
 * session that sits idle inside an open transaction this long, so a lost
 * continuation cannot keep its row locks for ever. No rule-abiding transaction
 * is near it (external calls never run inside one), and it does not touch
 * running statements, idle sessions or session advisory locks. Paths with a
 * budget of their own set a shorter bound per transaction (`boundStatements`).
 */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 300_000;

/**
 * How often PostgreSQL checks, while a statement runs, that its client is still
 * connected. By default it finds out only when it sends the result, so the
 * statements of a stopped server process, or of a request given up on, run to
 * their end and pile up under the ones that replaced them.
 */
export const CLIENT_CHECK_INTERVAL_MS = 1_000;

const pools: Record<PoolKind, Map<string, Pool>> = {
  main: new Map(), audit: new Map(), plugin_control: new Map(), gmail_read_control: new Map(),
};
const monitorPools = new Map<string, Pool>();

export type { Pool, PoolClient } from "pg";

function cachedPool(kind: PoolKind, databaseUrl: string, options: PoolConfig): Pool {
  let pool = pools[kind].get(databaseUrl);
  if (!pool) {
    pool = createPool(databaseUrl, {
      ...options,
      application_name: `rainver-${kind}`,
      // JIT is tuned for large analytical scans; several of our access-control
      // queries build many small correlated subqueries (one per row) whose
      // *estimated* cost crosses jit_above_cost even though actual execution
      // touches almost no rows. Postgres then spends seconds JIT-compiling
      // expression code for a query that runs in milliseconds without it.
      // Do not leave JIT on for these. Passed as a startup
      // parameter so it applies to every physical connection with no extra
      // per-connection round trip.
      options: `-c jit=off -c client_connection_check_interval=${CLIENT_CHECK_INTERVAL_MS} -c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_TIMEOUT_MS} ${options.options ?? ""}`.trim(),
    });
    // Inside the measurement: time spent waiting for admission is acquisition latency.
    if (kind === "main") admitCheckouts(pool, pool.options.max);
    measureAcquisition(pool);
    pools[kind].set(databaseUrl, pool);
  }
  return pool;
}

function createPool(databaseUrl: string, options: PoolConfig): Pool {
  const pool = new Pool({ ...options, connectionString: databaseUrl });
  // A dropped idle connection must not crash the process.
  // A checked-out Client can emit a second connection error after rejecting
  // its active query. Keep that event from crashing the server. Query promises
  // still reject; pg marks the Client unqueryable and discards it on release.
  pool.on("connect", client => client.on("error", () => {}));
  pool.on("error", () => {});
  return pool;
}

export function getDbPool(databaseUrl: string): Pool {
  if(inOperationWork())throw new Error("Independent pool access refused during core-owned operation work");
  return cachedPool("main", databaseUrl, {
    // A single page load can fan out 15-20 concurrent requests (each
    // making 1-3 queries). Do not cap the pool at 4. Those requests queue
    // for a free connection and the page waits on the queue after each
    // query is already fast. Postgres defaults to max_connections=100 and
    // this process is normally the only client, so there's ample headroom.
    max: 20,
    // Surface connectivity problems as request-time errors, not hangs.
    connectionTimeoutMillis: 5_000,
  });
}

/** Host-only audit capacity is independent of held data transactions. Never expose to executors. */
export function getOperationAuditPool(databaseUrl: string): Pool {
  if (inOperationWork()) throw new Error("Independent audit pool access refused during operation work");
  return cachedPool("audit", databaseUrl, { max: 2, connectionTimeoutMillis: 5_000 });
}

/** Independent bounded lifecycle probes/cancellation must never consume audit capacity. */
export function getPluginControlPool(databaseUrl:string):Pool {
  if(inOperationWork())throw new Error('Plugin control pool refused during operation work');
  return cachedPool("plugin_control", databaseUrl, { max: 2, connectionTimeoutMillis: 5_000 });
}

/**
 * Gmail read cancellation only: `pg_cancel_backend` of a held read transaction
 * must still be sendable when the main pool is exhausted. Every wait is bounded
 * (queue/connect, client-side query and server statement timeouts).
 */
export function getGmailReadControlPool(databaseUrl: string): Pool {
  if (inOperationWork()) throw new Error("Gmail read control pool refused during operation work");
  return cachedPool("gmail_read_control", databaseUrl, {
    max: 2, connectionTimeoutMillis: 1_000, query_timeout: 1_000, options: "-c statement_timeout=1000",
  });
}

/**
 * The connection monitor's one connection. It is never borrowed from a
 * measured pool, so a sample neither waits behind nor adds to their queue,
 * and every step of a sample is bounded.
 */
export function getMonitorPool(databaseUrl: string): Pool {
  if (inOperationWork()) throw new Error("Monitor pool refused during operation work");
  let pool = monitorPools.get(databaseUrl);
  if (!pool) {
    pool = createPool(databaseUrl, {
      max: 1, connectionTimeoutMillis: 1_000, query_timeout: 2_000, application_name: "rainver-monitor",
      options: "-c jit=off -c statement_timeout=1500 -c lock_timeout=500 -c default_transaction_read_only=on",
    });
    monitorPools.set(databaseUrl, pool);
  }
  return pool;
}

/**
 * One read for a requester who may leave: `signal` aborting closes the
 * connection it runs on, and PostgreSQL stops the statement when it next checks
 * (`CLIENT_CHECK_INTERVAL_MS`). Reads only; `work` gets no transaction.
 */
export async function withAbandonableRead<T>(pool: Pool, signal: AbortSignal, work: (client: PoolClient) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const client = await pool.connect();
  let released = false;
  const release = (discard: boolean) => { if (!released) { released = true; client.release(discard); } };
  const abandon = () => release(true);
  signal.addEventListener("abort", abandon, { once: true });
  try {
    signal.throwIfAborted();
    return await work(client);
  } finally {
    signal.removeEventListener("abort", abandon);
    release(false);
  }
}

/** The pools open for `databaseUrl`, for counting only; opens none. */
export function openPools(databaseUrl: string): { kind: PoolKind; pool: Pool }[] {
  if (inOperationWork()) throw new Error("Pool listing refused during operation work");
  return (Object.keys(pools) as PoolKind[]).flatMap(kind => {
    const pool = pools[kind].get(databaseUrl);
    return pool ? [{ kind, pool }] : [];
  });
}

/**
 * Ends and forgets the cached pools for `databaseUrl`, if any. Tests drop
 * their per-file database in teardown, and `DROP DATABASE` waits on any
 * connection a service opened through `getDbPool` — forever, when files
 * share a worker.
 */
export async function closeDbPool(databaseUrl: string): Promise<void> {
  const caches = [...Object.values(pools), monitorPools];
  const closing = caches.map(cache => cache.get(databaseUrl));
  for (const cache of caches) cache.delete(databaseUrl);
  await Promise.all(closing.map(pool => pool?.end()));
}
