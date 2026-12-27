import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { queryableState } from "../src/db/transactionState.js";
import { bestEffortStep, withScanSettings, type Queryable } from "../src/modules/routeUtils/common.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const seqscan = async (on: Queryable) => (await on.query<{ setting: string }>("SELECT current_setting('enable_seqscan') AS setting")).rows[0]!.setting;
const OFF = { enable_seqscan: "off" };

/** Every statement PostgreSQL refused while `work` ran: each is an ERROR in its log. */
async function refused(work: () => Promise<unknown>): Promise<string[]> {
  const query = pg.Client.prototype.query, failed: string[] = [];
  using _spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const sent = Reflect.apply(query, this, args) as unknown;
    if (sent instanceof Promise) sent.catch(() => failed.push(String(args[0])));
    return sent;
  } as typeof query);
  await work();
  return failed;
}

async function onClient(work: (client: pg.PoolClient) => Promise<void>) {
  const client = await db.pool.connect();
  try { await work(client); } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

describe("a read under its own planner settings", () => {
  it("has them for itself alone, on a pool, an idle client and in a transaction, and sends nothing PostgreSQL refuses", async ctx => {
    if (!db.available) return ctx.skip();
    expect(await refused(async () => {
      expect(await withScanSettings(db.pool, OFF, seqscan)).toBe("off");
      expect(await seqscan(db.pool)).toBe("on");
      await onClient(async client => {
        expect(await withScanSettings(client, OFF, seqscan)).toBe("off");
        expect(await seqscan(client)).toBe("on");
        expect(queryableState(client)).toBe("idle_client");
        await client.query("BEGIN");
        expect(await withScanSettings(client, OFF, seqscan)).toBe("off");
        expect(await seqscan(client)).toBe("on");
        expect(queryableState(client)).toBe("transaction");
      });
    })).toEqual([]);
  });

  it("fails with the read's own error, and leaves the caller's transaction and settings as they were", async ctx => {
    if (!db.available) return ctx.skip();
    const wrong = (tx: Queryable) => tx.query("SELECT 1 / 0");
    await expect(withScanSettings(db.pool, OFF, wrong)).rejects.toThrow("division by zero");
    await onClient(async client => {
      await expect(withScanSettings(client, OFF, wrong)).rejects.toThrow("division by zero");
      expect([queryableState(client), await seqscan(client)]).toEqual(["idle_client", "on"]);
      await client.query("BEGIN");
      await expect(withScanSettings(client, OFF, wrong)).rejects.toThrow("division by zero");
      expect([queryableState(client), await seqscan(client)]).toEqual(["transaction", "on"]);
      // Even when the settings can no longer be undone.
      await expect(withScanSettings(client, OFF, async tx => { await tx.query("ROLLBACK"); throw new Error("the read's own"); })).rejects.toThrow("the read's own");
    });
  });
});

describe("a step whose failure its caller handles", () => {
  it("asks an idle client for no savepoint", async ctx => {
    if (!db.available) return ctx.skip();
    await onClient(async client => {
      expect(await refused(() => bestEffortStep(client, "step", () => client.query("SELECT 1"), error => { throw error; }))).toEqual([]);
    });
  });
});
