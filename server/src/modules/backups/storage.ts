import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink, utimes } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { BackupError } from "./lock.js";

/*
 * The files under `storage/`. An incremental archive names them in a manifest,
 * and their bytes lie once in `backups/objects/<first two>/<sha256>`, shared by
 * all archives. A self-contained archive holds them itself.
 */

/** One file under `storage/`, as a line of `storage.manifest.jsonl` describes it. */
export interface StorageEntry {
  /** Relative to the data root, so it begins with `storage/`. */
  path: string;
  size: number;
  /** Nanoseconds since the epoch, which a JSON number cannot hold. */
  mtime_ns: string;
  mode: number;
  sha256: string;
  /** When its bytes were last read, rather than taken to be what they were. */
  read_at: string;
}

export interface StorageFile {
  path: string;
  source: string;
  size: number;
  mtimeNs: bigint;
  mode: number;
}

export const OBJECT_NAME = /^[0-9a-f]{64}$/;
export const TEMPORARY_OBJECT = ".tmp-";
/** A file that looks unchanged is read again after this time, so that damage in either copy does not stay unseen. */
const READ_AGAIN_MS = 30 * 86_400_000;
/** A file written this shortly before it was read may have been written again within the same tick of its clock. */
const SETTLED_MS = 2_000;
const CHUNK_BYTES = 1024 * 1024;

const isAbsent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** The files under `storage/` that `belongs` lets in. One that goes away meanwhile is left out. */
export async function listStorage(dataRoot: string, belongs: (path: string) => boolean): Promise<StorageFile[]> {
  const files: StorageFile[] = [];
  const look = async (source: string): Promise<void> => {
    const stat = await lstat(source, { bigint: true }).catch((error: unknown) => {
      if (isAbsent(error)) return null;
      throw error;
    });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new BackupError(`backup source contains a symbolic link: ${source}`);
    if (stat.isDirectory()) {
      for (const name of (await readdir(source)).sort()) {
        if (name.includes("\uFFFD")) throw new BackupError(`backup source contains a name that is not UTF-8: ${join(source, name)}`);
        await look(join(source, name));
      }
      return;
    }
    if (!stat.isFile()) throw new BackupError(`backup source contains an unsupported file type: ${source}`);
    if (!belongs(source)) return;
    files.push({ path: relative(dataRoot, source).split(sep).join("/"), source, size: Number(stat.size), mtimeNs: stat.mtimeNs, mode: Number(stat.mode & 0o777n) });
  };
  await look(join(dataRoot, "storage"));
  return files;
}

/** Copies a file and says what its bytes are. */
async function copyHashed(source: string, destination: string, durable: boolean): Promise<{ sha256: string; size: number }> {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const output = await open(destination, "wx", 0o600);
    try {
      const hash = createHash("sha256"), chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      let size = 0;
      for (;;) {
        const { bytesRead } = await input.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        const bytes = chunk.subarray(0, bytesRead);
        hash.update(bytes);
        await output.appendFile(bytes);
        size += bytesRead;
      }
      if (durable) await output.sync();
      return { sha256: hash.digest("hex"), size };
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

export async function hashFile(path: string): Promise<{ sha256: string; size: number }> {
  const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of input.createReadStream({ highWaterMark: CHUNK_BYTES, autoClose: false })) {
      hash.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    await input.close();
  }
}

export async function syncPath(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const describe = (file: StorageFile, content: { sha256: string; size: number }, readAt: number): StorageEntry =>
  ({ path: file.path, size: content.size, mtime_ns: String(file.mtimeNs), mode: file.mode, sha256: content.sha256, read_at: new Date(readAt).toISOString() });

export type StorageCapture = (files: readonly StorageFile[]) => Promise<StorageEntry[]>;

async function each(files: readonly StorageFile[], take: (file: StorageFile) => Promise<StorageEntry>): Promise<StorageEntry[]> {
  const entries: StorageEntry[] = [];
  for (const file of files) {
    try {
      entries.push(await take(file));
    } catch (error) {
      if (!isAbsent(error)) throw error;
      // It went away since it was listed. Whether the backup may lack it is judged afterwards.
      if (await lstat(file.source).then(() => true, () => false)) throw error;
    }
  }
  return entries;
}

/** Keeps the bytes as shared objects, and copies only what `previous` does not already describe. */
export function captureObjects(objects: string, previous: readonly StorageEntry[]): StorageCapture {
  return async (files) => {
    const known = new Map(previous.map((entry) => [entry.path, entry])), touched = new Set<string>();
    await mkdir(objects, { recursive: true, mode: 0o700 });
    const entries = await each(files, async (file) => {
      const before = known.get(file.path);
      if (before && await isUnchanged(objects, file, before)) return before;
      const readAt = Date.now(), temporary = join(objects, `${TEMPORARY_OBJECT}${randomUUID()}`);
      try {
        const content = await copyHashed(file.source, temporary, true), path = objectPath(objects, content.sha256);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        // Also where the object is there already: a new copy replaces one that may be damaged.
        await rename(temporary, path);
        touched.add(dirname(path));
        return describe(file, content, readAt);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    });
    for (const directory of touched) await syncPath(directory);
    if (touched.size) await syncPath(objects);
    return entries;
  };
}

async function isUnchanged(objects: string, file: StorageFile, before: StorageEntry): Promise<boolean> {
  const readAt = Date.parse(before.read_at);
  if (before.size !== file.size || before.mtime_ns !== String(file.mtimeNs) || before.mode !== file.mode) return false;
  if (!(Date.now() - readAt < READ_AGAIN_MS) || readAt - Number(file.mtimeNs / 1_000_000n) < SETTLED_MS) return false;
  const object = await lstat(objectPath(objects, before.sha256)).catch(() => null);
  return object !== null && object.isFile() && object.size === before.size;
}

/** Copies the files into `staging`, for an archive that holds everything itself. */
export function captureCopies(staging: string): StorageCapture {
  return async (files) => {
    // Also without any file: a restore then empties the storage instead of leaving it as it is.
    await mkdir(join(staging, "storage"), { recursive: true, mode: 0o700 });
    return each(files, async (file) => {
      const readAt = Date.now(), destination = join(staging, file.path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      const content = await copyHashed(file.source, destination, false), mtime = Number(file.mtimeNs / 1_000n) / 1_000_000;
      await utimes(destination, mtime, mtime);
      return describe(file, content, readAt);
    });
  };
}

export function objectPath(objects: string, sha256: string): string {
  return join(objects, sha256.slice(0, 2), sha256);
}
