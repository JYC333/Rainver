import { expect, it } from "vitest";
import { composeDatabaseReadAuthority } from "../src/composition/databaseReadAuthority.js";
import { getDatabaseReadAuthority } from "../src/db/readAuthority.js";
import { operationTransaction } from "../src/db/operationTransaction.js";
import { withTransaction } from "../src/db/tx.js";
import { contentDecisionFromDb } from "../src/modules/access/contentAccessQuery.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(__filename, { composeReadAuthority: false });

it("carries one read authority through each bound checkout and nested operation port", async () => {
  const identity = { spaceId: "missing-space", userId: "missing-user" };

  await withTransaction(db.pool, async tx => {
    expect(getDatabaseReadAuthority(tx)).toBeUndefined();
    await expect(contentDecisionFromDb(tx, identity, "artifact", "missing"))
      .rejects.toThrow("Database read authority has not been composed");
  });

  composeDatabaseReadAuthority(db.pool);
  const authority = getDatabaseReadAuthority(db.pool);
  expect(authority).toBeDefined();
  await withTransaction(db.pool, async tx => {
    const port = operationTransaction(tx);
    const nested = operationTransaction(port.db);
    try {
      expect(getDatabaseReadAuthority(nested.db)).toBe(authority);
      await expect(contentDecisionFromDb(nested.db, identity, "artifact", "missing")).resolves.toBe("deny");
    } finally {
      nested.close();
      port.close();
    }
  });
});
