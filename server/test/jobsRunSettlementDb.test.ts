import { buildJobHandlerRegistry } from "../src/composition/jobsWorker.js";
import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedRun, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { RUN_CANCELLATION_RECONCILE_JOB } from "../src/modules/jobs/agentRunGeneration.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { runJobWorkerPool } from "../src/modules/jobs/workerPool.js";
import { lockCurrentJobClaim } from "../src/modules/jobs/effectAuthority.js";
import { settleJobReceipt } from "../src/modules/jobs/settleReceipt.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { loadConfig } from "../src/config.js";
import { jobsModule } from "../src/modules/jobs/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { buildRunOrchestration } from "../src/modules/runs/orchestrationFactory.js";
import { sharedHostConnectionRegistry, type HostFrameSink } from "../src/modules/hosts/connectionRegistry.js";
import { waitForBlockedBy } from "./support/lockWait.js";
import { executeSourceDispatch } from "../src/modules/sources/sourceDispatchExecution.js";

/**
 * What the job queue owes the Run behind a job it stops carrying.
 *
 * Both Run-backed job types leave a Run behind: `agent_run` and
 * `provider_task_run`. A queued ProviderTask Run has no execution lock, no
 * `started_at` and no adapter, so nothing else finishes it — `recoverStaleRuns`
 * reclaims only rows that actually started. If cancellation and reclamation do
 * not settle it here, it stays `queued` forever, still counted against its
 * domain's daily budget.
 */

const SPACE = "7a111111-1111-4111-8111-111111111111";
const OWNER = "7a222222-2222-4222-8222-222222222222";
const PROJECT = "7a333333-3333-4333-8333-333333333333";

const db = useTestDatabase(import.meta.filename, { max: 3 });

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["jobs", "run_attempts", "runs", "agent_runtime_profiles", "agent_versions", "agents", "projects", "space_memberships", "users", "spaces"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
});

async function queueProviderTaskRun(): Promise<string> {
  const run = await new PgRunRepository(db.pool).createQueuedProviderTaskRun({
    space_id: SPACE,
    user_id: OWNER,
    trigger_origin: "manual",
    run_type: "agent",
    task: "bounded_task",
    prompt: "Perform the bounded task.",
    project_id: PROJECT,
    capability_id: "test.bounded_task",
    contract_snapshot: { source: { kind: "direct", id: null } },
  });
  return run.id;
}

async function runStatus(runId: string): Promise<{ status: string; error_code: string | null }> {
  const result = await db.pool.query<{ status: string; error_json: { error_code?: string } | null }>(
    `SELECT status, error_json FROM runs WHERE id = $1`,
    [runId],
  );
  return {
    status: result.rows[0]?.status ?? "(missing)",
    error_code: result.rows[0]?.error_json?.error_code ?? null,
  };
}

it.for(["committed", "delayed_commit", "rolled_back", "confirmation_fault", "rollback_confirmation_fault", "worker_confirmation_fault"] as const)("handles terminal settlement (%s) without rebuilding the receipt in that claim", async (outcome, ctx) => {
  if (!db.available) return ctx.skip();
  const queue = new PgJobQueueRepository(db.pool, settleRunBehindJob);
  const type = "terminal_receipt_fixture";
  const retryAfterRollback = outcome === "rollback_confirmation_fault";
  const workerConfirmationFault = outcome === "worker_confirmation_fault";
  const job = await queue.enqueue({ job_type: type, space_id: SPACE, user_id: OWNER, max_attempts: retryAfterRollback ? 2 : 1, payload: {} });
  const receipt = { value: { answer: "Synthetic settled answer" } };
  let faultInjected = false;
  let built = 0;
  let sends = 0;
  const pendingCommit = Promise.withResolvers<PoolClient>();
  const pool = new Proxy(db.pool, {
    get(target, property) {
      if (property === "connect") return async () => {
        const client = await target.connect();
        let commitInFlight = false;
        return new Proxy(client, {
          get(connection, method) {
            if (method === "query") return async (sql: string, args?: unknown[]) => {
              if (sql === "COMMIT" && !faultInjected && !workerConfirmationFault) {
                faultInjected = true;
                if (outcome === "delayed_commit") {
                  // Model a severed client while the server still owns its
                  // transaction. The test resolves COMMIT on that backend.
                  commitInFlight = true;
                  pendingCommit.resolve(connection);
                } else {
                  await connection.query(outcome === "rolled_back" || retryAfterRollback ? "ROLLBACK" : "COMMIT");
                }
                throw new Error("Synthetic lost commit acknowledgement");
              }
              if (outcome === "confirmation_fault" && faultInjected && sql.includes("FROM jobs") && sql.endsWith("FOR SHARE")) {
                throw new Error("Synthetic database fault reading receipt");
              }
              if (retryAfterRollback && faultInjected && sql.includes("FROM jobs") && sql.endsWith("FOR SHARE")) {
                return connection.query("SELECT 'synthetic private query value'::integer");
              }
              if (sql === "ROLLBACK" && commitInFlight) throw new Error("Synthetic disconnected settlement client");
              return connection.query(sql, args);
            };
            if (method === "release" && commitInFlight) return () => undefined;
            const value = Reflect.get(connection, method);
            return typeof value === "function" ? value.bind(connection) : value;
          },
        });
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const registry = new JobHandlerRegistry();
  registry.register(type, async envelope => {
    if (outcome === "delayed_commit" || retryAfterRollback || workerConfirmationFault) await executeSourceDispatch(db.pool, envelope, async () => {
      sends++;
      return { synthetic_provider_receipt: true };
    });
    return settleJobReceipt(pool, envelope, async tx => {
      await lockCurrentJobClaim(tx, envelope);
      built++;
      return receipt;
    });
  });
  const worker = new JobWorker(queue, registry, "lost-commit-worker", [type]);
  if (workerConfirmationFault) {
    vi.spyOn(queue, "confirmCompletedJob").mockImplementationOnce(async () => {
      await db.pool.query("SELECT 'synthetic private query value'::integer");
      return false;
    });
  }
  if (retryAfterRollback || workerConfirmationFault) {
    const fail = vi.spyOn(queue, "failJob");
    const error = vi.fn(), warn = vi.fn();
    let processed = false;
    await runJobWorkerPool([{ async processOne(wake) {
      try { return await worker.processOne(wake); }
      finally { processed = true; }
    } }], {
      stopped: () => processed, pollIntervalMs: 1, postWakeRecheckMs: 1, log: { error, warn },
    });
    expect(error.mock.calls).toEqual([[
      `[jobs-worker] loop error: Job ${job.id} terminal receipt confirmation failed (category=database_other, sqlstate=22P02)`,
    ]]);
    expect(warn).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect((await queue.getEvents(job.id)).filter(event => event.event_type === "error" || event.message === "Job completed successfully")).toEqual([]);
    expect({ built, sends }).toEqual({ built: 1, sends: 1 });
    if (workerConfirmationFault) {
      expect(await queue.getJob(job.id)).toMatchObject({ status: "completed", result_json: receipt });
      await expect(worker.processOne()).resolves.toEqual({ status: "idle" });
      return;
    }
    expect(await queue.getJob(job.id)).toMatchObject({ status: "running", result_json: { synthetic_provider_receipt: true } });

    await db.pool.query("UPDATE jobs SET heartbeat_at=now()-interval '20 minutes' WHERE id=$1", [job.id]);
    expect(await queue.reclaimStuckJobs()).toMatchObject({ reclaimed_count: 1, exhausted_jobs: [], failures: [] });
    expect(await queue.getJob(job.id)).toMatchObject({ status: "pending" });
    await expect(worker.processOne()).resolves.toMatchObject({ status: "completed", job_id: job.id });
    expect(await queue.getJob(job.id)).toMatchObject({ status: "completed", result_json: receipt });
    expect({ built, sends }).toEqual({ built: 2, sends: 1 });
    return;
  }
  const status = outcome === "rolled_back" ? "failed" : "completed";
  const running = worker.processOne();
  if (outcome === "delayed_commit") {
    const client = await Promise.race([
      pendingCommit.promise, running.then(() => { throw new Error("Job ended before the synthetic COMMIT fault"); }),
    ]);
    try {
      const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await waitForBlockedBy(db.pool, pid);
      await delay(2200); // Past the former two-second lock timeout.
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
      await Promise.allSettled([running]);
    }
    expect(sends).toBe(1);
  }
  if (outcome === "confirmation_fault") {
    await expect(running).rejects.toMatchObject({
      message: `Job ${job.id} terminal receipt confirmation failed`,
      cause: { message: "Synthetic database fault reading receipt" },
    });
  } else {
    expect(await running).toMatchObject({ status, job_id: job.id });
  }
  expect(await queue.getJob(job.id)).toMatchObject({ status, result_json: status === "completed" ? receipt : null });
  const events = await queue.getEvents(job.id);
  expect(events.some(event => event.event_type === "error")).toBe(outcome === "rolled_back");
  expect(events.filter(event => event.message === "Job completed successfully")).toHaveLength(
    outcome === "committed" || outcome === "delayed_commit" ? 1 : 0,
  );
  expect(await worker.processOne()).toEqual({ status: "idle" });
  expect(faultInjected).toBe(true);
  expect(built).toBe(1);
});

it("skips a failure report when another worker now owns the Job", async () => {
  const queue = new PgJobQueueRepository(db.pool, settleRunBehindJob);
  const type = "lost_claim_fixture";
  const job = await queue.enqueue({ job_type: type, space_id: SPACE, user_id: OWNER, payload: {} });
  const registry = new JobHandlerRegistry();
  registry.register(type, async () => {
    await db.pool.query("UPDATE jobs SET claimed_by=$2 WHERE id=$1", [job.id, "next-worker"]);
    throw new Error("Synthetic late handler failure");
  });
  const worker = new JobWorker(queue, registry, "previous-worker", [type]);
  await expect(worker.processOne()).resolves.toEqual({ status: "skipped", job_id: job.id });
  expect(await queue.getJob(job.id)).toMatchObject({ status: "running", claimed_by: "next-worker", error: null });
  expect((await queue.getEvents(job.id)).map(event => event.event_type)).toEqual(["status_change"]);
});

describe("job settlement of the Run behind a job (real Postgres)", () => {
  it("cancels the queued ProviderTask Run of a cancelled provider_task_run job", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const runId = await queueProviderTaskRun();
    const job = await jobs.enqueue({
      job_type: "provider_task_run",
      space_id: SPACE,
      user_id: OWNER,
      payload: { run_id: runId },
    });

    await expect(jobs.cancelJob(job.id, null)).resolves.toBe(true);

    expect(await runStatus(runId)).toEqual({ status: "cancelled", error_code: "run_cancelled" });
  });

  it("abandons the Run of a provider_task_run job that is stuck with no attempts left", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const runId = await queueProviderTaskRun();
    const job = await jobs.enqueue({
      job_type: "provider_task_run",
      space_id: SPACE,
      user_id: OWNER,
      payload: { run_id: runId },
      max_attempts: 3,
    });
    // A worker that claimed the last attempt and then died: no heartbeat, no
    // retries left, and nothing else in the system knows about this Run.
    await db.pool.query(
      `UPDATE jobs
          SET status = 'running', attempts = max_attempts, claimed_by = 'dead-worker',
              claimed_at = now() - interval '2 hours',
              heartbeat_at = now() - interval '2 hours',
              updated_at = now() - interval '2 hours'
        WHERE id = $1`,
      [job.id],
    );

    const reclaimed = await jobs.reclaimStuckJobs(600);

    expect(reclaimed.reclaimed_count).toBe(1);
    expect(reclaimed.exhausted_jobs.map((entry) => entry.id)).toEqual([job.id]);
    expect(await runStatus(runId)).toEqual({ status: "failed", error_code: "run_abandoned" });
    // The Run never started, so it keeps the queued ProviderTask shape: no
    // ModelProvider and no ledger references, which `ck_runs_execution_shape`
    // requires of a terminal Run that was never dispatched.
    expect((await db.pool.query<{ started_at: string | null; model_provider_id: string | null }>(
      `SELECT started_at, model_provider_id FROM runs WHERE id = $1`, [runId],
    )).rows[0]).toEqual({ started_at: null, model_provider_id: null });
  });

  it("ends the queued Run when its provider_task_run job fails its final attempt, not before", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const runId = await queueProviderTaskRun();
    const job = await jobs.enqueue({
      job_type: "provider_task_run",
      space_id: SPACE,
      user_id: OWNER,
      payload: { run_id: runId },
      max_attempts: 2,
    });
    const claimAttempt = (attempts: number) => db.pool!.query(
      `UPDATE jobs SET status = 'running', attempts = $2, claimed_by = 'worker-a' WHERE id = $1`,
      [job.id, attempts],
    );

    await claimAttempt(1);
    await expect(jobs.failJob(job.id, "precondition failed", "worker-a")).resolves.toBe("pending");
    expect(await runStatus(runId)).toEqual({ status: "queued", error_code: null });

    await claimAttempt(2);
    // Another worker's stale claim neither fails the job nor ends its Run.
    await expect(jobs.failJob(job.id, "precondition failed", "worker-b")).resolves.toBeNull();
    expect(await runStatus(runId)).toEqual({ status: "queued", error_code: null });

    await expect(jobs.failJob(job.id, "precondition failed", "worker-a")).resolves.toBe("failed");
    expect(await runStatus(runId)).toEqual({ status: "failed", error_code: "run_abandoned" });
  });

  it("keeps a reserved stop claim when a launched agent_run job fails its final attempt", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const runId = randomUUID();
    await seedRun(db.pool, { id: runId, space: SPACE, owner: OWNER, agent: randomUUID(), version: randomUUID() });
    await db.pool.query(`UPDATE runs SET status = 'running', started_at = now() WHERE id = $1`, [runId]);
    await db.pool.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, created_at, updated_at)
       VALUES ($1, $2, $3, 1, 'running', $4, now(), now())`,
      [randomUUID(), SPACE, runId, randomUUID()],
    );
    const job = await jobs.enqueue({
      job_type: "agent_run", space_id: SPACE, user_id: OWNER, payload: { run_id: runId }, max_attempts: 2,
    });
    await db.pool.query(
      `UPDATE jobs SET status = 'running', attempts = 2, claimed_by = 'worker-a' WHERE id = $1`,
      [job.id],
    );

    // The Host has not confirmed exit: the Run is not ended here and the job
    // stays claimable for stop reconciliation, without a new attempt budget.
    await expect(jobs.failJob(job.id, "controller lost", "worker-a")).resolves.toBe("pending");
    expect(await runStatus(runId)).toEqual({ status: "running", error_code: null });
    expect((await db.pool.query(
      `SELECT status, attempts, max_attempts, claimed_by, error FROM jobs WHERE id = $1`, [job.id],
    )).rows[0]).toEqual({ status: "pending", attempts: 1, max_attempts: 2, claimed_by: null, error: "controller lost" });
    const reclaimed = await jobs.claimNextAgentRun("worker-b");
    expect(reclaimed?.id).toBe(job.id);
    expect(reclaimed?.attempts).toBe(2);
  });

  it("leaves a stuck provider_task_run job's Run alone while it still has attempts", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const runId = await queueProviderTaskRun();
    const job = await jobs.enqueue({
      job_type: "provider_task_run",
      space_id: SPACE,
      user_id: OWNER,
      payload: { run_id: runId },
      max_attempts: 3,
    });
    await db.pool.query(
      `UPDATE jobs
          SET status = 'running', attempts = 1, claimed_by = 'slow-worker',
              claimed_at = now() - interval '2 hours',
              heartbeat_at = now() - interval '2 hours',
              updated_at = now() - interval '2 hours'
        WHERE id = $1`,
      [job.id],
    );

    await expect(jobs.reclaimStuckJobs(600)).resolves.toMatchObject({ reclaimed_count: 1 });

    expect((await db.pool.query<{ status: string }>(
      `SELECT status FROM jobs WHERE id = $1`, [job.id],
    )).rows[0]?.status).toBe("pending");
    expect(await runStatus(runId)).toEqual({ status: "queued", error_code: null });
  });

  it("reclaims a stopped Host launch before the general Job timeout only after exit and a stale heartbeat", async () => {
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" });
    const queue = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const runs = new PgRunRepository(db.pool, config);
    const runId = randomUUID(), launchId = randomUUID(), hostId = randomUUID();
    const previousWorker = "previous-worker";
    await seedRun(db.pool, { id: runId, space: SPACE, owner: OWNER, agent: randomUUID(), version: randomUUID() });
    await db.pool.query(`UPDATE runs SET status='running',started_at=now() WHERE id=$1`, [runId]);
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,launch_isolation_json,created_at,updated_at)
      VALUES ($1,$2,$3,1,'running',$4,jsonb_build_object('host_id',$5::text),now(),now())`, [randomUUID(), SPACE, runId, launchId, hostId]);
    const job = await queue.enqueue({ job_type: "agent_run", space_id: SPACE, user_id: OWNER, payload: { run_id: runId }, max_attempts: 1 });
    expect((await queue.claimNextAgentRun(previousWorker))?.id).toBe(job.id);
    expect(await queue.startJob(job.id, previousWorker)).toBe(true);
    expect(await runs.tryAcquireExecutionLock({ run_id: runId, worker_id: previousWorker, job_id: job.id })).toBe(true);
    await runs.markRunCancelling({ run_id: runId, space_id: SPACE, requested_at: new Date().toISOString() });
    await queue.ensureRunCancellationJob(SPACE, runId);

    const registry = buildJobHandlerRegistry(config);
    const cancelWorker = new JobWorker(queue, registry, "cancel-worker", [RUN_CANCELLATION_RECONCILE_JOB]);
    const makeCancellationDue = () => db.pool.query(`UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE job_type=$1`, [RUN_CANCELLATION_RECONCILE_JOB]);
    const launchState = async () => (await db.pool.query(`SELECT j.status,l.worker_id FROM jobs j
        LEFT JOIN run_execution_locks l ON l.job_id=j.id WHERE j.id=$1`, [job.id])).rows[0];
    const frames: Parameters<HostFrameSink["send"]>[0][] = [];
    const sink: HostFrameSink = { send(frame) {
      frames.push(frame);
      if (frame.type === "terminate" && frame.run_id === runId && frame.launch_id === launchId) {
        sharedHostConnectionRegistry.receiveComplete(hostId, runId, { exit_code: 1, timed_out: false, error: null }, launchId);
      }
    }, close() {} };

    sharedHostConnectionRegistry.registerConnection(hostId, sink);
    try {
      expect((await cancelWorker.processOne()).status).toBe("deferred");
      expect(frames).toHaveLength(1);
      expect(await launchState()).toEqual({ status: "running", worker_id: previousWorker });

      await db.pool.query(`UPDATE jobs SET heartbeat_at=now()-interval '2 minutes' WHERE id=$1`, [job.id]);
      expect((await queue.reclaimStuckJobs()).reclaimed_count).toBe(0);
      await queue.reclaimConfirmedStoppedAgentRun({ spaceId: SPACE, runId, launchId });
      expect(await launchState()).toEqual({ status: "running", worker_id: previousWorker });
      await db.pool.query(`UPDATE run_execution_locks SET locked_at=now()-interval '2 minutes' WHERE job_id=$1`, [job.id]);
      await queue.reclaimConfirmedStoppedAgentRun({ spaceId: SPACE, runId, launchId: randomUUID() });
      expect(await launchState()).toEqual({ status: "running", worker_id: previousWorker });

      sharedHostConnectionRegistry.unregisterConnection(hostId, sink);
      await makeCancellationDue();
      expect((await cancelWorker.processOne()).status).toBe("deferred");
      expect(await launchState()).toEqual({ status: "running", worker_id: previousWorker });

      sharedHostConnectionRegistry.registerConnection(hostId, sink);
      // The stop asked for while the Host was away reaches it now.
      expect(frames).toHaveLength(2);
      await makeCancellationDue();
      expect((await cancelWorker.processOne()).status).toBe("deferred");
      expect(await launchState()).toEqual({ status: "pending", worker_id: null });
      expect(await runStatus(runId)).toMatchObject({ status: "cancelling" });

      const resumedWorker = new JobWorker(queue, registry, "resumed-worker", ["agent_run"]);
      expect(await resumedWorker.processOne()).toMatchObject({ status: "completed", job_id: job.id });
      expect(await runStatus(runId)).toEqual({ status: "cancelled", error_code: "run_cancelled" });
      expect(await launchState()).toEqual({ status: "completed", worker_id: null });
      expect(await runs.listRunAttempts(SPACE, runId)).toMatchObject([{ launch_id: launchId, status: "cancelled" }]);
      expect(frames).toHaveLength(4);
      expect(frames.every(frame => frame.type === "terminate" && frame.launch_id === launchId)).toBe(true);
    } finally {
      sharedHostConnectionRegistry.unregisterConnection(hostId, sink);
    }
  });

  it("lets a person's stop and the reconciliation Job end one launch together, with one graceful signal", async () => {
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" });
    const queue = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const runs = new PgRunRepository(db.pool, config);
    const runId = randomUUID(), launchId = randomUUID(), hostId = randomUUID();
    await seedRun(db.pool, { id: runId, space: SPACE, owner: OWNER, agent: randomUUID(), version: randomUUID() });
    await db.pool.query(`UPDATE runs SET status='running',started_at=now() WHERE id=$1`, [runId]);
    // Dispatched by a server process that is gone: only the recorded launch names it.
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,launch_isolation_json,created_at,updated_at)
      VALUES ($1,$2,$3,1,'running',$4,jsonb_build_object('host_id',$5::text),now(),now())`, [randomUUID(), SPACE, runId, launchId, hostId]);
    await runs.markRunCancelling({ run_id: runId, space_id: SPACE, requested_at: new Date().toISOString() });
    await queue.ensureRunCancellationJob(SPACE, runId);
    const registry = buildJobHandlerRegistry(config);
    const frames: Parameters<HostFrameSink["send"]>[0][] = [];
    const sink: HostFrameSink = { send(frame) { frames.push(frame); }, close() {} };
    const asked = vi.spyOn(sharedHostConnectionRegistry, "stopAttempt");
    sharedHostConnectionRegistry.registerConnection(hostId, sink);
    try {
      const person = buildRunOrchestration(config).orchestration.cancelRun({ run_id: runId, space_id: SPACE, requested_by_user_id: OWNER, reason: null });
      const job = new JobWorker(queue, registry, "cancel-worker", [RUN_CANCELLATION_RECONCILE_JOB]).processOne();
      await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
      expect(frames).toEqual([{ type: "terminate", run_id: runId, launch_id: launchId, force: false }]);
      sharedHostConnectionRegistry.receiveComplete(hostId, runId, { exit_code: 1, timed_out: false, error: null }, launchId);
      await person;
      expect((await job).status).toBe("completed");
      expect(frames).toHaveLength(1);
      expect((await db.pool.query(`SELECT status,error_json->>'force_kill_escalated' AS forced FROM runs WHERE id=$1`, [runId])).rows)
        .toEqual([{ status: "cancelled", forced: "false" }]);
    } finally {
      asked.mockRestore();
      sharedHostConnectionRegistry.unregisterConnection(hostId, sink);
    }
  });
});

describe("jobs routes (real Postgres)", () => {
  afterEach(() => {
    __setAuthIdentityForTests(null);
    vi.restoreAllMocks();
  });

  function app() {
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER } as never);
    return buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" }), [jobsModule]);
  }

  it("counts the jobs the list filters by job_type, so the total and the items agree", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    for (const job_type of ["extract_text", "agent_run", "agent_run"]) {
      await jobs.enqueue({ job_type, space_id: SPACE, user_id: OWNER, payload: {} });
    }
    const server = app();
    try {
      const response = await server.inject({ method: "GET", url: "/api/v1/jobs?job_type=extract_text&limit=50" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ total: 1 });
      expect(response.json().items).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("paginates jobs by descending ID when creation times match", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      const job = await jobs.enqueue({ job_type: "extract_text", space_id: SPACE, user_id: OWNER, payload: {} });
      ids.push(job.id);
    }
    await db.pool.query("UPDATE jobs SET created_at = now() WHERE id = ANY($1::varchar[])", [ids]);

    const server = app();
    try {
      const expected = ids.toSorted().reverse();
      for (const offset of [0, 2]) {
        const response = await server.inject({ method: "GET", url: `/api/v1/jobs?job_type=extract_text&limit=2&offset=${offset}` });
        expect(response.statusCode, response.body).toBe(200);
        const page = response.json<{ items: { id: string }[]; total: number }>();
        expect(page.total).toBe(3);
        expect(page.items.map(job => job.id)).toEqual(expected.slice(offset, offset + 2));
      }
    } finally {
      await server.close();
    }
  });

  it("shows the digest backfill receipt but hides its stored diagnostics from the requesting person", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const job = await jobs.enqueue({
      job_type: "information_digest_backfill",
      space_id: SPACE,
      user_id: OWNER,
      payload: { input_hash: "stored input hash" },
    });
    const result = { digest_id: "digest-fixture", created: true };
    await db.pool.query("UPDATE jobs SET status = 'completed', result_json = $2, error = $3 WHERE id = $1", [job.id, result, "stored error"]);
    await jobs.appendJobEvent({ job_id: job.id, event_type: "status_change", message: "stored event message", data: { diagnostic: true } });

    const server = app();
    try {
      const detail = await server.inject({ method: "GET", url: `/api/v1/jobs/${job.id}` });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json()).toMatchObject({ status: "completed", payload: null, result, error: null });

      const events = await server.inject({ method: "GET", url: `/api/v1/jobs/${job.id}/events` });
      expect(events.statusCode, events.body).toBe(200);
      expect(events.json()).toContainEqual(expect.objectContaining({
        event_type: "status_change", message: "status_change", data: null,
      }));
    } finally {
      await server.close();
    }
  });

  it("cancels only the person's own pending Job through the core and leaves a started Job to its worker", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const pending = await jobs.enqueue({ job_type: "extract_text", space_id: SPACE, user_id: OWNER, payload: {} });
    const started = await jobs.enqueue({ job_type: "extract_text", space_id: SPACE, user_id: OWNER, payload: {} });
    await db.pool.query(`UPDATE jobs SET status = 'running', claimed_by = 'worker-1', claimed_at = now() WHERE id = $1`, [started.id]);
    const server = app();
    const cancel = (id: string, key?: string) => server.inject({ method: "POST", url: `/api/v1/jobs/${id}/cancel`, headers: key ? { "idempotency-key": key } : {} });
    const events = async (id: string) => (await db.pool!.query<{ n: string }>(`SELECT count(*)::text AS n FROM job_events WHERE job_id = $1 AND message = 'Job cancelled by user'`, [id])).rows[0]!.n;
    try {
      expect((await cancel(pending.id)).json().error.code).toBe("idempotency_key_required");
      const key = randomUUID(), first = await cancel(pending.id, key);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toEqual({ status: "succeeded", data: { job_id: pending.id, status: "cancelled" } });
      const replay = await cancel(pending.id, key);
      expect(replay.json()).toEqual(first.json());
      expect(await events(pending.id)).toBe("1");
      // A new key on a terminal Job is a deterministic conflict, not a second cancellation.
      expect((await cancel(pending.id, randomUUID())).statusCode).toBe(409);
      const running = await cancel(started.id, randomUUID());
      expect(running.statusCode, running.body).toBe(409);
      expect(running.json().error.code).toBe("operation_conflict");
      await expect(db.pool.query<{ status: string }>(`SELECT status FROM jobs WHERE id = $1`, [started.id]))
        .resolves.toMatchObject({ rows: [{ status: "running" }] });
      expect(await events(started.id)).toBe("0");
    } finally {
      await server.close();
    }
  });

});
