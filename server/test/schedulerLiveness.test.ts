import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TASK_TIMEOUT_SECONDS,
  SchedulerRegistry,
} from "../src/modules/scheduler/registry.js";

const silentLog = { warn: vi.fn(), error: vi.fn() };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// A fake clock left installed by a failing test would stall every file
// that runs after this one in the same worker.
afterEach(() => {
  vi.useRealTimers();
});

describe("SchedulerRegistry liveness", () => {
  it("defaults a task's reporting deadline and exposes it", () => {
    const registry = new SchedulerRegistry();
    registry.register({ name: "a", intervalSeconds: 30, run: async () => undefined });
    registry.register({
      name: "b",
      intervalSeconds: 30,
      timeoutSeconds: 90,
      run: async () => undefined,
    });
    const byName = Object.fromEntries(registry.statuses().map((s) => [s.name, s]));
    expect(byName.a.timeout_seconds).toBe(DEFAULT_TASK_TIMEOUT_SECONDS);
    expect(byName.b.timeout_seconds).toBe(90);
  });

  it("rejects a non-positive timeout", () => {
    const registry = new SchedulerRegistry();
    expect(() =>
      registry.register({
        name: "bad",
        intervalSeconds: 30,
        timeoutSeconds: 0,
        run: async () => undefined,
      }),
    ).toThrow(/positive timeout/);
  });

  it("records a successful pass as healthy", async () => {
    const registry = new SchedulerRegistry(silentLog);
    registry.register({
      name: "good",
      intervalSeconds: 3600,
      awaitRunOnStart: true,
      run: async () => undefined,
    });
    await registry.start();
    const [status] = registry.statuses();
    expect(status.health).toBe("ok");
    expect(status.state).toBe("idle");
    expect(status.last_success_at).not.toBeNull();
    expect(status.consecutive_failures).toBe(0);
    expect(status.seconds_since_completion).toBe(0);
    await registry.stop();
  });

  it("reports a throwing task as failing and keeps the error message", async () => {
    const registry = new SchedulerRegistry(silentLog);
    registry.register({
      name: "broken",
      intervalSeconds: 3600,
      awaitRunOnStart: true,
      run: async () => {
        throw new Error("boom");
      },
    });
    await registry.start();
    const [status] = registry.statuses();
    expect(status.health).toBe("failing");
    expect(status.consecutive_failures).toBe(1);
    // The status body names the kind of failure and a log reference; the
    // exception text itself stays in the log.
    expect(status.last_error_kind).toBe("exception");
    expect(status.last_error_reference).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(status)).not.toContain("boom");
    expect(status.last_success_at).toBeNull();
    expect(status.last_failure_at).not.toBeNull();
    await registry.stop();
  });

  it("alerts on a pass that exceeds its deadline instead of hanging silently", async () => {
    vi.useFakeTimers();
    try {
      const onTaskError = vi.fn(async () => undefined);
      const hang = deferred();
      const registry = new SchedulerRegistry(silentLog, onTaskError);
      registry.register({
        name: "hung",
        intervalSeconds: 3600,
        timeoutSeconds: 5,
        awaitRunOnStart: true,
        run: () => hang.promise,
      });

      const started = registry.start();
      await vi.advanceTimersByTimeAsync(5_000);
      await started;

      expect(onTaskError).toHaveBeenCalledWith({ task_name: "hung", kind: "timeout", reference: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      const [status] = registry.statuses();
      expect(status.timeouts_total).toBe(1);
      expect(status.consecutive_failures).toBe(1);
      expect(status.last_error_kind).toBe("timeout");
      expect(status.last_error_reference).toBe((onTaskError.mock.calls[0] as unknown as [{ reference: string }])[0].reference);
      // The pass is still outstanding — it could not be cancelled — so the
      // task must still read as running, not as idle-and-fine.
      expect(status.state).toBe("running");

      hang.resolve();
      await registry.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start another pass while a timed-out pass is still outstanding", async () => {
    vi.useFakeTimers();
    try {
      let starts = 0;
      const hang = deferred();
      const registry = new SchedulerRegistry(silentLog, async () => undefined);
      registry.register({
        name: "hung",
        intervalSeconds: 1,
        timeoutSeconds: 5,
        run: () => {
          starts += 1;
          return hang.promise;
        },
      });

      void registry.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(starts).toBe(1);

      // Several further intervals elapse while the first pass is still wedged.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(starts).toBe(1);

      hang.resolve();
      await registry.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a task that stopped completing as stalled, not merely failing", async () => {
    vi.useFakeTimers();
    try {
      const hang = deferred();
      const registry = new SchedulerRegistry(silentLog, async () => undefined);
      registry.register({
        name: "wedged",
        intervalSeconds: 10,
        timeoutSeconds: 5,
        run: () => hang.promise,
      });
      void registry.start();
      await vi.advanceTimersByTimeAsync(5_000);

      // Stall threshold is max(interval*3, timeout+interval) = 30s here.
      const beforeThreshold = registry.statuses(new Date(Date.now() + 20_000))[0];
      expect(beforeThreshold.health).toBe("failing");

      const afterThreshold = registry.statuses(new Date(Date.now() + 60_000))[0];
      expect(afterThreshold.health).toBe("stalled");

      hang.resolve();
      await registry.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates tasks: one task's failure does not stop another task's passes", async () => {
    vi.useFakeTimers();
    try {
      let healthyRuns = 0;
      const registry = new SchedulerRegistry(silentLog, async () => undefined);
      registry.register({
        name: "always-throws",
        intervalSeconds: 1,
        run: async () => {
          throw new Error("domain A is down");
        },
      });
      registry.register({
        name: "healthy",
        intervalSeconds: 1,
        run: async () => {
          healthyRuns += 1;
        },
      });

      void registry.start();
      await vi.advanceTimersByTimeAsync(3_000);

      expect(healthyRuns).toBeGreaterThan(1);
      const byName = Object.fromEntries(registry.statuses().map((s) => [s.name, s]));
      expect(byName["always-throws"].health).toBe("failing");
      expect(byName.healthy.health).toBe("ok");

      await registry.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops promptly without waiting out an outstanding pass", async () => {
    const hang = deferred();
    const registry = new SchedulerRegistry(silentLog, async () => undefined);
    registry.register({
      name: "hung",
      intervalSeconds: 3600,
      // Long enough that awaiting the deadline would hang this test.
      timeoutSeconds: 3600,
      run: () => hang.promise,
    });
    void registry.start();
    await Promise.resolve();

    await registry.stop();

    hang.resolve();
  });

  it.each([true, false])("stops during the first pass (awaitRunOnStart=%s)", async (awaitRunOnStart) => {
    vi.useFakeTimers();
    const hang = deferred();
    const registry = new SchedulerRegistry(silentLog);
    const stopped = vi.fn();
    const run = vi.fn(() => {
      void registry.stop().then(stopped);
      return hang.promise;
    });
    registry.register({ name: "startup", intervalSeconds: 1, awaitRunOnStart, run });
    const started = vi.fn();
    const start = registry.start().then(started);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledTimes(1);
      expect(stopped).toHaveBeenCalledTimes(1);
      hang.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      hang.resolve();
      await start;
      await registry.stop();
    }
  });

  it("delivers only the latest outstanding failure once an alert finishes", async () => {
    vi.useFakeTimers();
    const first = deferred();
    const onTaskError = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const registry = new SchedulerRegistry(silentLog, onTaskError);
    registry.register({ name: "failing", intervalSeconds: 1, run: async () => { throw new Error("failure"); } });
    try {
      await registry.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(registry.statuses()[0]?.consecutive_failures).toBe(3);
      expect(onTaskError).toHaveBeenCalledTimes(1);
      first.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(onTaskError).toHaveBeenCalledTimes(2);
      expect(onTaskError).toHaveBeenLastCalledWith(expect.objectContaining({
        reference: registry.statuses()[0]?.last_error_reference,
      }));
    } finally {
      first.resolve();
      await registry.stop();
    }
  });

  it("does not deliver a failure queued at shutdown after restarting", async () => {
    vi.useFakeTimers();
    const first = deferred();
    const onTaskError = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const log = { ...silentLog, error: vi.fn() };
    const registry = new SchedulerRegistry(log, onTaskError);
    const run = vi.fn().mockRejectedValue(new Error("failure"));
    registry.register({ name: "failing", intervalSeconds: 1, run });
    try {
      await registry.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(onTaskError).toHaveBeenCalledTimes(1);

      // Begin shutdown after the next failure is recorded and before it is queued.
      log.error.mockImplementationOnce(() => { void registry.stop(); });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(registry.statuses()[0]?.consecutive_failures).toBe(2);
      await registry.stop();
      await registry.start();

      first.resolve();
      await Promise.resolve();
      expect(onTaskError).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(0);
      expect(onTaskError).toHaveBeenCalledTimes(2);
    } finally {
      first.resolve();
      await registry.stop();
    }
  });

  it("recovers from a synchronous throw while its alert delivery is outstanding", async () => {
    vi.useFakeTimers();
    const alert = deferred();
    const onTaskError = vi.fn(() => alert.promise);
    const run = vi.fn()
      .mockImplementationOnce(() => { throw new Error("synchronous failure"); })
      .mockRejectedValueOnce(new Error("second failure"))
      .mockResolvedValue(undefined);
    const registry = new SchedulerRegistry(silentLog, onTaskError);
    registry.register({ name: "recovers", intervalSeconds: 1, run });
    try {
      await registry.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(registry.statuses()[0]).toMatchObject({ state: "idle", health: "failing" });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(run).toHaveBeenCalledTimes(3);
      expect(onTaskError).toHaveBeenCalledTimes(1);
      expect(registry.statuses()[0]).toMatchObject({ state: "idle", health: "ok" });
      alert.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(onTaskError).toHaveBeenCalledTimes(1);
    } finally {
      alert.resolve();
      await registry.stop();
    }
  });

  it("lets a finished pass's outcome be collected while the scheduler keeps running", async () => {
    // A pass raced against a stop signal that only resolves at shutdown; each
    // pass left its race chained to that signal for the life of the process.
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    let failure: WeakRef<Error> | null = null;
    const registry = new SchedulerRegistry({ warn() {}, error() {} });
    registry.register({
      name: "failing",
      intervalSeconds: 3600,
      awaitRunOnStart: true,
      run: async () => {
        const error = new Error("pass failed");
        failure = new WeakRef(error);
        throw error;
      },
    });
    await registry.start();
    try {
      for (let attempt = 0; attempt < 5 && failure!.deref(); attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        gc();
      }
      expect(failure!.deref()).toBeUndefined();
    } finally {
      await registry.stop();
    }
  });
});
