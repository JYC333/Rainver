import { afterEach, expect, it, vi } from "vitest";
import { runJobWorkerPool } from "../src/modules/jobs/workerPool.js";
import { waitForJobWake, wakeJobWorkers } from "../src/modules/jobs/wakeSignal.js";

afterEach(() => vi.useRealTimers());

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it("runs an independent job while another lane is blocked, then drains both on stop", async () => {
  const blocked = gate();
  const entered = gate();
  let stopped = false;
  const first = vi.fn(async () => {
    entered.release();
    await blocked.promise;
    return { status: "completed" as const, job_id: "first" };
  });
  const second = vi.fn(async () => {
    await entered.promise;
    stopped = true;
    return { status: "completed" as const, job_id: "second" };
  });
  let drained = false;
  const running = runJobWorkerPool([{ processOne: first }, { processOne: second }], {
    stopped: () => stopped, pollIntervalMs: 10, postWakeRecheckMs: 1,
  }).then(() => { drained = true; });
  await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
  expect(drained).toBe(false);
  blocked.release();
  await running;
  expect(first).toHaveBeenCalledOnce();
});

it("wakes idle lanes for shutdown without taking new jobs", async () => {
  let stopped = false;
  const idle = vi.fn(async () => ({ status: "idle" as const }));
  const running = runJobWorkerPool([{ processOne: idle }, { processOne: idle }], {
    stopped: () => stopped, pollIntervalMs: 60_000, postWakeRecheckMs: 1,
  });
  await vi.waitFor(() => expect(idle).toHaveBeenCalledTimes(2));
  stopped = true;
  wakeJobWorkers();
  await running;
  expect(idle).toHaveBeenCalledTimes(2);
});


it("runs one timeout per capability group and wakes one matching lane per job", async () => {
  vi.useFakeTimers();
  try {
    const observed: string[] = [];
    const register = (name: string, group: string) => waitForJobWake(1000, group, type => type === group)
      .then(reason => { observed.push(`${name}:${reason}`); });
    const waits = [register("a", "run"), register("b", "run"), register("c", "run"), register("d", "note")];
    await vi.advanceTimersByTimeAsync(1000);
    expect(observed).toEqual(["a:timeout", "d:timeout"]);
    wakeJobWorkers("note");
    wakeJobWorkers("run");
    await Promise.resolve();
    expect(observed.at(-1)).toBe("b:signalled");
    wakeJobWorkers();
    await Promise.all(waits);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    wakeJobWorkers();
  }
});

it("keeps idle probes and enqueue notifications independent across worker pools", async () => {
  vi.useFakeTimers();
  let stopped = false;
  const idle = () => ({ wakeGroup: "same-job-types", acceptsJob: () => true,
    processOne: vi.fn(async () => ({ status: "idle" as const })) });
  const workers = [idle(), idle()];
  const loops = workers.map(worker => runJobWorkerPool([worker], {
    stopped: () => stopped, pollIntervalMs: 1000, postWakeRecheckMs: 1,
  }));
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(workers.map(w => w.processOne.mock.calls.length)).toEqual([2, 2]);
    wakeJobWorkers("agent_run");
    await vi.advanceTimersByTimeAsync(0);
    expect(workers.map(w => w.processOne.mock.calls.length)).toEqual([3, 3]);
  } finally {
    stopped = true;
    wakeJobWorkers();
    await Promise.all(loops);
  }
});
