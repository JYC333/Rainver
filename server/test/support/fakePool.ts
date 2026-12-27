import type { Pool } from "pg";
import { composeDatabaseReadPort } from "../../src/composition/databaseReadAuthority.js";
import type { Queryable } from "../../src/modules/routeUtils/common.js";

type FakePool = Queryable & { connect?: () => Promise<Queryable> };

/**
 * A fake database standing in for `getDbPool()`. The app shell binds the read
 * authority to that pool and to each client the pool's `acquire` event reports;
 * a fake emits no events, so its clients are bound as they are handed out.
 */
export function fakeDbPool(fake: FakePool): Pool {
  const connect = fake.connect?.bind(fake);
  return composeDatabaseReadPort(Object.assign(fake, {
    on: () => fake,
    ...(connect && { connect: async () => composeDatabaseReadPort(await connect()) }),
  })) as unknown as Pool;
}
