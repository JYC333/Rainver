import type { FileHandle } from "node:fs/promises";
import type { Readable } from "node:stream";

/**
 * A named storage root. Everything new goes to `files`. `artifacts` is the
 * Artifact storage: originals saved there before that stay where they lie.
 */
export type FileBucket = "files" | "artifacts";

/** Where one object is. Only this directory turns it into a place on disk. */
export interface ObjectKey {
  bucket: FileBucket;
  key: string;
}

export interface FileObjectStore {
  /**
   * Cuts the object at `offset`, writes `bytes` behind it and makes them
   * durable. Resolves with the durable length once nothing can write to the
   * object any more. More than `limit` bytes throws `ObjectLimitError`.
   */
  append(key: ObjectKey, offset: number, bytes: AsyncIterable<Uint8Array>, limit: number): Promise<number>;
  /** Bytes `start` to `endInclusive`. Destroying the stream closes the object. */
  openRange(key: ObjectKey, start: number, endInclusive: number): Promise<Readable>;
  /** The object itself, open for reading, for a process that reads parts of it. The caller closes it. */
  openFile(key: ObjectKey): Promise<FileHandle>;
  stat(key: ObjectKey): Promise<{ size: number } | null>;
  /** An absent object counts as removed. One behind a link is not the store's: it stays, and this throws `ObjectMissingError`. */
  remove(key: ObjectKey): Promise<void>;
  /** Every object in the bucket with the time of its last write, in no order. What was written since it began may be missing. */
  list(bucket: FileBucket): AsyncIterable<{ key: string; writtenAt: Date }>;
  /** Creates the bucket and its marker if there is none. The caller has made sure that nothing is stored in it yet. */
  createBucket(bucket: FileBucket): Promise<void>;
  /** False when the bucket's marker is absent: the storage is new or not mounted. */
  bucketReady(bucket: FileBucket): Promise<boolean>;
  /** Whether there is nothing at all in the bucket's directory, or no directory. */
  bucketEmpty(bucket: FileBucket): Promise<boolean>;
  /** Free space of the disk behind the bucket. */
  freeBytes(bucket: FileBucket): Promise<number>;
}

/** The bucket's marker is absent. Nothing may be concluded about its objects, and nothing changes. */
export class StoreUnavailableError extends Error {
  constructor() {
    super("file_store_unavailable");
    this.name = "StoreUnavailableError";
  }
}

/** There is no such object, or it is shorter than what was recorded. */
export class ObjectMissingError extends Error {
  constructor() {
    super("The stored object is missing or shorter than recorded");
    this.name = "ObjectMissingError";
  }
}

export class ObjectLimitError extends Error {
  constructor() {
    super("More bytes arrived than the object may take");
    this.name = "ObjectLimitError";
  }
}

/** The disk is full. `durable` bytes of the object were kept. */
export class StoreFullError extends Error {
  constructor(readonly durable: number) {
    super("The storage is full");
    this.name = "StoreFullError";
  }
}
