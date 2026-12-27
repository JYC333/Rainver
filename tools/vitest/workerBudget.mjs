import { writeFileSync } from "node:fs";
import { availableParallelism, freemem, totalmem } from "node:os";

const MB = 1024 * 1024;

/** `--maxWorkers` as typed. Vitest does not pass it on to a config's `projects`. */
function requestedWorkers(argv) {
  for (const [index, arg] of argv.entries()) {
    const match = /^--(?:maxWorkers|max-workers)(?:=(.+))?$/.exec(arg);
    if (!match) continue;
    const value = match[1] ?? argv[index + 1] ?? "";
    if (/^[1-9]\d*$/.test(value)) return Number(value);
    if (/^[1-9]\d*%$/.test(value)) return value;
  }
  return null;
}

/**
 * How many workers a run starts: the number asked for, otherwise what the memory
 * free now has room for. Several checkouts run their tests on one machine without
 * knowing of each other, and a later run finds less free memory and takes fewer.
 */
export function workerBudget({
  workerMb, cap = Infinity, argv = process.argv, cpus = availableParallelism(), freeMb = freemem() / MB, totalMb = totalmem() / MB,
}) {
  const requested = requestedWorkers(argv);
  if (requested !== null) return requested;
  const reserveMb = totalMb * 0.15;
  const room = Math.max(2, Math.floor((freeMb - reserveMb) / workerMb));
  return Math.max(1, Math.min(cap, cpus - 1, room));
}

/** Out of memory, Linux then ends a test process before the server, an Agent or the host daemon. Workers inherit it. */
export function endFirstWhenOutOfMemory() {
  try { writeFileSync("/proc/self/oom_score_adj", "800"); } catch { /* not Linux */ }
}
