import { dedicatedLockConnections } from "./advisoryLock.js";
import { admissionCounts, type AdmissionCounts } from "./admission.js";
import { getMonitorPool, openPools } from "./pool.js";
import { takeAcquireWindow, type AcquireWindow } from "./poolStats.js";
import { postgresSqlstate } from "./postgresErrors.js";

/**
 * Periodic, bounded view of this process's PostgreSQL connections.
 *
 * It reports counts, durations, connection states and backend pids. SQL text,
 * parameters, lock keys, error messages and unknown application names are
 * never read into a sample, so none can reach a log. Pool figures come from
 * memory; the database half runs on the monitor's own single connection
 * (`getMonitorPool`), so a full pool can neither block a sample nor be made
 * worse by one. The next sample is scheduled only after the previous one ended.
 */
export const MONITOR_LIMITS = {
  intervalMs: 30_000,
  longTransactionMs: 15_000,
  idleTransactionMs: 5_000,
  slowAcquireMs: 1_000,
  /** Lock waiters examined per sample, and root blockers reported. */
  waiters: 50,
  roots: 5,
  /** An unchanged warning is repeated once per this many samples. */
  repeatEvery: 10,
} as const;
type MonitorLimits = { [K in keyof typeof MONITOR_LIMITS]: number };

const APPLICATIONS = new Set(["rainver-main", "rainver-audit", "rainver-plugin_control", "rainver-gmail_read_control", "rainver-lock"]);

interface DatabaseSample {
  connections: number;
  lock_connections: number;
  long_transactions: number;
  idle_transactions: number;
  oldest_transaction_ms: number;
  longest_idle_transaction_ms: number;
  blocking: {
    /** Backends waiting for a lock; at most `waiters` are examined. */
    blocked: number;
    truncated: boolean;
    /** Waits in a row from one waiter to a root, by the longest route. */
    longest_chain: number;
    /** Time spent waiting for the lock itself, execution before it excluded. */
    longest_wait_ms: number;
    /** Backends that block others and wait for nobody themselves. */
    roots: { pid: number; application: string; state: string; transaction_ms: number; blocks: number }[];
  };
}

export interface ConnectionSample {
  /** `waiting` counts callers wherever they queue: for admission or in the pool itself. */
  pools: ({ pool: string; total: number; idle: number; waiting: number; admission?: AdmissionCounts; acquire: AcquireWindow })[];
  locks: ReturnType<typeof dedicatedLockConnections>;
  /** Null when the database half failed; `database_error` then holds only a SQLSTATE or `unavailable`. */
  database: DatabaseSample | null;
  database_error: string | null;
}

interface MonitorLog {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

export interface ConnectionMonitor {
  /** The latest completed sample. */
  latest(): ConnectionSample | null;
  /** Stops sampling and waits for a sample in flight (bounded by its own timeouts). */
  stop(): Promise<void>;
}

export function startConnectionMonitor(
  databaseUrl: string, log: MonitorLog, overrides: Partial<MonitorLimits> = {},
): ConnectionMonitor {
  const limits: MonitorLimits = { ...MONITOR_LIMITS, ...overrides };
  let stopped = false;
  let latest: ConnectionSample | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  let previous = "";
  let repeats = 0;
  let capacityTimeouts = dedicatedLockConnections().capacity_timeouts;

  const report = (sample: ConnectionSample) => {
    const reasons = pressureOf(sample, limits, sample.locks.capacity_timeouts - capacityTimeouts);
    capacityTimeouts = sample.locks.capacity_timeouts;
    const key = reasons.join();
    repeats = key === previous ? repeats + 1 : 0;
    if (reasons.length && repeats % limits.repeatEvery === 0) log.warn({ reasons, ...sample }, "database connection pressure");
    else if (!reasons.length && previous) log.info(sample, "database connection pressure cleared");
    previous = key;
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = sampleConnections(databaseUrl, limits)
        .then(sample => { latest = sample; report(sample); })
        // Observation must never surface as a process failure.
        .catch(() => {})
        .finally(schedule);
    }, limits.intervalMs);
    timer.unref();
  };
  schedule();
  return {
    latest: () => latest,
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}

export async function sampleConnections(databaseUrl: string, limits: MonitorLimits = MONITOR_LIMITS): Promise<ConnectionSample> {
  const pools = openPools(databaseUrl).map(({ kind, pool }) => {
    const admission = admissionCounts(pool);
    const queued = admission ? Object.values(admission).reduce((sum, count) => sum + count.waiting, 0) : 0;
    return {
      pool: kind, total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount + queued,
      ...(admission ? { admission } : {}), acquire: takeAcquireWindow(pool),
    };
  });
  const locks = dedicatedLockConnections();
  try {
    return { pools, locks, database: await sampleDatabase(databaseUrl, limits), database_error: null };
  } catch (error) {
    return { pools, locks, database: null, database_error: postgresSqlstate(error) ?? "unavailable" };
  }
}

function pressureOf(sample: ConnectionSample, limits: MonitorLimits, lockTimeouts: number): string[] {
  const { pools, locks, database } = sample;
  const reasons: string[] = [];
  // Jobs and callbacks queueing at their own limit is what the limit is for; a person's request queueing is not.
  if (pools.some(({ waiting, idle, admission }) => (waiting > 0 && idle === 0) || !!admission && admission.critical.waiting + admission.ordinary.waiting > 0)) reasons.push("pool_waiting");
  if (pools.some(pool => pool.acquire.failed > 0)) reasons.push("acquire_failed");
  if (pools.some(pool => pool.acquire.max_ms >= limits.slowAcquireMs)) reasons.push("acquire_slow");
  if (locks.waiting > 0 || lockTimeouts > 0) reasons.push("lock_connections_exhausted");
  if (!database) reasons.push("sample_failed");
  else {
    if (database.long_transactions) reasons.push("long_transactions");
    if (database.idle_transactions) reasons.push("idle_transactions");
    if (database.blocking.blocked) reasons.push("lock_blocking");
  }
  return reasons;
}

interface Totals {
  connections: number; lock_connections: number; long_transactions: number; idle_transactions: number;
  oldest_transaction_ms: number; longest_idle_transaction_ms: number; waiting: number;
}
interface Edge { pid: number; blockers: number[]; wait_ms: number }
interface Backend { pid: number; application: string | null; state: string | null; transaction_ms: number }

const OWN_BACKENDS = "datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()";
const AGE_MS = (column: string) => `GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - ${column})) * 1000)`;

async function sampleDatabase(databaseUrl: string, limits: MonitorLimits): Promise<DatabaseSample> {
  const pool = getMonitorPool(databaseUrl);
  const totals = (await pool.query<Totals>(
    `SELECT count(*)::int AS connections,
            (count(*) FILTER (WHERE application_name = 'rainver-lock'))::int AS lock_connections,
            (count(*) FILTER (WHERE ${AGE_MS("xact_start")} >= $1))::int AS long_transactions,
            (count(*) FILTER (WHERE state LIKE 'idle in transaction%' AND ${AGE_MS("state_change")} >= $2))::int AS idle_transactions,
            COALESCE(max(${AGE_MS("xact_start")}), 0)::float8 AS oldest_transaction_ms,
            COALESCE(max(${AGE_MS("state_change")}) FILTER (WHERE state LIKE 'idle in transaction%'), 0)::float8 AS longest_idle_transaction_ms,
            (count(*) FILTER (WHERE wait_event_type = 'Lock'))::int AS waiting
       FROM pg_stat_activity WHERE ${OWN_BACKENDS}`,
    [limits.longTransactionMs, limits.idleTransactionMs],
  )).rows[0]!;
  // `pg_blocking_pids` briefly takes the lock manager's own locks: asked only
  // while something waits, and only for a bounded number of waiters. The wait
  // is timed from `waitstart`, not from the statement's start: work a statement
  // did before it met the lock is not waiting. PostgreSQL leaves `waitstart`
  // null for the first instant of a wait, which counts as 0.
  const edges = totals.waiting === 0 ? [] : (await pool.query<Edge>(
    `WITH waiting AS MATERIALIZED (
       SELECT activity.pid, COALESCE(${AGE_MS("lock.waitstart")}, 0)::float8 AS wait_ms
         FROM (SELECT pid FROM pg_stat_activity WHERE ${OWN_BACKENDS} AND wait_event_type = 'Lock') activity
         JOIN pg_locks lock ON lock.pid = activity.pid AND NOT lock.granted
        ORDER BY lock.waitstart NULLS LAST, activity.pid LIMIT $1)
     SELECT pid, wait_ms, pg_blocking_pids(pid) AS blockers FROM waiting`,
    [limits.waiters],
  )).rows.filter(edge => edge.blockers.length);
  const chain = blockingChains(edges);
  const roots = [...chain.roots].sort((a, b) => b[1] - a[1]).slice(0, limits.roots);
  const backends = !roots.length ? [] : (await pool.query<Backend>(
    `SELECT pid, application_name AS application, state, COALESCE(${AGE_MS("xact_start")}, 0)::float8 AS transaction_ms
       FROM pg_stat_activity WHERE pid = ANY($1::int[])`,
    [roots.map(([pid]) => pid)],
  )).rows;
  return {
    connections: totals.connections,
    lock_connections: totals.lock_connections,
    long_transactions: totals.long_transactions,
    idle_transactions: totals.idle_transactions,
    oldest_transaction_ms: Math.round(totals.oldest_transaction_ms),
    longest_idle_transaction_ms: Math.round(totals.longest_idle_transaction_ms),
    blocking: {
      blocked: edges.length,
      truncated: totals.waiting > limits.waiters,
      longest_chain: chain.longest,
      longest_wait_ms: Math.round(Math.max(0, ...edges.map(edge => edge.wait_ms))),
      roots: roots.map(([pid, blocks]) => {
        const backend = backends.find(row => row.pid === pid);
        return {
          pid, blocks,
          application: backend?.application && APPLICATIONS.has(backend.application) ? backend.application : "other",
          state: backend?.state ?? "gone",
          transaction_ms: Math.round(backend?.transaction_ms ?? 0),
        };
      }),
    },
  };
}

/**
 * Longest waiter-to-root chain and, per root, how many waiters it holds up
 * directly or through others. A waiter can reach a root by several routes; the
 * chain is the longest of them. A cycle (a deadlock PostgreSQL has not resolved
 * yet) has no root: it is cut where it closes, so its length is a lower bound.
 */
export function blockingChains(edges: readonly { pid: number; blockers: readonly number[] }[]): { longest: number; roots: Map<number, number> } {
  const blockersOf = new Map(edges.map(edge => [edge.pid, edge.blockers]));
  const lengths = new Map<number, number>();
  const open = new Set<number>();
  const lengthFrom = (pid: number): number => {
    const known = lengths.get(pid);
    if (known !== undefined) return known;
    open.add(pid);
    let length = 0;
    for (const blocker of blockersOf.get(pid) ?? []) if (!open.has(blocker)) length = Math.max(length, 1 + lengthFrom(blocker));
    open.delete(pid);
    lengths.set(pid, length);
    return length;
  };
  const roots = new Map<number, number>();
  let longest = 0;
  for (const { pid } of edges) {
    longest = Math.max(longest, lengthFrom(pid));
    const reached = new Set([pid]);
    // A Set visits what is added while it is iterated.
    for (const current of reached) {
      const blockers = blockersOf.get(current);
      if (!blockers) roots.set(current, (roots.get(current) ?? 0) + 1);
      for (const blocker of blockers ?? []) reached.add(blocker);
    }
  }
  return { longest, roots };
}
