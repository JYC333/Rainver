/**
 * In-process wake signal for the jobs worker.
 *
 * An enqueue wakes the waiting loop directly. The poll interval stays as the
 * fallback for two cases that never produce a signal this process can hear:
 *
 *  - an enqueue from another process writing to the same database (a remote
 *    host daemon, a second server instance);
 *  - an enqueue inside a caller's transaction, which signals before its
 *    `COMMIT` makes the row visible to the worker's claim query.
 *
 * A missed or premature signal therefore costs latency, never a stuck job.
 *
 * There is no lost-wakeup window on the worker side: it registers its waiter
 * in the same synchronous continuation in which its claim query came back
 * idle, so no enqueue continuation can run in between.
 */

type JobWakeOutcome = "signalled" | "timeout";
interface Waiter {
  accepts(type: string): boolean;
  finish(outcome: JobWakeOutcome): void;
  group?: string | symbol;
  pool?: symbol;
  timeoutMs: number;
  timer?: ReturnType<typeof setTimeout>;
}
const waiters = new Set<Waiter>();
const probes = new Map<string | symbol, Waiter>();

function arm(waiter: Waiter) {
  if (waiter.group !== undefined) probes.set(waiter.group, waiter);
  waiter.timer = setTimeout(() => waiter.finish("timeout"), waiter.timeoutMs);
  waiter.timer.unref?.();
}

/** One matching idle lane per pool and enqueue. Wakes without a type also cover recovery and shutdown. */
export function wakeJobWorkers(jobType?: string, pool?: symbol): void {
  const notified = new Set<symbol | undefined>();
  for (const waiter of [...waiters]) {
    if (pool !== undefined && waiter.pool !== pool) continue;
    if (jobType !== undefined && (notified.has(waiter.pool) || !waiter.accepts(jobType))) continue;
    waiter.finish("signalled");
    if (jobType !== undefined) notified.add(waiter.pool);
  }
}

/** Each pool of interchangeable idle lanes has one fallback probe, even when its previous probe starts long work. */
export function waitForJobWake(timeoutMs: number, group?: string | symbol, accepts: (type: string) => boolean = () => true, pool?: symbol): Promise<JobWakeOutcome> {
  return new Promise(resolve => {
    const waiter: Waiter = {
      group, pool, accepts, timeoutMs,
      finish(outcome) {
        if (!waiters.delete(waiter)) return;
        clearTimeout(waiter.timer);
        if (group !== undefined && probes.get(group) === waiter) {
          probes.delete(group);
          const next = [...waiters].find(candidate => candidate.group === group);
          if (next) arm(next);
        }
        resolve(outcome);
      },
    };
    waiters.add(waiter);
    if (group === undefined || !probes.has(group)) arm(waiter);
    else if (timeoutMs < probes.get(group)!.timeoutMs) {
      // An enqueue may have preceded its transaction commit. Preserve the short retry.
      clearTimeout(probes.get(group)!.timer);
      arm(waiter);
    }
  });
}
