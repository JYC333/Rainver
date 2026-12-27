import type { FileNode } from "@rainver/folder-read";

/** One matching file, by its path inside the Folder. */
export interface FolderFileMatch { path: string; name: string; size?: number }
export interface FolderFileSearch { items: FolderFileMatch[]; /** Part of the Folder was not looked at, or more files match than are listed. */ incomplete: boolean }

export const FILE_SEARCH_QUERY_MAX = 200;
const MAX_MATCHES = 50;

/**
 * Files whose path contains every word of `query`, found by opening one
 * directory after another through `list` — the listing the file tree uses, so
 * excluded and withheld paths stay out of the answer. Nearer directories come
 * first, and the walk stops at `directories` listings or `milliseconds`: a
 * large repository answers with what was found and says it is incomplete. The
 * time bound holds inside a listing too: each is given a signal that ends it
 * when the time is up or the caller goes away (`limits.signal`, which rejects),
 * and is not waited for after that.
 */
export async function searchFolderFiles(
  query: string,
  list: (path: string, offset: number, signal: AbortSignal) => Promise<FileNode>,
  limits: { directories: number; milliseconds: number; signal?: AbortSignal },
): Promise<FolderFileSearch> {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { items: [], incomplete: false };
  limits.signal?.throwIfAborted();
  const stop = new AbortController();
  const cancel = () => stop.abort(limits.signal!.reason);
  limits.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => stop.abort(), limits.milliseconds);
  const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }));
  stopped.catch(() => undefined);
  const waiting: Array<{ path: string; offset: number }> = [{ path: ".", offset: 0 }];
  const found: FolderFileMatch[] = [];
  let incomplete = false;
  try {
    for (let listed = 0; waiting.length; listed += 1) {
      if (listed >= limits.directories || stop.signal.aborted || found.length > MAX_MATCHES) { incomplete = true; break; }
      const next = waiting.shift()!;
      let page: FileNode;
      try {
        page = await Promise.race([list(next.path, next.offset, stop.signal), stopped]);
      } catch (error) {
        if (limits.signal?.aborted) throw error;
        // Out of time, in the Folder's own listing as well: what was found so far, not a failure to read it.
        if (stop.signal.aborted) { incomplete = true; break; }
        // The root says whether this Folder can be read at all; one directory
        // that cannot be opened only leaves its own files out.
        if (next.path === "." && next.offset === 0) throw error;
        incomplete = true;
        continue;
      }
      if (page.next_offset !== undefined) waiting.unshift({ path: next.path, offset: page.next_offset });
      for (const child of page.children ?? []) {
        if (child.type === "dir") waiting.push({ path: child.path, offset: 0 });
        else if (words.every(word => child.path.toLocaleLowerCase().includes(word))) found.push({ path: child.path, name: child.name, ...(child.size === undefined ? {} : { size: child.size }) });
      }
    }
  } finally {
    clearTimeout(timer);
    limits.signal?.removeEventListener("abort", cancel);
  }
  limits.signal?.throwIfAborted();
  const named = (file: FolderFileMatch) => words.every(word => file.name.toLocaleLowerCase().includes(word)) ? 0 : 1;
  found.sort((a, b) => named(a) - named(b) || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return { items: found.slice(0, MAX_MATCHES), incomplete: incomplete || found.length > MAX_MATCHES };
}
