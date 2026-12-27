import type { ServerConfig } from "../../../config.js";
import { LocalFileObjectStore } from "./localObjectStore.js";
import type { FileObjectStore } from "./objectStore.js";

export * from "./objectStore.js";
export { bucketRoots } from "./localObjectStore.js";

const stores = new WeakMap<ServerConfig, FileObjectStore>();
let override: FileObjectStore | null = null;

export function fileObjectStore(config: ServerConfig): FileObjectStore {
  if (override) return override;
  let store = stores.get(config);
  if (!store) stores.set(config, store = new LocalFileObjectStore(config));
  return store;
}

/** Tests put a store of their own in place, for example one that reports a nearly full disk. */
export function __setFileObjectStoreForTests(store: FileObjectStore | null): void {
  override = store;
}
