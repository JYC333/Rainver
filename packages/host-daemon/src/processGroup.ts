import { closeSync, existsSync, openSync, readdirSync, readFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";

/**
 * The process group a detached child leads; none if it never started. Its number
 * is not given out again while the group has a member. So if a process has it
 * after the child was reaped, the group is gone and the number somebody else's.
 */
function groupOf(child: ChildProcess): number | undefined {
  const reaped = child.exitCode !== null || child.signalCode !== null;
  return reaped && existsSync(`/proc/${child.pid}`) ? undefined : child.pid;
}

/** Signal a child and its descendants when it was spawned detached. */
export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): boolean {
  const pgid = groupOf(child);
  if (pgid === undefined) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }
}

/** All processes `/proc` lists, as a rule the newest first: they are the first to be gone again. */
function listProcesses(): number[] {
  return readdirSync("/proc").map(Number).filter(Number.isInteger).sort((a, b) => b - a);
}

/** What `/proc` says about a process. Throws if it is gone or cannot be read. */
function readProcess(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // `pid (comm) state ppid pgrp session …`, counted from 1 as in proc(5); comm may contain spaces and parentheses.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const field = (number: number) => fields[number - 3]!;
  const pgrp = Number(field(5));
  if (pgrp === -1) throw new Error(`Process ${pid} was released while it was read`);
  return {
    ppid: Number(field(4)),
    pgrp,
    session: Number(field(6)),
    leadsSession: field(6) === String(pid),
    /** A zombie. With other threads left it is none: only its main thread has ended. */
    ended: /^[ZX]$/.test(field(3)) && Number(field(20)) <= 1,
    /** With its start time, because a pid is given out again. */
    identity: `${pid} ${field(22)}`,
  };
}

/**
 * The modes of `hidepid` in which a procfs lists every process, as numbers and,
 * since Linux 5.8, by name. With 1 it lets the daemon read only those it may
 * trace, or all if the daemon is in the group of the `gid` option: that shows
 * when they are read. With 2 and 4 it leaves out those the daemon may not trace:
 * other users', and some of its own for as long as they run.
 */
const HIDEPID_LISTS_ALL = ["0", "off", "1", "noaccess"];

/**
 * Whether `/proc` lists every process, by the number that `kill` knows it by;
 * not whether each can be read. What it does list cannot tell: 1 and a zombie
 * can be there while a process that runs is not. Its mount can. It has to be a
 * procfs
 * - of the daemon's own PID namespace, where the daemon has one number only; and
 * - with no `hidepid`, or one known to list them all.
 */
function procListsAll(): boolean {
  let proc: number | undefined;
  try {
    proc = openSync("/proc", "r");
    const mount = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${proc}`, "utf8"))![1];
    // `id parent device root mount-point options … - type source options`
    const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
    const [type, , options] = mounts.find((line) => line.startsWith(`${mount} `))!.split(" - ")[1]!.split(" ");
    const numbers = /^NSpid:\s*(.+)$/m.exec(readFileSync("/proc/self/status", "utf8"))![1];
    const hidepid = options!.split(",").find((option) => option.startsWith("hidepid="))?.slice("hidepid=".length) ?? "off";
    return type === "proc" && HIDEPID_LISTS_ALL.includes(hidepid) && numbers === String(process.pid);
  } catch {
    return false;
  } finally {
    if (proc !== undefined) closeSync(proc);
  }
}

/** One look at a process group: at one process after the other, as `/proc` lists them. */
function lookAtProcessGroup(pgid: number) {
  /** The processes that are no running member now and may have been one until just before, by identity. */
  const idle = new Set<string>();
  const outside: Array<ReturnType<typeof readProcess>> = [];
  let session: number | undefined;
  let complete = true;
  try {
    for (const pid of listProcesses()) {
      try {
        const found = readProcess(pid);
        if (found.pgrp !== pgid) outside.push(found);
        else if (!found.ended) return { alive: true, ended: false, complete, idle };
        else {
          session = found.session;
          idle.add(found.identity);
        }
      } catch {
        complete = false;
      }
    }
  } catch {
    complete = false;
  }
  // Only these can have left the group: into a session of their own, or within that of the group.
  for (const found of outside) if (found.leadsSession || found.session === session) idle.add(found.identity);
  return { alive: false, ended: session !== undefined, complete, idle };
}

/**
 * What is left of a process group. Only the first two mean that it is over.
 * - `gone`: nothing.
 * - `ended`: only zombies. They run nothing and stay until they are reaped,
 *   which may never happen.
 * - `alive`: a process that runs.
 * - `unknown`: something, and whether it runs cannot be told, at this moment or
 *   at all (`procListsAll`).
 */
export type ProcessGroupState = "gone" | "ended" | "alive" | "unknown";

/**
 * `kill(-pgid, 0)` asks about all members at once, so its "no such process
 * group" is certain. It counts zombies, though. `/proc` tells them apart, but is
 * read one process after the other: a member can start another one after the list
 * was made, and until its own turn end or leave the group. Then neither is seen
 * running. So that only zombies are seen is a proof only if no process listed
 * can have been such a member:
 * - each was there at its turn and could be read; and
 * - each zombie, and each that could have left the group, was seen as that by the
 *   look before, so before this list was made.
 *
 * That the group was sent a signal proves nothing here, not even SIGKILL: `kill`
 * succeeds if it reached one member, and may not signal another user's. So a
 * process that ends elsewhere on the machine just then leaves the answer open
 * too, until a look at which none does.
 *
 * Two things stay unseen: a process that joins the group from another one of its
 * session, and one whose number is lower than that of the process that started
 * it, because numbers began anew, if that one is gone before it is even listed.
 */
export function processGroupState(pgid: number): ProcessGroupState {
  // `kill` would take these for the daemon's own group, for every process there is, or for a single one.
  if (!Number.isInteger(pgid) || pgid <= 1) throw new RangeError(`Not a process group of a child: ${pgid}`);
  let idleBefore = new Set<string>();
  // One look to see who is idle, and one that can prove it. More would only hold up the daemon: who waits asks again.
  for (let look = 1; look <= 2; look += 1) {
    try {
      process.kill(-pgid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "gone";
    }
    if (process.platform !== "linux") return "unknown";
    const { alive, ended, complete, idle } = lookAtProcessGroup(pgid);
    if (alive) return "alive";
    if (ended && complete && [...idle].every((each) => idleBefore.has(each)) && procListsAll()) return "ended";
    idleBefore = idle;
  }
  return "unknown";
}

/**
 * The process groups led by a process's direct children (Linux; empty
 * elsewhere). A child that is still in its parent's group leads none: that
 * group can be the daemon's own.
 */
export function childProcessGroups(pid: number | undefined): number[] {
  if (process.platform !== "linux" || typeof pid !== "number") return [];
  return listProcesses().filter((child) => {
    try {
      const { ppid, pgrp } = readProcess(child);
      return ppid === pid && pgrp === child;
    } catch {
      return false; // it ended meanwhile
    }
  });
}

/**
 * Ends what is left of a process group after the process that led it exited — a
 * background command with redirected stdio outlives it — and resolves only once
 * the group is over: SIGTERM, then SIGKILL after `graceMs`, then waiting. It is
 * over when `processGroupState` says so, whatever was sent; what cannot be told
 * (`unknown`) counts as running and is asked again. A process that left the
 * group itself (`setsid`) is outside what this can see or end.
 */
export async function settleProcessGroup(
  group: ChildProcess | number,
  log: (line: string) => void,
  options: { graceMs?: number; pollMs?: number } = {},
): Promise<void> {
  const pgid = typeof group === "number" ? group : groupOf(group);
  if (pgid === undefined) return;
  const { graceMs = 5_000, pollMs = 50 } = options;
  const isOver = () => ["gone", "ended"].includes(processGroupState(pgid));
  const overWithin = async (ms: number, everyMs: number) => {
    const deadline = Date.now() + ms;
    while (!isOver()) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, everyMs));
    }
    return true;
  };
  // Only right after a look that found something, so that the number is still this group's.
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pgid, name);
    } catch { /* gone by now, or not the daemon's to signal */ }
  };
  if (isOver()) return;
  signal("SIGTERM");
  if (await overWithin(graceMs, pollMs)) return;
  log(`process group ${pgid} is not confirmed to have ended ${graceMs}ms after SIGTERM — sending SIGKILL`);
  signal("SIGKILL");
  await overWithin(Infinity, pollMs * 4);
}
