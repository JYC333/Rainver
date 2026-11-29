import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { RunRecoveryLoop } from "../src/modules/jobs/runRecoveryLoop.js";
import { startJobWorkerLoops } from "../src/modules/jobs/workerPool.js";
import { startJobsWorker } from "../src/modules/jobs/workerRuntime.js";

afterEach(() => vi.useRealTimers());

describe("startJobsWorker", () => {
  it("does not start without a configured database", () => {
    expect(startJobsWorker(loadConfig({}))).toBeNull();
  });

  it("stops scheduling recovery while business lanes are still draining", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const business = new Promise<void>(resolve => { release = resolve; });
    const recover = vi.fn(async () => {});
    const recovery = new RunRecoveryLoop(recover, 60_000, vi.fn());
    const stop = startJobWorkerLoops(() => business, recovery);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(recover).toHaveBeenCalledTimes(1);
      const stopped = vi.fn();
      const stopping = stop().then(stopped);
      await vi.advanceTimersByTimeAsync(240_000);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(stopped).not.toHaveBeenCalled();
      release();
      await stopping;
      expect(stopped).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await stop();
    }
  });
});
