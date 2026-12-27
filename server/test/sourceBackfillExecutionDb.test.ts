import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedArxivSourceChain, seedResearchOperation } from "./support/researchSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { SourceBackfillExecutionService } from "../src/modules/sources/sourceBackfillExecutionService.js";
import { consumeConnectionQuota } from "../src/modules/sources/sourceQuotaBucket.js";
import { buildSourceSchedulerTasks, reconcileSourceBackfills } from "../src/modules/scheduler/sourceTasks.js";
import { SOURCE_EXTRACTION_LOCK_PREFIX, SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { __setArxivThrottleForTests } from "../src/modules/sources/connectors/arxivThrottle.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { publicAddressGuard } from "./support/outboundGuard.js";
import { retainReaderBody } from "./support/readingMaterial.js";

// Real-Postgres coverage for the shared item budget across sibling
// Project Research backfill plans (one plan per selected Source Monitor,
// all tagged with the same project_operation_id). A Project's configured
// max_items is a project-level total, not a per-monitor allowance, so two
// monitors selected in the same intake must not each independently get the
// full budget.

const SPACE = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "55555555-5555-4555-8555-555555555555";
const CONNECTOR = "33333333-3333-4333-8333-333333333333";
const CONNECTION = "44444444-4444-4444-8444-444444444444";
const OPERATION = "77777777-7777-4777-8777-777777777777";
const CHANNEL_A = "88888888-8888-4888-8888-888888888888";
const CHANNEL_B = "99999999-9999-4999-8999-999999999999";
const PLAN_A = "aaaaaaaa-1111-4111-8111-111111111111";
const PLAN_B = "bbbbbbbb-1111-4111-8111-111111111111";


const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["extraction_jobs", "source_backfill_segments", "source_backfill_plans", "source_quota_buckets", "project_operations", "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "project_members", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const { now } = await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
  await seedArxivSourceChain(db.pool, {
    connector: CONNECTOR, connection: CONNECTION, space: SPACE, owner: OWNER, now,
    channel: [{ id: CHANNEL_A, fingerprint: "fp-a" }, { id: CHANNEL_B, fingerprint: "fp-b" }],
  });
  await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: { history: { max_items: 10 } }, now });
});

async function seedPlan(id: string, channelId: string, maxItems: number, itemsIngested: number, status: string): Promise<void> {
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO source_backfill_plans (
       id, space_id, source_channel_id, project_operation_id, requested_by_user_id, origin,
       strategy_json, quota_policy_json, status, segments_total, segments_completed, segments_failed,
       items_ingested, idempotency_key, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,'user',$6::jsonb,$7::jsonb,$8,1,0,0,$9,$10,$11,$11)`,
    [
      id, SPACE, channelId, OPERATION, OWNER,
      JSON.stringify({ window_unit: "date_window", history_mode: "bounded_range", from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", window_size: 30, max_items: maxItems, direction: "backward" }),
      JSON.stringify({ window: "minute", limit_count: 10 }),
      status, itemsIngested, `idem-${id}`, now,
    ],
  );
}

async function seedStandalonePlan(id: string, channelId: string, maxItems: number, itemsIngested: number, status: string): Promise<void> {
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO source_backfill_plans (
       id, space_id, source_channel_id, project_operation_id, requested_by_user_id, origin,
       strategy_json, quota_policy_json, status, segments_total, segments_completed, segments_failed,
       items_ingested, idempotency_key, created_at, updated_at
     ) VALUES ($1,$2,$3,NULL,$4,'user',$5::jsonb,$6::jsonb,$7,1,0,0,$8,$9,$10,$10)`,
    [
      id, SPACE, channelId, OWNER,
      JSON.stringify({ window_unit: "date_window", history_mode: "bounded_range", from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", window_size: 30, max_items: maxItems, direction: "backward" }),
      JSON.stringify({ window: "minute", limit_count: 10 }),
      status, itemsIngested, `standalone-${id}`, now,
    ],
  );
}

async function seedSegment(id: string, planId: string, status: string, windowJson: Record<string, unknown>): Promise<void> {
  await db.pool.query(
    `INSERT INTO source_backfill_segments (id, plan_id, space_id, seq, window_json, status, attempt_count, items_ingested)
     VALUES ($1,$2,$3,0,$4::jsonb,$5,0,0)`,
    [id, planId, SPACE, JSON.stringify(windowJson), status],
  );
}

describe("SourceBackfillExecutionService shared project budget (real Postgres)", () => {
  it("resumes a running ordinary extraction after its worker disappears without repeating materialization", async () => {
    if (!db.available) return;
    const artifactId = await retainReaderBody(db.pool, {
      space: SPACE, owner: OWNER, item: randomUUID(), attach: false, text: "Retained recovery fixture",
    });
    const jobId = randomUUID(), monitoringJob = randomUUID();
    await db.pool.query(
      `INSERT INTO extraction_jobs (id,space_id,source_object_type,source_object_id,job_type,status,metadata_json,created_at)
       VALUES ($1,$2,'artifact',$3,'normalize_artifact','pending','{}',now()),
              ($4,$2,'artifact',$3,'normalize_artifact','running','{"monitoring_operation_id":"coordinator"}',now())`,
      [jobId, SPACE, artifactId, monitoringJob],
    );
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const worker = new SourceExtractionWorker(db.pool, config);
    const materialized = await worker.runPendingJob(jobId, SPACE);
    expect((await db.pool.query("SELECT status,error_message FROM extraction_jobs WHERE id=$1", [jobId])).rows[0]).toEqual({
      status: "succeeded", error_message: null,
    });
    expect(materialized.source_item_id).toBeTruthy();
    // Keep the durable output, but represent a process gone before the job
    // had recorded its final status and output link.
    await db.pool.query("UPDATE extraction_jobs SET status='running',source_item_id=NULL,completed_at=NULL WHERE id=$1", [jobId]);
    const scheduler = buildSourceSchedulerTasks(config).find((task) => task.name === "source_extraction_scheduler")!;
    const lease = await db.pool.connect();
    const leasePid = (await lease.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    try {
      await lease.query("SELECT pg_advisory_lock(hashtextextended($1::text, 0))", [`source-extraction:${SPACE}:${jobId}`]);
      await scheduler.run();
      expect((await db.pool.query("SELECT status FROM extraction_jobs WHERE id=$1", [jobId])).rows[0].status).toBe("running");
    } finally {
      lease.release(true);
    }
    // PostgreSQL lets the lock go when it notices that the connection is closed, which can be after `release` returns.
    await expect.poll(async () => (await db.pool.query("SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory'", [leasePid])).rows, { timeout: 15_000 }).toEqual([]);

    await scheduler.run();
    const jobs = await db.pool.query("SELECT id,status,source_item_id FROM extraction_jobs WHERE id=ANY($1)", [[jobId, monitoringJob]]);
    expect(jobs.rows).toEqual(expect.arrayContaining([
      { id: jobId, status: "succeeded", source_item_id: materialized.source_item_id },
      { id: monitoringJob, status: "running", source_item_id: null },
    ]));
    expect((await db.pool.query("SELECT id FROM source_items WHERE metadata_json->>'job_id'=$1", [jobId])).rows).toEqual([
      { id: materialized.source_item_id },
    ]);
    expect((await db.pool.query(
      "SELECT jsonb_array_length(metadata_json->'evidence_observations') AS observations FROM extracted_evidence WHERE extraction_job_id=$1",
      [jobId],
    )).rows).toEqual([{ observations: 1 }]);
  });

  it("bounds normalized source summaries independently of evidence excerpts", async () => {
    const artifactId = await retainReaderBody(db.pool, {
      space: SPACE, owner: OWNER, item: randomUUID(), attach: false, text: "Normalization fixture",
    });
    const summary = "x".repeat(2047);
    const content = summary + "😀" + "y".repeat(1000);
    await db.pool.query("UPDATE artifacts SET content=$2 WHERE id=$1", [artifactId, content]);
    const jobId = randomUUID();
    await db.pool.query(
      `INSERT INTO extraction_jobs (id,space_id,source_object_type,source_object_id,job_type,status,created_at)
       VALUES ($1,$2,'artifact',$3,'normalize_artifact','pending',now())`, [jobId, SPACE, artifactId],
    );
    const worker = new SourceExtractionWorker(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
    const result = await worker.runPendingJob(jobId, SPACE);
    expect(result).toMatchObject({ status: "succeeded", source_item_id: expect.any(String) });
    expect((await db.pool.query("SELECT excerpt FROM source_items WHERE id=$1", [result.source_item_id])).rows)
      .toEqual([{ excerpt: summary }]);
    expect((await db.pool.query("SELECT content_excerpt FROM extracted_evidence WHERE extraction_job_id=$1", [jobId])).rows)
      .toEqual([{ content_excerpt: content }]);
  });

  it("preserves a successor's extraction result when the old locking session disconnects", async () => {
    const artifactId = await retainReaderBody(db.pool, {
      space: SPACE, owner: OWNER, item: randomUUID(), attach: false, text: "Session recovery fixture",
    });
    const jobId = randomUUID();
    await db.pool.query(
      `INSERT INTO extraction_jobs (id,space_id,source_object_type,source_object_id,job_type,status,created_at)
       VALUES ($1,$2,'artifact',$3,'normalize_artifact','pending',now())`, [jobId, SPACE, artifactId],
    );
    const worker = new SourceExtractionWorker(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
    let entered!: () => void, resume!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    const attempt = vi.spyOn(SourceExtractionWorker.prototype as unknown as {
      executeInternalNormalization(job: unknown): Promise<string>;
    }, "executeInternalNormalization").mockImplementationOnce(async () => {
      entered();
      await blocked;
      throw new Error("The old operation failed after reconnect");
    });
    const oldOutcome = worker.runPendingJob(jobId, SPACE).catch((error: unknown) => error);
    try {
      await Promise.race([started, oldOutcome.then((outcome) => {
        if (outcome instanceof Error) throw outcome;
        throw new Error("The old extraction completed before reaching the pause");
      })]);
      const holder = (await db.pool.query<{ pid: number }>(
        `SELECT pid FROM pg_locks
          WHERE locktype='advisory' AND objsubid=1 AND granted
            AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
        [`${SOURCE_EXTRACTION_LOCK_PREFIX}${SPACE}:${jobId}`],
      )).rows[0]!;
      const terminated = await db.pool.query<{ stopped: boolean }>("SELECT pg_terminate_backend($1, 5000) AS stopped", [holder.pid]);
      expect(terminated.rows[0]?.stopped).toBe(true);
      const recovered = await worker.runPendingJob(jobId, SPACE);
      expect(recovered).toMatchObject({ status: "succeeded", source_item_id: expect.any(String) });
      resume();
      expect(await oldOutcome).toBeInstanceOf(Error);
      expect((await db.pool.query("SELECT status,source_item_id,error_message FROM extraction_jobs WHERE id=$1", [jobId])).rows[0])
        .toEqual({ status: "succeeded", source_item_id: recovered.source_item_id, error_message: null });
    } finally {
      resume();
      await oldOutcome;
      attempt.mockRestore();
    }
  });

  it("fills its batch even when the ten oldest extraction jobs have live owners", async () => {
    const artifactId = await retainReaderBody(db.pool, {
      space: SPACE, owner: OWNER, item: randomUUID(), attach: false, text: "Extraction scheduling fixture",
    });
    const busy = Array.from({ length: 10 }, () => randomUUID());
    const pending = randomUUID();
    await db.pool.query(
      `INSERT INTO extraction_jobs (id,space_id,source_object_type,source_object_id,job_type,status,created_at)
       SELECT id,$1,'artifact',$2,'normalize_artifact','running',now()-interval '1 minute'
         FROM unnest($3::varchar[]) AS busy(id)
       UNION ALL SELECT $4,$1,'artifact',$2,'normalize_artifact','pending',now()`,
      [SPACE, artifactId, busy, pending],
    );
    const lease = await db.pool.connect();
    try {
      for (const id of busy) {
        await lease.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`${SOURCE_EXTRACTION_LOCK_PREFIX}${SPACE}:${id}`]);
      }
      const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
      await buildSourceSchedulerTasks(config).find((task) => task.name === "source_extraction_scheduler")!.run();
      const states = (await db.pool.query<{ id: string; status: string }>(
        "SELECT id,status FROM extraction_jobs WHERE id = ANY($1::varchar[])", [[...busy, pending]],
      )).rows;
      expect(states.filter((row) => row.status === "running")).toHaveLength(10);
      expect(states.find((row) => row.id === pending)?.status).toBe("succeeded");
    } finally {
      lease.release(true);
    }
  });

  it("caps a sibling plan's next page at the project's remaining budget, not its own full max_items", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 100, 7, "completed");
    await seedPlan(PLAN_B, CHANNEL_B, 100, 0, "approved");
    await seedSegment(randomUUID(), PLAN_B, "pending", { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 });

    await new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_B);

    const segment = await db.pool.query<{ window_json: { page_size?: number; max_items?: number } }>(
      `SELECT window_json FROM source_backfill_segments WHERE plan_id=$1`,
      [PLAN_B],
    );
    expect(segment.rows[0]!.window_json.page_size).toBe(3);
    expect(segment.rows[0]!.window_json.max_items).toBe(3);
  });

  it("reserves an in-flight sibling segment's page size so a concurrent dispatch can't overshoot the shared total", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 100, 0, "running");
    await seedSegment(randomUUID(), PLAN_A, "running", { page_size: 9 });
    await seedPlan(PLAN_B, CHANNEL_B, 100, 0, "approved");
    await seedSegment(randomUUID(), PLAN_B, "pending", { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 });

    await new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_B);

    const segment = await db.pool.query<{ window_json: { page_size?: number } }>(
      `SELECT window_json FROM source_backfill_segments WHERE plan_id=$1`,
      [PLAN_B],
    );
    expect(segment.rows[0]!.window_json.page_size).toBe(1);
  });

  it("skips a sibling's pending segment and completes the plan once the shared budget is exhausted", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 100, 10, "completed");
    await seedPlan(PLAN_B, CHANNEL_B, 100, 0, "approved");
    await seedSegment(randomUUID(), PLAN_B, "pending", { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 });

    await new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_B);

    const planB = await db.pool.query<{ status: string }>(`SELECT status FROM source_backfill_plans WHERE id=$1`, [PLAN_B]);
    const segment = await db.pool.query<{ status: string }>(`SELECT status FROM source_backfill_segments WHERE plan_id=$1`, [PLAN_B]);
    expect(segment.rows[0]!.status).toBe("skipped");
    expect(planB.rows[0]!.status).toBe("completed");
  });

  it("leaves a sibling's segment pending while the budget is only held by an in-flight page", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 100, 0, "running");
    await seedSegment(randomUUID(), PLAN_A, "running", { page_size: 10 });
    await seedPlan(PLAN_B, CHANNEL_B, 100, 0, "approved");
    await seedSegment(randomUUID(), PLAN_B, "pending", { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 });

    await new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_B);

    const planB = await db.pool.query<{ status: string }>(`SELECT status FROM source_backfill_plans WHERE id=$1`, [PLAN_B]);
    const segment = await db.pool.query<{ status: string }>(`SELECT status FROM source_backfill_segments WHERE plan_id=$1`, [PLAN_B]);
    expect(segment.rows[0]!.status).toBe("pending");
    expect(planB.rows[0]!.status).toBe("approved");
  });

  it("keeps a standalone (non-Project) plan on its own independent budget", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO source_backfill_plans (
         id, space_id, source_channel_id, project_operation_id, requested_by_user_id, origin,
         strategy_json, quota_policy_json, status, segments_total, segments_completed, segments_failed,
         items_ingested, idempotency_key, created_at, updated_at
       ) VALUES ($1,$2,$3,NULL,$4,'user',$5::jsonb,$6::jsonb,'approved',1,0,0,4,$7,$8,$8)`,
      [
        PLAN_A, SPACE, CHANNEL_A, OWNER,
        JSON.stringify({ window_unit: "date_window", history_mode: "bounded_range", from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", window_size: 30, max_items: 10, direction: "backward" }),
        JSON.stringify({ window: "minute", limit_count: 10 }),
        `idem-${PLAN_A}`, now,
      ],
    );
    await seedSegment(randomUUID(), PLAN_A, "pending", { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 });

    await new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_A);

    const segment = await db.pool.query<{ window_json: { page_size?: number } }>(
      `SELECT window_json FROM source_backfill_segments WHERE plan_id=$1`,
      [PLAN_A],
    );
    expect(segment.rows[0]!.window_json.page_size).toBe(6);
  });

  it("resets a zero-yield segment back to pending and re-dispatches it, leaving already-ingested segments untouched", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 10, 3, "completed");
    const segmentWithItems = randomUUID();
    const segmentZero = randomUUID();
    await db.pool.query(
      `INSERT INTO source_backfill_segments (id, plan_id, space_id, seq, window_json, status, attempt_count, items_ingested)
       VALUES ($1,$2,$3,0,$4::jsonb,'succeeded',1,3)`,
      [segmentWithItems, PLAN_A, SPACE, JSON.stringify({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-15T00:00:00.000Z", max_items: 10 })],
    );
    await db.pool.query(
      `INSERT INTO source_backfill_segments (id, plan_id, space_id, seq, window_json, status, attempt_count, items_ingested)
       VALUES ($1,$2,$3,1,$4::jsonb,'succeeded',1,0)`,
      [segmentZero, PLAN_A, SPACE, JSON.stringify({ from: "2026-01-15T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 })],
    );

    await new SourceBackfillExecutionService(db.pool).rescanZeroYield(SPACE, PLAN_A, 0);

    const segments = await db.pool.query<{ id: string; status: string; window_json: { page_size?: number } }>(
      `SELECT id, status, window_json FROM source_backfill_segments WHERE plan_id=$1 ORDER BY seq`,
      [PLAN_A],
    );
    expect(segments.rows[0]).toMatchObject({ id: segmentWithItems, status: "succeeded" });
    expect(segments.rows[1]).toMatchObject({ id: segmentZero, status: "running" });
    expect(segments.rows[1]!.window_json.page_size).toBe(7);
    const plan = await db.pool.query<{ status: string }>(`SELECT status FROM source_backfill_plans WHERE id=$1`, [PLAN_A]);
    expect(plan.rows[0]!.status).toBe("running");
  });

  it("raises the budget by the requested additional items before re-dispatching", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 5, 5, "completed");
    await seedSegment(randomUUID(), PLAN_A, "succeeded", { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 5 });

    await new SourceBackfillExecutionService(db.pool).rescanZeroYield(SPACE, PLAN_A, 10);

    const plan = await db.pool.query<{ strategy_json: { max_items?: number } }>(`SELECT strategy_json FROM source_backfill_plans WHERE id=$1`, [PLAN_A]);
    expect(plan.rows[0]!.strategy_json.max_items).toBe(15);
    const segment = await db.pool.query<{ window_json: { page_size?: number } }>(`SELECT window_json FROM source_backfill_segments WHERE plan_id=$1`, [PLAN_A]);
    expect(segment.rows[0]!.window_json.page_size).toBe(10);
  });

  it("continues a Project Research partial from the operation budget without updating the plan mirror", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 100, 7, "completed");
    await seedSegment(randomUUID(), PLAN_A, "succeeded", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      partial: true,
      exhausted: false,
      cursor: 7,
    });

    await new SourceBackfillExecutionService(db.pool).continuePartial(SPACE, PLAN_A, 3);

    const plan = await db.pool.query<{ strategy_json: { max_items?: number } }>(
      `SELECT strategy_json FROM source_backfill_plans WHERE id=$1`,
      [PLAN_A],
    );
    expect(plan.rows[0]!.strategy_json.max_items).toBe(100);
    const segment = await db.pool.query<{ status: string; window_json: { page_size?: number } }>(
      `SELECT status, window_json FROM source_backfill_segments WHERE plan_id=$1`,
      [PLAN_A],
    );
    expect(segment.rows[0]!.status).toBe("running");
    expect(segment.rows[0]!.window_json.page_size).toBe(3);
  });

  it("continues a partial from the page after the last one it imported", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 200, 200, "completed");
    // Two full pages imported: the second started at item 100, and the budget
    // ran out at its end.
    await seedSegment(randomUUID(), PLAN_A, "succeeded", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      cursor: 1,
      offset: 100,
      consumed_items: 200,
      next_cursor: 2,
      partial: true,
      exhausted: false,
    });

    const dispatched = await new SourceBackfillExecutionService(db.pool).continuePartial(SPACE, PLAN_A, 100);

    const job = await db.pool.query<{ metadata_json: { window: Record<string, unknown> } }>(
      `SELECT metadata_json FROM extraction_jobs WHERE id=$1`,
      [(dispatched as { job_id: string }).job_id],
    );
    expect(job.rows[0]!.metadata_json.window).toMatchObject({ cursor: 2, offset: 200, consumed_items: 200 });
  });

  it("keeps a page-numbered connector's page width when it resumes a segment", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE source_connectors SET connector_key='openalex_api' WHERE id=$1`, [CONNECTOR]);
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 250, 200, "approved");
    await seedSegment(randomUUID(), PLAN_A, "pending", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      cursor: 2,
      consumed_items: 200,
      page_size: 100,
    });

    const dispatched = await new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_A);

    const job = await db.pool.query<{ metadata_json: { window: Record<string, unknown> } }>(
      `SELECT metadata_json FROM extraction_jobs WHERE id=$1`,
      [(dispatched as { job_id: string }).job_id],
    );
    expect(job.rows[0]!.metadata_json.window).toMatchObject({ cursor: 2, page_size: 100, remaining_items: 50 });
  });

  it("raises the budget on a still-running plan without dispatching anything, since its own loop rebuilds the request from the live channel query next time it schedules a segment", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 10, 4, "approved");
    const segmentId = randomUUID();
    await seedSegment(segmentId, PLAN_A, "pending", { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 });

    await new SourceBackfillExecutionService(db.pool).rescanZeroYield(SPACE, PLAN_A, 6);

    const plan = await db.pool.query<{ status: string; strategy_json: { max_items?: number } }>(
      `SELECT status, strategy_json FROM source_backfill_plans WHERE id=$1`,
      [PLAN_A],
    );
    expect(plan.rows[0]!.status).toBe("approved");
    expect(plan.rows[0]!.strategy_json.max_items).toBe(16);
    const segment = await db.pool.query<{ status: string }>(`SELECT status FROM source_backfill_segments WHERE id=$1`, [segmentId]);
    expect(segment.rows[0]!.status).toBe("pending");
  });

  it("rejects budget changes on a Project Research plan instead of writing a plan mirror", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 100, 4, "approved");

    await expect(new SourceBackfillExecutionService(db.pool).rescanZeroYield(SPACE, PLAN_A, 6)).rejects.toThrow(
      "Project Research item limits are owned by the operation",
    );
    const plan = await db.pool.query<{ strategy_json: { max_items?: number } }>(
      `SELECT strategy_json FROM source_backfill_plans WHERE id=$1`,
      [PLAN_A],
    );
    expect(plan.rows[0]!.strategy_json.max_items).toBe(100);
  });

  it("rejects rescanning a plan in a terminal non-completed status", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 10, 0, "failed");

    await expect(new SourceBackfillExecutionService(db.pool).rescanZeroYield(SPACE, PLAN_A, 0)).rejects.toThrow(
      "Cannot adjust the item budget for a source backfill plan in status failed",
    );
  });
});

describe("source connection quota bucket (real Postgres)", () => {
  it("takes the current limit when a window starts again, rather than the smallest ever seen", async () => {
    if (!db.available) return;
    // A query preview's small limit for one window...
    expect(await consumeConnectionQuota(db.pool, SPACE, CONNECTION, { window: "minute", limit_count: 1 })).toEqual({ allowed: true });
    await db.pool.query(`UPDATE source_quota_buckets SET reset_at = now() - interval '1 second' WHERE scope_key = $1`, [CONNECTION]);

    // ...does not hold a later backfill to it once that window is over.
    for (let index = 0; index < 3; index += 1) {
      expect(await consumeConnectionQuota(db.pool, SPACE, CONNECTION, { window: "minute", limit_count: 5 })).toEqual({ allowed: true });
    }
  });
});

describe("segment dispatch against the connection quota (real Postgres)", () => {
  const WINDOW = { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 10 };
  const stored = async (planId: string) => (await db.pool.query<{
    plan_status: string; plan_next: Date | null; segment_id: string; segment_status: string; segment_next: Date | null;
    attempt_count: number; extraction_job_id: string | null;
  }>(
    `SELECT p.status AS plan_status, p.next_eligible_at AS plan_next, s.id AS segment_id, s.status AS segment_status,
            s.next_eligible_at AS segment_next, s.attempt_count, s.extraction_job_id
       FROM source_backfill_plans p JOIN source_backfill_segments s ON s.plan_id=p.id WHERE p.id=$1`,
    [planId],
  )).rows[0]!;
  const bucket = async () => (await db.pool.query<{ used_count: number; limit_count: number; reset_at: Date }>(
    `SELECT used_count, limit_count, reset_at FROM source_quota_buckets WHERE space_id=$1 AND scope_kind='source_connection' AND scope_key=$2`,
    [SPACE, CONNECTION],
  )).rows;
  const jobsFor = async (planId: string) => (await db.pool.query<{ id: string }>(
    `SELECT id FROM extraction_jobs WHERE metadata_json->>'source_backfill_plan_id'=$1`, [planId],
  )).rows;

  it("dispatches a segment by claiming one quota unit and recording its extraction job together", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 10, 0, "approved");
    const segmentId = randomUUID();
    await seedSegment(segmentId, PLAN_A, "pending", WINDOW);

    const dispatched = await new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_A) as { job_id: string; segment_id: string };

    expect(dispatched.segment_id).toBe(segmentId);
    const job = await db.pool.query(`SELECT space_id, connection_id, job_type, status, metadata_json FROM extraction_jobs WHERE id=$1`, [dispatched.job_id]);
    expect(job.rows[0]).toMatchObject({
      space_id: SPACE, connection_id: CONNECTION, job_type: "connection_scan", status: "pending",
      metadata_json: { source_channel_id: CHANNEL_A, source_backfill_plan_id: PLAN_A, source_backfill_segment_id: segmentId, window: { max_items: 10, page_size: 10 } },
    });
    expect(await stored(PLAN_A)).toMatchObject({ plan_status: "running", segment_status: "running", attempt_count: 1, extraction_job_id: dispatched.job_id, segment_next: null });
    expect(await bucket()).toEqual([expect.objectContaining({ used_count: 1, limit_count: 10 })]);
  });

  it("leaves the quota unit, segment and plan untouched when the job cannot be recorded", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 10, 0, "approved");
    await seedSegment(randomUUID(), PLAN_A, "pending", WINDOW);
    await db.pool.query("CREATE FUNCTION public.reject_backfill_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'job store unavailable'; END $$");
    await db.pool.query("CREATE TRIGGER reject_backfill_job BEFORE INSERT ON extraction_jobs FOR EACH ROW EXECUTE FUNCTION public.reject_backfill_job()");
    try {
      await expect(new SourceBackfillExecutionService(db.pool).executeNext(SPACE, PLAN_A)).rejects.toThrow("job store unavailable");
    } finally {
      await db.pool.query("DROP TRIGGER reject_backfill_job ON extraction_jobs");
      await db.pool.query("DROP FUNCTION public.reject_backfill_job()");
    }
    expect(await bucket()).toEqual([]);
    expect(await stored(PLAN_A)).toMatchObject({ plan_status: "approved", segment_status: "pending", attempt_count: 0, extraction_job_id: null });
  });

  it("pauses at the quota's actual reset, refuses the segment until then and resumes after it", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 10, 0, "approved");
    await seedSegment(randomUUID(), PLAN_A, "pending", WINDOW);
    // An earlier caller in this window spent the connection's whole allowance.
    expect(await consumeConnectionQuota(db.pool, SPACE, CONNECTION, { window: "minute", limit_count: 1 })).toEqual({ allowed: true });
    const reset = (await bucket())[0]!.reset_at;
    expect(reset.getTime()).toBeGreaterThan(Date.now());

    const service = new SourceBackfillExecutionService(db.pool);
    const paused = await service.executeNext(SPACE, PLAN_A) as { paused: boolean; next_eligible_at: string | Date };

    expect(paused.paused).toBe(true);
    expect(new Date(paused.next_eligible_at).getTime()).toBe(reset.getTime());
    const afterPause = await stored(PLAN_A);
    expect(afterPause).toMatchObject({ plan_status: "paused", segment_status: "pending", attempt_count: 0, extraction_job_id: null });
    expect(afterPause.plan_next!.getTime()).toBe(reset.getTime());
    expect(afterPause.segment_next!.getTime()).toBe(reset.getTime());
    expect(await bucket()).toEqual([expect.objectContaining({ used_count: 1, limit_count: 1 })]);

    // Before the reset: neither the scheduler pass nor a direct dispatch runs the segment,
    // even once the plan itself is approved again.
    await reconcileSourceBackfills(db.pool);
    expect(await stored(PLAN_A)).toMatchObject({ plan_status: "paused", segment_status: "pending", attempt_count: 0 });
    expect(await service.executeNext(SPACE, PLAN_A)).toBeNull();
    await db.pool.query(`UPDATE source_backfill_plans SET status='approved' WHERE id=$1`, [PLAN_A]);
    expect(await service.executeNext(SPACE, PLAN_A)).toBeNull();
    expect(await stored(PLAN_A)).toMatchObject({ plan_status: "approved", segment_status: "pending", attempt_count: 0, extraction_job_id: null });
    expect(await jobsFor(PLAN_A)).toEqual([]);
    await db.pool.query(`UPDATE source_backfill_plans SET status='paused' WHERE id=$1`, [PLAN_A]);

    // The reset passes: move every stored instant back by the same amount rather than waiting.
    const elapsed = `${Math.ceil((reset.getTime() - Date.now()) / 1000) + 1} seconds`;
    await db.pool.query(`UPDATE source_backfill_plans SET next_eligible_at=next_eligible_at - $2::interval WHERE id=$1`, [PLAN_A, elapsed]);
    await db.pool.query(`UPDATE source_backfill_segments SET next_eligible_at=next_eligible_at - $2::interval WHERE plan_id=$1`, [PLAN_A, elapsed]);
    await db.pool.query(`UPDATE source_quota_buckets SET reset_at=reset_at - $2::interval, window_started_at=window_started_at - $2::interval WHERE scope_key=$1`, [CONNECTION, elapsed]);

    await reconcileSourceBackfills(db.pool);

    const resumed = await stored(PLAN_A);
    expect(resumed).toMatchObject({ plan_status: "running", plan_next: null, segment_status: "running", segment_next: null, attempt_count: 1 });
    expect(await jobsFor(PLAN_A)).toEqual([{ id: resumed.extraction_job_id }]);
    expect(await bucket()).toEqual([expect.objectContaining({ used_count: 1, limit_count: 10 })]);
  });

  it("makes two plans on one connection share its quota", async () => {
    if (!db.available) return;
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 10, 0, "approved");
    await seedStandalonePlan(PLAN_B, CHANNEL_B, 10, 0, "approved");
    await db.pool.query(`UPDATE source_backfill_plans SET quota_policy_json='{"window":"minute","limit_count":1}'::jsonb`);
    await seedSegment(randomUUID(), PLAN_A, "pending", WINDOW);
    await seedSegment(randomUUID(), PLAN_B, "pending", WINDOW);
    const service = new SourceBackfillExecutionService(db.pool);

    expect(await service.executeNext(SPACE, PLAN_A)).toMatchObject({ job_id: expect.any(String) });
    expect(await service.executeNext(SPACE, PLAN_B)).toMatchObject({ paused: true });

    const buckets = await bucket();
    expect(buckets).toHaveLength(1);
    const only = buckets[0]!;
    expect(only.used_count).toBe(1);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM source_quota_buckets`)).rows[0].n).toBe(1);
    expect(await stored(PLAN_A)).toMatchObject({ plan_status: "running", segment_status: "running" });
    const planB = await stored(PLAN_B);
    expect(planB).toMatchObject({ plan_status: "paused", segment_status: "pending", attempt_count: 0 });
    expect(planB.plan_next!.getTime()).toBe(only.reset_at.getTime());
    expect(planB.segment_next!.getTime()).toBe(only.reset_at.getTime());
    expect(await jobsFor(PLAN_B)).toEqual([]);
  });
});

describe("history page completion against a concurrent reconcile (real Postgres)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __setArxivThrottleForTests(null);
  });

  function arxivPage(ids: string[]): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
        ${ids.map((id) => `<entry>
          <id>http://arxiv.org/abs/${id}v1</id>
          <updated>2026-01-10T00:00:00Z</updated>
          <published>2026-01-10T00:00:00Z</published>
          <title>Paper ${id}</title>
          <summary>Abstract ${id}.</summary>
          <author><name>Author</name></author>
          <link href="http://arxiv.org/abs/${id}v1" rel="alternate" type="text/html"/>
        </entry>`).join("")}
      </feed>`;
  }

  it("never lets a reconcile settle a segment between a page's completion and its next page", async () => {
    if (!db.available) return;
    __setArxivThrottleForTests({ sleep: async () => {} });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(arxivPage(["2601.00001", "2601.00002"]), { status: 200, headers: { "content-type": "application/atom+xml" } }));
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO source_search_specs
         (id,space_id,source_channel_id,provider_key,research_query_attempt_id,compiled_provider_query_json,query_fingerprint,active_version,activated_at,created_at,updated_at)
       VALUES ($1,$2,$3,'arxiv',NULL,$4::jsonb,'fp-spec',1,$5,$5,$5)`,
      [randomUUID(), SPACE, CHANNEL_A, JSON.stringify({ search_query: "cat:cs.AI", max_results: 100 }), now],
    );
    await seedStandalonePlan(PLAN_A, CHANNEL_A, 4, 0, "running");
    const segmentId = randomUUID();
    const jobId = randomUUID();
    const window = { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", max_items: 4, remaining_items: 4, page_size: 2, cursor: 0 };
    await seedSegment(segmentId, PLAN_A, "running", window);
    await db.pool.query(
      `INSERT INTO extraction_jobs (id, space_id, connection_id, job_type, status, metadata_json, created_at)
       VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,$5)`,
      [jobId, SPACE, CONNECTION, JSON.stringify({ source_channel_id: CHANNEL_A, source_backfill_plan_id: PLAN_A, source_backfill_segment_id: segmentId, window }), now],
    );
    await db.pool.query(`UPDATE source_backfill_segments SET extraction_job_id=$2 WHERE id=$1`, [segmentId, jobId]);

    // The reconciler runs on its own loop; here it runs the moment the page's
    // job is recorded as succeeded.
    let reconciled = false;
    const racing: Queryable = {
      query: (async (sql: string, params?: unknown[]) => {
        const result = await db.pool.query(sql, params);
        if (!reconciled && sql.includes("SET status = $3") && params?.[2] === "succeeded") {
          reconciled = true;
          await new SourceBackfillExecutionService(db.pool).reconcile(SPACE, PLAN_A);
        }
        return result;
      }) as Queryable["query"],
    };
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, ARTIFACT_STORAGE_ROOT: "/tmp/rainver-test-artifacts" });
    await expect(new SourceExtractionWorker(racing, config, publicAddressGuard).runPendingJob(jobId, SPACE))
      .resolves.toMatchObject({ status: "succeeded" });

    expect(reconciled).toBe(true);
    const segment = await db.pool.query<{ status: string; extraction_job_id: string; window_json: Record<string, unknown> }>(
      `SELECT status, extraction_job_id, window_json FROM source_backfill_segments WHERE id=$1`,
      [segmentId],
    );
    expect(segment.rows[0]).toMatchObject({ status: "running", window_json: { cursor: 1, offset: 2, consumed_items: 2 } });
    expect(segment.rows[0]!.extraction_job_id).not.toBe(jobId);
  });

  it("has a reconcile wait for the research operation before it holds any segment, the order a continuation takes", async () => {
    if (!db.available) return;
    await seedPlan(PLAN_A, CHANNEL_A, 10, 0, "running");
    const segmentId = randomUUID();
    await seedSegment(segmentId, PLAN_A, "running", { max_items: 10, remaining_items: 10, page_size: 5, cursor: 0 });
    // A continuation finishing a page holds the operation (and would next
    // take the segment and the plan).
    const continuation = await db.pool.connect();
    try {
      await continuation.query("BEGIN");
      await continuation.query(`SELECT id FROM project_operations WHERE id=$1 FOR UPDATE`, [OPERATION]);
      const reconcile = new SourceBackfillExecutionService(db.pool).reconcile(SPACE, PLAN_A);
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The waiting reconcile holds neither the segment nor the plan, so the
      // continuation can take both: no deadlock.
      await continuation.query(`SELECT id FROM source_backfill_segments WHERE id=$1 FOR UPDATE NOWAIT`, [segmentId]);
      await continuation.query(`SELECT id FROM source_backfill_plans WHERE id=$1 FOR UPDATE NOWAIT`, [PLAN_A]);
      await continuation.query("COMMIT");
      await expect(reconcile).resolves.toBeDefined();
    } finally {
      continuation.release();
    }
  });

  it("reserves each continuation page against the budget siblings share, so concurrent segments never pass max_items", async () => {
    if (!db.available) return;
    // Operation total is 10. A's first page read 5; B has a 4-item page in flight.
    await seedPlan(PLAN_A, CHANNEL_A, 100, 0, "running");
    await seedPlan(PLAN_B, CHANNEL_B, 100, 0, "running");
    const segmentA = randomUUID();
    const segmentB = randomUUID();
    const windowA = { max_items: 10, remaining_items: 10, page_size: 5, cursor: 0 };
    await seedSegment(segmentA, PLAN_A, "running", windowA);
    await seedSegment(segmentB, PLAN_B, "running", { max_items: 4, remaining_items: 4, page_size: 4, cursor: 0 });
    const worker = new SourceExtractionWorker(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), publicAddressGuard);
    const continuePage = (window: Record<string, unknown>, seen: number) =>
      (worker as unknown as { queueBackfillContinuationIfNeeded(job: unknown, result: unknown): Promise<void> }).queueBackfillContinuationIfNeeded(
        { id: randomUUID(), space_id: SPACE, connection_id: CONNECTION, metadata_json: { source_channel_id: CHANNEL_A, source_backfill_plan_id: PLAN_A, source_backfill_segment_id: segmentA, window } },
        { seen, page_size: 5, narrowable: true },
      );

    await continuePage(windowA, 5);
    const afterFirst = await db.pool.query<{ window_json: Record<string, unknown> }>(`SELECT window_json FROM source_backfill_segments WHERE id=$1`, [segmentA]);
    // A's own window would allow 5 more; the shared budget leaves 10 - 5 - 4 = 1.
    expect(afterFirst.rows[0]!.window_json).toMatchObject({ consumed_items: 5, remaining_items: 1, page_size: 1, partial: false });

    // That page reads its one item; B's page is still in flight, so nothing is left.
    await continuePage(afterFirst.rows[0]!.window_json, 1);
    const afterSecond = await db.pool.query<{ window_json: Record<string, unknown> }>(`SELECT window_json FROM source_backfill_segments WHERE id=$1`, [segmentA]);
    expect(afterSecond.rows[0]!.window_json).toMatchObject({ consumed_items: 6, partial: true, has_more: true });
    expect(afterSecond.rows[0]!.window_json.next_cursor).toBe(afterSecond.rows[0]!.window_json.cursor);
    const queued = await db.pool.query(`SELECT id FROM extraction_jobs WHERE metadata_json->>'source_backfill_segment_id'=$1`, [segmentA]);
    expect(queued.rows).toHaveLength(1);

    // Imported plus reserved never passes the operation total.
    const pending = await db.pool.query<{ total: number }>(
      `SELECT SUM(COALESCE((window_json->>'consumed_items')::int,0) + CASE WHEN id=$1 THEN 4 ELSE 0 END)::int AS total
         FROM source_backfill_segments`,
      [segmentB],
    );
    expect(pending.rows[0]!.total).toBeLessThanOrEqual(10);
  });

});
