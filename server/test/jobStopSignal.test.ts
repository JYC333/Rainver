import { afterEach, expect, it, vi } from "vitest";
import { JobClaimLostError, JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import type { JobQueuePort } from "../src/modules/jobs/queuePort.js";
import { JobWorker } from "../src/modules/jobs/worker.js";

afterEach(() => vi.useRealTimers());

/** A worker with one job whose handler waits until it is told to stop. */
function waitingWorker(renewed: () => boolean) {
  const queue = {
    claimNext: vi.fn(async () => ({ id: "job", space_id: "space", user_id: null, job_type: "waits", attempts: 1, max_attempts: 3, payload_json: {} })),
    startJob: vi.fn(async () => true),
    touchHeartbeat: vi.fn(async () => renewed()),
    completeJob: vi.fn(async () => true),
    failJob: vi.fn(async () => (renewed() ? "pending" : null)),
    deferJob: vi.fn(async () => true),
    appendJobEvent: vi.fn(async () => undefined),
  };
  const registry = new JobHandlerRegistry(), reasons: unknown[] = [];
  registry.register("waits", (_job, signal) => new Promise((_resolve, reject) => {
    const stop = () => { reasons.push(signal.reason); reject(signal.reason); };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop);
  }));
  return { queue, reasons, worker: new JobWorker(queue as unknown as JobQueuePort, registry, "worker", ["waits"], 1_000) };
}

it("tells a running handler that its worker stops, and returns the attempt", async () => {
  const { queue, reasons, worker } = waitingWorker(() => true), stopping = new AbortController();
  const running = worker.processOne(() => stopping.abort(), stopping.signal);
  await expect(running).resolves.toEqual({ status: "deferred", job_id: "job" });
  expect(reasons).toEqual([expect.objectContaining({ name: "JobDeferredError", message: "worker_stopping" })]);
  expect(queue.deferJob).toHaveBeenCalledOnce();
  expect(queue.failJob).not.toHaveBeenCalled();
});

it("tells a running handler that its claim went to another worker", async () => {
  vi.useFakeTimers();
  const { queue, reasons, worker } = waitingWorker(() => false);
  const running = worker.processOne();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(running).resolves.toEqual({ status: "skipped", job_id: "job" });
  expect(reasons).toEqual([expect.any(JobClaimLostError)]);
  expect(queue.completeJob).not.toHaveBeenCalled();
});
