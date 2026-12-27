import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { BackupLock } from "./lock.js";
import { OBJECT_NAME, TEMPORARY_OBJECT, type StorageEntry } from "./storage.js";
import { BACKUP_MANIFEST, INCREMENTAL_FORMAT, SELF_CONTAINED_FORMAT, STORAGE_MANIFEST, type BackupManifest } from "./manifest.js";

/*
 * What the archives in `backups/` say of themselves, and which shared objects
 * they need. Retention deletes an object only when every archive could be read
 * and none names it.
 */

/** What reading an archive's beginning tells. `entries` are the files its objects hold; null for one that holds its own bytes. */
interface ArchiveContents {
  entries: StorageEntry[] | null;
}

/** Remembers self-contained archives: in an old one the manifest may lie behind all its files. */
const SELF_CONTAINED_LIST = "self-contained.json";
const LEFT_OVER_MS = 86_400_000;

/** Runs `tar`, whose output may be larger than any buffer kept for it. */
export async function tar(args: readonly string[], onOutput?: (chunk: Buffer) => void): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["ignore", onOutput ? "pipe" : "ignore", "pipe"] });
    let errors = "";
    child.stdout?.on("data", (chunk: Buffer) => onOutput?.(chunk));
    child.stderr?.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-2_000); });
    child.on("error", reject);
    child.on("close", (code, signal) => code === 0 ? resolve() : reject(new Error(`tar failed (${signal ?? code}): ${errors.trim()}`)));
  });
}

/** Reads one of the first members without unpacking the rest of the archive. */
async function member(archive: string, name: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await tar(["--occurrence=1", "-xzOf", archive, `./${name}`], (chunk) => { chunks.push(chunk); });
  return Buffer.concat(chunks);
}

/** Throws when the archive does not say completely what it needs. */
export async function readArchive(archive: string): Promise<ArchiveContents> {
  const manifest = JSON.parse((await member(archive, BACKUP_MANIFEST)).toString("utf8")) as Partial<BackupManifest>;
  if (manifest.backup_format === SELF_CONTAINED_FORMAT) return { entries: null };
  if (manifest.backup_format !== INCREMENTAL_FORMAT) throw new Error("unknown backup format");
  const lines = await member(archive, STORAGE_MANIFEST);
  if (createHash("sha256").update(lines).digest("hex") !== manifest.storage?.manifest_sha256) throw new Error("the storage manifest is incomplete");
  const entries = lines.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as StorageEntry);
  if (!entries.every((entry) => OBJECT_NAME.test(entry.sha256))) throw new Error("the storage manifest is damaged");
  return { entries };
}

interface ArchiveFile { name: string; size: number; mtime_ms: number }
const sameFile = (one: ArchiveFile) => (other: ArchiveFile) => one.name === other.name && one.size === other.size && one.mtime_ms === other.mtime_ms;

/** The archives of `backupRoot`, the newest first, and the objects they share. */
export class BackupArchives {
  readonly objects: string;
  private readonly selfContained: string;

  constructor(private readonly backupRoot: string) {
    this.objects = join(backupRoot, "objects");
    this.selfContained = join(this.objects, SELF_CONTAINED_LIST);
  }

  private async list(): Promise<ArchiveFile[]> {
    const files: ArchiveFile[] = [];
    for (const name of await readdir(this.backupRoot)) {
      if (!name.endsWith(".tar.gz")) continue;
      const { size, mtimeMs } = await stat(join(this.backupRoot, name));
      files.push({ name, size, mtime_ms: mtimeMs });
    }
    return files.sort((left, right) => right.mtime_ms - left.mtime_ms || right.name.localeCompare(left.name));
  }

  private async remembered(): Promise<ArchiveFile[]> {
    try {
      const list = JSON.parse(await readFile(this.selfContained, "utf8")) as unknown;
      return Array.isArray(list) ? list as ArchiveFile[] : [];
    } catch {
      return [];
    }
  }

  private async hasObjects(): Promise<boolean> {
    return (await lstat(this.objects).catch(() => null))?.isDirectory() ?? false;
  }

  /** What the newest archive that shares objects says of them. One that cannot be read only costs copying. */
  async newestEntries(): Promise<StorageEntry[]> {
    if (!await this.hasObjects()) return [];
    const selfContained = await this.remembered();
    for (const file of await this.list()) {
      if (selfContained.some(sameFile(file))) continue;
      const contents = await readArchive(join(this.backupRoot, file.name)).catch(() => null);
      if (contents?.entries) return contents.entries;
    }
    return [];
  }

  /** Deletes the objects no archive names, while the caller holds `lock`. Resolves with the archives it could not read, for whose sake it then deletes none. */
  async pruneObjects(lock: BackupLock): Promise<{ removed: number; unread: string[] }> {
    await this.removeLeftOvers(lock, this.backupRoot, /\.tmp-[0-9a-f-]{36}$/);
    if (!await this.hasObjects()) return { removed: 0, unread: [] };
    await this.removeLeftOvers(lock, this.objects, /^\.tmp-/);
    const before = await this.remembered(), selfContained: ArchiveFile[] = [], unread: string[] = [], named = new Set<string>();
    for (const file of await this.list()) {
      if (before.some(sameFile(file))) {
        selfContained.push(file);
        continue;
      }
      try {
        const { entries } = await readArchive(join(this.backupRoot, file.name));
        if (entries) for (const { sha256 } of entries) named.add(sha256);
        else selfContained.push(file);
      } catch {
        unread.push(file.name);
      }
    }
    if (JSON.stringify(selfContained) !== JSON.stringify(before)) await this.remember(lock, selfContained);
    if (unread.length) return { removed: 0, unread };
    let removed = 0;
    for (const shard of await readdir(this.objects)) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      for (const name of await readdir(join(this.objects, shard))) {
        if (!OBJECT_NAME.test(name) || named.has(name)) continue;
        await lock.require();
        await unlink(join(this.objects, shard, name));
        removed += 1;
      }
    }
    return { removed, unread };
  }

  private async remember(lock: BackupLock, files: readonly ArchiveFile[]): Promise<void> {
    const temporary = join(this.objects, `${TEMPORARY_OBJECT}${randomUUID()}`), handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(files));
    } finally {
      await handle.close();
    }
    await lock.require();
    await rename(temporary, this.selfContained);
  }

  /** What a backup that was cut off left behind. */
  private async removeLeftOvers(lock: BackupLock, directory: string, name: RegExp): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (!entry.isFile() || !name.test(entry.name) || Date.now() - (await stat(path)).mtimeMs <= LEFT_OVER_MS) continue;
      await lock.require();
      await unlink(path);
    }
  }
}
