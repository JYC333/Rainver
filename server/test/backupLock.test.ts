import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BackupArchives } from "../src/modules/backups/archives.js";
import { acquireBackupLock, BackupInProgressError } from "../src/modules/backups/lock.js";

/** The lock between a backup and the removal of stored files. */
describe("backup lock", () => {
  let root: string, path: string;
  const refused = (waitMs = 0) => expect(acquireBackupLock(root, "backup", { waitMs })).rejects.toBeInstanceOf(BackupInProgressError);
  const taken = async () => (await acquireBackupLock(root, "backup")).release();
  /** A process that has a go at the lock for `ms`. Resolves with what it said and what ended it. */
  const taker = (ms: number) => new Promise<{ said: string[]; code: number | null; signal: string | null; errors: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "support", "backupLockTaker.ts"), root, String(ms)], { stdio: ["ignore", "pipe", "pipe"] });
    let said = "", errors = "";
    child.stdout.on("data", (chunk: Buffer) => { said += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { errors += chunk; });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ said: said.split("\n").filter(Boolean), code, signal, errors }));
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rainver-lock-"));
    path = join(root, ".backup.lock");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("is held by one at a time, names its holder, and lets another wait for it", async () => {
    const first = await acquireBackupLock(root, "file_removal");
    expect(await first.isHeld()).toBe(true);
    expect(await readFile(path, "utf8")).toMatch(new RegExp(`^pid=${process.pid} host=${hostname()} holder=file_removal acquired_at=\\S+\n$`));
    await refused();
    const waiting = acquireBackupLock(root, "backup", { waitMs: 5_000 });
    await first.release();
    const second = await waiting;
    // A release that comes late does not take the lock from its next holder.
    await first.release();
    expect([await first.isHeld(), await second.isHeld()]).toEqual([false, true]);
    await refused(300);
    await second.release();
    await taken();
  });

  it("never has two holders, however many processes want it and however they end", async () => {
    const until = Date.now() + 4_000, held = { times: 0, killed: 0 };
    await Promise.all(Array.from({ length: 10 }, async () => {
      while (Date.now() < until) {
        const { said, code, signal, errors } = await taker(until - Date.now());
        expect(said).not.toContain("two holders");
        expect(signal === "SIGKILL" || code === 0, errors).toBe(true);
        held.times += said.length;
        if (signal) held.killed += 1;
      }
    }));
    // Holders were killed again and again, and none of them kept the next one out.
    expect(held.killed).toBeGreaterThan(5);
    expect(held.times).toBeGreaterThan(held.killed);
    await taken();
  }, 30_000);

  it("is free whatever a file says that nobody has locked", async () => {
    await writeFile(path, `pid=${process.ppid} host=another-host holder=backup acquired_at=${new Date().toISOString()} id=theirs\n`);
    await taken();
  });

  it("knows that it is lost once its file was removed, and leaves the next holder's alone", async () => {
    const first = await acquireBackupLock(root, "backup");
    await unlink(path);
    expect(await first.isHeld()).toBe(false);
    const second = await acquireBackupLock(root, "file_removal");
    await expect(first.require()).rejects.toThrow(/lock was lost/);
    await first.release();
    expect(await second.isHeld()).toBe(true);
    await refused();
    await second.release();
  });

  it("follows no link to a file elsewhere", async () => {
    const elsewhere = join(root, "elsewhere");
    await writeFile(elsewhere, "theirs");
    await symlink(elsewhere, path);
    await expect(acquireBackupLock(root, "backup")).rejects.toMatchObject({ code: "ELOOP" });
    expect(await readFile(elsewhere, "utf8")).toBe("theirs");
  });

  it("is asked before a cleanup removes a leftover or notes what it read", async () => {
    const archives = new BackupArchives(root), leftOver = join(root, `auto.tar.gz.tmp-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`), old = new Date(Date.now() - 2 * 86_400_000);
    await mkdir(archives.objects);
    await writeFile(join(archives.objects, "self-contained.json"), JSON.stringify([{ name: "gone.tar.gz", size: 1, mtime_ms: 1 }]));
    const noted = () => readFile(join(archives.objects, "self-contained.json"), "utf8");
    const lost = await acquireBackupLock(root, "backup");
    await unlink(path);
    // With nothing left over, the note is the first thing it would change.
    await expect(archives.pruneObjects(lost)).rejects.toThrow(/lock was lost/);
    expect(await noted()).toContain("gone.tar.gz");
    await writeFile(leftOver, "");
    await utimes(leftOver, old, old);
    await expect(archives.pruneObjects(lost)).rejects.toThrow(/lock was lost/);
    await access(leftOver);
    await lost.release();
    const held = await acquireBackupLock(root, "backup");
    expect(await archives.pruneObjects(held)).toEqual({ removed: 0, unread: [] });
    await expect(access(leftOver)).rejects.toThrow();
    expect(await noted()).toBe("[]");
    await held.release();
  });

  it("is not taken when flock cannot say who holds it", async () => {
    const PATH = process.env.PATH;
    process.env.PATH = root;
    try {
      await expect(acquireBackupLock(root, "backup")).rejects.toThrow(/flock \(util-linux\) is needed/);
    } finally {
      process.env.PATH = PATH;
    }
    await taken();
  });
});
