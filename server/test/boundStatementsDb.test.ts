import { afterEach, beforeEach, expect, it } from "vitest";
import { boundStatements, IDLE_GRACE_MS, StepBudgetExceeded, withStatementBudget } from "../src/db/boundStatements.js";
import { operationTransaction } from "../src/db/operationTransaction.js";
import { CLIENT_CHECK_INTERVAL_MS, getDbPool, getOperationAuditPool, IDLE_IN_TRANSACTION_TIMEOUT_MS, withAbandonableRead } from "../src/db/pool.js";
import { withTransaction } from "../src/db/tx.js";
import { bestEffortStep } from "../src/modules/routeUtils/common.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const busy = () => new Error("busy");

beforeEach(async () => {
  if (db.available) await db.pool.query("CREATE TABLE bound_probe(id int PRIMARY KEY, value int); INSERT INTO bound_probe VALUES (1,0)");
});
afterEach(async () => { if (db.available) await db.pool.query("DROP TABLE bound_probe"); });

it("has PostgreSQL release the locks of a bounded transaction that stopped sending", async () => {
  const pool = getDbPool(db.connectionUri);
  const limits = { lockTimeoutMs: 200, statementTimeoutMs: 200, deadlineMs: 300 };
  let locked!: () => void;
  const holding = new Promise<void>(resolve => { locked = resolve; });
  let resume!: () => void;
  const hung = new Promise<void>(resolve => { resume = resolve; });
  const stalled = withTransaction(pool, tx => boundStatements(tx, limits, Date.now() + limits.deadlineMs, busy, async () => {
    await tx.query("UPDATE bound_probe SET value=1 WHERE id=1");
    locked();
    await hung;
    await tx.query("UPDATE bound_probe SET value=2 WHERE id=1");
  }));
  stalled.catch(() => {});
  await holding;
  const startedAt = performance.now();
  // The process never sends another statement: only the server can end this wait.
  await db.pool.query("UPDATE bound_probe SET value=value+10 WHERE id=1");
  expect(performance.now() - startedAt).toBeLessThan(limits.deadlineMs + IDLE_GRACE_MS + 2_000);
  resume();
  await expect(stalled).rejects.toThrow("busy");
  expect((await db.pool.query("SELECT value FROM bound_probe")).rows).toEqual([{ value: 10 }]);
  // The ended connection was discarded and the pool still serves.
  expect((await pool.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
});

it("keeps the bounds inside their transaction; every canonical connection has only the wide idle backstop", async () => {
  const pool = getDbPool(db.connectionUri);
  const settings = "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement, "
    + "(SELECT setting::int FROM pg_settings WHERE name='idle_in_transaction_session_timeout') AS idle";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inside = await boundStatements(client, { lockTimeoutMs: 1_000, statementTimeoutMs: 2_000, deadlineMs: 5_000 }, Date.now() + 5_000, busy,
      async () => (await client.query(settings)).rows[0]);
    expect(inside).toMatchObject({ lock: "1s", statement: "2s" });
    expect(inside.idle).toBeLessThanOrEqual(5_000 + IDLE_GRACE_MS);
    await client.query("COMMIT");
    expect((await client.query(settings)).rows).toEqual([{ lock: "0", statement: "0", idle: IDLE_IN_TRANSACTION_TIMEOUT_MS }]);
  } finally { client.release(); }
  expect((await getOperationAuditPool(db.connectionUri).query(settings)).rows[0].idle).toBe(IDLE_IN_TRANSACTION_TIMEOUT_MS);
  // The instance itself is untouched.
  expect((await db.pool.query(settings)).rows[0].idle).toBe(0);
});

it("ends only the optional step that outlasts its share; the call keeps its own bounds and commits", async () => {
  const pool = getDbPool(db.connectionUri);
  const limits = { lockTimeoutMs: 1_000, statementTimeoutMs: 3_000, deadlineMs: 5_000 };
  const settings = "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement";
  const failures: unknown[] = [];
  let late: Promise<unknown> | undefined;
  await withTransaction(pool, client => boundStatements(client, limits, Date.now() + limits.deadlineMs, busy, async () => {
    // The restricted port a command's domain code holds, not the client the bounds were set on.
    const tx = operationTransaction(client).db;
    await tx.query("UPDATE bound_probe SET value=1 WHERE id=1");
    await bestEffortStep(tx, "slow_step", () => withStatementBudget(tx, 150, async () => {
      await tx.query("UPDATE bound_probe SET value=99 WHERE id=1");
      const slow = tx.query("SELECT pg_sleep(4)");
      late = tx.query("UPDATE bound_probe SET value=98 WHERE id=1");
      late.catch(() => {});
      await slow;
    }), error => failures.push(error));
    await expect(late).rejects.toThrow(StepBudgetExceeded);
    expect((await tx.query(settings)).rows).toEqual([{ lock: "1s", statement: "3s" }]);
    // A step inside its share leaves the call's bounds as they were, too.
    await withStatementBudget(tx, 500, async () => {
      expect((await tx.query<{ statement: string }>(settings)).rows[0]!.statement).toMatch(/^\d+ms$/);
    });
    expect((await tx.query(settings)).rows).toEqual([{ lock: "1s", statement: "3s" }]);
    await tx.query("UPDATE bound_probe SET value=value+1 WHERE id=1");
  }));
  expect(failures).toEqual([expect.any(StepBudgetExceeded)]);
  expect((await db.pool.query("SELECT value FROM bound_probe")).rows).toEqual([{ value: 2 }]);
});

it("stops the statement of a reader who left, and gives the pool a fresh connection", async () => {
  const pool = getDbPool(db.connectionUri);
  const running = async () => (await db.pool.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND state='active' AND query='SELECT pg_sleep(30)'")).rows[0].n as number;
  const gone = new AbortController();
  const read = withAbandonableRead(pool, gone.signal, client => client.query("SELECT pg_sleep(30)"));
  read.catch(() => {});
  await expect.poll(running).toBe(1);
  gone.abort();
  await expect(read).rejects.toThrow();
  await expect.poll(running, { timeout: CLIENT_CHECK_INTERVAL_MS + 3_000 }).toBe(0);
  expect(await withAbandonableRead(pool, new AbortController().signal, async client => (await client.query("SELECT 1 AS ok")).rows)).toEqual([{ ok: 1 }]);
  await expect(withAbandonableRead(pool, gone.signal, async () => 1)).rejects.toThrow();
});
