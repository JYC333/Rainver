import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { PgFrontendSupportService } from "../src/modules/frontendSupport/service.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";

/**
 * Home's `job_queue_status.retryable` against real Job transitions: only a Job
 * that spent an attempt and is pending its next one, due now, counts — not an
 * exhausted failure, a source dispatch reclaim (never repeated), a first
 * pending Job or a deferral still in the future.
 */
const db = useTestDatabase(import.meta.filename);
const SPACE = "space-job-queue";
const USER = "user-job-queue";

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["job_events", "jobs", "space_memberships", "users", "spaces"], { cascade: true });
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'S','team',now(),now())`, [SPACE]);
  await db.pool.query(
    `INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
     VALUES ($1,'u','active',now(),now(),lower(gen_random_uuid()::text || '@test.invalid'),'system')`, [USER]);
  await db.pool.query(
    `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
     VALUES (gen_random_uuid()::text,$1,$2,'owner','active',now(),now())`, [SPACE, USER]);
});

const queue = () => new PgJobQueueRepository(db.pool, settleRunBehindJob);
const status = async () => (await new PgFrontendSupportService(db.pool).homeSummary({ spaceId: SPACE, userId: USER }, {})).job_queue_status;

/** Enqueues one Job and runs it to `running` under `worker`. */
async function running(worker: string, maxAttempts: number) {
  // Its own type, so the claim takes this Job and not one pending from before.
  const type = `job_queue_status_${worker}`;
  const job = await queue().enqueue({ job_type: type, payload: {}, space_id: SPACE, user_id: USER, max_attempts: maxAttempts });
  const claimed = await queue().claimNext(worker, [type]);
  expect(claimed?.id).toBe(job.id);
  expect(await queue().startJob(job.id, worker)).toBe(true);
  return job.id;
}

describe("home job queue retryable count (real Postgres Job transitions)", () => {
  it("counts a failed attempt pending its retry, and nothing else", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A first pending Job has spent no attempt.
    await queue().enqueue({ job_type: "untouched", payload: {}, space_id: SPACE, user_id: USER, max_attempts: 3 });
    expect(await status()).toMatchObject({ queued: 1, retryable: 0 });

    // failJob with attempts left: pending for the next attempt — retryable.
    const retrying = await running("w1", 3);
    expect(await queue().failJob(retrying, "transient", "w1")).toBe("pending");
    expect(await status()).toMatchObject({ queued: 2, failed: 0, retryable: 1 });

    // failJob on the last attempt: failed, nothing will retry it.
    const exhausted = await running("w2", 1);
    expect(await queue().failJob(exhausted, "fatal", "w2")).toBe("failed");
    expect(await status()).toMatchObject({ failed: 1, retryable: 1 });

    // A stuck Job reclaimed with attempts left goes back to pending — retryable.
    const stuck = await running("w3", 3);
    // A stuck source dispatch whose external work started is failed, never repeated.
    const dispatched = await running("w4", 3);
    await db.pool.query(`UPDATE jobs SET result_json = '{"source_dispatch":"started"}'::jsonb WHERE id = $1`, [dispatched]);
    await db.pool.query(`UPDATE jobs SET heartbeat_at = now() - interval '1 hour', updated_at = now() - interval '1 hour' WHERE id = ANY($1)`, [[stuck, dispatched]]);
    await queue().reclaimStuckJobs(60);
    const rows = await db.pool.query<{ id: string; status: string; attempts: number; max_attempts: number }>(
      "SELECT id, status, attempts, max_attempts FROM jobs WHERE id = ANY($1)", [[stuck, dispatched]]);
    expect(Object.fromEntries(rows.rows.map((row) => [row.id, row.status]))).toEqual({ [stuck]: "pending", [dispatched]: "failed" });
    // The dispatched one failed with attempts < max_attempts: the old count called it retryable.
    expect(rows.rows.find((row) => row.id === dispatched)!.attempts).toBeLessThan(3);
    expect(await status()).toMatchObject({ failed: 2, retryable: 2 });

    // A retry deferred into the future is waiting, not due now.
    await db.pool.query("UPDATE jobs SET scheduled_at = now() + interval '1 hour' WHERE id = $1", [stuck]);
    expect(await status()).toMatchObject({ retryable: 1 });
  });
});


it("selects recent reports before limiting artifacts when requested by Today", async (ctx) => {
  if (!db.available) return ctx.skip();
  const projectId = "today-project";
  await db.pool.query(
    `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
     VALUES ($1,$2,$3,'Today project','active',now(),now())`,
    [projectId, SPACE, USER],
  );
  await db.pool.query(
    `INSERT INTO artifacts (id, space_id, artifact_type, title, export_formats_json, owner_user_id, visibility, project_id, created_at, updated_at)
     SELECT 'today-artifact-' || n, $1,
            CASE n WHEN 1 THEN 'summary' WHEN 2 THEN 'daily_capture_report' ELSE 'project_document' END,
            'Today artifact ' || n, '[]'::jsonb, $2, 'space_shared',
            CASE WHEN n > 2 THEN $3::varchar END, now() + n * interval '1 second', now()
       FROM generate_series(1, 12) AS entries(n)`,
    [SPACE, USER, projectId],
  );

  const service = new PgFrontendSupportService(db.pool);
  const identity = { spaceId: SPACE, userId: USER };
  const defaults = await service.homeSummary(identity, {});
  expect(defaults.recent_artifacts).toHaveLength(10);
  expect(defaults.recent_artifacts.every(item => item.artifact_type === "project_document")).toBe(true);
  const reports = await service.homeSummary(identity, { recent_artifacts: "reports" });
  expect(reports.recent_artifacts.map(item => item.id)).toEqual(["today-artifact-2", "today-artifact-1"]);
});


it("counts only readable queued jobs and recent failures, excluding cancellations", async (ctx) => {
  if (!db.available) return ctx.skip();
  await db.pool.query(
    `INSERT INTO source_items (id, space_id, owner_user_id, visibility, item_type, title,
       first_seen_at, last_seen_at, content_state, retention_policy, created_at, updated_at)
     VALUES ('home-source', $1, $2, 'space_shared', 'external_url', 'Source',
       now(), now(), 'metadata_only', 'full_text', now(), now())`,
    [SPACE, USER],
  );
  await db.pool.query(
    `INSERT INTO extraction_jobs (id, space_id, source_item_id, job_type, status, created_at, completed_at, error_code, metadata_json)
     VALUES
       ('late-failure', $1, 'home-source', 'connection_scan', 'failed', now() - interval '48 hours', now() - interval '1 hour', NULL, NULL),
       ('old-failure', $1, 'home-source', 'connection_scan', 'failed', now() - interval '49 hours', now() - interval '48 hours', NULL, NULL),
       ('legacy-failure', $1, 'home-source', 'connection_scan', 'failed', now() - interval '2 hours', NULL, NULL, NULL),
       ('recent-success', $1, 'home-source', 'connection_scan', 'succeeded', now() - interval '2 hours', now() - interval '1 hour', NULL, NULL),
       ('cancelled-material', $1, 'home-source', 'extract_text', 'failed', now() - interval '2 hours', now() - interval '1 hour', 'source_material_cancelled', NULL),
       ('queued', $1, 'home-source', 'extract_text', 'pending', now(), NULL, NULL, NULL),
       ('private-queued', $1, 'home-source', 'extract_text', 'pending', now(), NULL, NULL, '{"deep_project":"project","user_id":"someone-else"}'),
       ('private-failure', $1, 'home-source', 'extract_text', 'failed', now(), now(), NULL, '{"deep_project":"project","user_id":"someone-else"}')`,
    [SPACE],
  );

  const summary = await new PgFrontendSupportService(db.pool).homeSummary({ spaceId: SPACE, userId: USER }, {});
  expect(summary.source_summary.pending_extraction_jobs).toBe(1);
  expect(summary.source_summary.failed_extraction_jobs).toBe(2);
});


it("counts only evidence whose row and source are readable to the viewer", async (ctx) => {
  if (!db.available) return ctx.skip();
  const viewer = "home-evidence-viewer";
  await seedSpaceMember(db.pool, { space: SPACE, user: viewer, role: "member" });
  await db.pool.query(
    `INSERT INTO source_items (id, space_id, owner_user_id, visibility, item_type, title,
       first_seen_at, last_seen_at, content_state, retention_policy, created_at, updated_at)
     VALUES ('private-home-source', $1, $2, 'private', 'external_url', 'Source',
       now(), now(), 'metadata_only', 'full_text', now(), now())`,
    [SPACE, USER],
  );
  await db.pool.query(
    `INSERT INTO extracted_evidence (id, space_id, owner_user_id, visibility, source_object_type,
       source_item_id, evidence_type, title, content_excerpt, extraction_method, trust_level, confidence,
       status, metadata_json, created_at, updated_at)
     VALUES
       ('readable-candidate', $1, $2, 'space_shared', 'source_item', NULL, 'excerpt', 'Evidence', 'Excerpt', 'manual', 'normal', 0.5, 'candidate', '{}', now(), now()),
       ('private-candidate', $1, $2, 'private', 'source_item', NULL, 'excerpt', 'Evidence', 'Excerpt', 'manual', 'normal', 0.5, 'candidate', '{}', now(), now()),
       ('hidden-provenance', $1, $2, 'space_shared', 'source_item', 'private-home-source', 'excerpt', 'Evidence', 'Excerpt', 'manual', 'normal', 0.5, 'active', '{}', now(), now())`,
    [SPACE, USER],
  );

  const service = new PgFrontendSupportService(db.pool);
  const summary = await service.homeSummary({ spaceId: SPACE, userId: viewer }, {});
  expect(summary.source_summary).toMatchObject({ candidate_evidence: 1, active_evidence: 0 });
  const ownerSummary = await service.homeSummary({ spaceId: SPACE, userId: USER }, {});
  expect(ownerSummary.source_summary).toMatchObject({ candidate_evidence: 2, active_evidence: 1 });
});
