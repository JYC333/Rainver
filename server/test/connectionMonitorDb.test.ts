import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { withDedicatedSessionAdvisoryLock } from "../src/db/advisoryLock.js";
import { blockingChains, sampleConnections, startConnectionMonitor } from "../src/db/connectionMonitor.js";
import { runOperationWork } from "../src/db/operationTransaction.js";
import { closeDbPool, getDbPool, getMonitorPool, openPools } from "../src/db/pool.js";
import { rollBackAndRelease, waitForBlockedBy } from "./support/lockWait.js";
import { holdMainPool } from "./support/mainPool.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { max: 6 });
const SECRET = "PRIVATE_NOTE_TEXT_4711";
const limits = { intervalMs: 10, longTransactionMs: 1, idleTransactionMs: 1, slowAcquireMs: 1_000, waiters: 50, roots: 5, repeatEvery: 10 };
const monitorBackends = async () => (await db.pool.query(
  "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='rainver-monitor'")).rows.length;

describe("blocking chains", () => {
  it("measures the longest route, counts each root's waiters through others, and ends on a cycle", () => {
    const chain = blockingChains([{ pid: 2, blockers: [1] }, { pid: 3, blockers: [2] }, { pid: 4, blockers: [3, 1] }]);
    expect(chain.longest).toBe(3);
    // The order waiters are listed in does not matter.
    expect(blockingChains([{ pid: 4, blockers: [1, 3] }, { pid: 3, blockers: [2] }, { pid: 2, blockers: [1] }]).longest).toBe(3);
    expect([...chain.roots]).toEqual([[1, 3]]);
    expect(blockingChains([{ pid: 1, blockers: [2] }, { pid: 2, blockers: [1] }]).roots.size).toBe(0);
  });
});

describe("connection monitor", () => {
  it("still samples with the pool exhausted, and reports its queue, the lock connections and the blocking chain without content", async () => {
    await db.pool.query("CREATE TABLE monitor_probe(id int PRIMARY KEY, note text); INSERT INTO monitor_probe VALUES (1,'x'),(2,'x')");
    const pool = getDbPool(db.connectionUri);
    const { clients: held } = await holdMainPool(pool);
    const queued = [pool.query("SELECT 1"), pool.connect().then(client => client.release())];
    const [root, middle, last] = held as [PoolClient, PoolClient, PoolClient];
    const pid = async (client: PoolClient) => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    try {
      await root.query("BEGIN");
      await root.query(`UPDATE monitor_probe SET note='${SECRET}' WHERE id=1`);
      await middle.query("BEGIN");
      await middle.query("UPDATE monitor_probe SET note=$1 WHERE id=2", [SECRET]);
      const [rootPid, middlePid] = [await pid(root), await pid(middle)];
      const waiting = [middle.query("UPDATE monitor_probe SET note=$1 WHERE id=1", [SECRET])];
      await waitForBlockedBy(db.pool, rootPid);
      waiting.push(last.query("UPDATE monitor_probe SET note=$1 WHERE id=2", [SECRET]));
      await waitForBlockedBy(db.pool, middlePid);

      const sample = await withDedicatedSessionAdvisoryLock(db.pool, SECRET, () => sampleConnections(db.connectionUri, limits));
      expect(sample.pools.find(entry => entry.pool === "main")).toMatchObject({ total: 20, idle: 0, waiting: 2, acquire: { acquired: 20, failed: 0 } });
      expect(sample.locks).toMatchObject({ open: 1, waiting: 0 });
      expect(sample.database_error).toBeNull();
      expect(sample.database).toMatchObject({
        lock_connections: 1, idle_transactions: 1,
        blocking: { blocked: 2, truncated: false, longest_chain: 2, roots: [{ pid: rootPid, application: "rainver-main", state: "idle in transaction", blocks: 2 }] },
      });
      expect(sample.database!.long_transactions).toBeGreaterThanOrEqual(2);
      const text = JSON.stringify(sample);
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(/UPDATE|SELECT|monitor_probe/);

      await root.query("ROLLBACK");
      await waiting[0];
      await middle.query("ROLLBACK");
      await waiting[1];
    } finally {
      for (const client of held) await rollBackAndRelease(client);
      await Promise.all(queued);
    }
    // The window restarts at each sample: only the two queued checkouts are new.
    const next = await sampleConnections(db.connectionUri, limits);
    const main = next.pools.find(entry => entry.pool === "main")!;
    expect(main).toMatchObject({ waiting: 0, acquire: { acquired: 2, failed: 0 } });
    expect(main.acquire.buckets.reduce((sum, count) => sum + count, 0)).toBe(2);
  });

  it("times the wait for the lock, not the statement that met it", async () => {
    await db.pool.query("CREATE TABLE wait_probe(id int PRIMARY KEY); INSERT INTO wait_probe VALUES (1)");
    const holder = await db.pool.connect(), waiter = await db.pool.connect();
    try {
      const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM wait_probe FOR UPDATE");
      const started = Date.now();
      const waiting = waiter.query("WITH busy AS MATERIALIZED (SELECT pg_sleep(1.5)) SELECT 1 FROM busy, LATERAL (SELECT id FROM wait_probe FOR UPDATE) held");
      await waitForBlockedBy(db.pool, pid);
      const { database } = await sampleConnections(db.connectionUri, limits);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThan(1_400);
      expect(database!.blocking.blocked).toBe(1);
      // Everything since the statement began, less the second and a half it was working.
      expect(database!.blocking.longest_wait_ms).toBeLessThanOrEqual(elapsed - 1_400);
      await holder.query("ROLLBACK");
      await waiting;
    } finally { await rollBackAndRelease(holder); waiter.release(); }
  });

  it("opens nothing from inside core-owned operation work", async () => {
    await runOperationWork(async () => {
      expect(() => getMonitorPool(db.connectionUri)).toThrow("operation work");
      expect(() => openPools(db.connectionUri)).toThrow("operation work");
    });
  });

  it("leaves checkouts as the pool made them, and counts a refused one", async () => {
    const pool = getDbPool(db.connectionUri);
    await sampleConnections(db.connectionUri, limits);
    await expect(pool.query("SELECT broken syntax here")).rejects.toMatchObject({ code: "42601" });
    await new Promise<void>((resolve, reject) => pool.connect((error, client, release) => {
      if (error || !client) return reject(error);
      release();
      resolve();
    }));
    await closeDbPool(db.connectionUri);
    const unreachable = "postgres://nobody@127.0.0.1:1/none";
    await expect(getDbPool(unreachable).query("SELECT 1")).rejects.toMatchObject({ code: "ECONNREFUSED" });
    const sample = await sampleConnections(unreachable, limits);
    expect(sample).toMatchObject({ database: null, database_error: "unavailable", pools: [{ pool: "main", acquire: { acquired: 0, failed: 1 } }] });
    await closeDbPool(unreachable);
  });

  it("runs one sample at a time on one connection, warns once per state, and stops for good", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const holder = await db.pool.connect();
    const monitor = startConnectionMonitor(db.connectionUri, log, { ...limits, repeatEvery: 1_000 });
    try {
      await vi.waitUntil(() => monitor.latest() !== null);
      expect(log.warn).not.toHaveBeenCalled();
      await holder.query("BEGIN");
      await holder.query(`SELECT '${SECRET}'`);
      await vi.waitUntil(() => log.warn.mock.calls.length > 0);
      // Several more samples pass while the condition lasts.
      for (let samples = 0, seen = monitor.latest(); samples < 4; samples++) {
        await vi.waitUntil(() => monitor.latest() !== seen);
        seen = monitor.latest();
      }
      expect(await monitorBackends()).toBe(1);
      expect(log.warn.mock.calls.length).toBeLessThanOrEqual(2);
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain(SECRET);
      await holder.query("ROLLBACK");
      await vi.waitUntil(() => log.info.mock.calls.length > 0);
    } finally {
      await rollBackAndRelease(holder);
      await monitor.stop();
    }
    const last = monitor.latest();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(monitor.latest()).toBe(last);
    await closeDbPool(db.connectionUri);
    await vi.waitUntil(async () => await monitorBackends() === 0);
  });
});
