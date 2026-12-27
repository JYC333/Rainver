import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, link, lstat, mkdir, mkdtemp, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { pruneMigrationArtifacts } from "../../db/migrationArtifacts.js";
import { requestCheck, SCRUB_LIMITS, StorageAlerts, storedObjects, type StoredObject, type StoredObjects } from "../files/index.js";
import type { InstanceOperationsPolicy } from "../settings/index.js";
import { BackupArchives, tar } from "./archives.js";
import { acquireBackupLock, BackupError, BackupInProgressError, prepareBackupRoot, type BackupLock } from "./lock.js";
import { BACKUP_MANIFEST, INCREMENTAL_FORMAT, SELF_CONTAINED_FORMAT, STORAGE_MANIFEST, type BackupManifest, serializeManifest } from "./manifest.js";
import { pgDump, readPgDumpVersion } from "./pgDump.js";
import { openSnapshot, type DatabaseSnapshot } from "./snapshot.js";
import { captureCopies, captureObjects, hashFile, listStorage, syncPath, type StorageEntry, type StorageFile } from "./storage.js";

export { BackupError, BackupInProgressError } from "./lock.js";

const execFileAsync = promisify(execFile);

export const BACKUP_DATA_DIRS = ["storage", "artifacts", "config", "workspaces"] as const;
/** Copied into every archive. The files under `storage/` are captured one by one. */
const COPIED_DIRS = BACKUP_DATA_DIRS.filter((name) => name !== "storage");
/** How long a backup waits for a removal of stored files, which holds the lock for half a minute at most. */
const BACKUP_WAIT_MS = 60_000;
const ALWAYS_EXCLUDED: Record<string, string> = {
  backups: "recursion prevention",
  cache: "ephemeral",
  sandboxes: "ephemeral",
  "db/postgres": "live PostgreSQL data",
  secrets: "credential material; use ops/scripts/system/backup-credentials.sh",
};

interface BackupEntry {
  name: string;
  kind: "auto" | "manual" | "unknown";
  created_at: string;
  size_bytes: number;
}

export interface BackupOptions {
  /** Puts the bytes of `storage/` into the archive instead of beside it. */
  selfContained?: boolean;
  /** Another directory for the archive, which is then self-contained: its objects would not be there. */
  output?: string;
  /** What the archive's name begins with; its kind when absent. */
  name?: string;
}

/** Files the database names were not there, or not as it names them. */
class LostFilesError extends BackupError {
  constructor(readonly lost: readonly StoredObject[]) {
    super(`${lost.length} stored file(s) that the database names are missing or damaged; backup aborted`);
  }
}

const FILES_LOST = "backup_files_lost";
const FILES_OUTSIDE = "backup_files_outside";
const ARCHIVES_UNREAD = "backup_archives_unread";

export class BackupService {
  constructor(
    private readonly config: ServerConfig,
    private readonly policy: Pick<
      InstanceOperationsPolicy,
      "backup_interval_hours" | "backup_retention_count" | "backup_include_logs"
    > = {
      backup_interval_hours: config.backupIntervalHours,
      backup_retention_count: config.backupRetentionCount,
      backup_include_logs: config.backupIncludeLogs,
    },
    private readonly log?: { warn(message: string): void },
  ) {}

  async createBackup(kind: "auto" | "manual", options: BackupOptions = {}): Promise<string> {
    if (!this.config.backupDatabaseUrl) {
      throw new BackupError(
        "BACKUP_DATABASE_URL is required; refusing to create an archive without a database snapshot",
      );
    }
    const backupRoot = resolve(this.config.backupRoot);
    await prepareBackupRoot(backupRoot);

    const lock = await acquireBackupLock(backupRoot, "backup", { waitMs: BACKUP_WAIT_MS });
    let written: { path: string; lostCovers: StoredObject[]; outside: number };
    try {
      written = await this.write(kind, options, backupRoot, lock);
    } catch (error) {
      await lock.release();
      if (error instanceof LostFilesError) await this.reportLost(error.lost);
      throw error;
    } finally {
      await lock.release();
    }
    await this.reportWritten(written.lostCovers, written.outside);
    return written.path;
  }

  /** Writes and publishes one archive while the caller holds the lock. */
  private async write(kind: "auto" | "manual", options: BackupOptions, backupRoot: string, lock: BackupLock): Promise<{ path: string; lostCovers: StoredObject[]; outside: number }> {
    const dataRoot = resolve(this.config.rainverHome), directory = options.output ? resolve(options.output) : backupRoot;
    const incremental = !options.selfContained && directory === backupRoot;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const archiveStem = join(directory, `${options.name ?? kind}-${formatTimestamp(new Date())}`);
    const temporaryArchivePath = `${archiveStem}.tmp-${randomUUID()}`;
    const staging = await mkdtemp(join(tmpdir(), "rainver-backup-staging-"));
    try {
      const { stored, metadata } = await this.stageDatabase(staging);
      const { included, excluded } = await this.stageDirectories(dataRoot, staging);

      const files = await listStorage(dataRoot, stored.belongs);
      const covered = this.covered(dataRoot, staging, stored);
      // Before anything is copied, since a backup that fails is soon tried again.
      const absent = lostFrom(covered.copies, files);
      if (absent.length) throw new LostFilesError(absent);
      const archives = new BackupArchives(backupRoot);
      const capture = incremental ? captureObjects(archives.objects, await archives.newestEntries()) : captureCopies(staging);
      const entries = await capture(files);
      const lost = [...lostFrom(covered.copies, entries), ...await lostFromDirectories(covered.elsewhere)];
      if (lost.length) throw new LostFilesError(lost);
      const lostCovers = lostFrom(covered.covers, entries);

      if (await pathExists(join(dataRoot, "storage"))) included.push(incremental ? `storage/ (${STORAGE_MANIFEST})` : "storage/");
      else excluded.push("storage/ (not found)");
      const warnings: string[] = [];
      if (lostCovers.length) warnings.push(`${lostCovers.length} cover picture(s) were missing and will be drawn again`);
      if (covered.outside) warnings.push(`${covered.outside} stored file(s) are not in this backup: ARTIFACT_STORAGE_ROOT is outside the directories that are backed up`);
      const manifest: BackupManifest = {
        backup_format: incremental ? INCREMENTAL_FORMAT : SELF_CONTAINED_FORMAT,
        kind,
        created_at: new Date().toISOString(),
        source_root: dataRoot,
        included_paths: included,
        excluded_paths: excluded,
        db_snapshot_method: "pg_dump_custom",
        backup_interval_hours: this.policy.backup_interval_hours,
        backup_retention_count: this.policy.backup_retention_count,
        warnings,
        ...metadata,
      };
      if (incremental) {
        const lines = entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
        await writeFile(join(staging, STORAGE_MANIFEST), lines, { mode: 0o600 });
        manifest.storage = {
          files: entries.length, bytes: entries.reduce((sum, entry) => sum + entry.size, 0), manifest_sha256: createHash("sha256").update(lines).digest("hex"),
        };
      }
      await writeFile(join(staging, BACKUP_MANIFEST), serializeManifest(manifest), { mode: 0o600 });

      // Both manifests come first, so that they can be read without unpacking the rest.
      const first = [BACKUP_MANIFEST, STORAGE_MANIFEST], names = await readdir(staging);
      const members = [...first.filter((name) => names.includes(name)), ...names.filter((name) => !first.includes(name)).sort()];
      await tar(["-czf", temporaryArchivePath, "-C", staging, ...members.map((name) => `./${name}`)]);
      await tar(["-tzf", temporaryArchivePath]);
      await chmod(temporaryArchivePath, 0o600);
      await syncPath(temporaryArchivePath);
      // Without the lock, an object of this archive may be gone already.
      await lock.require();
      const path = await publishArchive(temporaryArchivePath, archiveStem);
      await syncPath(directory);
      return { path, lostCovers, outside: covered.outside };
    } finally {
      await unlink(temporaryArchivePath).catch(() => undefined);
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Which stored files this backup answers for: those below `storage/`, and those in a directory that is staged as a whole. */
  private covered(dataRoot: string, staging: string, stored: StoredObjects): { copies: Expected[]; covers: Expected[]; elsewhere: Expected[]; outside: number } {
    const copies: Expected[] = [], elsewhere: Expected[] = [];
    const place = (object: StoredObject): Expected => ({ object, path: relative(dataRoot, object.path).split(sep).join("/") });
    for (const expected of stored.copies.map(place)) {
      const [top] = expected.path.split("/");
      if (top === "storage") copies.push(expected);
      else if ((COPIED_DIRS as readonly string[]).includes(top!)) elsewhere.push({ ...expected, path: join(staging, expected.path) });
    }
    return { copies, covers: stored.covers.map(place), elsewhere, outside: stored.copies.length - copies.length - elsewhere.length };
  }

  /** What only the instance admin can put right. It must not decide whether there is a backup. */
  private async tell(say: (alerts: StorageAlerts, pool: ReturnType<typeof getDbPool>) => Promise<void>): Promise<void> {
    if (!this.config.databaseUrl) return;
    try {
      const pool = getDbPool(this.config.databaseUrl);
      await say(new StorageAlerts(this.config, pool, this.log), pool);
    } catch (error) {
      this.log?.warn(`[backups] could not report the state of the stored files: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The lost files are looked at first by the next integrity check, which records those that are gone; the next backup goes on without them. */
  private async reportLost(lost: readonly StoredObject[]): Promise<void> {
    await this.tell((_alerts, pool) => requestCheck(pool, lost));
    await this.tell((alerts) => alerts.raise(FILES_LOST, "The backup failed because stored files are lost",
      `${lost.length} stored file(s) are missing or damaged, so no backup was written. They are checked within the hour, and backups then go on without those that are really gone. When more than ${SCRUB_LIMITS.losses} are lost, that check stops and records none, and no backup is written until an administrator has looked at the disk behind the storage and brought the files back.`));
  }

  private async reportWritten(lostCovers: readonly StoredObject[], outside: number): Promise<void> {
    if (lostCovers.length) await this.tell((_alerts, pool) => requestCheck(pool, [], lostCovers));
    await this.tell(async (alerts) => {
      await alerts.clear(FILES_LOST);
      if (!outside) return alerts.clear(FILES_OUTSIDE);
      await alerts.raise(FILES_OUTSIDE, "Stored files are not in the backup",
        `${outside} stored file(s) lie outside the directories a backup covers, because ARTIFACT_STORAGE_ROOT points elsewhere. Back that directory up separately.`);
    });
  }

  async listBackups(): Promise<BackupEntry[]> {
    const backupRoot = resolve(this.config.backupRoot);
    if (!(await pathExists(backupRoot))) return [];
    const entries: BackupEntry[] = [];
    for (const name of await readdir(backupRoot)) {
      if (!name.endsWith(".tar.gz")) continue;
      const fullPath = join(backupRoot, name);
      const fileStat = await stat(fullPath);
      const stem = name.slice(0, -".tar.gz".length);
      const kindPrefix = stem.split("-", 1)[0];
      const kind =
        kindPrefix === "auto" || kindPrefix === "manual" ? kindPrefix : "unknown";
      entries.push({
        name,
        kind,
        created_at: fileStat.mtime.toISOString(),
        size_bytes: fileStat.size,
      });
    }
    entries.sort((left, right) => right.created_at.localeCompare(left.created_at));
    return entries;
  }

  /** Deletes the automatic archives above the retention count, and then the stored objects that no archive names any more. */
  async pruneOldBackups(): Promise<string[]> {
    const backupRoot = resolve(this.config.backupRoot);
    await prepareBackupRoot(backupRoot);
    const pruned: string[] = [];
    let lock: BackupLock | null = null, unread: string[];
    try {
      lock = await acquireBackupLock(backupRoot, "backup");
      const autoBackups = (await this.listBackups()).filter((entry) => entry.kind === "auto");
      const toPrune = autoBackups.slice(this.policy.backup_retention_count);
      for (const entry of toPrune) {
        const fullPath = join(backupRoot, entry.name);
        await lock.require();
        try {
          await unlink(fullPath);
          pruned.push(fullPath);
        } catch {
          // Continue pruning later entries; one filesystem race must not abort retention cleanup.
        }
      }
      ({ unread } = await new BackupArchives(backupRoot).pruneObjects(lock));
    } catch (error) {
      if (error instanceof BackupInProgressError) return [];
      throw error;
    } finally {
      await lock?.release();
    }
    await this.tell((alerts) => unread.length
      ? alerts.raise(ARCHIVES_UNREAD, "Backup files that are no longer needed are kept",
        `The backup cannot tell which stored files these archives need, so it deletes none: ${unread.slice(0, 5).join(", ")}${unread.length > 5 ? ` and ${unread.length - 5} more` : ""}. Move damaged archives out of the backup directory.`)
      : alerts.clear(ARCHIVES_UNREAD));
    return pruned;
  }

  async pruneMigrationArtifacts(warn?: (message: string) => void): Promise<string[]> {
    const backupRoot = resolve(this.config.backupRoot);
    await prepareBackupRoot(backupRoot);
    let lock: BackupLock | null = null;
    try {
      lock = await acquireBackupLock(backupRoot, "backup");
      return await pruneMigrationArtifacts(this.config.rainverHome, backupRoot, this.policy.backup_retention_count, {
        warn, appliedMigrations: await this.appliedMigrations(warn),
      });
    } catch (error) {
      if (error instanceof BackupInProgressError) return [];
      throw error;
    } finally { await lock?.release(); }
  }

  /** This instance's applied history, so retention can resolve pairs it no longer needs. */
  private async appliedMigrations(warn?: (message: string) => void) {
    if (!this.config.databaseUrl) return undefined;
    try {
      return (await getDbPool(this.config.databaseUrl).query<{ version: string; name: string; checksum: string }>(
        "SELECT version, name, checksum FROM public.server_schema_migrations ORDER BY version",
      )).rows;
    } catch (error) {
      warn?.(`Migration artifact retention could not read applied migrations; pending archives stay pinned: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** Dumps the database and reads, in the same snapshot, which stored files it names. */
  private async stageDatabase(staging: string): Promise<{ stored: StoredObjects; metadata: VersionMetadata }> {
    const databaseUrl = this.config.backupDatabaseUrl!, dbDir = join(staging, "db");
    await mkdir(dbDir, { recursive: true });
    const snapshot = await openSnapshot(databaseUrl);
    try {
      try {
        await pgDump(databaseUrl, join(dbDir, "rainver.dump"), snapshot.id);
      } catch (error) {
        throw new BackupError(`pg_dump failed; backup aborted: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { stored: await storedObjects(snapshot.db, this.config), metadata: await this.versionMetadata(snapshot) };
    } finally {
      await snapshot.close();
    }
  }

  private async stageDirectories(dataRoot: string, staging: string): Promise<{ included: string[]; excluded: string[] }> {
    const included: string[] = ["db/rainver.dump (pg_dump_custom)"];
    const excluded: string[] = [];

    for (const dirname of COPIED_DIRS) {
      const source = join(dataRoot, dirname);
      if (!(await pathExists(source))) {
        excluded.push(`${dirname}/ (not found)`);
        continue;
      }
      await cp(source, join(staging, dirname), {
        recursive: true,
        dereference: false,
        force: true,
      });
      await assertSafeBackupTree(join(staging, dirname));
      included.push(`${dirname}/`);
    }

    const logsSource = join(dataRoot, "logs");
    if (this.policy.backup_include_logs && (await pathExists(logsSource))) {
      await cp(logsSource, join(staging, "logs"), { recursive: true, force: true });
      await assertSafeBackupTree(join(staging, "logs"));
      included.push("logs/");
    } else {
      const reason = !(await pathExists(logsSource))
        ? "not found"
        : "excluded by config (backup_include_logs=false)";
      excluded.push(`logs/ (${reason})`);
    }

    for (const [dirname, reason] of Object.entries(ALWAYS_EXCLUDED)) {
      excluded.push(`${dirname}/ (${reason})`);
    }

    return { included, excluded };
  }

  private async versionMetadata(snapshot: DatabaseSnapshot): Promise<VersionMetadata> {
    const [git_commit, pg_dump_version] = await Promise.all([gitCommit(), readPgDumpVersion()]);
    return {
      app_version: this.config.appVersion,
      git_commit,
      schema_migration_version: snapshot.migration?.version ?? null,
      schema_migration_checksum: snapshot.migration?.checksum ?? null,
      postgres_server_version: snapshot.serverVersion,
      pg_dump_version,
    };
  }
}

type VersionMetadata = Pick<
  BackupManifest,
  | "app_version"
  | "git_commit"
  | "schema_migration_version"
  | "schema_migration_checksum"
  | "postgres_server_version"
  | "pg_dump_version"
>;

/** A stored file and where this backup must hold it. */
interface Expected {
  object: StoredObject;
  path: string;
}

/** The expected files that `found` lacks, or has with another size or, once it is read, another content. */
function lostFrom(expected: readonly Expected[], found: readonly (StorageFile | StorageEntry)[]): StoredObject[] {
  const byPath = new Map(found.map((file) => [file.path, file]));
  return expected.filter(({ object, path }) => {
    const file = byPath.get(path);
    return !file || (object.bytes !== null && object.bytes !== file.size) || ("sha256" in file && object.sha256 !== null && object.sha256 !== file.sha256);
  }).map(({ object }) => object);
}

async function lostFromDirectories(expected: readonly Expected[]): Promise<StoredObject[]> {
  const lost: StoredObject[] = [];
  for (const { object, path } of expected) {
    const content = await hashFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!content || (object.bytes !== null && object.bytes !== content.size) || (object.sha256 !== null && object.sha256 !== content.sha256)) lost.push(object);
  }
  return lost;
}

export async function assertSafeBackupTree(root: string): Promise<void> {
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink()) {
    throw new BackupError(`backup source contains a symbolic link: ${root}`);
  }
  if (!rootStat.isDirectory()) {
    throw new BackupError(`backup source is not a directory: ${root}`);
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      throw new BackupError(`backup source contains a symbolic link: ${path}`);
    }
    if (entry.isDirectory()) {
      await assertSafeBackupTree(path);
      continue;
    }
    if (!entry.isFile()) {
      throw new BackupError(`backup source contains an unsupported file type: ${path}`);
    }
  }
}

export async function runScheduledBackup(
  config: ServerConfig,
  policy?: InstanceOperationsPolicy,
  log?: { warn(message: string): void },
): Promise<void> {
  const service = new BackupService(config, policy, log);
  await service.createBackup("auto");
  await service.pruneOldBackups();
}

export function automaticBackupIsDue(
  entries: readonly BackupEntry[],
  intervalHours: number,
  now: Date = new Date(),
): boolean {
  const latestCreatedAt = entries.reduce((latest, entry) => {
    if (entry.kind !== "auto") return latest;
    const createdAt = Date.parse(entry.created_at);
    return Number.isFinite(createdAt) ? Math.max(latest, createdAt) : latest;
  }, Number.NEGATIVE_INFINITY);
  if (!Number.isFinite(latestCreatedAt)) return true;
  return latestCreatedAt + intervalHours * 60 * 60 * 1000 <= now.getTime();
}

async function publishArchive(source: string, stem: string): Promise<string> {
  for (let suffix = 0; ; suffix += 1) {
    const path = `${stem}${suffix ? `-${suffix}` : ""}.tar.gz`;
    try {
      await link(source, path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

async function gitCommit(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { timeout: 10_000 });
    const commit = stdout.trim();
    return commit || null;
  } catch {
    return null;
  }
}

function formatTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
