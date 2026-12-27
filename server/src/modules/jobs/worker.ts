import {
  JobHandlerRegistry,
  JobClaimLostError,
  JobDeferredError,
  JobRetryError,
  JOB_HANDLER_HEARTBEAT_INTERVAL_MS,
  workerStopping,
  type JobEnvelopeForHandler,
} from "./handlerRegistry.js";
import { isTransientDatabaseError } from "../../db/postgresErrors.js";
import { isTransientJobFailure, transientRetryDelayMs } from "./retryBackoff.js";
import type { JobQueuePort } from "./queuePort.js";
import type { JobRecord } from "./repository.js";
import { JobReceiptConfirmationError } from "./settleReceipt.js";
import {
  safelyEmitOperationalAlert,
  type OperationalAlertPort,
} from "../notifications/operationalAlerts.js";

const COMPLETION_ATTEMPTS = 3;

type JobProcessResult =
  | { status: "idle" }
  | { status: "completed"; job_id: string }
  | { status: "deferred"; job_id: string }
  | { status: "skipped"; job_id: string }
  | { status: "failed"; job_id: string; error: string };

export class JobWorker {
  readonly wakeGroup: string;
  constructor(
    private readonly queue: JobQueuePort,
    private readonly registry: JobHandlerRegistry,
    private readonly workerId: string,
    private readonly claimableJobTypes: readonly string[],
    private readonly heartbeatIntervalMs: number = JOB_HANDLER_HEARTBEAT_INTERVAL_MS,
    private readonly alerts?: OperationalAlertPort | null,
  ) { this.wakeGroup = [...claimableJobTypes].sort().join("|"); }

  acceptsJob(type: string): boolean {
    return !this.claimableJobTypes.length || this.claimableJobTypes.includes(type);
  }

  async processOne(onClaim?: (type: string) => void, stopping?: AbortSignal): Promise<JobProcessResult> {
    const job = await this.queue.claimNext(
      this.workerId,
      this.claimableJobTypes.length > 0 ? this.claimableJobTypes : null,
    );
    if (!job) return { status: "idle" };
    onClaim?.(job.job_type);

    const handler = this.registry.get(job.job_type);
    if (!handler) {
      const message = `No handler for job type: ${job.job_type}`;
      const status = await this.queue.failJob(job.id, message, this.workerId);
      if (status === null) return { status: "skipped", job_id: job.id };
      await this.safeAppendEvent(job.id, "error", message);
      if (status === "failed") await this.alertExhausted(job, message);
      return { status: "failed", job_id: job.id, error: message };
    }

    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    const wanted = new AbortController(), stop = () => wanted.abort(workerStopping());
    stopping?.addEventListener("abort", stop);
    if (stopping?.aborted) stop();
    try {
      const envelope = toHandlerEnvelope(job, this.workerId);
      const started = await this.queue.startJob(job.id, this.workerId);
      if (!started) {
        const message = "Job start skipped because ownership or status changed";
        await this.safeAppendEvent(job.id, "warning", message, {
          worker_id: this.workerId,
          job_type: job.job_type,
        });
        return { status: "failed", job_id: job.id, error: message };
      }
      let ownershipLost = false;
      heartbeatTimer = setInterval(() => {
        void Promise.resolve()
          .then(() => this.queue.touchHeartbeat(job.id, this.workerId))
          .then((renewed) => {
            if (renewed) return;
            ownershipLost = true;
            wanted.abort(new JobClaimLostError());
          })
          .catch(() => undefined);
      }, this.heartbeatIntervalMs);
      heartbeatTimer.unref?.();
      await this.safeAppendEvent(job.id, "status_change", "Job started by server worker", {
        attempts: job.attempts,
        max_attempts: job.max_attempts,
        worker_id: this.workerId,
        job_type: job.job_type,
      });

      if (ownershipLost) {
        const message = "Job execution skipped because ownership or status changed before dispatch";
        await this.safeAppendEvent(job.id, "warning", message, { worker_id: this.workerId });
        return { status: "failed", job_id: job.id, error: message };
      }

      const result = await handler(envelope, wanted.signal);
      let completed = await this.recordCompletion(job.id, result ?? null);
      if (!completed && this.queue.confirmCompletedJob) {
        try {
          completed = await this.queue.confirmCompletedJob(job.id, result ?? null, this.workerId, job.attempts);
        } catch (cause) {
          throw new JobReceiptConfirmationError(job.id, cause);
        }
      }
      if (!completed) {
        const message = "Job completion skipped because ownership or status changed";
        await this.safeAppendEvent(job.id, "warning", message, {
          worker_id: this.workerId,
          job_type: job.job_type,
        });
        return { status: "failed", job_id: job.id, error: message };
      }
      await this.safeAppendEvent(job.id, "status_change", "Job completed successfully");
      return { status: "completed", job_id: job.id };
    } catch (error) {
      // The terminal write may already have committed. Report the database
      // fault to the worker loop without attempting another Job transition.
      if (error instanceof JobReceiptConfirmationError) throw error;
      const message = errorMessage(error);
      // A shared-source deletion fence (hosts/workspaceSourceFence) refused a
      // dependent write until the Host confirms the deletion: wait, never fail.
      const fenced = !(error instanceof JobDeferredError) && /workspace_source_release_pending/.test(message);
      if ((error instanceof JobDeferredError || fenced) && this.queue.deferJob) {
        const scheduledAt = new Date(
          Date.now() + Math.max(100, error instanceof JobDeferredError ? error.retryAfterMs : 15_000),
        );
        const deferred = await this.queue.deferJob(
          job.id,
          message,
          this.workerId,
          scheduledAt,
        );
        if (deferred) {
          await this.safeAppendEvent(
            job.id,
            "status_change",
            `Job deferred until ${scheduledAt.toISOString()}`,
            { retry_after_ms: scheduledAt.getTime() - Date.now() },
          );
          return { status: "deferred", job_id: job.id };
        }
      }
      // The handler's own delay wins. A passing fault backs off; any other
      // failure keeps its schedule. Neither adds an attempt to the budget.
      const retryAfterMs = error instanceof JobRetryError ? error.retryAfterMs
        : isTransientJobFailure(error) ? transientRetryDelayMs(job.attempts) : null;
      const retryAt = retryAfterMs === null ? undefined : new Date(Date.now() + retryAfterMs);
      const status = await this.queue.failJob(job.id, message, this.workerId, undefined, retryAt);
      if (status === null) return { status: "skipped", job_id: job.id };
      await this.safeAppendEvent(job.id, "error", `Job failed: ${message}`,
        retryAt && job.attempts < job.max_attempts ? { retry_not_before: retryAt.toISOString() } : undefined);
      if (status === "failed") await this.alertExhausted(job, message);
      return { status: "failed", job_id: job.id, error: message };
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      stopping?.removeEventListener("abort", stop);
    }
  }

  /**
   * The handler's effect is done, so a passing database fault here must not
   * send the Job back through it. The write is guarded by this claim and safe
   * to repeat; one that did commit answers false and is confirmed by receipt.
   */
  private async recordCompletion(jobId: string, result: unknown): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.queue.completeJob(jobId, result, this.workerId);
      } catch (error) {
        if (attempt >= COMPLETION_ATTEMPTS || !isTransientDatabaseError(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt * (0.5 + Math.random() / 2)));
      }
    }
  }

  async cancelJob(jobId: string): Promise<boolean> {
    return this.queue.cancelJob(jobId, this.workerId);
  }

  async heartbeat(jobId: string): Promise<boolean> {
    return this.queue.touchHeartbeat(jobId, this.workerId);
  }

  async reclaimStuckJobs(stuckAfterSeconds = 600): Promise<number> {
    const result = await this.queue.reclaimStuckJobs(stuckAfterSeconds);
    for (const job of result.exhausted_jobs ?? []) {
      await this.alertExhausted(job, "job stuck and retry attempts exhausted");
    }
    const failures = result.failures ?? [];
    if (failures.length) {
      // Reported through the recovery loop's error log; every other candidate was still reclaimed.
      throw new Error(`reclaimed ${result.reclaimed_count} stuck job(s); ${failures.length} failed: ${
        failures.slice(0, 5).map((failure) => `${failure.job_id ?? "orphan run locks"}: ${failure.error}`).join("; ")}`);
    }
    return result.reclaimed_count;
  }

  private async safeAppendEvent(
    jobId: string,
    eventType: string,
    message: string,
    data?: unknown,
  ): Promise<void> {
    try {
      await this.queue.appendJobEvent({
        job_id: jobId,
        event_type: eventType,
        message,
        data,
      });
    } catch {
      return;
    }
  }

  private async alertExhausted(
    job: Pick<JobRecord, "id" | "space_id" | "user_id" | "job_type" | "attempts" | "max_attempts">,
    message: string,
  ): Promise<void> {
    if (!this.alerts) return;
    // A notice is kept beside the job, so it would outlast what the job may say. When that cannot be told, it says nothing either.
    const withheld = await this.queue.isOfWithheldRun(job.id).catch(() => true);
    await safelyEmitOperationalAlert(this.alerts, {
      kind: "job_exhausted",
      title: `Job failed permanently: ${job.job_type}`,
      message: `Job ${job.id} reached max_attempts (${job.max_attempts})${withheld ? "" : `: ${message}`}`,
      dedupeKey: `job_exhausted:${job.id}`,
      spaceId: job.space_id,
      userId: job.user_id,
      payload: {
        job_id: job.id,
        job_type: job.job_type,
        attempts: job.attempts,
        max_attempts: job.max_attempts,
      },
    });
  }
}

function toHandlerEnvelope(job: JobRecord, workerId: string): JobEnvelopeForHandler {
  return {
    job_id: job.id,
    space_id: job.space_id,
    user_id: job.user_id,
    job_type: job.job_type,
    attempts: job.attempts,
    max_attempts: job.max_attempts,
    worker_id: workerId,
    payload: job.payload_json ?? {},
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown job failure";
}
