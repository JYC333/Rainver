import { runAsWork } from "../../db/admission.js";
import type { JobWorker } from "./worker.js";
import { waitForJobWake, wakeJobWorkers } from "./wakeSignal.js";
import type { RunRecoveryLoop } from "./runRecoveryLoop.js";
import { JobReceiptConfirmationError } from "./settleReceipt.js";

/** Stops admitting work and recovery and tells running handlers, before waiting for both loops to drain. */
export function startJobWorkerLoops(
  runBusiness: (stopped: () => boolean, stopping: AbortSignal) => Promise<void>,
  recovery: Pick<RunRecoveryLoop, "start" | "stop">,
): () => Promise<void> {
  const stopping = new AbortController();
  recovery.start();
  const business = runBusiness(() => stopping.signal.aborted, stopping.signal);
  return async () => {
    stopping.abort();
    wakeJobWorkers();
    const results = await Promise.allSettled([business, recovery.stop()]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  };
}

/** Each lane owns a worker identity; one long Run never stalls unrelated jobs. */
export async function runJobWorkerPool(
  workers: readonly (Pick<JobWorker, "processOne"> & Partial<Pick<JobWorker, "wakeGroup" | "acceptsJob">>)[],
  options: {
    stopped: () => boolean;
    stopping?: AbortSignal;
    pollIntervalMs: number;
    postWakeRecheckMs: number;
    log?: { warn: (message: string) => void; error: (message: string) => void };
  },
): Promise<void> {
  const pool = Symbol("job worker pool");
  const groups = new Map<string, symbol>();
  await Promise.all(workers.map(async worker => {
    const key = worker.wakeGroup;
    let group = key === undefined ? undefined : groups.get(key);
    if (key !== undefined && !group) groups.set(key, group = Symbol(key));
    const wait = (ms: number) => waitForJobWake(ms, group, type => worker.acceptsJob?.(type) ?? true, pool);
    let idleWaitMs = options.pollIntervalMs;
    while (!options.stopped()) {
      try {
        const result = await runAsWork("job", () => worker.processOne(type => wakeJobWorkers(type, pool), options.stopping));
        if (result.status === "idle" && !options.stopped()) {
          const wake = await wait(idleWaitMs);
          idleWaitMs = wake === "signalled" ? options.postWakeRecheckMs : options.pollIntervalMs;
        } else {
          idleWaitMs = options.pollIntervalMs;
          if (result.status === "failed") options.log?.warn(`[jobs-worker] job ${result.job_id} failed: ${result.error}`);
        }
      } catch (error) {
        if (error instanceof JobReceiptConfirmationError) {
          options.log?.error(`[jobs-worker] loop error: ${error.message} (category=${error.category}, sqlstate=${error.sqlstate ?? "unavailable"})`);
        } else {
          options.log?.error(`[jobs-worker] loop error: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!options.stopped()) await wait(options.pollIntervalMs);
      }
    }
  }));
}
