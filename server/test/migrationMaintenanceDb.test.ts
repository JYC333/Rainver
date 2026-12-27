import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { pendingMaintenance, status } from "../src/db/migrator.js";

const db = useTestDatabase(import.meta.filename, { empty: true });
const chainDir = join(import.meta.dirname, "..", "migrations");

afterEach(async () => {
  if (db.available) await db.pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public; RESET search_path;");
});

describe("maintenance migrations", () => {
  it("does not gate a fresh install, which has no running release to break", async (ctx) => {
    if (!db.available) return ctx.skip();
    expect(pendingMaintenance(await status(db.pool, chainDir))).toEqual([]);
  });
});
