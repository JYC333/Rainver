import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { loadMigrations, migrate, pendingMaintenance, status } from "../src/db/migrator.js";

const db = useTestDatabase(import.meta.filename, { empty: true });
const chainDir = join(import.meta.dirname, "..", "migrations");
let root: string | undefined;

afterEach(async () => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
  if (db.available) await db.pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public; RESET search_path;");
});

/**
 * The release before 0024 is running on a database migrated through 0023. The
 * default update (`update.sh pull`) and an ordinary `start.sh`/`migrate.sh` ask
 * `maintenance-pending` and stop on exit 10; only `start.sh --maintenance`,
 * which stops the old Server first, passes `--allow-maintenance`.
 */
describe("crossing maintenance migrations from the release before 0024", () => {
  it("is refused to the default update and applied only by the offline path", async (ctx) => {
    if (!db.available) return ctx.skip();
    root = mkdtempSync(join(tmpdir(), "rainver-0024-"));
    const before = join(root, "through-0023");
    mkdirSync(before);
    for (const file of loadMigrations(chainDir).filter((file) => file.version <= "0023")) {
      cpSync(file.path, join(before, `${file.version}_${file.name}.sql`));
    }
    await migrate(db.pool, before);

    const rows = await status(db.pool, chainDir);
    expect(pendingMaintenance(rows).map((row) => `${row.version}_${row.name}`))
      .toEqual(["0024_research_assistant_and_workspace_workflows", "0025_information_notes_and_automation"]);

    // `start.sh --maintenance` then applies them (migrate.sh --allow-maintenance runs `up`).
    await migrate(db.pool, chainDir);
    expect(pendingMaintenance(await status(db.pool, chainDir))).toEqual([]);
  }, 120_000);

  it("does not gate a fresh install, which has no running release to break", async (ctx) => {
    if (!db.available) return ctx.skip();
    expect(pendingMaintenance(await status(db.pool, chainDir))).toEqual([]);
  });
});
