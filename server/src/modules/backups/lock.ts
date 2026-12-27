import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

/*
 * The one lock between whatever copies the stored files and whatever removes
 * them. It is a kernel lock (`flock`) on a file in the backup directory, so it
 * also holds between processes and between containers that share that directory.
 * The kernel gives it to one at a time and frees it when its holder is gone,
 * however that ended, so nobody ever has to judge whether a holder still lives.
 * The file itself stays and means nothing: removing it would let a second
 * holder in, on a new file.
 */

export type BackupLockHolder = "backup" | "file_removal";
const LOCK_FILE = ".backup.lock";
const ASK_AGAIN_MS = 250;
/** What `flock` is told to answer when somebody else holds the lock. */
const HELD_BY_ANOTHER = 75;

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

export class BackupInProgressError extends BackupError {
  constructor(message = "backup already in progress") {
    super(message);
    this.name = "BackupInProgressError";
  }
}

export async function prepareBackupRoot(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

/** The lock, held for as long as `file` is open. */
export class BackupLock {
  private readonly path: string;
  private readonly file: FileHandle;
  private released = false;

  constructor(path: string, file: FileHandle) {
    this.path = path;
    this.file = file;
  }

  /** Whether the open file is still the one that others find and lock. It is not once somebody removed or replaced the lock file. */
  async isHeld(): Promise<boolean> {
    if (this.released) return false;
    const own = await this.file.stat({ bigint: true }), found = await lstat(this.path, { bigint: true }).catch(() => null);
    return found !== null && found.ino === own.ino && found.dev === own.dev;
  }

  /** Asked before what must not happen beside another holder. */
  async require(): Promise<void> {
    if (!await this.isHeld()) throw new BackupError("the backup lock was lost, because its file was removed or replaced");
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.file.close();
  }
}

/** Takes the lock of `backupRoot`, waiting up to `waitMs` for its holder. */
export async function acquireBackupLock(backupRoot: string, holder: BackupLockHolder, { waitMs = 0 }: { waitMs?: number } = {}): Promise<BackupLock> {
  const path = join(backupRoot, LOCK_FILE), until = performance.now() + waitMs;
  for (;;) {
    const file = await open(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600), lock = new BackupLock(path, file);
    try {
      if (await lockFile(file) && await lock.isHeld()) {
        // For people only. A previous build does not ask the kernel: it judges a lock by this text and by the
        // age of the file, so it and this build must never use the same directory at the same time.
        await file.truncate();
        await file.writeFile(`pid=${process.pid} host=${hostname()} holder=${holder} acquired_at=${new Date().toISOString()}\n`);
        return lock;
      }
    } catch (error) {
      await lock.release();
      throw error;
    }
    await lock.release();
    if (performance.now() >= until) throw new BackupInProgressError();
    await wait(ASK_AGAIN_MS);
  }
}

/** Node has no call for it. The lock belongs to the open file, which `flock` shares with this process, and so outlives `flock`. */
async function lockFile(file: FileHandle): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn("flock", ["--exclusive", "--nonblock", "--conflict-exit-code", String(HELD_BY_ANOTHER), "3"], {
      stdio: ["ignore", "ignore", "pipe", file.fd], env: { PATH: process.env.PATH },
    });
    let errors = "";
    child.stderr!.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-500); });
    child.on("error", (error) => reject(new BackupError(`flock (util-linux) is needed for the backup lock: ${error.message}`)));
    child.on("close", (code, signal) => code === 0 ? resolve(true) : code === HELD_BY_ANOTHER ? resolve(false)
      : reject(new BackupError(`the backup lock could not be taken: flock ended with ${signal ?? code} ${errors.trim()}`)));
  });
}
