import { composeDatabaseReadAuthority, composeServerDatabaseReadAuthority } from "../../src/composition/databaseReadAuthority.js";
import { Pool } from "pg";
import { closeDbPool } from "../../src/db/pool.js";
import { setAuthRuntimeForComposition } from "../../src/modules/auth/identity.js";
import { runFinalizationReconcilerRegistry } from "../../src/modules/runs/finalizationReconcilerRegistry.js";
import { afterAll, beforeAll, beforeEach } from "vitest";
import {
  getTestPostgres,
  isTestPostgresUnavailableError,
  type TestPostgresDatabase,
} from "./sharedPostgres.js";

export interface TestDatabase {
  /**
   * False when the shared container could not be reached. Every test in the
   * file is then reported skipped; a hook that touches the pool still guards
   * on this, because a hook cannot be skipped.
   */
  readonly available: boolean;
  /** The file's pool. Throws if the database is unavailable — check `available` first. */
  readonly pool: Pool;
  /** Connection string for code that builds its own client, such as `buildModuleServer` configs. */
  readonly connectionUri: string;
  /** Whether other database tests are kept out: only ever true for a `wholeMachine` file. */
  readonly alone: boolean;
}

/**
 * A real-Postgres database for this test file: cloned from the migrated
 * template in `beforeAll`, dropped in `afterAll`, with the shared skip path
 * when the container is unreachable. Call it at module scope, before any
 * `beforeAll` of your own that needs the pool.
 *
 * Only an unavailable container or a connection error turns into a skip;
 * every other setup error is rethrown so it fails the suite.
 */
export function useTestDatabase(
  fileUrl: string,
  options: {
    max?: number; empty?: boolean; searchPath?: string;
    /** Set false only to test the read-authority binding on this fixture pool. */
    composeReadAuthority?: boolean;
    /** A load test: waits until no other database test file runs, and keeps them out (`machineTurn.ts`). */
    wholeMachine?: boolean;
  } = {},
): TestDatabase {
  let container: TestPostgresDatabase | undefined;
  let pool: Pool | undefined;
  let available = false;

  beforeAll(async () => {
    try {
      container = await getTestPostgres(fileUrl, { empty: options.empty, wholeMachine: options.wholeMachine });
      pool = new Pool({
        connectionString: container.getConnectionUri(),
        max: options.max ?? 3,
        options: options.searchPath ? `-c search_path=${options.searchPath}` : undefined,
      });
      if (options.composeReadAuthority !== false) composeDatabaseReadAuthority(pool);
      composeServerDatabaseReadAuthority(container.getConnectionUri());
      // `pool.end()` sends each idle client a graceful Terminate; `stop()`
      // then kills the backends. A client whose Terminate is still in flight
      // sees FATAL 57P01 from that kill and emits it as an error, which
      // Vitest 4 would count as an unhandled error after the tests passed.
      pool.on("error", () => undefined);
      available = true;
    } catch (error) {
      if (!isTestPostgresUnavailableError(error) || process.env.REQUIRE_TEST_POSTGRES === "true") throw error;
      const name = fileUrl.split("/").pop()?.replace(/\.test\.ts$/, "") ?? fileUrl;
      console.warn(`[${name}] skipped — Docker/Postgres unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  // An unreachable container reports each test as skipped, rather than
  // letting a body that returns early report a pass. CI sets
  // REQUIRE_TEST_POSTGRES, which fails the run in global setup instead.
  beforeEach((context) => {
    if (!available) context.skip();
  });

  afterAll(async () => {
    // Shared Vitest workers keep modules between files. Composition-owned
    // services must not retain this file's connection after its DB is dropped.
    setAuthRuntimeForComposition(null);
    runFinalizationReconcilerRegistry.__resetForTests();
    await pool?.end();
    // Services under test reach the same database through `getDbPool`;
    // its cached pool would block the DROP behind `stop()`.
    if (container) await closeDbPool(container.getConnectionUri());
    await container?.stop();
  });

  return {
    get alone() {
      return container?.alone ?? false;
    },
    get available() {
      return available;
    },
    get pool() {
      if (!pool) throw new Error("test database is unavailable; guard with `if (!db.available) return`");
      return pool;
    },
    get connectionUri() {
      if (!container) throw new Error("test database is unavailable; guard with `if (!db.available) return`");
      return container.getConnectionUri();
    },
  };
}
