import { developerMigrationSql } from "./projectWorkDocsReleaseMigration.js";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Pool } from "pg";
import { loadConfig, type ServerConfig } from "../../src/config.js";
import { withTransaction } from "../../src/db/tx.js";
import { prepareOlderOriginals } from "../../src/modules/files/contentVerification.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./domainSeeds.js";
import { sha256 } from "./fileWorld.js";
import type { TestDatabase } from "./testDatabase.js";

/** The migration that joins what is left of the originals from before files. */
const JOIN_SQL = developerMigrationSql("0049_stored_originals_without_path.sql");

/** A Space with originals as the build before files left them: an Artifact with a `storage_path`, and captures that name it. */
export type SavedOriginals = Awaited<ReturnType<typeof savedOriginals>>;

export async function savedOriginals(database: TestDatabase) {
  const db: Pool = database.pool, home = await mkdtemp(join(tmpdir(), "rainver-join-")), warnings: string[] = [];
  const config: ServerConfig = loadConfig({ SERVER_DATABASE_URL: database.connectionUri, RAINVER_HOME: home });
  const space = randomUUID(), owner = randomUUID(), member = randomUUID(), project = randomUUID();
  let at = 0;
  const rows = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
  const seedPeople = async (): Promise<void> => {
    await seedSpaceOwnerProject(db, { space, owner, project, spaceType: "team" });
    await seedSpaceMember(db, { space, user: member });
  };
  const put = async (path: string, bytes: Buffer) => {
    await mkdir(dirname(join(config.artifactStorageRoot, path)), { recursive: true });
    await writeFile(join(config.artifactStorageRoot, path), bytes);
  };
  async function item(options: { owner?: string | null; createdBy?: string | null; project?: string | null; deleted?: boolean; title?: string; space?: string } = {}): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO source_items (id, space_id, owner_user_id, created_by_user_id, project_id, visibility, item_type, title, first_seen_at, last_seen_at,
                                 content_state, retention_policy, created_at, updated_at, deleted_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $3::varchar IS NULL THEN 'space_shared' ELSE 'private' END, 'external_url', $6, now(), now(), 'snapshot_saved', 'full_snapshot', now(), now(), $7)`,
      [id, options.space ?? space, options.owner === undefined ? owner : options.owner, options.createdBy ?? null, options.project ?? null,
        options.title ?? "A paper", options.deleted ? new Date() : null]);
    return id;
  }
  async function artifact(path: string | null, options: { type?: string; mime?: string; project?: string | null; space?: string; title?: string } = {}): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO artifacts (id, space_id, artifact_type, title, storage_path, mime_type, exportable, export_formats_json, owner_user_id, project_id, visibility, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, false, '[]', $7, $8, 'private', now(), now())`,
      [id, options.space ?? space, options.type ?? "source_raw_snapshot", options.title ?? "Saved", path, options.mime ?? "application/pdf", owner, options.project ?? null]);
    return id;
  }
  /** Captures follow one another by a second, in the order they are made here. */
  async function capture(itemId: string, artifactId: string, hash: string | null, inSpace = space): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO source_snapshots (id, space_id, source_item_id, snapshot_type, artifact_id, content_hash, capture_method, trust_level, captured_at,
                                     created_at, updated_at, owner_user_id, visibility)
       SELECT $1, $2, id, 'raw', $4, $5, 'snapshot', 'normal', $6, now(), now(), owner_user_id, visibility FROM source_items WHERE id = $3`,
      [id, inSpace, itemId, artifactId, hash, new Date(Date.UTC(2026, 0, 1, 0, 0, at++))]);
    return id;
  }
  /** What the build before files left behind when it saved a link's PDF. */
  async function savedPdf(itemId: string, bytes: Buffer, hash: string | null = sha256(bytes)): Promise<{ artifact: string; path: string }> {
    const path = `${space}/${randomUUID()}.pdf`;
    await put(path, bytes);
    const id = await artifact(path);
    await capture(itemId, id, hash);
    return { artifact: id, path };
  }
  const versionsOf = (itemId: string) => rows(
    `SELECT a.id AS artifact, v.ordinal, v.charged_user_id, v.file_name, v.origin_kind, v.file_id, v.blob_id, b.sha256, b.verified_at, u.removed_at, f.trashed_at,
            f.holder_user_id, f.project_id, u.first_ordinal
       FROM file_uses u JOIN files f ON f.id = u.file_id JOIN file_versions v ON v.file_id = f.id JOIN file_blobs b ON b.id = v.blob_id
       LEFT JOIN artifacts a ON a.file_version_id = v.id WHERE u.source_item_id = $1 ORDER BY f.created_at, v.ordinal`, [itemId]);
  /** The content of a joined original, and the state of the copy at the path it was saved under. */
  const blobOf = async (saved: { artifact: string; path: string }) => (await rows(
    `SELECT b.*, l.state FROM artifacts a JOIN file_versions v ON v.id = a.file_version_id JOIN file_blobs b ON b.id = v.blob_id
       JOIN file_blob_locations l ON l.blob_id = b.id AND l.object_key = $2 WHERE a.id = $1`, [saved.artifact, saved.path]))[0];
  /** The update to this build: its migration, and the start of the server. To run again, the migration needs its constraint gone. */
  const joinAll = async (): Promise<void> => {
    const [constraint] = await rows("SELECT 1 FROM pg_constraint WHERE conname = 'ck_artifacts_file_or_path'");
    if (constraint) await db.query("ALTER TABLE artifacts DROP CONSTRAINT ck_artifacts_file_or_path");
    await withTransaction(db, (tx) => tx.query(JOIN_SQL));
    await prepareOlderOriginals(config, db, { info: () => {}, warn: (message) => { warnings.push(message); } });
  };
  return {
    config, db, space, owner, member, project, warnings, rows, seedPeople, put, item, artifact, capture, savedPdf, versionsOf, blobOf, joinAll,
    close: () => rm(home, { recursive: true, force: true }),
  };
}
