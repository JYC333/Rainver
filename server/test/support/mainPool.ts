import type { Pool, PoolClient } from "pg";
import { MAIN_POOL_ADMISSION, runAsWork } from "../../src/db/admission.js";

export interface HeldMainPool { clients: PoolClient[]; release(): void }

/**
 * Fills the server's main pool as real load does, within admission's rules: ordinary work holds its share and
 * critical work the rest, until `roomFor` more callers of any class can take one connection each (none by default).
 * One that wants a second connection then finds none, whether or not it runs as a unit. Plain `Promise.all` over the
 * pool's size waits for its own last checkouts and strands those it got; here everything taken is returned if any
 * checkout fails.
 */
export async function holdMainPool(pool: Pool, { roomFor = 0 }: { roomFor?: number } = {}): Promise<HeldMainPool> {
  const clients: PoolClient[] = [];
  const release = () => { for (const client of clients.splice(0)) client.release(); };
  const take = async () => { clients.push(await pool.connect()); };
  const { criticalReserve } = MAIN_POOL_ADMISSION;
  // The last ordinary connection is only for a unit that holds one already, so with room left critical work takes it.
  let ordinary = pool.options.max - criticalReserve - (roomFor && roomFor + 1);
  const critical = pool.options.max - roomFor - ordinary;
  try {
    for (let index = 0; index < critical; index++) await runAsWork("critical", take);
    if (ordinary % 2) { await runAsWork("ordinary", take); ordinary--; }
    for (; ordinary > 0; ordinary -= 2) await runAsWork("ordinary", async () => { await take(); await take(); });
  } catch (error) { release(); throw error; }
  return { clients, release };
}
