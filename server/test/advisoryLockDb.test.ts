import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __setDedicatedLockLimitsForTests, dedicatedLockConnections, DedicatedLockCapacityError,
  tryWithDedicatedSessionAdvisoryLock, tryWithSessionBoundAdvisoryLock, withDedicatedSessionAdvisoryLock,
} from "../src/db/advisoryLock.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { max: 4 });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const lockBackends = async () => (await db.pool.query<{ pid: number }>(
  "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='rainver-lock'")).rows;
/** A holder the test releases. */
async function hold(key: string) {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const holding = new Promise<void>(resolve => { entered = resolve; });
  const done = withDedicatedSessionAdvisoryLock(db.pool, key, async () => { entered(); await released; });
  await holding;
  return { release: async () => { release(); await done; } };
}

afterEach(() => {
  __setDedicatedLockLimitsForTests(null);
  vi.restoreAllMocks();
  expect(dedicatedLockConnections()).toMatchObject({ open: 0, waiting: 0, key_waiting: 0 });
});

describe("dedicated advisory lock connections", () => {
  it("never holds more connections than its budget, and serves everyone in turn", async () => {
    __setDedicatedLockLimitsForTests({ outermost: 2 });
    let running = 0, most = 0, mostBackends = 0;
    const results = await Promise.all(Array.from({ length: 7 }, (_, index) =>
      tryWithDedicatedSessionAdvisoryLock(db.pool, `budget:${index}`, async () => {
        most = Math.max(most, ++running);
        mostBackends = Math.max(mostBackends, (await lockBackends()).length);
        await pause(20);
        running--;
        return index;
      })));
    expect(results).toEqual(Array.from({ length: 7 }, (_, value) => ({ acquired: true, value })));
    expect(most).toBe(2);
    expect(mostBackends).toBeLessThanOrEqual(2);
  });

  it("does not deadlock when every outer holder needs an inner lock", async () => {
    __setDedicatedLockLimitsForTests({ outermost: 3, nested: 1, waitMs: 5_000 });
    let outer = 0;
    let allIn!: () => void;
    const full = new Promise<void>(resolve => { allIn = resolve; });
    const run = (index: number) => tryWithDedicatedSessionAdvisoryLock(db.pool, `outer:${index}`, async () => {
      if (++outer === 3) allIn();
      await full;
      return tryWithDedicatedSessionAdvisoryLock(db.pool, `inner:${index}`, () =>
        tryWithDedicatedSessionAdvisoryLock(db.pool, `innermost:${index}`, async () => index));
    });
    expect(await Promise.all([0, 1, 2].map(run))).toEqual([0, 1, 2].map(value => (
      { acquired: true, value: { acquired: true, value: { acquired: true, value } } })));
  });

  it("counts work that outlives its holder as outermost again", async () => {
    __setDedicatedLockLimitsForTests({ outermost: 1, nested: 4, waitMs: 60 });
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let detached!: Promise<unknown>;
    await withDedicatedSessionAdvisoryLock(db.pool, "parent", async () => {
      detached = started.then(() => tryWithDedicatedSessionAdvisoryLock(db.pool, "detached", async () => "ran"));
      detached.catch(() => {});
    });
    const holder = await hold("occupies the outermost slot");
    start();
    await expect(detached).rejects.toBeInstanceOf(DedicatedLockCapacityError);
    await holder.release();
  });

  it("answers acquired:false only for a held lock; no free connection is an error and runs nothing", async () => {
    const holder = await hold("held");
    const work = vi.fn(async () => "ran");
    expect(await tryWithDedicatedSessionAdvisoryLock(db.pool, "held", work)).toEqual({ acquired: false });
    __setDedicatedLockLimitsForTests({ outermost: 1, waitMs: 30 });
    await expect(tryWithDedicatedSessionAdvisoryLock(db.pool, "free", work)).rejects.toMatchObject({ code: "53300" });
    expect(work).not.toHaveBeenCalled();
    await holder.release();
    expect(await tryWithDedicatedSessionAdvisoryLock(db.pool, "held", work)).toEqual({ acquired: true, value: "ran" });
  });

  it("waits for a busy key without holding a connection or reconnecting in a tight loop", async () => {
    const holder = await hold("busy");
    const connects = vi.spyOn(Client.prototype, "connect");
    let entered = false;
    const waiter = withDedicatedSessionAdvisoryLock(db.pool, "busy", async () => { entered = true; });
    try {
      await pause(700);
      // Every 10 ms would be some seventy connections by now.
      expect(connects.mock.calls.length).toBeLessThan(12);
      // Between its brief tries only the holder is connected.
      await vi.waitFor(async () => {
        expect(dedicatedLockConnections()).toMatchObject({ open: 1, key_waiting: 1 });
        expect(await lockBackends()).toHaveLength(1);
      }, { timeout: 5_000 });
      expect(entered).toBe(false);
    } finally { await holder.release(); }
    // The local release woke it; it does not sit out its delay.
    expect(dedicatedLockConnections().key_waiting).toBe(0);
    await waiter;
    expect(entered).toBe(true);
  });

  it("waits for a holder in another process", async () => {
    const other = await db.pool.connect();
    try {
      await other.query("SELECT pg_advisory_lock(hashtextextended('foreign',0))");
      let entered = false;
      const waiter = withDedicatedSessionAdvisoryLock(db.pool, "foreign", async () => { entered = true; });
      await pause(100);
      expect(entered).toBe(false);
      await other.query("SELECT pg_advisory_unlock(hashtextextended('foreign',0))");
      await waiter;
      expect(entered).toBe(true);
    } finally { other.release(); }
  });

  it("returns the connection after a thrown callback, a killed session and a refused connection", async () => {
    __setDedicatedLockLimitsForTests({ outermost: 1, waitMs: 2_000 });
    await expect(withDedicatedSessionAdvisoryLock(db.pool, "throws", async () => { throw new Error("work failed"); }))
      .rejects.toThrow("work failed");
    let aborted = false;
    await expect(tryWithSessionBoundAdvisoryLock(db.pool, "killed", async (session, signal) => {
      await db.pool.query("SELECT pg_terminate_backend($1)", [(await lockBackends())[0]!.pid]);
      await vi.waitUntil(() => signal.aborted);
      aborted = true;
      await session.query("SELECT 1");
    })).rejects.toThrow();
    expect(aborted).toBe(true);
    const unreachable = new Pool({ host: "127.0.0.1", port: 1, connectionTimeoutMillis: 500 });
    await expect(tryWithDedicatedSessionAdvisoryLock(unreachable, "refused", async () => {})).rejects.toMatchObject({ code: "ECONNREFUSED" });
    await unreachable.end();
    // Options the driver itself refuses fail before a connection exists; the slot still comes back.
    const unusable = new Pool({ connectionString: db.connectionUri });
    Object.defineProperty(unusable.options, "ssl", { get() { throw new Error("unreadable certificate"); }, enumerable: true });
    await expect(tryWithDedicatedSessionAdvisoryLock(unusable, "unusable", async () => {})).rejects.toThrow("unreadable certificate");
    await unusable.end();
    expect(await tryWithDedicatedSessionAdvisoryLock(db.pool, "throws", async () => "free")).toEqual({ acquired: true, value: "free" });
  });

  it("keeps finished work's result when the lock session dies before the unlock", async () => {
    const key = randomUUID();
    const result = await withDedicatedSessionAdvisoryLock(db.pool, key, async () => {
      // The termination may still be unread on the lock session's socket when the work returns.
      await db.pool.query("SELECT pg_terminate_backend($1)", [(await lockBackends())[0]!.pid]);
      return "done";
    });
    expect(result).toBe("done");
  });
});
