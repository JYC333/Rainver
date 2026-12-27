import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

/**
 * One of many processes that want the backup lock of the directory in its
 * first argument. Each time it has it, it looks for another holder. In one of
 * four times it is killed while it holds the lock, as a container is.
 */
// Node runs this file as it is, so the name must be the one on disk.
const { acquireBackupLock, BackupInProgressError } = await import(new URL("../../src/modules/backups/lock.ts", import.meta.url).href) as typeof import("../../src/modules/backups/lock.js");
const root = process.argv[2]!, inside = join(root, "inside"), until = Date.now() + Number(process.argv[3]);
while (Date.now() < until) {
  const lock = await acquireBackupLock(root, Math.random() < 0.5 ? "backup" : "file_removal").catch((error: unknown) => {
    if (error instanceof BackupInProgressError) return null;
    throw error;
  });
  if (lock) {
    await writeFile(inside, "", { flag: "wx" }).catch(() => { console.log("two holders"); });
    await wait(Math.random() * 3);
    await unlink(inside).catch(() => undefined);
    console.log("held");
    if (Math.random() < 0.25) process.kill(process.pid, "SIGKILL");
    await lock.release();
  }
  await wait(Math.random() * 3);
}
