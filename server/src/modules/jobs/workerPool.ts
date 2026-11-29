import type { JobWorker } from "./worker.js";
import { waitForJobWake, wakeJobWorkers } from "./wakeSignal.js";
import type { RunRecoveryLoop } from "./runRecoveryLoop.js";

/** Stops admitting work and recovery before waiting for both loops to drain. */
export function startJobWorkerLoops(
  runBusiness: (stopped: () => boolean) => Promise<void>,
  recovery: Pick<RunRecoveryLoop, "start" | "stop">,
): () => Promise<void> {
  let stopped = false;
  recovery.start();
  const business = runBusiness(() => stopped);
  return async () => {
    stopped = true;
    wakeJobWorkers();
    const results = await Promise.allSettled([business, recovery.stop()]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  };
}

/** Each lane owns a worker identity; one long Run never stalls unrelated jobs. */
export async function runJobWorkerPool(
  workers: readonly Pick<JobWorker, "processOne">[],
  options: {
    stopped: () => boolean;
    pollIntervalMs: number;
    postWakeRecheckMs: number;
    log?: { warn: (message: string) => void; error: (message: string) => void };
  },
): Promise<void> {
  await Promise.all(workers.map(async worker => {
    let idleWaitMs = options.pollIntervalMs;
    while (!options.stopped()) {
      try {
        const result = await worker.processOne();
        if (result.status === "idle" && !options.stopped()) {
          const wake = await waitForJobWake(idleWaitMs);
          idleWaitMs = wake === "signalled" ? options.postWakeRecheckMs : options.pollIntervalMs;
        } else {
          idleWaitMs = options.pollIntervalMs;
          if (result.status === "failed") options.log?.warn(`[jobs-worker] job ${result.job_id} failed: ${result.error}`);
        }
      } catch (error) {
        options.log?.error(`[jobs-worker] loop error: ${error instanceof Error ? error.message : String(error)}`);
        if (!options.stopped()) await waitForJobWake(options.pollIntervalMs);
      }
    }
  }));
}
