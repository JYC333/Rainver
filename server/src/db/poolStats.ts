import type { Pool } from "pg";

/** Upper bounds (ms) of the acquisition-latency buckets; a last bucket holds everything slower. */
export const ACQUIRE_BUCKETS_MS = [1, 5, 25, 100, 500, 1_000, 5_000] as const;

export interface AcquireWindow {
  acquired: number;
  failed: number;
  max_ms: number;
  mean_ms: number;
  /** Counts per `ACQUIRE_BUCKETS_MS` bound, then the overflow bucket. */
  buckets: number[];
}

interface Counters { acquired: number; failed: number; maxMs: number; sumMs: number; buckets: number[] }
const fresh = (): Counters => ({ acquired: 0, failed: 0, maxMs: 0, sumMs: 0, buckets: new Array<number>(ACQUIRE_BUCKETS_MS.length + 1).fill(0) });
const counters = new WeakMap<object, Counters>();

function record(pool: object, startedAt: number, ok: boolean): void {
  const current = counters.get(pool);
  if (!current) return;
  const ms = performance.now() - startedAt;
  if (ok) current.acquired++; else current.failed++;
  current.sumMs += ms;
  if (ms > current.maxMs) current.maxMs = ms;
  const bucket = ACQUIRE_BUCKETS_MS.findIndex(bound => ms <= bound);
  current.buckets[bucket < 0 ? ACQUIRE_BUCKETS_MS.length : bucket]!++;
}

/**
 * Times every checkout of `pool` (`pool.query` checks out through `connect`
 * too) into fixed-size counters. The caller's client, error, promise and
 * callback are the pool's own; only durations are kept.
 */
export function measureAcquisition(pool: Pool): void {
  counters.set(pool, fresh());
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as { connect: unknown }).connect = (callback?: (...args: unknown[]) => void): unknown => {
    const startedAt = performance.now();
    if (callback) {
      return connect((...args: unknown[]) => {
        record(pool, startedAt, !args[0]);
        callback(...args);
      });
    }
    const checkout = connect() as Promise<unknown>;
    checkout.then(() => record(pool, startedAt, true), () => record(pool, startedAt, false));
    return checkout;
  };
}

/** The checkouts since the previous call; reading starts a new window. */
export function takeAcquireWindow(pool: Pool): AcquireWindow {
  const current = counters.get(pool) ?? fresh();
  if (counters.has(pool)) counters.set(pool, fresh());
  const total = current.acquired + current.failed;
  return {
    acquired: current.acquired,
    failed: current.failed,
    max_ms: Math.round(current.maxMs),
    mean_ms: total ? Math.round(current.sumMs / total * 10) / 10 : 0,
    buckets: current.buckets,
  };
}
