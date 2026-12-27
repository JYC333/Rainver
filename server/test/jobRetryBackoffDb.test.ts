import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDbPool } from "../src/db/pool.js";
import { JobHandlerRegistry, JobRetryError, type JobHandler } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { isTransientJobFailure, transientRetryDelayMs } from "../src/modules/jobs/retryBackoff.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { holdMainPool } from "./support/mainPool.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const transient = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });

describe("transient failure rules", () => {
  it("recognises database, pool and declared-retryable faults through their causes, and nothing else", () => {
    for (const error of [
      transient(),
      new Error("timeout exceeded when trying to connect"),
      new Error("wrapped", { cause: Object.assign(new Error("x"), { code: "53300" }) }),
      Object.assign(new Error("provider"), { resilience: { failure_class: "rate_limit" } }),
      Object.assign(new Error("operation"), { retryable: true }),
    ]) expect(isTransientJobFailure(error)).toBe(true);
    for (const error of [
      new Error("invalid input"), new Error("said: timeout exceeded when trying to connect"), null, "text",
      Object.assign(new Error("duplicate"), { code: "23505" }),
      Object.assign(new Error("refused"), { retryable: false, cause: transient() }),
    ]) expect(isTransientJobFailure(error)).toBe(false);
  });

  it("doubles, stays within half to all of its ceiling, and is capped", () => {
    expect([1, 2, 3].map(attempt => transientRetryDelayMs(attempt, () => 1))).toEqual([2_000, 4_000, 8_000]);
    expect(transientRetryDelayMs(1, () => 0)).toBe(1_000);
    expect(transientRetryDelayMs(500, () => 1)).toBe(60_000);
  });
});

describe("Job retry schedule (real PostgreSQL)", () => {
  let space: string, owner: string, queue: PgJobQueueRepository;
  beforeEach(async () => {
    if (!db.available) return;
    space = randomUUID(); owner = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID() });
    queue = new PgJobQueueRepository(db.pool);
  });
  const setup = async (handler: JobHandler, max_attempts = 3, port = queue) => {
    const type = `retry_probe_${randomUUID()}`;
    const registry = new JobHandlerRegistry();
    registry.register(type, handler);
    const job = await queue.enqueue({ space_id: space, user_id: owner, job_type: type, payload: {}, max_attempts });
    return { id: job.id, worker: new JobWorker(port, registry, `worker:${type}`, [type]), read: async () => (await queue.getJob(job.id))! };
  };
  const waitOf = (job: { scheduled_at: string }) => new Date(job.scheduled_at).getTime() - Date.now();

  it("holds a transient failure back, keeps the attempt count, and ends at the budget", async () => {
    const handler = vi.fn(async () => { throw transient(); });
    const { id, worker, read } = await setup(handler, 2);
    expect(await worker.processOne()).toMatchObject({ status: "failed" });
    const first = await read();
    expect(first).toMatchObject({ status: "pending", attempts: 1, claimed_by: null });
    expect(waitOf(first)).toBeGreaterThan(500);
    expect(waitOf(first)).toBeLessThanOrEqual(2_000);
    expect(await worker.processOne()).toEqual({ status: "idle" });
    expect(handler).toHaveBeenCalledTimes(1);
    const events = await queue.getEvents(id);
    expect(events.find(event => event.event_type === "error")!.data).toEqual({ retry_not_before: new Date(first.scheduled_at).toISOString() });

    await db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE id=$1", [id]);
    await worker.processOne();
    expect(await read()).toMatchObject({ status: "failed", attempts: 2 });
    await db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE id=$1", [id]);
    expect(await worker.processOne()).toEqual({ status: "idle" });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("leaves an ordinary failure's schedule alone, and a handler's own delay exact", async () => {
    const ordinary = await setup(async () => { throw new Error("invalid input"); });
    const before = await ordinary.read();
    await ordinary.worker.processOne();
    expect((await ordinary.read()).scheduled_at).toEqual(before.scheduled_at);
    expect(await ordinary.worker.processOne()).toMatchObject({ status: "failed" });

    const asked = await setup(async () => { throw new JobRetryError("later", 45_000, { cause: transient() }); });
    await asked.worker.processOne();
    expect(waitOf(await asked.read())).toBeGreaterThan(43_000);
    expect(waitOf(await asked.read())).toBeLessThanOrEqual(45_000);
  });

  it("never pulls an explicit later schedule forward", async () => {
    const later = new Date(Date.now() + 3_600_000);
    const probe = await setup(async job => {
      await db.pool.query("UPDATE jobs SET scheduled_at=$2 WHERE id=$1", [job.job_id, later]);
      throw transient();
    });
    await probe.worker.processOne();
    expect(new Date((await probe.read()).scheduled_at)).toEqual(later);
  });

  it("does not revive a Job cancelled while it ran", async () => {
    const probe = await setup(async job => { await queue.cancelJob(job.job_id, null); throw transient(); });
    expect(await probe.worker.processOne()).toMatchObject({ status: "skipped" });
    expect(await probe.read()).toMatchObject({ status: "cancelled" });
    expect(await probe.worker.processOne()).toEqual({ status: "idle" });
  });

  it("classifies a really exhausted pool and a really killed connection as transient", async () => {
    const pool = getDbPool(db.connectionUri);
    const killed = await pool.connect();
    const pid = (await killed.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const query = killed.query("SELECT pg_sleep(30)").catch((error: unknown) => error);
    await db.pool.query("SELECT pg_terminate_backend($1)", [pid]);
    expect(isTransientJobFailure(await query)).toBe(true);
    killed.release();
    const held = await holdMainPool(pool);
    try {
      expect(pool.totalCount - pool.idleCount).toBe(20);
      expect(isTransientJobFailure(await pool.query("SELECT 1").catch((error: unknown) => error))).toBe(true);
    } finally { held.release(); }
  });

  it.each(["before", "after"] as const)("does not run finished work again when recording it fails %s the write", async when => {
    const effect = vi.fn(async () => ({ sent: true }));
    const flaky = new PgJobQueueRepository(db.pool);
    const complete = flaky.completeJob.bind(flaky);
    const spy = vi.spyOn(flaky, "completeJob").mockImplementationOnce(async (...args) => {
      if (when === "after") await complete(...args);
      throw new Error("Connection terminated unexpectedly");
    });
    const probe = await setup(effect, 3, flaky);
    expect(await probe.worker.processOne()).toMatchObject({ status: "completed" });
    expect(await probe.read()).toMatchObject({ status: "completed", attempts: 1, result_json: { sent: true } });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(effect).toHaveBeenCalledTimes(1);
  });
});
