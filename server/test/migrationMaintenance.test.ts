import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMigrations, requiresMaintenance } from "../src/db/migrator.js";

/**
 * A migration that removes something the running release still reads cannot be
 * applied by an ordinary start or a UI update — it would break the server
 * that is running while it runs (ADR 0016 §10). The marker is what
 * both callers key on, so it is pinned here rather than only in a shell script.
 */
describe("maintenance-only migrations", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "rainver-migrations-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("recognises the marker only as its own line near the top", () => {
    expect(requiresMaintenance("-- rainver:maintenance\nDROP TABLE x;")).toBe(true);
    expect(requiresMaintenance("-- notes\n\n  -- rainver:maintenance  \nDROP TABLE x;")).toBe(true);
    // Not a marker: a mention inside other text would let a comment about the
    // mechanism turn an ordinary migration into an offline one.
    expect(requiresMaintenance("-- see -- rainver:maintenance for why\nDROP TABLE x;")).toBe(false);
    expect(requiresMaintenance("ALTER TABLE x ADD COLUMN y text;")).toBe(false);
  });

  it("does not scan the whole file, so a late mention cannot flip a migration", () => {
    const late = `${"-- filler\n".repeat(30)}-- rainver:maintenance\n`;
    expect(requiresMaintenance(late)).toBe(false);
  });

  it("keeps the baseline ordinary and marks migrations that require stopped writers", () => {
    const chain = loadMigrations(join(import.meta.dirname, "..", "migrations"));
    expect(chain[0]).toMatchObject({ version: "0000", name: "baseline" });
    // 0004 drops the capability tables a pre-0004 release still reads, so it,
    // the problem-model cutover/ACL repair and the marker drop require stopped writers;
    // 0010 renames space_invitations, which the previous release still reads;
    // 0017 retains former 0020, which drops the (host_id, commit) key the previous release's claim names in
    // ON CONFLICT, and its backfill must see no older server claiming meanwhile.
    // Consolidated 0019 retains the former 0020 standard-Agent cutover marker; old writers must stop.
    // Consolidated 0020 rewrites stored task collaborations and Gmail grant constraints.
    // 0022 renames Agent Role provenance columns still used by the previous release.
    // 0023 retires the Prompt Registry assets used for creating Roles on the previous release.
    // 0024 drops imported-history summaries used by earlier servers.
    // Its former 0033 step rekeys Room scope revisions the previous app still writes with its own key.
    // Its former 0034 step rekeys Host output uploads: the previous Server's upload writers must be stopped,
    // and its daemons (below the 0.4.11 floor) must not replay delivery copies afterwards.
    // Consolidated 0025 retains four maintenance steps:
    // 0031 drops the retired relay table still used by the previous Browser connector.
    // 0049 retires every pre-upgrade user automation task once; the previous Server must not recreate one meanwhile.
    // 0056 drops the Project monitoring pointer used by the previous release.
    // 0059 compacts Session receipts that the old reader still expects in full.
    expect(chain.filter((migration) => requiresMaintenance(migration.sql)).map((migration) => migration.version))
      .toEqual(["0004", "0009", "0010", "0017", "0019", "0020", "0022", "0023", "0024", "0025"]);
    expect(chain[0]!.sql).not.toContain("cli_credential_profiles");
    expect(chain[0]!.sql).toContain('CREATE TABLE "auth_accounts"');
    expect(chain[0]!.sql).toContain('CREATE TABLE "registration_intents"');
    expect(chain[0]!.sql).not.toContain('CREATE TABLE "auth_action_tokens"');
  });

  it("reports the flag through the status the CLI prints", async () => {
    await writeFile(join(dir, "0001_ordinary.sql"), "ALTER TABLE x ADD COLUMN y text;\n");
    await writeFile(join(dir, "0002_offline.sql"), "-- rainver:maintenance\nDROP TABLE x;\n");
    expect(loadMigrations(dir).map((file) => requiresMaintenance(file.sql))).toEqual([false, true]);
  });
});
