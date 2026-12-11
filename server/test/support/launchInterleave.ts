import type { Pool, PoolClient } from "pg";
import { vi } from "vitest";
import type { ServerConfig } from "../../src/config.js";

/**
 * Runs `inside` on the launch's own connection right after its first
 * statement matching `after`, committing on another connection (`other`): a
 * change that lands while the launch's transaction is open. Returns how many
 * REPEATABLE READ transactions were opened (one per launch attempt) and the
 * SQLSTATE of every statement that failed on them (`failures`). `observe`, when given, sees every statement that
 * succeeded on them with its values and result: a probe of what the launch actually read.
 */
export async function interleaveLaunch<T>(
  config: ServerConfig, other: Pool, after: RegExp, inside: (other: Pool, index: number) => Promise<void>, act: () => Promise<T>, times = 1,
  observe?: (text: string, values: unknown, result: { rows?: unknown[] }) => void,
) {
  // The concurrent writer uses the file's own pool: the launch holds clients of the server's pool while it waits.
  const { dbPool } = await import("../../src/modules/routeUtils/common.js");
  const pool = dbPool(config);
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  const patched: PoolClient[] = [];
  let fired = 0, begins = 0;
  const failures: string[] = [];
  // Only a transaction's own checkout is watched; the pool's callback checkouts (`pool.query`) pass through.
  const spy = vi.spyOn(pool, "connect").mockImplementation(((...args: unknown[]) => {
    if (args.length) return connect(...args);
    return (async () => {
      const client = await (connect() as Promise<PoolClient>);
      if (patched.includes(client)) return client;
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        const [text] = args;
        // A callback-style call (the driver's own) passes straight through.
        if (typeof args[args.length - 1] === "function") return query(...args);
        return (async () => {
          if (typeof text === "string" && /^BEGIN ISOLATION LEVEL REPEATABLE READ/.test(text)) begins++;
          const result = await (query(...args) as Promise<unknown>).catch((error: { code?: string }) => {
            failures.push(error?.code ?? "unknown");
            throw error;
          });
          if (observe && typeof text === "string") observe(text, args[1], result as { rows?: unknown[] });
          if (fired < times && typeof text === "string" && after.test(text)) await inside(other, fired++);
          return result;
        })();
      };
      patched.push(client);
      return client;
    })();
  }) as never);
  try {
    return { result: await act(), begins, fired, failures };
  } finally {
    spy.mockRestore();
    for (const client of patched) delete (client as unknown as { query?: unknown }).query;
  }
}
