import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, statfs, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import type { ServerConfig } from "../../../config.js";
import {
  ObjectLimitError,
  ObjectMissingError,
  StoreFullError,
  StoreUnavailableError,
  type FileBucket,
  type FileObjectStore,
  type ObjectKey,
} from "./objectStore.js";

/** Its presence says that the storage of a bucket is mounted. */
export const FILE_BUCKET_MARKER = ".rainver-file-store";
const NO_LINK = constants.O_NOFOLLOW | constants.O_NONBLOCK;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const isAbsent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "");
/** Something on the way is absent, no directory, or a link that leads in a circle. */
const isUnreachable = (error: unknown) => isAbsent(error) || codeOf(error) === "ELOOP";
const isFull = (error: unknown) => ["ENOSPC", "EDQUOT"].includes(codeOf(error) ?? "");

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** A handle whose file cannot be examined is closed, because nobody else would. */
async function statOrClose(handle: FileHandle): Promise<Stats> {
  try {
    return await handle.stat();
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function writeFully(handle: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  for (let done = 0; done < bytes.byteLength;) {
    done += (await handle.write(bytes, done, bytes.byteLength - done, position + done)).bytesWritten;
  }
}

export function bucketRoots(config: Pick<ServerConfig, "rainverHome" | "artifactStorageRoot">): Record<FileBucket, string> {
  return { files: resolve(config.rainverHome, "storage", "files"), artifacts: resolve(config.artifactStorageRoot) };
}

/** Objects as files on the server's own disk (backend `server_local`). */
export class LocalFileObjectStore implements FileObjectStore {
  private readonly roots: Readonly<Record<FileBucket, string>>;

  constructor(config: Pick<ServerConfig, "rainverHome" | "artifactStorageRoot">) {
    this.roots = bucketRoots(config);
  }

  private async path({ bucket, key }: ObjectKey): Promise<string> {
    const root = this.roots[bucket], path = resolve(root, key);
    if (key.includes("\0") || !path.startsWith(root + sep)) throw new Error("Invalid object key");
    if (!await this.bucketReady(bucket)) throw new StoreUnavailableError();
    return path;
  }

  /** False when a link leads to `directory` from the bucket. Throws when it is absent. */
  private async reachedWithoutLink(root: string, directory: string): Promise<boolean> {
    return await realpath(directory) === join(await realpath(root), relative(root, directory));
  }

  /**
   * Creates what is missing below the bucket one level at a time, so that
   * nothing is created behind a link. A directory that is already there may
   * have been made a moment ago by a request that has not synced it yet.
   */
  private async createDirectory(root: string, directory: string): Promise<void> {
    if (directory === root) return;
    const parent = dirname(directory);
    await this.createDirectory(root, parent);
    try {
      if (!await this.reachedWithoutLink(root, parent)) throw new ObjectMissingError();
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (isUnreachable(error)) throw new ObjectMissingError();
      if (codeOf(error) !== "EEXIST") throw error;
    }
    await syncDirectory(parent);
  }

  /** Opens a regular file and follows no link on the way from the bucket to the object. */
  private async open(root: string, path: string, flags: number): Promise<FileHandle> {
    try {
      if (!await this.reachedWithoutLink(root, dirname(path))) throw new ObjectMissingError();
      const handle = await open(path, flags | NO_LINK, 0o600);
      if ((await statOrClose(handle)).isFile()) return handle;
      await handle.close();
    } catch (error) {
      if (!isUnreachable(error)) throw error;
    }
    throw new ObjectMissingError();
  }

  async append(key: ObjectKey, offset: number, bytes: AsyncIterable<Uint8Array>, limit: number): Promise<number> {
    const root = this.roots[key.bucket], path = await this.path(key), directory = dirname(path);
    if (offset === 0) {
      try {
        await this.createDirectory(root, directory);
      } catch (error) {
        if (isFull(error)) throw new StoreFullError(0);
        throw error;
      }
    }
    let handle: FileHandle;
    try {
      handle = await this.open(root, path, constants.O_RDWR | (offset === 0 ? constants.O_CREAT : 0));
    } catch (error) {
      if (isFull(error)) throw new StoreFullError(0);
      throw error;
    }
    try {
      // Extending a shorter object would fill the gap with zeros.
      if ((await handle.stat()).size < offset) throw new ObjectMissingError();
      await handle.truncate(offset);
      let length = offset;
      try {
        for await (const chunk of bytes) {
          if (length - offset + chunk.byteLength > limit) throw new ObjectLimitError();
          await writeFully(handle, chunk, length);
          length += chunk.byteLength;
        }
        await handle.datasync();
        if (offset === 0) await syncDirectory(directory);
      } catch (error) {
        if (!isFull(error)) throw error;
        const kept = await handle.datasync().then(() => length, () => offset);
        throw new StoreFullError(kept);
      }
      return length;
    } finally {
      await handle.close();
    }
  }

  async openRange(key: ObjectKey, start: number, endInclusive: number): Promise<Readable> {
    const handle = await this.open(this.roots[key.bucket], await this.path(key), constants.O_RDONLY);
    if ((await statOrClose(handle)).size <= endInclusive) {
      await handle.close();
      throw new ObjectMissingError();
    }
    return handle.createReadStream({ start, end: endInclusive });
  }

  async openFile(key: ObjectKey): Promise<FileHandle> {
    return this.open(this.roots[key.bucket], await this.path(key), constants.O_RDONLY);
  }

  async stat(key: ObjectKey): Promise<{ size: number } | null> {
    const path = await this.path(key);
    try {
      const handle = await this.open(this.roots[key.bucket], path, constants.O_RDONLY);
      try {
        return { size: (await handle.stat()).size };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof ObjectMissingError) return null;
      throw error;
    }
  }

  async remove(key: ObjectKey): Promise<void> {
    const path = await this.path(key);
    try {
      if (!await this.reachedWithoutLink(this.roots[key.bucket], dirname(path))) throw new ObjectMissingError();
      await unlink(path);
    } catch (error) {
      if (codeOf(error) === "ELOOP") throw new ObjectMissingError();
      if (!isAbsent(error)) throw error;
    }
  }

  /** Regular files only: a link and what is behind it are not the store's. */
  async *list(bucket: FileBucket): AsyncGenerator<{ key: string; writtenAt: Date }> {
    if (!await this.bucketReady(bucket)) throw new StoreUnavailableError();
    const root = this.roots[bucket], directories = [root];
    for (let directory = directories.pop(); directory !== undefined; directory = directories.pop()) {
      const entries = await opendir(directory).catch((error: unknown) => {
        if (isAbsent(error)) return [];
        throw error;
      });
      for await (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) directories.push(path);
        if (!entry.isFile() || path === join(root, FILE_BUCKET_MARKER)) continue;
        const found = await lstat(path).catch((error: unknown) => {
          if (isAbsent(error)) return null;
          throw error;
        });
        if (found) yield { key: relative(root, path).split(sep).join("/"), writtenAt: found.mtime };
      }
    }
  }

  async createBucket(bucket: FileBucket): Promise<void> {
    const root = this.roots[bucket];
    await mkdir(root, { recursive: true, mode: 0o700 });
    try {
      const marker = await open(join(root, FILE_BUCKET_MARKER), "wx", 0o600);
      try {
        await marker.sync();
      } finally {
        await marker.close();
      }
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error;
    }
    await syncDirectory(root);
  }

  async bucketReady(bucket: FileBucket): Promise<boolean> {
    try {
      const marker = await open(join(this.roots[bucket], FILE_BUCKET_MARKER), constants.O_RDONLY | NO_LINK);
      await marker.close();
      return true;
    } catch (error) {
      if (isAbsent(error)) return false;
      throw error;
    }
  }

  async bucketEmpty(bucket: FileBucket): Promise<boolean> {
    try {
      const directory = await opendir(this.roots[bucket]);
      try {
        return await directory.read() === null;
      } finally {
        await directory.close();
      }
    } catch (error) {
      if (isAbsent(error)) return true;
      throw error;
    }
  }

  async freeBytes(bucket: FileBucket): Promise<number> {
    const disk = await statfs(this.roots[bucket]);
    return disk.bavail * disk.bsize;
  }
}
