import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileReceipt } from "@rainver/protocol";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { BackupArchives, readArchive } from "../src/modules/backups/archives.js";
import { acquireBackupLock } from "../src/modules/backups/lock.js";
import type { BackupManifest } from "../src/modules/backups/manifest.js";
import { BackupError, BackupService, type BackupOptions } from "../src/modules/backups/service.js";
import type { StorageEntry } from "../src/modules/backups/storage.js";
import { verifyContent } from "../src/modules/files/contentVerification.js";
import { purgeDueFiles, releaseUnusedContents, sweepObjects } from "../src/modules/files/removals.js";
import { scrubContents } from "../src/modules/files/scrub.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { addCover, createFileWorld, makeOwnerAdmin, pdf, sha256, type FileWorld } from "./support/fileWorld.js";
import { providePgDump } from "./support/pgDumpCommand.js";
import { postgresFixtureCommand } from "./support/pgFixtureCommand.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** Backups of the file store over a real database, its real dump and real files. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld, tools: string, dump: Awaited<ReturnType<typeof providePgDump>>;

const DAY = 86_400_000;
const FORMS: [string, BackupOptions][] = [["incremental", {}], ["self-contained", { selfContained: true }]];
const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const service = (overrides: Partial<FileWorld["config"]> = {}, keep = 7) =>
  new BackupService({ ...world.config, ...overrides }, { backup_interval_hours: 24, backup_retention_count: keep, backup_include_logs: false });
const backUp = (options: BackupOptions = {}, kind: "auto" | "manual" = "manual") => service().createBackup(kind, options);
const root = () => world.config.backupRoot;
const archives = async () => (await readdir(root())).filter((name) => name.endsWith(".tar.gz"));
const objectPath = (hash: string) => join(root(), "objects", hash.slice(0, 2), hash);
async function objects(): Promise<string[]> {
  if (!existsSync(join(root(), "objects"))) return [];
  return (await readdir(join(root(), "objects"), { recursive: true })).map((name) => name.split("/").at(-1)!).filter((name) => /^[0-9a-f]{64}$/.test(name)).sort();
}
const place = async (file: FileReceipt) => {
  const [{ object_key }] = await rows("SELECT l.object_key FROM file_blob_locations l JOIN file_versions v ON v.blob_id = l.blob_id WHERE v.id = $1", [file.version_id]);
  return { path: join(world.config.rainverHome, "storage", "files", object_key), entry: `storage/files/${object_key}` };
};
/** Files are written well before a backup, not in the same moment. */
async function settle(ago = 60_000): Promise<void> {
  const written = new Date(Date.now() - ago);
  for (const entry of await readdir(join(world.config.rainverHome, "storage"), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) await utimes(join(entry.parentPath, entry.name), written, written);
  }
}
/** Unpacks an archive and says what files it stands for, wherever their bytes are. */
async function open(archive: string): Promise<{ manifest: BackupManifest; files: Map<string, string>; named: Map<string, string>; entries: StorageEntry[] | null }> {
  const directory = await mkdtemp(join(tools, "open-"));
  execFileSync("tar", ["-xzf", archive, "-C", directory]);
  const { entries } = await readArchive(archive), files = new Map<string, string>();
  if (entries) for (const entry of entries) files.set(entry.path, sha256(await readFile(objectPath(entry.sha256))));
  else for (const entry of await readdir(join(directory, "storage"), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files.set(join(entry.parentPath, entry.name).slice(directory.length + 1), sha256(await readFile(join(entry.parentPath, entry.name))));
  }
  // What the dump itself says, as PostgreSQL reads it back.
  const table = (name: string) => execDump(["-a", "-t", name, "-f", "-"], join(directory, "db", "rainver.dump"));
  const hashes = new Map(table("file_blobs").map((row) => [row.id!, row.sha256!]));
  const named = new Map(table("file_blob_locations").filter((row) => row.state === "available").map((row) => [`storage/${row.bucket}/${row.object_key}`, hashes.get(row.blob_id!)!]));
  return { manifest: JSON.parse(await readFile(join(directory, "backup_manifest.json"), "utf8")), files, named, entries };
}
function execDump(args: string[], path: string): Record<string, string>[] {
  const { container } = postgresFixtureCommand(database.connectionUri);
  const text = execFileSync(container ? "docker" : "pg_restore", container ? ["exec", "-i", container, "pg_restore", ...args] : args, { input: readFileSync(path), maxBuffer: 64 * 1024 * 1024 }).toString();
  const [, columns, body] = /^COPY \S+ \((.*)\) FROM stdin;\n([\s\S]*?)^\\\.$/m.exec(text)!;
  const names = columns!.split(", ");
  return body!.split("\n").filter(Boolean).map((line) => Object.fromEntries(line.split("\t").map((value, index) => [names[index]!, value])));
}
/** Every object the dump names is in the archive, with the content the dump gives it. */
async function complete(archive: string) {
  const opened = await open(archive);
  for (const [path, hash] of opened.named) expect(opened.files.get(path), path).toBe(hash);
  return opened;
}
const alerts = async () => (await rows("SELECT title FROM activity_records WHERE activity_type = 'operational_alert' AND status NOT IN ('processed', 'archived') ORDER BY title")).map((row) => row.title);

beforeAll(async () => {
  registerSourceItemFiles();
  registerProjectDocumentFiles();
  if (!database.available) return;
  tools = await mkdtemp(join(tmpdir(), "rainver-backup-files-"));
  dump = await providePgDump(database.connectionUri, tools);
});
afterAll(async () => {
  fileUseSites.__resetForTests();
  dump?.restore();
  if (tools) await rm(tools, { recursive: true, force: true });
});
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database);
  Object.assign(world.config, { backupDatabaseUrl: database.connectionUri });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dump?.gate ?? "", { force: true });
  await world?.close();
});

describe("an incremental backup", () => {
  it("keeps the bytes of a file once, and adds only what changed", async () => {
    const first = await world.add(pdf("first")), second = await world.add(pdf("second"), { name: "second.pdf" });
    await writeFile(join(world.config.rainverHome, "storage", "notes.txt"), "one");
    await settle();
    const before = await backUp();
    expect((await complete(before)).manifest).toMatchObject({ backup_format: "rainver-backup.v2", kind: "manual", warnings: [], storage: { files: 4 } });
    const kept = await objects(), inode = async () => (await stat(objectPath(sha256(pdf("first"))))).ino, written = await inode();
    expect(kept).toHaveLength(4);
    // Nothing changed, so no byte is copied, not even over what is there.
    const again = await complete(await backUp());
    expect(await objects()).toEqual(kept);
    expect(await inode()).toBe(written);
    expect(again.entries).toEqual((await readArchive(before)).entries);

    await writeFile(join(world.config.rainverHome, "storage", "notes.txt"), "two");
    await world.act("file.use.remove", { use: second.use });
    await world.act("file.purge", { file_id: second.file_id });
    const changed = await complete(await backUp());
    expect((await objects()).filter((hash) => !kept.includes(hash))).toEqual([sha256(Buffer.from("two"))]);
    expect(changed.files.get("storage/notes.txt")).toBe(sha256(Buffer.from("two")));
    expect(changed.files.has((await place(first)).entry)).toBe(true);
    expect([...changed.files.values()]).not.toContain(sha256(pdf("second")));
    // The older backup still has what the newer one left out.
    expect([...(await open(before)).files.values()]).toContain(sha256(pdf("second")));
    // The dump and everything else are in the archive itself; the files are not.
    expect(execFileSync("tar", ["-tzf", before]).toString().split("\n").slice(0, 2)).toEqual(["./backup_manifest.json", "./storage.manifest.jsonl"]);
    expect(execFileSync("tar", ["-tzf", before]).toString()).not.toMatch(/\.\/storage\//);
  });

  it("reads a file again after a month, and one that was written while it was read", async () => {
    const hash = sha256(pdf("read again"));
    await world.add(pdf("read again"));
    const inode = async () => (await stat(objectPath(hash))).ino;
    // Written in the moment it is read: the next backup does not rely on its time.
    await settle(-60_000);
    await backUp();
    const first = await inode();
    await backUp();
    const second = await inode();
    expect(second).not.toBe(first);
    await settle();
    await backUp();
    const third = await inode();
    await backUp();
    expect(await inode()).toBe(third);
    // The kept copy is damaged without a change of its size; a month later it is replaced.
    await writeFile(objectPath(hash), Buffer.alloc(pdf("read again").length));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * DAY });
    await backUp();
    vi.useRealTimers();
    expect(sha256(await readFile(objectPath(hash)))).toBe(hash);
  });

  it("trusts no object of a backup that was interrupted, and copies again where a manifest cannot be read", async () => {
    await world.add(pdf("interrupted"));
    await settle();
    const hash = sha256(pdf("interrupted")), archive = await backUp();
    const leftover = join(root(), "objects", `.tmp-${randomUUID()}`);
    await writeFile(leftover, pdf("interrupted").subarray(0, 5));
    // An object cut short, as a disk may leave it, does not count as the file.
    await truncate(objectPath(hash), 5);
    await complete(await backUp());
    // No readable manifest only costs copying.
    for (const name of await archives()) await writeFile(join(root(), name), "no archive");
    await unlink(objectPath(hash));
    await complete(await backUp());
    expect(existsSync(leftover)).toBe(true);
    await utimes(leftover, new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
    await service().pruneOldBackups();
    expect(existsSync(leftover)).toBe(false);
    expect(await objects()).toContain(hash);
    expect(existsSync(archive)).toBe(true);
  });
});

describe.each(FORMS)("every backup, here %s", (_name, form) => {
  it("holds every file its dump names, whatever is added, purged and swept meanwhile, and no unfinished upload", async () => {
    const kept = await world.add(pdf("kept")), purged = await world.add(pdf("purged"));
    const upload = await world.begin(pdf("unfinished").length);
    await world.patch(upload, 0, pdf("unfinished").subarray(0, 9));
    await rm(dump.started, { force: true });
    await writeFile(dump.gate, "");
    const backup = backUp(form);
    await vi.waitFor(() => expect(existsSync(dump.started)).toBe(true), { timeout: 20_000, interval: 20 });
    const late = await world.add(pdf("late"));
    await world.act("file.use.remove", { use: purged.use });
    expect((await world.act("file.purge", { file_id: purged.file_id })).status).toBe(200);
    await purgeDueFiles(database.pool);
    await releaseUnusedContents(database.pool);
    await rows("UPDATE file_blob_locations SET delete_after = now() - interval '1 second' WHERE state = 'deleting'");
    // The backup holds the lock, so the bytes stay.
    expect(await sweepObjects(world.config, database.pool)).toMatchObject({ removed: 0 });
    await rm(dump.gate);
    const opened = await complete(await backup);
    expect(opened.named.size).toBe(2);
    const hashes = [...opened.files.values()];
    expect(hashes).toContain(sha256(pdf("kept")));
    expect(hashes).toContain(sha256(pdf("purged")));
    expect(hashes).not.toContain(sha256(pdf("late")));
    expect(hashes).not.toContain(sha256(pdf("unfinished").subarray(0, 9)));
    expect((await sweepObjects(world.config, database.pool)).removed).toBe(1);
    const after = await complete(await backUp(form));
    expect([...after.files.keys()]).toEqual(expect.arrayContaining([(await place(kept)).entry, (await place(late)).entry]));
    expect([...after.files.values()]).not.toContain(sha256(pdf("purged")));
  });

  it("fails on a lost or damaged file, asks for its check, and succeeds once that recorded it", async () => {
    await makeOwnerAdmin(world);
    const reader = `backup_reader_${randomUUID().slice(0, 8)}`;
    await rows(`CREATE ROLE ${reader} LOGIN PASSWORD 'only-reads' IN ROLE pg_read_all_data`);
    try {
      const url = new URL(database.connectionUri);
      url.username = reader;
      url.password = "only-reads";
      // The role that backs up may only read; the check is asked for as the server.
      Object.assign(world.config, { backupDatabaseUrl: url.toString() });
      const gone = await world.add(pdf("gone")), damaged = await world.add(pdf("damaged")), good = await world.add(pdf("good"));
      await rows("UPDATE file_blob_locations SET checked_at = now()");
      await unlink((await place(gone)).path);
      await expect(backUp(form)).rejects.toThrow(/1 stored file\(s\) .* missing or damaged/);
      await writeFile((await place(damaged)).path, Buffer.alloc(pdf("damaged").length));
      await rows("UPDATE file_blob_locations SET checked_at = now(), state = 'available'");
      await cp((await place(good)).path, (await place(gone)).path);
      await truncate((await place(gone)).path, 3);
      await expect(backUp(form)).rejects.toBeInstanceOf(BackupError);
      expect(await archives()).toEqual([]);
      expect(await alerts()).toEqual(["The backup failed because stored files are lost"]);
      // The size told of one, and only that one was asked for; the other shows once its bytes are read.
      expect(await rows("SELECT count(*)::int AS n FROM file_blob_locations WHERE checked_at IS NULL")).toEqual([{ n: 1 }]);
      expect((await scrubContents(world.config, database.pool)).losses).toBe(1);
      await expect(backUp(form)).rejects.toThrow(/1 stored file/);
      expect((await scrubContents(world.config, database.pool)).losses).toBe(1);
      const opened = await complete(await backUp(form));
      expect([...opened.named.values()]).toEqual([sha256(pdf("good"))]);
      expect(await alerts()).toEqual([]);
    } finally {
      await rows(`DROP ROLE ${reader}`).catch(() => undefined);
    }
  });

  it("goes on without a cover, which can be drawn again, and says so", async () => {
    const file = await world.add(pdf("covered")), cover = await addCover(world, file);
    await rows("UPDATE file_derivatives SET checked_at = now()");
    const [{ object_key }] = await rows("SELECT object_key FROM file_derivatives WHERE id = $1", [cover]);
    expect([...(await complete(await backUp(form))).files.keys()]).toContain(`storage/files/${object_key}`);
    await unlink(join(world.config.rainverHome, "storage", "files", object_key));
    expect((await complete(await backUp(form))).manifest.warnings).toEqual(["1 cover picture(s) were missing and will be drawn again"]);
    expect(await rows("SELECT checked_at FROM file_derivatives")).toEqual([{ checked_at: null }]);
  });

  it("answers for Artifacts wherever a backup reaches, and says when they lie elsewhere", async () => {
    await makeOwnerAdmin(world);
    const file = await world.add(pdf("an original")), hash = sha256(pdf("an original")), original = await place(file);
    const key = original.entry.slice("storage/files/".length);
    // An original from before files lies in the Artifact storage.
    await rows("UPDATE file_blob_locations SET bucket = 'artifacts'");
    const put = async (artifactStorageRoot: string) => {
      await mkdir(join(artifactStorageRoot, world.space), { recursive: true });
      await cp(original.path, join(artifactStorageRoot, key));
      return { artifactStorageRoot };
    };
    const home = world.config.rainverHome, manifestOf = async (archive: string) => (await open(archive)).manifest;
    for (const inside of [join(home, "storage", "artifacts"), join(home, "artifacts")]) {
      const at = await put(inside);
      const archive = await service(at).createBackup("manual", form);
      expect((await manifestOf(archive)).warnings).toEqual([]);
      if (inside.endsWith("/storage/artifacts")) expect((await open(archive)).files.get(`storage/artifacts/${key}`)).toBe(hash);
      else expect(execFileSync("tar", ["-xzOf", archive, `./artifacts/${key}`])).toEqual(pdf("an original"));
      await unlink(join(inside, key));
      await expect(service(at).createBackup("manual", form)).rejects.toThrow(/1 stored file/);
      await rm(inside, { recursive: true });
    }
    const outside = await put(join(tools, `elsewhere-${randomUUID()}`));
    expect((await manifestOf(await service(outside).createBackup("manual", form))).warnings).toEqual([expect.stringMatching(/^1 stored file\(s\) are not in this backup/)]);
    expect(await alerts()).toEqual(["Stored files are not in the backup"]);
  });

  it("asks for the reading of an original that nothing has read yet", async () => {
    const file = await world.add(pdf("unread")), { path } = await place(file);
    await rows("UPDATE file_blobs SET sha256 = NULL, byte_size = NULL, verified_at = NULL, media_type = NULL");
    expect((await open(await backUp(form))).files.size).toBe(2);
    await unlink(path);
    await expect(backUp(form)).rejects.toThrow(/1 stored file/);
    expect(await rows("SELECT count(*)::int AS n FROM jobs WHERE job_type = 'file_content_verify' AND status = 'pending'")).toEqual([{ n: 1 }]);
  });

  it.each(["missing", "damaged"] as const)("goes on without an original of known hash that nothing has read, once it is found %s", async (state) => {
    const file = await world.add(pdf("captured")), { path } = await place(file);
    // As a capture is joined: its hash is known, and nobody has compared the bytes with it.
    await rows("UPDATE file_blobs SET byte_size = NULL, verified_at = NULL, media_type = NULL");
    if (state === "missing") await unlink(path);
    else await writeFile(path, pdf("something else"));
    await expect(backUp(form)).rejects.toThrow(/1 stored file/);
    // The integrity check leaves it to its verification, which was asked for.
    expect((await scrubContents(world.config, database.pool)).losses).toBe(0);
    expect(await rows("SELECT count(*)::int AS n FROM jobs WHERE job_type = 'file_content_verify' AND status = 'pending'")).toEqual([{ n: 1 }]);
    const [{ blob_id }] = await rows("SELECT blob_id FROM file_versions WHERE id = $1", [file.version_id]);
    expect(await verifyContent(world.config, database.pool, blob_id)).toBe(state);
    expect((await complete(await backUp(form))).named.size).toBe(0);
  });
});

describe("storage that a backup has to describe exactly", () => {
  it.each(FORMS)("holds a file whatever its name, and an empty storage as an empty one (%s)", async (_form, options) => {
    const storage = join(world.config.rainverHome, "storage"), objects = join(root(), "objects"), staging = await mkdtemp(join(tools, "names-"));
    const python = (...args: string[]) => execFileSync("python3", ["-I", "-c", "import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[1:]; sys.argv[0] += '/backup_archive.py'; runpy.run_path(sys.argv[0], run_name='__main__')", scripts, ...args]).toString().trim();
    const scripts = join(import.meta.dirname, "..", "..", "ops", "scripts", "system");
    // JSON leaves U+0085 and U+2028 as they are, and some readers end a line there.
    const names = ["one\u2028two.txt", "one\u0085two.txt", "one\ntwo\r.txt"];
    await mkdir(storage, { recursive: true });
    const restore = async (archive: string) => {
      const directory = await mkdtemp(join(staging, "archive-")), restored = await mkdtemp(join(staging, "restored-"));
      const format = python("extract", archive, directory);
      if (format === "rainver-backup.v1") return join(directory, "storage");
      python("check", directory, objects);
      python("build", directory, objects, restored);
      return restored;
    };
    expect(await readdir(await restore(await backUp(options)))).toEqual([]);
    for (const name of names) await writeFile(join(storage, name), name);
    const archive = await backUp(options), restored = await restore(archive);
    expect((await readdir(restored)).sort()).toEqual([...names].sort());
    for (const name of names) expect(await readFile(join(restored, name), "utf8")).toBe(name);
    // Retention reads them too.
    await service().pruneOldBackups();
    await restore(archive);
  });
});

describe("a self-contained backup", () => {
  it("needs no objects, and is what another directory gets", async () => {
    await world.add(pdf("moved"));
    await mkdir(join(world.config.rainverHome, "secrets"));
    await writeFile(join(world.config.rainverHome, "secrets", "provider_keys.key"), "key");
    await settle();
    const output = join(tools, `output-${randomUUID()}`);
    const archive = await backUp({ output, name: "system" });
    expect(archive.startsWith(join(output, "system-"))).toBe(true);
    const { manifest, files } = await complete(archive);
    expect(manifest).toMatchObject({ backup_format: "rainver-backup.v1" });
    expect(manifest.storage).toBeUndefined();
    expect([...files.values()]).toContain(sha256(pdf("moved")));
    expect(existsSync(join(root(), "objects"))).toBe(false);
    expect(await readdir(output)).toHaveLength(1);
    // The files keep their time, and credentials are in no archive.
    const marker = join(world.config.rainverHome, "storage", "files", ".rainver-file-store");
    execFileSync("tar", ["-xzf", archive, "-C", output]);
    expect(Math.trunc((await stat(join(output, "storage", "files", ".rainver-file-store"))).mtimeMs / 1000)).toBe(Math.trunc((await stat(marker)).mtimeMs / 1000));
    expect(execFileSync("tar", ["-tzf", archive]).toString()).not.toContain("secrets");
    expect(manifest.excluded_paths).toContainEqual(expect.stringMatching(/^secrets\//));
  });
});

describe("retention", () => {
  const age = async (path: string, days: number) => utimes(path, new Date(Date.now() - days * DAY), new Date(Date.now() - days * DAY));
  /** Moves `path` out of the way of the next archive of the same second. */
  const as = async (path: string, name: string, days: number) => {
    const target = join(root(), name);
    await rename(path, target);
    await age(target, days);
    return target;
  };

  it("deletes objects only when no archive of any kind names them", async () => {
    const shared = sha256(pdf("shared")), old = sha256(pdf("old"));
    await world.add(pdf("shared"));
    const leaving = await world.add(pdf("old"));
    await settle();
    await as(await backUp({}, "auto"), "auto-20200101-000000.tar.gz", 3);
    const offline = await as(await backUp({ name: "system" }), "system-20200102-000000.tar.gz", 2);
    await world.act("file.use.remove", { use: leaving.use });
    await world.act("file.purge", { file_id: leaving.file_id });
    await as(await backUp({}, "auto"), "auto-20200103-000000.tar.gz", 1);
    expect(await objects()).toEqual(expect.arrayContaining([shared, old]));
    // The automatic archive goes; the offline one still needs both.
    expect(await service({}, 1).pruneOldBackups()).toEqual([join(root(), "auto-20200101-000000.tar.gz")]);
    expect(await objects()).toEqual(expect.arrayContaining([shared, old]));
    await complete(offline);
    await unlink(offline);
    await service({}, 1).pruneOldBackups();
    expect(await objects()).toContain(shared);
    expect(await objects()).not.toContain(old);
    await complete(join(root(), "auto-20200103-000000.tar.gz"));
  });

  it("cleans up beside self-contained archives, also old ones, and reads each of them once", async () => {
    await world.add(pdf("mine"));
    const incremental = await backUp({}, "auto");
    // An archive from before this format: the manifest lies behind everything else.
    const directory = await mkdtemp(join(tools, "old-"));
    await mkdir(join(directory, "storage"));
    await writeFile(join(directory, "storage", "a.txt"), "a");
    await writeFile(join(directory, "backup_manifest.json"), JSON.stringify({ backup_format: "rainver-backup.v1" }));
    execFileSync("tar", ["-czf", join(root(), "system-old.tar.gz"), "-C", directory, "./storage", "./backup_manifest.json"]);
    await age(join(root(), "system-old.tar.gz"), 2);
    await as(await backUp({ selfContained: true }), "manual-new.tar.gz", 1);
    await unlink(incremental);
    await service().pruneOldBackups();
    expect(await objects()).toEqual([]);
    expect(JSON.parse(await readFile(join(root(), "objects", "self-contained.json"), "utf8")).map((entry: { name: string }) => entry.name).sort())
      .toEqual(["manual-new.tar.gz", "system-old.tar.gz"]);
    // Read again only when it is another file.
    const known = await stat(join(root(), "system-old.tar.gz"));
    await writeFile(join(root(), "system-old.tar.gz"), Buffer.alloc(known.size));
    await utimes(join(root(), "system-old.tar.gz"), known.atime, known.mtime);
    await makeOwnerAdmin(world);
    await service().pruneOldBackups();
    expect(await alerts()).toEqual([]);
    await age(join(root(), "system-old.tar.gz"), 1);
    await service().pruneOldBackups();
    expect(await alerts()).toEqual(["Backup files that are no longer needed are kept"]);
  });

  it("deletes nothing while an archive cannot be read, is unknown, or does not say all it needs", async () => {
    await makeOwnerAdmin(world);
    const file = await world.add(pdf("needed"));
    const archive = await as(await backUp(), "manual-1.tar.gz", 1);
    await world.act("file.use.remove", { use: file.use });
    await world.act("file.purge", { file_id: file.file_id });
    const other = join(root(), "manual-2.tar.gz"), before = await objects();
    const repack = async (change: (directory: string) => Promise<void>) => {
      const directory = await mkdtemp(join(tools, "repack-"));
      execFileSync("tar", ["-xzf", archive, "-C", directory]);
      await change(directory);
      execFileSync("tar", ["-czf", other, "-C", directory, "."]);
    };
    const refusals: [string, () => Promise<unknown>][] = [
      ["no archive", () => writeFile(other, "no archive")],
      ["cut off", async () => writeFile(other, (await readFile(archive)).subarray(0, 200))],
      ["another format", () => repack((directory) => writeFile(join(directory, "backup_manifest.json"), JSON.stringify({ backup_format: "rainver-backup.v3" })))],
      ["no storage manifest", () => repack((directory) => unlink(join(directory, "storage.manifest.jsonl")))],
      ["a shortened storage manifest", () => repack((directory) => writeFile(join(directory, "storage.manifest.jsonl"), ""))],
    ];
    // What stays readable no longer needs the file; the archive that cannot be read might.
    await unlink(archive);
    await as(await backUp(), "manual-1.tar.gz", 1);
    for (const [what, write] of refusals) {
      await write();
      await service().pruneOldBackups();
      expect(await objects(), what).toEqual(expect.arrayContaining(before));
      expect(await alerts(), what).toEqual(["Backup files that are no longer needed are kept"]);
    }
    await unlink(other);
    await service().pruneOldBackups();
    expect(await objects()).not.toContain(sha256(pdf("needed")));
    expect(await alerts()).toEqual([]);
  });

  it("waits while something else holds the backup lock", async () => {
    await world.add(pdf("busy"));
    await rm(dump.started, { force: true });
    await writeFile(dump.gate, "");
    const running = backUp();
    await vi.waitFor(() => expect(existsSync(dump.started)).toBe(true), { timeout: 20_000, interval: 20 });
    expect(await service({}, 1).pruneOldBackups()).toEqual([]);
    await rm(dump.gate);
    await complete(await running);
  });

  it("publishes nothing and deletes nothing once the lock is lost", async () => {
    await world.add(pdf("wanted"));
    const kept = await as(await backUp({}, "auto"), "auto-20200101-000000.tar.gz", 3);
    await as(await backUp({}, "auto"), "auto-20200102-000000.tar.gz", 2);
    const before = await archives(), lockPath = join(root(), ".backup.lock");
    await rm(dump.started, { force: true });
    await writeFile(dump.gate, "");
    const running = backUp().catch((error: unknown) => error);
    await vi.waitFor(() => expect(existsSync(dump.started)).toBe(true), { timeout: 20_000, interval: 20 });
    // Somebody removes the file, and the next holder locks a new one.
    await unlink(lockPath);
    const theirs = await acquireBackupLock(root(), "file_removal");
    await rm(dump.gate);
    expect(await running).toMatchObject({ name: "BackupError", message: expect.stringMatching(/lock was lost/) });
    expect(await archives()).toEqual(before);
    expect(await theirs.isHeld()).toBe(true);
    await theirs.release();

    // Retention loses it between looking and deleting: first an archive, then an object.
    const pruning = service({}, 1), list = vi.spyOn(pruning, "listBackups").mockImplementationOnce(async () => {
      list.mockRestore();
      await unlink(lockPath);
      return pruning.listBackups();
    });
    await expect(pruning.pruneOldBackups()).rejects.toThrow(/lock was lost/);
    expect(existsSync(kept)).toBe(true);
    for (const name of before) await unlink(join(root(), name));
    const lock = await acquireBackupLock(root(), "backup"), stored = await objects();
    await unlink(lockPath);
    await expect(new BackupArchives(root()).pruneObjects(lock)).rejects.toThrow(/lock was lost/);
    await lock.release();
    expect(stored).not.toEqual([]);
    expect(await objects()).toEqual(stored);
  });
});
