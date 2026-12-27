import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import type { JobHandlerRegistry } from "./handlerRegistry.js";
import type { PgJobQueueRepository } from "./repository.js";
import { JobWorker } from "./worker.js";
import { runJobWorkerPool, startJobWorkerLoops } from "./workerPool.js";
import { RunRecoveryLoop } from "./runRecoveryLoop.js";
import { OperationalAlertService } from "../notifications/operationalAlerts.js";

const POLL_INTERVAL_MS = 1_000;
/**
 * An enqueue inside a caller's transaction wakes this loop before its `COMMIT`
 * makes the row visible, so a woken claim can still come back idle. Re-check
 * once after a short wait instead of dropping straight back to the full poll
 * interval — the commit lands within microseconds of the insert in every
 * current call path. It doubles as the floor on how often a wake can drive a
 * claim query, so a burst of enqueues cannot spin this loop.
 */
const POST_WAKE_RECHECK_MS = 25;
const RECLAIM_INTERVAL_MS = 120_000;
/** A recovery pass running this long is reported (not abandoned): a hung step would otherwise be silent. */
const RECOVERY_STALL_MS = 10 * 60_000;
// Keep the shared worker lease conservative for every job family. Individual
// adapters own their execution deadlines and cancellation; a Research-specific
// latency requirement must not shorten the global orphan-reclaim boundary.
const STUCK_AFTER_SECONDS = 600;

export interface JobsWorkerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface JobsWorkerHandle {
  worker_id: string;
  registry: JobHandlerRegistry;
  queue: PgJobQueueRepository;
  stop(): Promise<void>;
}

export function startJobsWorker(
  config: ServerConfig,
  registry: JobHandlerRegistry,
  queue: PgJobQueueRepository,
  laneJobTypes: readonly (readonly string[])[],
  recoverDomainWork: () => Promise<void>,
  log?: JobsWorkerLogger,
): JobsWorkerHandle | null {
  if (!config.databaseUrl) return null;

  const claimableJobTypes = registry.registeredJobTypes();
  if (claimableJobTypes.length === 0) {
    throw new Error("Job worker started with zero registered handlers");
  }

  const workerId = `ts-job-worker:${randomUUID()}`;
  const alerts = OperationalAlertService.fromConfig(config);
  const workers = laneJobTypes.map((jobTypes, index) => new JobWorker(
    queue, registry, `${workerId}:${index}`, jobTypes, undefined, alerts,
  ));

  const recovery = new RunRecoveryLoop(async () => {
    // Reclaim and lifecycle replay are independent: a reclaim error still lets the replay run.
    try {
      const reclaimed = await workers[0]!.reclaimStuckJobs(STUCK_AFTER_SECONDS);
      if (reclaimed > 0) log?.warn(`[jobs-worker] reclaimed ${reclaimed} stuck job(s)`);
    } catch (error) {
      log?.error(`[jobs-worker] stuck job reclaim failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await recoverDomainWork();
  }, RECLAIM_INTERVAL_MS, error => log?.error(`[jobs-worker] recovery failed: ${error instanceof Error ? error.message : String(error)}`), {
    afterMs: RECOVERY_STALL_MS,
    report: elapsedMs => log?.error(`[jobs-worker] recovery pass still running after ${Math.round(elapsedMs / 1000)}s; next pass waits for it (last completed ${recovery.lastCompletedAt?.toISOString() ?? "never"})`),
  });

  log?.info(`[jobs-worker] started (${workerId}) lanes=${workers.length} types=${claimableJobTypes.join(",")}`);
  const stop = startJobWorkerLoops(async (stopped, stopping) => {
    await runJobWorkerPool(workers, {
      stopped,
      stopping,
      pollIntervalMs: POLL_INTERVAL_MS,
      postWakeRecheckMs: POST_WAKE_RECHECK_MS,
      log,
    });
    log?.info(`[jobs-worker] stopped (${workerId})`);
  }, recovery);

  return {
    worker_id: workerId,
    registry,
    queue,
    stop,
  };
}
