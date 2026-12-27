import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

/**
 * Who has the machine: any number of database test files, or one load test.
 *
 * The lock is a file outside the checkout, so runs of every worktree see each
 * other. (PostgreSQL cannot do this: checkouts with different migrations
 * use different containers.) A file holds it shared while it runs. A load test
 * holds it exclusively, and files of any other run wait until it ends.
 *
 * `flock` keeps the lock for as long as its child reads our pipe, so a killed
 * run leaves nothing behind.
 */
const LOCK = join(tmpdir(), `rainver-test-machine-${userInfo().uid}.lock`);
/** Between files of a busy run there is rarely a gap; past this the load test runs beside it and says so. */
const WAIT_MS = 180_000;
const POLL_MS = 500;

export interface MachineTurn {
  /** False when nothing kept other database tests from running beside the holder. */
  readonly alone: boolean;
  release(): Promise<void>;
}

/** Null when `--nonblock` found it taken. Throws when the machine has no `flock`. */
async function hold(flags: string[], lock: string): Promise<ChildProcess | null> {
  const child = spawn("flock", [...flags, lock, "sh", "-c", "echo held; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
  // A holder that died took its lock along; closing its pipe is then not an error.
  child.stdin!.on("error", () => undefined);
  const outcome = await Promise.race([
    once(child, "error").then(([error]) => { throw error as Error; }),
    once(child.stdout!, "data").then(() => "held" as const),
    once(child, "close").then(([code]) => code as number | null),
  ]);
  if (outcome === "held") return child;
  if (outcome === 1 && flags.includes("--nonblock")) return null;
  throw new Error(`flock ended with ${outcome}`);
}
function turn(child: ChildProcess | null, alone: boolean): MachineTurn {
  return { alone, release: async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, "close");
    child.stdin!.end();
    await closed;
  } };
}
/** macOS has no `flock`: files then run without turns, and a load test never counts itself alone. */
const missing = (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return null;
};

/** An ordinary file: beside other files, never beside a load test that has the machine to itself. */
export async function takeSharedTurn(lock = LOCK): Promise<MachineTurn> {
  return turn(await hold(["--shared"], lock).catch(missing), false);
}

/** A load test. It asks again and again and never queues, so while it waits it holds nobody up. */
export async function takeWholeMachine(waitMs = Number(process.env.LOAD_TEST_WAIT_SECONDS ?? WAIT_MS / 1000) * 1000, lock = LOCK): Promise<MachineTurn> {
  const until = Date.now() + waitMs;
  try {
    for (;;) {
      const child = await hold(["--exclusive", "--nonblock"], lock);
      if (child) return turn(child, true);
      if (Date.now() >= until) break;
      await new Promise((done) => { setTimeout(done, POLL_MS); });
    }
  } catch (error) { return turn(missing(error), false); }
  return takeSharedTurn(lock);
}
