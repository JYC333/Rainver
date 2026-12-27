import type { Pool } from "pg";
import { __setDedicatedLockLimitsForTests, withDedicatedSessionAdvisoryLock } from "../../src/db/advisoryLock.js";

/**
 * Fills this process's dedicated lock connections at one level with a real
 * holder, so the next lock taken there finds none within `waitMs`. The key is
 * no one else's: work refused meanwhile was refused for capacity alone.
 * Call the result to free the level and restore the normal budgets.
 */
export async function saturateLockConnections(pool: Pool, level: "outermost" | "nested"): Promise<() => Promise<void>> {
  let free!: () => void, filled!: () => void;
  const released = new Promise<void>(resolve => { free = resolve; });
  const holding = new Promise<void>(resolve => { filled = resolve; });
  const hold = () => withDedicatedSessionAdvisoryLock(pool, "test:saturation:held", async () => { filled(); await released; });
  const done = level === "outermost" ? hold() : withDedicatedSessionAdvisoryLock(pool, "test:saturation:outer", hold);
  await Promise.race([holding, done]);
  __setDedicatedLockLimitsForTests({ [level]: 1, waitMs: 50 });
  return async () => {
    __setDedicatedLockLimitsForTests(null);
    free();
    await done;
  };
}
