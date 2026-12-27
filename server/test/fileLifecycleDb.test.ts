import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileReceipt, FileTarget, FileUseRef } from "@rainver/protocol";
import { withTransaction } from "../src/db/tx.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { acquireBackupLock, prepareBackupRoot, type BackupLock } from "../src/modules/backups/lock.js";
import { storageUsage } from "../src/modules/files/admission.js";
import { verifyContent } from "../src/modules/files/contentVerification.js";
import { fileMaintenanceTasks } from "../src/modules/files/maintenance.js";
import { __resetVersionDependentsForTests, authorizePurge, purgeFiles, purgeTrash, registerVersionDependent } from "../src/modules/files/purge.js";
import { expireIngests, findUnnamedObjects, purgeDueFiles, releaseUnusedContents, removeEndedIngests, sweepObjects } from "../src/modules/files/removals.js";
import { SCRUB_LIMITS, scrubContents } from "../src/modules/files/scrub.js";
import { LocalFileObjectStore } from "../src/modules/files/store/localObjectStore.js";
import { fileObjectStore } from "../src/modules/files/store/index.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { lockSourceRetrievalRelease } from "../src/modules/sources/retrievalReleaseLocks.js";
import { addCover, createFileWorld, makeOwnerAdmin, pdf, type FileWorld } from "./support/fileWorld.js";
import { startInLockOrder } from "./support/lockWait.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Ending, purging, removing and checking stored files, with the real owners of Source items and Project documents. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld;

const DAY = 86_400_000;
const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const remove = (use: FileUseRef) => world.act("file.use.remove", { use });
const purge = (file: FileReceipt) => world.act("file.purge", { file_id: file.file_id });
const restore = (file: FileReceipt) => world.act("file.restore", { file_id: file.file_id });
const root = (bucket: "files" | "artifacts" = "files") => bucket === "files" ? join(world.config.rainverHome, "storage", "files") : world.config.artifactStorageRoot;
const read = async (use: FileUseRef) => {
  const answer = await world.open(use);
  return answer.statusCode === 200 ? answer.rawPayload : answer.statusCode;
};
/** The objects on the disk, by bucket. */
async function objects(bucket: "files" | "artifacts" = "files"): Promise<string[]> {
  const found: string[] = [];
  for await (const { key } of fileObjectStore(world.config).list(bucket)) found.push(key);
  return found.sort();
}
const locations = (file: FileReceipt) => rows(
  "SELECT l.* FROM file_blob_locations l JOIN file_versions v ON v.blob_id = l.blob_id WHERE v.id = $1 ORDER BY l.created_at, l.id", [file.version_id]);
const blobOf = async (file: FileReceipt): Promise<string> => (await rows("SELECT blob_id FROM file_versions WHERE id = $1", [file.version_id]))[0].blob_id;
const due = () => rows("UPDATE file_blob_locations SET delete_after = now() - interval '1 second' WHERE state = 'deleting'");
const unchecked = () => rows("UPDATE file_blob_locations SET checked_at = now() - interval '8 days'");
const usage = () => storageUsage(database.pool, world.config, world.owner);
const sweep = () => sweepObjects(world.config, database.pool);
const ended = () => removeEndedIngests(world.config, database.pool);
const run = async (name: string) => {
  await fileMaintenanceTasks(world.config, database.pool).find((task) => task.name === name)!.run();
};
const ownerIsAdmin = () => makeOwnerAdmin(world);
const alerts = () => rows("SELECT title, status, user_id, space_id, content FROM activity_records WHERE activity_type = 'operational_alert' ORDER BY title");
/** The state of every row that the sweeps may change. */
const everything = async () => Promise.all(["file_blobs", "file_blob_locations", "file_versions", "files", "file_uses", "file_ingests", "file_derivatives"]
  .map((table) => rows(`SELECT * FROM ${table} ORDER BY id`)));
/** Leaves an object that no row names, last written that many days ago. */
async function leftover(name: string, days = 3): Promise<string> {
  const path = join(root(), world.space, name);
  await mkdir(join(root(), world.space), { recursive: true });
  await writeFile(path, "left");
  await utimes(path, new Date(Date.now() - days * DAY), new Date(Date.now() - days * DAY));
  return `${world.space}/${name}`;
}
const cover = (file: FileReceipt, state?: string) => addCover(world, file, state);
/** Runs `before` just ahead of the next removal of an object, and `after` behind it. */
function aroundRemoval({ before, after }: { before?: () => Promise<unknown>; after?: () => Promise<unknown> }) {
  const original = LocalFileObjectStore.prototype.remove;
  const spy = vi.spyOn(LocalFileObjectStore.prototype, "remove").mockImplementation(async function (this: LocalFileObjectStore, key) {
    spy.mockRestore();
    await before?.();
    await original.call(this, key);
    await after?.();
  });
}
const crash = async () => { throw new Error("crashed"); };
/** Moves the object of a file to where the build before files wrote it. */
async function inArtifacts(file: FileReceipt, bytes: Buffer): Promise<string> {
  const path = `${world.space}/${randomUUID()}.pdf`, [place] = await locations(file), store = fileObjectStore(world.config);
  await store.createBucket("artifacts");
  await store.append({ bucket: "artifacts", key: path }, 0, (async function* () { yield bytes; })(), bytes.length);
  await rows("UPDATE file_blob_locations SET bucket = 'artifacts', object_key = $2 WHERE id = $1", [place.id, path]);
  await store.remove({ bucket: "files", key: place.object_key });
  return path;
}
/** An Artifact that could not join the files and is read by its path. */
async function unjoined(path: string): Promise<string> {
  const id = randomUUID();
  await rows(
    `INSERT INTO artifacts (id, space_id, artifact_type, title, storage_path, export_formats_json, owner_user_id, visibility, created_at, updated_at)
     VALUES ($1, $2, 'source_raw_snapshot', 'Unjoined', $3, '[]', $4, 'private', now(), now())`, [id, world.space, path, world.owner]);
  return id;
}
/** As content whose bytes nothing has read yet. */
const unread = async (file: FileReceipt) =>
  rows("UPDATE file_blobs SET sha256 = NULL, byte_size = NULL, media_type = NULL, verified_at = NULL WHERE id = $1", [await blobOf(file)]);
const lockPath = () => join(world.config.backupRoot, ".backup.lock");
/** Somebody removes the lock file, and a backup takes the lock on a new one. */
let theirs: BackupLock;
const takeOver = async () => {
  await rm(lockPath());
  theirs = await acquireBackupLock(world.config.backupRoot, "backup");
};

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => fileUseSites.__resetForTests());
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [artifactsModule, readerModule] });
  __setArtifactIdentityForTests({ spaceId: world.space, userId: world.owner });
});
const LOSSES = SCRUB_LIMITS.losses;
afterEach(async () => {
  vi.restoreAllMocks();
  SCRUB_LIMITS.losses = LOSSES;
  __setArtifactIdentityForTests(null);
  __resetVersionDependentsForTests();
  if (!database.available) return;
  // Purged as a whole or not at all, and nothing of a purged version is left to read.
  expect(await rows("SELECT v.id FROM file_versions v JOIN files f ON f.id = v.file_id WHERE (v.purged_at IS NULL) <> (f.purged_at IS NULL)")).toEqual([]);
  await world.close();
});

describe("uploads and downloads that ended", () => {
  it("ends one whose time is over, gives its space back and removes its object, once", async () => {
    const bytes = pdf("never placed"), upload = await world.receive(bytes), open = await world.begin(100);
    expect((await usage()).reservedBytes).toBe(bytes.length + 100);
    expect(await expireIngests(database.pool)).toEqual({ expired: 0, failures: [] });
    await rows("UPDATE file_ingests SET expires_at = now() WHERE id = $1", [upload]);
    expect(await expireIngests(database.pool)).toEqual({ expired: 1, failures: [] });
    expect((await usage()).reservedBytes).toBe(100);
    expect(await rows("SELECT id, state FROM file_ingests ORDER BY state")).toEqual([{ id: upload, state: "expired" }, { id: open, state: "receiving" }]);
    expect((await objects())).toHaveLength(1);
    expect(await ended()).toEqual({ removed: 1, failures: [] });
    expect(await objects()).toEqual([]);
    expect(await expireIngests(database.pool)).toEqual({ expired: 0, failures: [] });
    expect(await ended()).toEqual({ removed: 0, failures: [] });
    expect((await world.commit(upload)).status).toBe(404);
  });

  it("leaves the object while its writer may still have it open, and finishes a removal that was cut off", async () => {
    const upload = await world.receive(pdf("slow writer"));
    await rows("UPDATE file_ingests SET expires_at = now(), writer_lease_id = 'w', writer_lease_expires_at = now() + interval '1 minute' WHERE id = $1", [upload]);
    await expireIngests(database.pool);
    expect(await ended()).toEqual({ removed: 0, failures: [] });
    expect(await objects()).toHaveLength(1);
    await rows("UPDATE file_ingests SET writer_lease_expires_at = now() WHERE id = $1", [upload]);
    aroundRemoval({ after: crash });
    expect((await ended()).failures).toHaveLength(1);
    expect((await rows("SELECT object_key FROM file_ingests WHERE id = $1", [upload]))[0].object_key).not.toBeNull();
    expect(await ended()).toEqual({ removed: 1, failures: [] });
  });

  it("removes the object of one that a person cancelled", async () => {
    const upload = await world.receive(pdf("cancelled"));
    expect((await world.act("file.upload.cancel", { upload_id: upload })).status).toBe(200);
    expect(await ended()).toEqual({ removed: 1, failures: [] });
    expect(await objects()).toEqual([]);
  });

  it("leaves an upload alone that was placed or got more time while the task waited for it", async () => {
    for (const order of [0, 1]) {
      const upload = await world.receive(pdf(`at the end ${order}`)), holder = await database.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM file_ingests WHERE id = $1 FOR UPDATE", [upload]);
        const calls: (() => Promise<any>)[] = [() => world.commit(upload), async () => {
          // It looks for what is due outside its locks, so it is due for this call only.
          vi.spyOn(database.pool, "query").mockImplementationOnce(async () => ({ rows: [{ id: upload }] }) as never);
          return expireIngests(database.pool);
        }];
        const racing = await startInLockOrder(database.pool, order ? calls.reverse() : calls);
        await holder.query("UPDATE file_ingests SET expires_at = clock_timestamp() + interval '30 minutes' WHERE id = $1", [upload]);
        await holder.query("COMMIT");
        const answers = await Promise.all(racing.map((call) => call.outcome)), committed = order ? answers[1] : answers[0], expired = order ? answers[0] : answers[1];
        expect(expired).toEqual({ expired: 0, failures: [] });
        expect(committed.status).toBe(200);
        expect(await read(committed.data.use)).toEqual(pdf(`at the end ${order}`));
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
    }
  });

  it("skips its turn while a backup runs", async () => {
    const upload = await world.receive(pdf("during a backup"));
    await rows("UPDATE file_ingests SET expires_at = now() WHERE id = $1", [upload]);
    await expireIngests(database.pool);
    await prepareBackupRoot(world.config.backupRoot);
    const lock = await acquireBackupLock(world.config.backupRoot, "backup");
    expect(await ended()).toEqual({ removed: 0, failures: [] });
    expect(await objects()).toHaveLength(1);
    await lock.release();
    expect(await ended()).toEqual({ removed: 1, failures: [] });
  });
});

describe("the recycle bin", () => {
  it("purges a file for good when a person says so, with its covers, content and quota, and leaves the item", async () => {
    const file = await world.add(pdf("first")), second = await world.add(pdf("second"), { resolution: { kind: "new_version", use: file.use } });
    await cover(second);
    expect((await purge(file)).status).toBe(404);
    await remove(file.use);
    const before = await usage();
    expect(before.recycleBinBytes).toBe(before.usedBytes);
    world.as(world.member);
    expect((await purge(file)).status).toBe(404);
    world.as(world.owner);
    expect((await purge(file)).data).toEqual({ purged: 1, more: false });
    expect(await usage()).toMatchObject({ usedBytes: 0, recycleBinBytes: 0 });
    expect(await rows("SELECT blob_id, purged_at IS NOT NULL AS purged FROM file_versions")).toEqual([{ blob_id: null, purged: true }, { blob_id: null, purged: true }]);
    expect(await rows("SELECT DISTINCT state FROM file_blob_locations")).toEqual([{ state: "deleting" }]);
    expect((await restore(file)).status).toBe(404);
    expect((await purge(file)).status).toBe(404);
    // A day passes before the bytes go.
    expect(await sweep()).toMatchObject({ removed: 0 });
    expect(await objects()).toHaveLength(3);
    await due();
    await rows("UPDATE file_derivatives SET delete_after = now()");
    expect(await sweep()).toMatchObject({ removed: 3, failures: [] });
    expect(await objects()).toEqual([]);
    expect(await rows("SELECT (SELECT count(*)::int FROM file_blobs) + (SELECT count(*)::int FROM file_blob_locations) + (SELECT count(*)::int FROM file_derivatives) AS n")).toEqual([{ n: 0 }]);
    expect(await rows("SELECT id FROM source_items WHERE id = $1", [file.use.id])).toHaveLength(1);
  });

  it("keeps the content while any other file has it", async () => {
    const mine = await world.add(pdf("twice")), document = (await world.act("file.add", { file_id: mine.file_id, target: documents() })).data as FileReceipt;
    expect(document.file_id).not.toBe(mine.file_id);
    await remove(mine.use);
    await purge(mine);
    await due();
    await releaseUnusedContents(database.pool);
    await sweep();
    expect(await read(document.use)).toEqual(pdf("twice"));
  });

  it("empties itself in bounded turns, with only what the person pays for and may manage", async () => {
    const files: FileReceipt[] = [];
    for (let n = 0; n < 3; n += 1) files.push(await world.add(pdf(`bin ${n}`)));
    const kept = await world.add(pdf("not in the bin"));
    world.as(world.member);
    const theirs = await world.add(pdf("somebody else's"));
    await remove(theirs.use);
    world.as(world.owner);
    for (const file of files) await remove(file.use);
    expect((await world.act("file.purge", { all: true })).data).toEqual({ purged: 3, more: false });
    expect((await world.act("file.purge", { all: true })).data).toEqual({ purged: 0, more: false });
    expect(await rows("SELECT id FROM files WHERE purged_at IS NULL ORDER BY id")).toEqual([kept.file_id, theirs.file_id].sort().map((id) => ({ id })));
  });

  it("purges more than one call takes in the calls that follow", async () => {
    const like = await world.add(pdf("one of many"));
    await remove(like.use);
    // Fifty more that went from the same item.
    await rows(
      `WITH made AS (SELECT gen_random_uuid()::varchar AS file FROM generate_series(1, 50)),
         f AS (INSERT INTO files (id, space_id, holder_user_id, created_at, updated_at, trashed_at, purge_after)
               SELECT file, $1, $2, now(), now(), trashed_at, purge_after FROM made, files WHERE id = $3),
         u AS (INSERT INTO file_uses (id, space_id, file_id, use_kind, source_item_id, first_ordinal, added_by_user_id, created_at, removed_at)
               SELECT gen_random_uuid()::varchar, $1, file, use_kind, source_item_id, 1, $2, now(), removed_at FROM made, file_uses WHERE file_id = $3)
       INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, created_at)
       SELECT gen_random_uuid()::varchar, $1, file, 1, blob_id, file_name, $2, 'upload', now() FROM made, file_versions WHERE file_id = $3`,
      [world.space, world.owner, like.file_id]);
    expect((await world.act("file.purge", { all: true })).data).toEqual({ purged: 50, more: true });
    expect((await world.act("file.purge", { all: true })).data).toEqual({ purged: 1, more: false });
    expect(await rows("SELECT id FROM files WHERE purged_at IS NULL")).toEqual([]);
  });

  it("purges only what was locked, not what goes there in between", async () => {
    const actor = { spaceId: world.space, userId: world.owner }, first = await world.add(pdf("locked")), late = await world.add(pdf("late"));
    const emptied = (between: () => Promise<unknown>) => withTransaction(database.pool, async (tx) => {
      await authorizePurge(tx, actor, { all: true }, lockSourceRetrievalRelease);
      await between();
      return purgeTrash(tx, actor, { all: true });
    });
    const trash = async (file: FileReceipt) => {
      await rows("UPDATE file_uses SET removed_at = '2026-01-01' WHERE file_id = $1", [file.file_id]);
      await rows("UPDATE files SET trashed_at = '2026-01-01', purge_after = now() WHERE id = $1", [file.file_id]);
    };
    expect(await emptied(() => trash(first))).toEqual({ purged: 0, more: false });
    expect(await emptied(() => trash(late))).toEqual({ purged: 1, more: false });
    expect(await rows("SELECT id FROM files WHERE purged_at IS NULL")).toEqual([{ id: late.file_id }]);
    expect((await world.act("file.purge", { all: true })).data).toEqual({ purged: 1, more: false });
  });

  it("leaves a file whose manage right goes between the search and the locks, and purges the others", async () => {
    await rows(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`, [randomUUID(), world.space, world.project, world.member]);
    world.as(world.member);
    const mine = await world.add(pdf("still mine")), handed = await world.add(pdf("handed over")), inProject = await world.add(pdf("in the Project"), { target: documents() });
    for (const file of [mine, handed, inProject]) expect((await remove(file.use)).data).toMatchObject({ trashed: true });
    const actor = { spaceId: world.space, userId: world.member };
    const purged = await withTransaction(database.pool, async (tx) => {
      await authorizePurge(tx, actor, { all: true }, async (...asked) => {
        await rows("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [world.project, world.member]);
        await rows("UPDATE source_items SET owner_user_id = $2 WHERE id = $1", [handed.use.id, world.owner]);
        await lockSourceRetrievalRelease(...asked);
      });
      return purgeTrash(tx, actor, { all: true });
    });
    expect(purged).toEqual({ purged: 1, more: false });
    expect(await rows("SELECT id FROM files WHERE purged_at IS NULL ORDER BY id")).toEqual([handed.file_id, inProject.file_id].sort().map((id) => ({ id })));
  });

  it("does not call itself empty when it looked at a thousand files and found none to purge", async () => {
    const like = await world.add(pdf("many")), mine = await world.add(pdf("mine"));
    await remove(mine.use);
    await rows(
      `WITH made AS (SELECT gen_random_uuid()::varchar AS file, gen_random_uuid()::varchar AS version FROM generate_series(1, 1000)),
         f AS (INSERT INTO files (id, space_id, holder_user_id, created_at, updated_at, trashed_at, purge_after) SELECT file, $1, $2, now(), now(), now(), now() FROM made)
       INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, created_at)
       SELECT version, $1, file, 1, (SELECT blob_id FROM file_versions WHERE id = $3), 'f.pdf', $2, 'upload', now() FROM made`, [world.space, world.owner, like.version_id]);
    expect((await world.act("file.purge", { all: true })).data).toEqual({ purged: 0, more: true });
    expect((await purge(mine)).data).toEqual({ purged: 1, more: false });
  });

  it("purges by itself after 30 days, and not what came back in the meantime", async () => {
    const old = await world.add(pdf("old")), back = await world.add(pdf("back")), young = await world.add(pdf("young"));
    for (const file of [old, back, young]) await remove(file.use);
    await rows("UPDATE files SET purge_after = now() WHERE id = ANY($1)", [[old.file_id, back.file_id]]);
    await restore(back);
    expect(await purgeDueFiles(database.pool)).toEqual({ purged: 1, failures: [] });
    expect(await purgeDueFiles(database.pool)).toEqual({ purged: 0, failures: [] });
    expect(await read(back.use)).toEqual(pdf("back"));
    expect((await restore(young)).status).toBe(200);
  });

  it("lets a purge and a restore of one file follow one another", async () => {
    for (const order of [0, 1]) {
      const file = await world.add(pdf(`contested ${order}`));
      await remove(file.use);
      const holder = await database.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM files WHERE id = $1 FOR UPDATE", [file.file_id]);
        const calls: (() => Promise<any>)[] = [() => purge(file), () => restore(file)];
        const racing = await startInLockOrder(database.pool, order ? calls.reverse() : calls);
        await holder.query("COMMIT");
        const answers = await Promise.all(racing.map((call) => call.outcome));
        const [purged, restored] = order ? [answers[1], answers[0]] : [answers[0], answers[1]];
        expect([purged.status, restored.status].filter((status) => status === 200)).toHaveLength(1);
        expect(await read(file.use)).toEqual(restored.status === 200 ? pdf(`contested ${order}`) : 404);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
    }
  });
});

describe("what other modules keep for a version", () => {
  it("goes with the file, asked once for each file and before its content", async () => {
    const file = await world.add(pdf("v1")), second = await world.add(pdf("v2"), { resolution: { kind: "new_version", use: file.use } });
    const other = await world.add(pdf("other")), asked: unknown[] = [];
    registerVersionDependent({ owner: "notes", purge: async () => { throw new Error("replaced"); } });
    registerVersionDependent({
      owner: "notes",
      purge: async (tx, dependent) => {
        const { rows: [found] } = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM file_versions WHERE id = ANY($1) AND blob_id IS NOT NULL", [dependent.versionIds]);
        asked.push([dependent, found!.n]);
      },
    });
    for (const each of [file, other]) await remove(each.use);
    expect((await world.act("file.purge", { all: true })).data.purged).toBe(2);
    expect(asked).toHaveLength(2);
    expect(asked).toEqual(expect.arrayContaining([
      [{ spaceId: world.space, fileId: file.file_id, versionIds: [file.version_id, second.version_id] }, 2],
      [{ spaceId: world.space, fileId: other.file_id, versionIds: [other.version_id] }, 1],
    ]));
  });

  it("leaves file, content and quota as they were when it fails, and lets the other files go", async () => {
    const stuck = await world.add(pdf("stuck")), free = await world.add(pdf("free"));
    for (const each of [stuck, free]) await remove(each.use);
    registerVersionDependent({ owner: "notes", purge: async (_tx, { fileId }) => { if (fileId === stuck.file_id) throw new Error("not now"); } });
    const before = [await everything(), await usage()];
    expect((await purge(stuck)).status).toBeGreaterThanOrEqual(500);
    expect([await everything(), await usage()]).toEqual(before);
    await rows("UPDATE files SET purge_after = now()");
    expect(await purgeDueFiles(database.pool)).toMatchObject({ purged: 1, failures: [expect.objectContaining({ message: "not now" })] });
    // It is asked again later, and holds up nothing until then.
    expect(await purgeDueFiles(database.pool)).toEqual({ purged: 0, failures: [] });
    __resetVersionDependentsForTests();
    expect((await restore(stuck)).status).toBe(200);
    expect(await read(stuck.use)).toEqual(pdf("stuck"));
  });
});

describe("removing objects", () => {
  it("takes a surplus copy a day after it became one, and never the last", async () => {
    const bytes = pdf("same bytes"), first = await world.add(bytes), second = await world.add(bytes);
    expect((await locations(second)).map((place) => place.state)).toEqual(["available", "deleting"]);
    expect(await sweep()).toMatchObject({ removed: 0 });
    await due();
    expect(await sweep()).toMatchObject({ removed: 1, kept: 0, failures: [] });
    expect(await sweep()).toMatchObject({ removed: 0 });
    expect(await objects()).toHaveLength(1);
    expect(await read(first.use)).toEqual(bytes);
  });

  it("lets a surplus copy stand in when the good one is gone", async () => {
    const bytes = pdf("saved by its copy"), first = await world.add(bytes);
    await world.add(bytes);
    const [good] = await locations(first);
    await fileObjectStore(world.config).remove({ bucket: "files", key: good.object_key });
    await due();
    expect(await sweep()).toMatchObject({ removed: 0, kept: 1 });
    expect((await locations(first)).map((place) => place.state)).toEqual(["missing", "available"]);
    expect(await read(first.use)).toEqual(bytes);
  });

  it("keeps bytes to read for a commit of the same content at every step of its removal", async () => {
    for (const step of ["before", "after"] as const) {
      const bytes = pdf(`again ${step}`), file = await world.add(bytes), upload = await world.receive(bytes);
      await remove(file.use);
      await purge(file);
      await due();
      let placed: FileReceipt | undefined;
      const commit = async () => { placed = (await world.commit(upload)).data; };
      aroundRemoval({ [step]: commit });
      expect(await sweep()).toMatchObject({ removed: 1, failures: [] });
      expect(await read(placed!.use)).toEqual(bytes);
      await due();
      await sweep();
      expect(await read(placed!.use)).toEqual(bytes);
      expect(await locations(placed!)).toHaveLength(1);
    }
  });

  it("finishes one that was cut off after the object went", async () => {
    const file = await world.add(pdf("cut off"));
    await remove(file.use);
    await purge(file);
    await due();
    aroundRemoval({ after: crash });
    expect((await sweep()).failures).toHaveLength(1);
    expect(await objects()).toEqual([]);
    expect(await rows("SELECT state FROM file_blob_locations")).toEqual([{ state: "deleting" }]);
    expect(await sweep()).toMatchObject({ removed: 1, failures: [] });
    expect(await rows("SELECT id FROM file_blobs")).toEqual([]);
  });

  it("removes nothing of a purge that is still being decided", async () => {
    const file = await world.add(pdf("undecided"));
    await remove(file.use);
    await expect(withTransaction(database.pool, async (tx) => {
      await purgeFiles(tx, [file.file_id]);
      expect(await sweep()).toMatchObject({ removed: 0 });
      throw new Error("no");
    })).rejects.toThrow("no");
    expect((await restore(file)).status).toBe(200);
    expect(await read(file.use)).toEqual(pdf("undecided"));
  });

  it("deletes an original in the Artifact storage only when its file is purged, and never one an Artifact still opens by its path", async () => {
    const file = await world.add(pdf("joined")), path = await inArtifacts(file, pdf("joined")), stranger = await unjoined(path);
    expect(await read(file.use)).toEqual(pdf("joined"));
    await remove(file.use);
    await purge(file);
    await due();
    await releaseUnusedContents(database.pool);
    await sweep();
    expect(await objects("artifacts")).toEqual([path]);
    await rows("DELETE FROM artifacts WHERE id = $1", [stranger]);
    await releaseUnusedContents(database.pool);
    await due();
    expect(await sweep()).toMatchObject({ removed: 1 });
    expect(await objects("artifacts")).toEqual([]);
  });

  it("keeps an original that an Artifact came to name after the purge, until that one is gone", async () => {
    const file = await world.add(pdf("named late")), path = await inArtifacts(file, pdf("named late"));
    await remove(file.use);
    await purge(file);
    await due();
    const stranger = await unjoined(path);
    expect(await sweep()).toMatchObject({ removed: 0, kept: 1, failures: [] });
    expect(await objects("artifacts")).toEqual([path]);
    expect(await rows("SELECT state, delete_after FROM file_blob_locations")).toEqual([{ state: "available", delete_after: null }]);
    await rows("DELETE FROM artifacts WHERE id = $1", [stranger]);
    await releaseUnusedContents(database.pool);
    await due();
    expect(await sweep()).toMatchObject({ removed: 1 });
    expect(await objects("artifacts")).toEqual([]);
  });

  it("removes no copy of a used content whose size nobody knows", async () => {
    const bytes = pdf("unread"), file = await world.add(bytes);
    await world.add(bytes);
    await unread(file);
    await due();
    // With another copy beside it, it waits until the content was read.
    expect(await sweep()).toMatchObject({ removed: 0, kept: 0, failures: [] });
    expect((await locations(file)).map((place) => place.state)).toEqual(["available", "deleting"]);
    // As the only one left, it stands in again, however large it is.
    await rm(join(root(), (await locations(file))[0].object_key));
    expect(await sweep()).toMatchObject({ removed: 0, kept: 1, failures: [] });
    expect((await locations(file)).map((place) => place.state)).toEqual(["missing", "available"]);
    expect(await read(file.use)).toEqual(bytes);
  });

  it("removes nothing more once another process took the lock over, and leaves that one its lock", async () => {
    for (const body of ["one", "two"]) {
      const upload = await world.receive(pdf(body));
      await world.act("file.upload.cancel", { upload_id: upload });
    }
    // The lock is lost behind the first removal of the turn.
    aroundRemoval({ after: takeOver });
    expect(await ended()).toEqual({ removed: 1, failures: [] });
    expect(await objects()).toHaveLength(1);
    expect(await theirs.isHeld()).toBe(true);
    await theirs.release();
    expect(await ended()).toEqual({ removed: 1, failures: [] });

    const file = await world.add(pdf("three"));
    await cover(file);
    await remove(file.use);
    await purge(file);
    await due();
    await rows("UPDATE file_derivatives SET delete_after = now()");
    // And here while the only content of the turn is being decided.
    const stat = LocalFileObjectStore.prototype.stat, spy = vi.spyOn(LocalFileObjectStore.prototype, "stat").mockImplementation(async function (this: LocalFileObjectStore, key) {
      spy.mockRestore();
      await takeOver();
      return stat.call(this, key);
    });
    expect(await sweep()).toMatchObject({ removed: 0, kept: 0, failures: [] });
    expect(await objects()).toHaveLength(2);
    expect(await rows("SELECT state FROM file_blob_locations")).toEqual([{ state: "deleting" }]);
    expect(await theirs.isHeld()).toBe(true);
    await theirs.release();
    expect(await sweep()).toMatchObject({ removed: 2, failures: [] });
  });

  it("lets a purge and the merge of its content follow one another in both orders, and keeps the other file whole", async () => {
    for (const order of [0, 1]) {
      const bytes = pdf(`merged ${order}`), known = await world.add(bytes), mine = await world.add(pdf(`own ${order}`)), blob = await blobOf(mine);
      // Two contents that turn out to be the same: nobody has read the second.
      const key = `${world.space}/${randomUUID()}`;
      await fileObjectStore(world.config).append({ bucket: "files", key }, 0, (async function* () { yield bytes; })(), bytes.length);
      await rows("UPDATE file_blob_locations SET object_key = $2 WHERE blob_id = $1", [blob, key]);
      await rows("UPDATE file_blobs SET sha256 = NULL, byte_size = NULL, media_type = NULL, verified_at = NULL WHERE id = $1", [blob]);
      await remove(mine.use);
      const holder = await database.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM files WHERE id = $1 FOR UPDATE", [mine.file_id]);
        const calls: (() => Promise<unknown>)[] = [() => purge(mine), () => verifyContent(world.config, database.pool, blob)];
        const racing = await startInLockOrder(database.pool, order ? calls.reverse() : calls);
        await holder.query("COMMIT");
        const answers = await Promise.all(racing.map((call) => call.outcome)), purged = answers[order ? 1 : 0] as { status: number; error: unknown };
        expect(purged.status, JSON.stringify(purged.error)).toBe(200);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
      await releaseUnusedContents(database.pool);
      await due();
      expect((await sweep()).failures).toEqual([]);
      expect(await read(known.use)).toEqual(bytes);
    }
  });

  it("purges beside an addition of the same content without either waiting for ever", async () => {
    for (let round = 0; round < 4; round += 1) {
      const bytes = pdf(`side by side ${round}`), gone = await world.add(bytes), source = await world.add(bytes);
      await remove(gone.use);
      const calls: (() => Promise<any>)[] = [() => purge(gone), () => world.act("file.add", { file_id: source.file_id, target: documents() })];
      const answers = await Promise.all((round % 2 ? calls.reverse() : calls).map((call) => call()));
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      await due();
      await sweep();
      expect(await read(source.use)).toEqual(bytes);
    }
  });
});

describe("objects that no row names", () => {
  const named = async (count: number) => rows(
    `WITH made AS (SELECT gen_random_uuid()::varchar AS id, n FROM generate_series(1, $2::int) n),
          b AS (INSERT INTO file_blobs (id, space_id, created_at) SELECT id, $1, now() FROM made)
     INSERT INTO file_blob_locations (id, space_id, blob_id, backend, bucket, object_key, state, created_at)
     SELECT gen_random_uuid()::varchar, $1, id, 'server_local', 'files', 'named/' || n, 'available', now() FROM made`, [world.space, count]);
  /** A bucket that lists these objects, all three days old. */
  const listing = (...keys: string[]) => vi.spyOn(LocalFileObjectStore.prototype, "list").mockImplementation(async function* () {
    for (const key of keys) yield { key, writtenAt: new Date(Date.now() - 3 * DAY) };
  });
  const keys = (prefix: string, count: number) => Array.from({ length: count }, (_, n) => `${prefix}/${n + 1}`);

  it("removes a leftover once it is two days old, and reports it", async () => {
    for (let n = 0; n < 10; n += 1) await world.add(pdf(`kept ${n}`));
    const old = await leftover("old"), young = await leftover("young", 1), uploading = await world.receive(pdf("on its way"));
    const uploadKey = (await rows("SELECT object_key FROM file_ingests WHERE id = $1", [uploading]))[0].object_key;
    await utimes(join(root(), uploadKey), new Date(0), new Date(0));
    expect(await sweep()).toMatchObject({ unnamedRemoved: 1, unnamed: { unnamed: 1, removable: [old] } });
    expect(await objects()).toEqual(expect.arrayContaining([young, uploadKey]));
    expect(await objects()).toHaveLength(12);
    expect(await sweep()).toMatchObject({ unnamedRemoved: 0 });
  });

  it("removes none when more than a tenth or more than a hundred have no row", async () => {
    await named(9_899);
    listing(...keys("named", 9_899), ...keys("lost", 101));
    expect(await findUnnamedObjects(world.config, database.pool)).toEqual({ objects: 10_000, unnamed: 101, removable: [] });
    listing(...keys("named", 9_899), ...keys("lost", 100));
    expect((await findUnnamedObjects(world.config, database.pool)).removable).toHaveLength(100);
    listing(...keys("named", 6), ...keys("lost", 2));
    expect(await findUnnamedObjects(world.config, database.pool)).toEqual({ objects: 8, unnamed: 2, removable: [] });
  });

  it("removes nothing when the database knows none of the objects, and tells the instance admin", async () => {
    await ownerIsAdmin();
    await world.add(pdf("the only one known"));
    for (let n = 0; n < 8; n += 1) await leftover(`restored ${n}`);
    await run("file_object_sweep");
    expect(await objects()).toHaveLength(9);
    expect(await alerts()).toEqual([expect.objectContaining({ title: "File storage holds objects that no file uses", status: "raw", user_id: world.owner, content: expect.stringContaining("8 objects") })]);
    // Files that are added meanwhile do not make it news.
    await rows("UPDATE activity_records SET status = 'processed'");
    await world.add(pdf("another"));
    await run("file_object_sweep");
    expect((await alerts())[0].status).toBe("processed");
    for (let n = 0; n < 8; n += 1) await rm(join(root(), world.space, `restored ${n}`));
    await run("file_object_sweep");
    expect((await alerts())[0].status).toBe("archived");
    // The same finding later is a new one.
    for (let n = 0; n < 8; n += 1) await leftover(`restored ${n}`);
    await run("file_object_sweep");
    expect((await alerts())[0].status).toBe("raw");
  });
});

describe("storage that is not mounted", () => {
  it("changes no row, says so to the instance admin, and goes on when it is back", async () => {
    await ownerIsAdmin();
    const file = await world.add(pdf("still there")), gone = await world.add(pdf("purged")), upload = await world.receive(pdf("ended"));
    await cover(file);
    await remove(gone.use);
    await purge(gone);
    await due();
    await rows("UPDATE file_ingests SET expires_at = now() WHERE id = $1", [upload]);
    await expireIngests(database.pool);
    await unchecked();
    const before = await everything(), away = `${root()}.away`;
    await rename(root(), away);
    await mkdir(root());
    for (const task of ["file_ingest_expiry", "file_object_sweep", "file_integrity_scrub", "file_integrity_scrub"]) await run(task);
    expect(await everything()).toEqual(before);
    expect(await readdir(root())).toEqual([]);
    expect(await alerts()).toEqual([expect.objectContaining({ title: "File storage is not available", status: "raw", user_id: world.owner })]);
    expect((await alerts())[0].content).not.toContain("paper");
    await rm(root(), { recursive: true });
    await rename(away, root());
    await run("file_ingest_expiry");
    await run("file_object_sweep");
    expect((await alerts())[0].status).toBe("archived");
    expect(await objects()).toHaveLength(2);
    expect(await read(file.use)).toEqual(pdf("still there"));
  });
});

describe("a notice of the storage", () => {
  const away = () => `${root()}.away`;
  const status = async () => (await alerts()).map((alert) => alert.status);
  const review = (as: "processed" | "archived") => rows("UPDATE activity_records SET status = $1", [as]);

  it("comes once while a state goes on, and again when it returns after it was over", async () => {
    await ownerIsAdmin();
    await world.add(pdf("comes and goes"));
    for (let time = 0; time < 2; time += 1) {
      await rename(root(), away());
      await run("file_ingest_expiry");
      expect(await status(), `time ${time}`).toEqual(["raw"]);
      await review("processed");
      for (const task of ["file_ingest_expiry", "file_object_sweep", "file_integrity_scrub"]) await run(task);
      expect(await status()).toEqual(["processed"]);
      await rename(away(), root());
      await run("file_ingest_expiry");
      expect(await status()).toEqual(["archived"]);
    }
  });

  it("comes back once when the admin archived it while the state goes on", async () => {
    await ownerIsAdmin();
    await world.add(pdf("archived by hand"));
    await rename(root(), away());
    await run("file_ingest_expiry");
    await review("archived");
    await run("file_ingest_expiry");
    expect(await status()).toEqual(["raw"]);
    await review("processed");
    await run("file_ingest_expiry");
    expect(await status()).toEqual(["processed"]);
    await rename(away(), root());
  });

  it("tells of every stop for many losses once, and of every further loss", async () => {
    await ownerIsAdmin();
    SCRUB_LIMITS.losses = 1;
    const files = [await world.add(pdf("a")), await world.add(pdf("b"))];
    const paths = await Promise.all(files.map(async (file) => join(root(), (await locations(file))[0].object_key)));
    const move = async (to: "away" | "back", which = paths) => { for (const path of which) await (to === "away" ? rename(path, `${path}.away`) : rename(`${path}.away`, path)); };
    const check = async () => { await unchecked(); await run("file_integrity_scrub"); };
    for (let time = 0; time < 2; time += 1) {
      await move("away");
      await check();
      expect(await alerts(), `time ${time}`).toEqual([expect.objectContaining({ title: "Many stored files cannot be read", status: "raw" })]);
      await review("processed");
      await check();
      expect(await status()).toEqual(["processed"]);
      await move("back");
      await check();
      expect(await status()).toEqual(["archived"]);
    }
    // One loss after the other says the same words and is news each time.
    for (const path of paths) {
      await move("away", [path]);
      await check();
      expect(await alerts()).toEqual([expect.objectContaining({ title: "Stored files are lost or damaged", status: "raw" })]);
      await review("processed");
      await check();
      expect(await status()).toEqual(["processed"]);
    }
  });
});

describe("Artifact storage that is not mounted", () => {
  it("keeps its rows as they are while the file storage is cleaned up and checked", async () => {
    await ownerIsAdmin();
    const lost = await world.add(pdf("original")), gone = await world.add(pdf("purged original")), here = await world.add(pdf("here"));
    await inArtifacts(lost, pdf("original"));
    await inArtifacts(gone, pdf("purged original"));
    await remove(gone.use);
    await purge(gone);
    const failed = await world.receive(pdf("failed link")), key = `${world.space}/${randomUUID()}.pdf`;
    await rows("UPDATE file_ingests SET state = 'failed', reserved_bytes = 0, bucket = 'artifacts', object_key = $2 WHERE id = $1", [failed, key]);
    await due();
    await unchecked();
    const inBucket = () => rows("SELECT 'l' AS t, id, state, object_key, checked_at FROM file_blob_locations WHERE bucket = 'artifacts' UNION ALL SELECT 'i', id, state, object_key, NULL FROM file_ingests WHERE bucket = 'artifacts' ORDER BY 1, 2");
    const before = await inBucket(), away = `${root("artifacts")}.away`;
    await rename(root("artifacts"), away);
    for (const task of ["file_ingest_expiry", "file_object_sweep", "file_integrity_scrub"]) await run(task);
    expect(await inBucket()).toEqual(before);
    expect((await locations(here))[0].checked_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(await alerts()).toEqual([expect.objectContaining({ title: "File storage is not available", status: "raw", content: expect.stringContaining("the Artifact storage") })]);
    await rename(away, root("artifacts"));
    for (const task of ["file_ingest_expiry", "file_object_sweep", "file_integrity_scrub"]) await run(task);
    expect((await alerts())[0].status).toBe("archived");
    expect(await objects("artifacts")).toHaveLength(1);
    expect(await read(lost.use)).toEqual(pdf("original"));
  });
});

describe("the integrity check", () => {
  const scrub = (limits = SCRUB_LIMITS) => scrubContents(world.config, database.pool, limits);
  const pathOf = async (file: FileReceipt) => join(root(), (await locations(file))[0].object_key);

  it("records what is missing or damaged, and finds it available again when it returns", async () => {
    const lost = await world.add(pdf("lost")), bad = await world.add(pdf("rotten")), good = await world.add(pdf("good"));
    await unchecked();
    await rename(await pathOf(lost), `${await pathOf(lost)}.away`);
    await writeFile(await pathOf(bad), pdf("ROTTEN"));
    expect(await scrub()).toEqual({ checked: 3, losses: 2, stopped: false, returned: 0, manyCoversLost: false, failures: [] });
    expect(await Promise.all([lost, bad, good].map(async (file) => (await locations(file))[0].state))).toEqual(["missing", "damaged", "available"]);
    // Not due again until tomorrow.
    expect((await scrub()).checked).toBe(0);
    await rename(`${await pathOf(lost)}.away`, await pathOf(lost));
    await writeFile(await pathOf(bad), pdf("rotten"));
    await rows("UPDATE file_blob_locations SET checked_at = now() - interval '25 hours'");
    expect(await scrub()).toEqual({ checked: 2, losses: 0, stopped: false, returned: 2, manyCoversLost: false, failures: [] });
    expect(await read(lost.use)).toEqual(pdf("lost"));
    expect(await read(bad.use)).toEqual(pdf("rotten"));
  });

  it("records nothing when more are lost than a fault of single files explains", async () => {
    const files: FileReceipt[] = [];
    for (let n = 0; n < 3; n += 1) files.push(await world.add(pdf(`disk ${n}`)));
    await unchecked();
    const damaged = await world.add(pdf("damaged, with a good copy"));
    await rows("UPDATE file_blob_locations SET state = 'damaged' WHERE blob_id = $1", [await blobOf(damaged)]);
    await world.add(pdf("damaged, with a good copy"));
    await rm(join(root(), (await rows("SELECT object_key FROM file_derivatives WHERE id = $1", [await cover(files[0]!)]))[0].object_key));
    for (const file of files) await rm(await pathOf(file));
    const before = await everything();
    expect(await scrub({ ...SCRUB_LIMITS, losses: 2 })).toMatchObject({ losses: 3, stopped: true, manyCoversLost: null });
    expect(await everything()).toEqual(before);
    expect(await scrub({ ...SCRUB_LIMITS, losses: 3 })).toMatchObject({ losses: 3, stopped: false });
    expect(await Promise.all(files.map(async (file) => (await locations(file))[0].state))).toEqual(["missing", "missing", "missing"]);
    expect(await rows("SELECT state FROM file_derivatives")).toEqual([{ state: "pending" }]);
    expect((await locations(damaged))[0].state).toBe("deleting");
  });

  it("reads within its budget, the longest unread first, and always at least one", async () => {
    const files: FileReceipt[] = [];
    for (let n = 0; n < 3; n += 1) files.push(await world.add(pdf(`budget ${n}`)));
    for (const [n, file] of files.entries()) await rows("UPDATE file_blob_locations SET checked_at = now() - $2 * interval '10 days' WHERE blob_id = $1", [await blobOf(file), 3 - n]);
    expect((await scrub({ ...SCRUB_LIMITS, bytes: 1 })).checked).toBe(1);
    expect((await locations(files[0]!))[0].checked_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((await scrub({ ...SCRUB_LIMITS, bytes: 1 })).checked).toBe(1);
    expect((await scrub({ ...SCRUB_LIMITS, bytes: 1 })).checked).toBe(1);
    expect((await scrub()).checked).toBe(0);
  });

  it("lets a damaged copy go once the same content was added again", async () => {
    const bytes = pdf("repaired"), file = await world.add(bytes);
    await unchecked();
    await writeFile(await pathOf(file), "nothing of it");
    await scrub();
    expect(await read(file.use)).not.toEqual(bytes);
    await world.add(bytes);
    expect(await read(file.use)).toEqual(bytes);
    await scrub();
    await due();
    expect(await sweep()).toMatchObject({ removed: 1 });
    expect(await read(file.use)).toEqual(bytes);
  });

  it("lets a damaged original in the Artifact storage go the same way, once no Artifact opens it by its path", async () => {
    const bytes = pdf("repaired original"), file = await world.add(bytes), path = await inArtifacts(file, bytes), stranger = await unjoined(path);
    const states = async () => Object.fromEntries((await locations(file)).map((place) => [place.bucket, place.state]));
    await unchecked();
    await writeFile(join(world.config.artifactStorageRoot, path), "nothing of it");
    await scrub();
    await world.add(bytes);
    await scrub();
    expect(await states()).toEqual({ artifacts: "damaged", files: "available" });
    await rows("DELETE FROM artifacts WHERE id = $1", [stranger]);
    await scrub();
    expect(await states()).toEqual({ artifacts: "deleting", files: "available" });
    await due();
    expect(await sweep()).toMatchObject({ removed: 1 });
    expect(await objects("artifacts")).toEqual([]);
    expect(await read(file.use)).toEqual(bytes);
  });

  it("asks for a cover again whose picture is gone", async () => {
    const file = await world.add(pdf("with a cover")), kept = await cover(file);
    await scrub();
    expect((await rows("SELECT state, checked_at FROM file_derivatives WHERE id = $1", [kept]))[0]).toMatchObject({ state: "ready", checked_at: expect.any(Date) });
    const [{ object_key: key }] = await rows("UPDATE file_derivatives SET checked_at = NULL WHERE id = $1 RETURNING object_key", [kept]);
    await rm(join(root(), key));
    await scrub();
    const [row] = await rows("SELECT state, object_key FROM file_derivatives WHERE id = $1", [kept]);
    expect(row.state).toBe("pending");
    expect(row.object_key).not.toBe(key);
  });

  it("asks for no more covers in one pass than losses are believed, and tells the instance admin", async () => {
    await ownerIsAdmin();
    SCRUB_LIMITS.losses = 2;
    for (let n = 0; n < 5; n += 1) await cover(await world.add(pdf(`covered ${n}`)));
    for (const { object_key: key } of await rows("SELECT object_key FROM file_derivatives")) await rm(join(root(), key));
    const pending = async () => (await rows("SELECT id FROM file_derivatives WHERE state = 'pending'")).length;
    for (const [count, status] of [[2, "raw"], [4, "raw"], [5, "archived"]] as const) {
      await run("file_integrity_scrub");
      expect(await pending()).toBe(count);
      expect(await alerts()).toEqual([expect.objectContaining({ title: "Many cover pictures are missing", status })]);
    }
  });
});
