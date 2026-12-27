import { inheritDatabaseReadAuthority } from "./readAuthority.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client, type Pool, type PoolClient } from "pg";
import type { Queryable } from "../modules/routeUtils/common.js";

/**
 * How many dedicated lock connections this process may hold. Callers nest (a
 * decision's lock around its Folder's), so each nesting level has a budget of
 * its own: a holder only ever waits for the level below it, and the deepest
 * level always finishes. One shared budget would let N holders wait for each
 * other's (N+1)th connection for ever.
 *
 * The outermost budget covers what holds a lock at once by default: the job
 * lanes, eight WeChat long polls (up to 37 s each) with eight replies, and the
 * plugin owner lease. With the pools it stays under PostgreSQL's default 100.
 */
export const DEDICATED_LOCK_LIMITS = { outermost: 32, nested: 8, waitMs: 30_000 } as const;
const LOCK_QUERY_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 2_000;

/**
 * No dedicated connection became free in time. The lock was never tried, so
 * this is never reported as `acquired: false`, which means another holder has
 * the work. The code is PostgreSQL's own `too_many_connections`.
 */
export class DedicatedLockCapacityError extends Error {
  readonly code = "53300";
  constructor() {
    super("No dedicated lock connection became available in time");
    this.name = "DedicatedLockCapacityError";
  }
}

interface Level { open: number; waiting: Set<() => void> }
const levels = new Map<number, Level>();
let capacityTimeouts = 0;

/** Counts only: lock keys name business records and are never reported. */
export function dedicatedLockConnections(): { open: number; waiting: number; key_waiting: number; capacity_timeouts: number } {
  let open = 0, waiting = 0, keyWaiting = 0;
  for (const level of levels.values()) { open += level.open; waiting += level.waiting.size; }
  for (const waiters of keyWaiters.values()) keyWaiting += waiters.size;
  return { open, waiting, key_waiting: keyWaiting, capacity_timeouts: capacityTimeouts };
}

/** First come, first served within a level. Returns the slot's release. */
async function takeSlot(depth: number, limits: { outermost: number; nested: number; waitMs: number }): Promise<() => void> {
  const level = levels.get(depth) ?? { open: 0, waiting: new Set<() => void>() };
  levels.set(depth, level);
  if (level.open < (depth === 1 ? limits.outermost : limits.nested) && !level.waiting.size) level.open++;
  else await new Promise<void>((resolve, reject) => {
    // The releasing holder hands its slot over, so `open` does not change.
    const granted = () => { level.waiting.delete(granted); clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      level.waiting.delete(granted);
      capacityTimeouts++;
      reject(new DedicatedLockCapacityError());
    }, limits.waitMs);
    level.waiting.add(granted);
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = level.waiting.values().next().value;
    if (next) next(); else level.open--;
  };
}

/** The lock scope the current call runs in. Work that outlives its holder keeps the store, hence `active`. */
interface Scope { active: boolean; depth: number; parent?: Scope }
const scopes = new AsyncLocalStorage<Scope>();
function childScope(): Scope {
  let parent = scopes.getStore();
  while (parent && !parent.active) parent = parent.parent;
  return { active: true, depth: (parent?.depth ?? 0) + 1, parent };
}

const keyWaiters = new Map<string, Set<() => void>>();

/**
 * Before another try at a busy key: until a holder in this process releases
 * it, or a growing, jittered delay for a holder elsewhere. No connection is
 * held meanwhile. PostgreSQL alone decides who has the lock; a missed or
 * early wake costs one delay or one try.
 */
function keyFreeOrDelay(lockKey: string, attempt: number): Promise<void> {
  return new Promise(resolve => {
    const waiters = keyWaiters.get(lockKey) ?? new Set<() => void>();
    keyWaiters.set(lockKey, waiters);
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      if (!waiters.size && keyWaiters.get(lockKey) === waiters) keyWaiters.delete(lockKey);
      resolve();
    };
    const timer = setTimeout(done, Math.min(500, 10 * 2 ** Math.min(attempt, 10)) * (0.5 + Math.random() / 2));
    waiters.add(done);
  });
}
function keyReleased(lockKey: string): void {
  keyWaiters.get(lockKey)?.values().next().value?.();
}

/**
 * Run `fn` holding a session advisory lock on `lockKey`, on a connection of
 * its own so the lock lasts across `fn`'s transactions and is released by
 * PostgreSQL if this process dies. Waits until the lock is free.
 */
export async function withDedicatedSessionAdvisoryLock<T>(
  db: Queryable,
  lockKey: string,
  fn: (db: Queryable) => Promise<T>,
): Promise<T> {
  const result = await sessionAdvisoryLock(db, lockKey, fn, true);
  return (result as { value: T }).value;
}

/**
 * The same lock without waiting: `{ acquired: false }` when another session
 * holds it, so a caller can skip or refuse work that is already in hand.
 */
export async function tryWithDedicatedSessionAdvisoryLock<T>(
  db: Queryable,
  lockKey: string,
  fn: (db: Queryable) => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  return sessionAdvisoryLock(db, lockKey, fn, false);
}

/** Execute database work on the locking session itself. If that connection
 * disappears, PostgreSQL releases the lock and every later write by this
 * callback fails on the same connection. The callback can open short
 * transactions on the session while the lock spans the whole operation. */
export async function tryWithSessionBoundAdvisoryLock<T>(
  db: Queryable,
  lockKey: string,
  fn: (db: Queryable, signal: AbortSignal) => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  return sessionAdvisoryLock(db, lockKey, fn, false, true);
}

let limitsOverride: Partial<Record<keyof typeof DEDICATED_LOCK_LIMITS, number>> | null = null;
/** Tests shrink the budgets; `null` restores them. */
export function __setDedicatedLockLimitsForTests(limits: typeof limitsOverride): void { limitsOverride = limits; }

async function sessionAdvisoryLock<T>(
  db: Queryable,
  lockKey: string,
  fn: (db: Queryable, signal: AbortSignal) => Promise<T>,
  wait: boolean,
  bindWork = false,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const connectable = db as Queryable & {
    connect?: () => Promise<PoolClient>;
    release?: () => void;
    options?: Pool["options"];
  };
  if (typeof connectable.release === "function") {
    return lockOnCallersClient(connectable as unknown as PoolClient, lockKey, fn, wait);
  }
  const options = typeof connectable.connect === "function" ? connectable.options : undefined;
  if (!options) return { acquired: true, value: await fn(db, new AbortController().signal) };

  const scope = childScope();
  for (let attempt = 0; ; attempt++) {
    const session = await openLockSession(options, scope.depth);
    let acquired = false;
    try {
      acquired = await within(tryLock(session.client, lockKey));
    } finally {
      if (!acquired) await session.close();
    }
    if (acquired) {
      try {
        const workDb = bindWork ? sessionQueryable(db, session.client, session.signal) : db;
        return { acquired: true, value: await scopes.run(scope, () => fn(workDb, session.signal)) };
      } finally {
        scope.active = false;
        // Closing the session releases the lock whatever became of the unlock,
        // so a failed unlock never replaces the outcome of finished work.
        if (!session.signal.aborted) await within(unlock(session.client, lockKey)).catch(() => {});
        await session.close();
        keyReleased(lockKey);
      }
    }
    if (!wait) return { acquired: false };
    await keyFreeOrDelay(lockKey, attempt);
  }
}

/** A caller's own checked-out client: its connection, its lifetime, no slot. */
async function lockOnCallersClient<T>(
  client: PoolClient, lockKey: string, fn: (db: Queryable, signal: AbortSignal) => Promise<T>, wait: boolean,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  for (let attempt = 0; !await tryLock(client, lockKey); attempt++) {
    if (!wait) return { acquired: false };
    await keyFreeOrDelay(lockKey, attempt);
  }
  try {
    return { acquired: true, value: await fn(client, new AbortController().signal) };
  } finally {
    let unlocked = false;
    try {
      unlocked = await unlock(client, lockKey);
    } finally {
      if (!unlocked) client.release(new Error(`Session advisory unlock failed for ${lockKey}`));
      keyReleased(lockKey);
    }
  }
}

/** One slot and one connection; `close` returns both, always, in bounded time. */
async function openLockSession(options: NonNullable<Pool["options"]>, depth: number) {
  const releaseSlot = await takeSlot(depth, { ...DEDICATED_LOCK_LIMITS, ...limitsOverride });
  const lifetime = new AbortController();
  let client: Client;
  try {
    // pg-pool keeps `password` non-enumerable, so a spread alone would drop it.
    client = new Client({ ...options, password: options.password, application_name: "rainver-lock" });
  } catch (error) {
    // Unusable options (an unreadable certificate file, say) are refused here, before anything could be closed.
    releaseSlot();
    throw error;
  }
  // The dedicated connection can be idle while the callback performs external
  // work. A dropped connection emits an error even when no query is awaiting
  // a result. Notify session-bound work and skip the now-unnecessary unlock.
  client.on("error", (error) => { lifetime.abort(error); });
  const close = async () => {
    try {
      await within(client.end(), CLOSE_TIMEOUT_MS);
    } catch {
      // A half-open connection never answers the goodbye.
      (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
    } finally {
      releaseSlot();
    }
  };
  try {
    await client.connect();
  } catch (error) {
    await close();
    throw error;
  }
  return { client, signal: lifetime.signal, close };
}

async function within<T>(work: Promise<T>, ms = LOCK_QUERY_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Query read timeout")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function tryLock(client: PoolClient | Client, lockKey: string): Promise<boolean> {
  const result = await client.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS acquired",
    [lockKey],
  );
  return result.rows[0]?.acquired === true;
}

async function unlock(client: PoolClient | Client, lockKey: string): Promise<boolean> {
  const result = await client.query<{ unlocked: boolean }>(
    "SELECT pg_advisory_unlock(hashtextextended($1::text, 0)) AS unlocked",
    [lockKey],
  );
  return result.rows[0]?.unlocked === true;
}

/** Adapt a dedicated pg Client to the shared transaction helper's borrowing
 * contract. The borrowed Queryable joins nested transactions, and releasing
 * it leaves ownership of the connection with the advisory-lock scope. */
function sessionQueryable(owner: Queryable, client: Queryable, signal: AbortSignal): Queryable {
  const query: Queryable["query"] = async (sql, params) => {
    signal.throwIfAborted();
    return client.query(sql, params);
  };
  const session = {
    query,
    async connect() {
      signal.throwIfAborted();
      return inheritDatabaseReadAuthority(owner, { query, release() {} });
    },
  };
  return inheritDatabaseReadAuthority(owner, session);
}
