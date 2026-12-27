import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listFolderDirectory, type FileNode } from "@rainver/folder-read";
import { searchFolderFiles } from "../src/modules/projectFolders/fileSearch.js";

const wide = { directories: 2_000, milliseconds: 60_000 };

describe("Folder file search", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "folder-search-"));
    for (const dir of ["docs/design", "node_modules/plan", "src"]) await mkdir(join(root, dir), { recursive: true });
    for (const file of ["docs/design/plan.md", "docs/Plan notes.md", "src/index.ts", "node_modules/plan/index.js", ".env"]) await writeFile(join(root, file), "x");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));
  const list = (path: string, offset: number) => listFolderDirectory(root, path, { offset });

  it("finds files by every word of the query, in names before directories", async () => {
    const { items, incomplete } = await searchFolderFiles("plan", list, wide);
    expect(items.map(item => item.path)).toEqual(["docs/Plan notes.md", "docs/design/plan.md"]);
    expect(incomplete).toBe(false);
    expect((await searchFolderFiles("DESIGN plan", list, wide)).items.map(item => item.path)).toEqual(["docs/design/plan.md"]);
    expect((await searchFolderFiles("design index", list, wide)).items).toEqual([]);
  });

  it("never names what the file tree withholds: excluded directories, secrets and links out", async () => {
    const outside = await mkdtemp(join(tmpdir(), "folder-search-outside-"));
    try {
      await writeFile(join(outside, "index-private.txt"), "x");
      await symlink(outside, join(root, "linked"));
      expect((await searchFolderFiles("index", list, wide)).items.map(item => item.path)).toEqual(["src/index.ts"]);
      expect((await searchFolderFiles(".env", list, wide)).items).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("stops at its bound and says the answer is incomplete", async () => {
    const endless = vi.fn(async (path: string): Promise<FileNode> => ({ name: "d", path, type: "dir", children: [
      { name: "next", path: `${path}/next`, type: "dir" }, { name: "plan.md", path: `${path}/plan.md`, type: "file" }] }));
    const result = await searchFolderFiles("plan", endless, { directories: 5, milliseconds: 60_000 });
    expect(endless).toHaveBeenCalledTimes(5);
    expect(result.incomplete).toBe(true);
    expect(result.items).toHaveLength(5);
  });

  it("ends a listing that outlasts the time bound, keeps what it found and says it is incomplete", async () => {
    let ended = false;
    const slow = (path: string, _offset: number, signal: AbortSignal): Promise<FileNode> => path === "."
      ? Promise.resolve({ name: "r", path: ".", type: "dir", children: [{ name: "plan.md", path: "plan.md", type: "file" }, { name: "far", path: "far", type: "dir" }] })
      // Answers neither in time nor to its signal: the search does not wait for it.
      : new Promise(() => { signal.addEventListener("abort", () => { ended = true; }); });
    const started = Date.now();
    await expect(searchFolderFiles("plan", slow, { directories: 40, milliseconds: 60 })).resolves.toEqual({ items: [{ path: "plan.md", name: "plan.md" }], incomplete: true });
    expect(ended).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    // The Folder's own listing too slow: nothing found yet, and not presented as "no matches".
    await expect(searchFolderFiles("plan", () => new Promise(() => undefined), { directories: 40, milliseconds: 30 })).resolves.toEqual({ items: [], incomplete: true });
  });

  it("stops the listing in progress when the reader goes away, and starts no other", async () => {
    const reader = new AbortController();
    const signals: AbortSignal[] = [];
    const list = vi.fn((_path: string, _offset: number, signal: AbortSignal) => { signals.push(signal); return new Promise<FileNode>(() => undefined); });
    const search = searchFolderFiles("plan", list, { ...wide, signal: reader.signal });
    reader.abort(new Error("gone"));
    await expect(search).rejects.toThrow("gone");
    expect(signals.map(signal => signal.aborted)).toEqual([true]);
    await expect(searchFolderFiles("plan", list, { ...wide, signal: reader.signal })).rejects.toThrow("gone");
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("reads every page of a directory, skips one it cannot open and fails when the Folder itself cannot be read", async () => {
    const pages: Record<string, FileNode> = {
      ".:0": { name: "r", path: ".", type: "dir", children: [{ name: "locked", path: "locked", type: "dir" }], next_offset: 1 },
      ".:1": { name: "r", path: ".", type: "dir", children: [{ name: "plan.md", path: "plan.md", type: "file" }] },
    };
    const read = async (path: string, offset: number) => {
      const page = pages[`${path}:${offset}`];
      if (!page) throw new Error("denied");
      return page;
    };
    await expect(searchFolderFiles("plan", read, wide)).resolves.toEqual({ items: [{ path: "plan.md", name: "plan.md" }], incomplete: true });
    await expect(searchFolderFiles("plan", async () => { throw new Error("offline"); }, wide)).rejects.toThrow("offline");
  });
});
