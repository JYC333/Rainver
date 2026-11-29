import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { loadConfig } from "../src/config.js";
import { reconcileUnfinalizedTaskRuns, resumeUnsettledRuns } from "../src/modules/runs/recovery.js";
import { PostRunFinalizationService } from "../src/modules/runs/finalizationService.js";
import { runFinalizationToOut } from "../src/modules/runs/runReadModel.js";
import { settleTasksForRun } from "../src/modules/projectWork/settlement.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import type { RunRecord } from "../src/modules/runs/runRepositoryTypes.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { ensureDefaultRuntimeProfile, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { waitForBlockedBy, waitForLockWaiter } from "./support/lockWait.js";

/**
 * Real-Postgres coverage for Run settlement.
 *
 * The decision table itself is unit-tested in `projectWorkContracts.test.ts`.
 * What needs a database is the selection around it: which Task is settleable,
 * which Run counts as the current one, and that the events and the Loop fold
 * land in the same transaction as the status.
 */

const SPACE = "31111111-1111-4111-8111-111111111111";
const USER = "3aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "3bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT = "3ccccccc-cccc-4ccc-8ccc-cccccccccccc";
const VERSION = "3ddddddd-dddd-4ddd-8ddd-dddddddddddd";

const db = useTestDatabase(import.meta.filename);

async function makeTask(taskId: string, extra: { requiredOutputs?: unknown } = {}): Promise<void> {
  await db.pool!.query(
    `INSERT INTO tasks (
       id, space_id, project_id, title, status, required_outputs_json,
       created_by_user_id, owner_user_id, created_at, updated_at
     ) VALUES ($1, $2, $3, 'Work item', 'in_progress', $4::jsonb, $5, $5, now(), now())`,
    [taskId, SPACE, PROJECT, JSON.stringify(extra.requiredOutputs ?? null), USER],
  );
}

/**
 * Settlement only counts a Run once finalization has recorded it — that is
 * when the evaluation exists and the Supervisor has decided retry-or-hold.
 * Tests that mean "this Run is really over" say so explicitly.
 */
async function finalize(runId: string): Promise<void> {
  await db.pool!.query(
    `INSERT INTO run_finalizations (
       id, space_id, run_id, attempt_number, finalizer_version, status, finalized_at, created_at
     ) VALUES ($1, $2, $3, 1, 'test', 'completed', now(), now())`,
    [randomUUID(), SPACE, runId],
  );
}

async function makeRun(runId: string, taskId: string, status: string, createdAt: string, role = "primary", writer: Pick<typeof db.pool, "query"> = db.pool): Promise<void> {
  await writer.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, project_id, trust_mode, run_type, trigger_origin, status, mode, owner_user_id, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, $5, 'sandboxed', 'agent', 'manual', $6, 'live', $7, $8, $8, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
    [runId, SPACE, AGENT, VERSION, PROJECT, status, USER, createdAt],
  );
  await writer.query(
    `INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), SPACE, taskId, runId, role, createdAt],
  );
}

async function evaluate(taskId: string, runId: string, recommendation: string): Promise<void> {
  await db.pool!.query(
    `INSERT INTO task_evaluations (
       id, space_id, task_id, run_id, evaluator_type, recommendation, created_at
     ) VALUES ($1, $2, $3, $4, 'system', $5, now())`,
    [randomUUID(), SPACE, taskId, runId, recommendation],
  );
}

async function taskRow(taskId: string): Promise<{ status: string; completed_at: string | null }> {
  const result = await db.pool!.query<{ status: string; completed_at: string | null }>(
    `SELECT status, completed_at FROM tasks WHERE id = $1`,
    [taskId],
  );
  return result.rows[0]!;
}

async function eventKindCounts(taskId: string): Promise<Record<string, number>> {
  // Several causally linked events can share a millisecond. Their v4 UUIDs
  // make a stable cursor tie-breaker, not an insertion-order sequence.
  const result = await db.pool!.query<{ event_kind: string; event_count: string }>(
    `SELECT event_kind, count(*)::text AS event_count
       FROM project_work_events
      WHERE space_id = $1 AND subject_id = $2
      GROUP BY event_kind`,
    [SPACE, taskId],
  );
  return Object.fromEntries(result.rows.map((row) => [row.event_kind, Number(row.event_count)]));
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool!,
    [
      "project_work_events", "task_evaluations", "task_artifacts", "run_finalizations", "run_evaluations",
      "task_runs", "tasks", "artifacts", "runs", "actors", "agent_versions", "agents",
      "projects", "users", "spaces",
    ],
    { cascade: true },
  );
  await db.pool!.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1, 'Owner', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [USER],
  );
  await db.pool!.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
     VALUES ($1, 'Settlement Space', 'household', $2, now(), now())`,
    [SPACE, USER],
  );
  await db.pool!.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'owner', 'active', now(), now())`,
    [randomUUID(), SPACE, USER],
  );
  await db.pool!.query(
    `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'Settlement Project', 'active', now(), now())`,
    [PROJECT, SPACE, USER],
  );
  await seedMainlineRoomsForAllProjects(db.pool!);
  await db.pool!.query(
    `INSERT INTO agents (id, space_id, owner_user_id, name, status, agent_kind, visibility, created_at, updated_at)
     VALUES ($1, $2, $3, 'Worker', 'active', 'standard', 'private', now(), now())`,
    [AGENT, SPACE, USER],
  );
  await db.pool!.query(
    `INSERT INTO agent_versions (
       id,
       agent_id,
       space_id,
       version_label,
       context_policy_json,
       memory_policy_json,
       capabilities_json,
       tool_permissions_json,
       created_at
     ) VALUES ($1, $2, $3, 'v1', '{}', '{}', '[]', '{}', now())`,
    [VERSION, AGENT, SPACE],
  );
  await db.pool!.query(`UPDATE agents SET current_version_id = $2 WHERE id = $1`, [AGENT, VERSION]);
  await ensureDefaultRuntimeProfile(db.pool!, { agent: AGENT, space: SPACE });
});

describe("run settlement", () => {
  it("closes a Task whose evaluation accepted the result", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, run, "accept");
    await finalize(run);

    await settleTasksForRun(db.pool!, SPACE, run);

    const row = await taskRow(task);
    expect(row.status).toBe("done");
    expect(row.completed_at).not.toBeNull();
    // Acceptance is recorded as its own fact, not inferred from the status.
    expect(await eventKindCounts(task)).toEqual({
      "task.run_settled": 1,
      "task.accepted": 1,

    });
    expect((await db.pool!.query(`SELECT to_regclass('task_loop_states') AS old`)).rows[0].old).toBeNull();
  });

  it("does not let one old failure block a Task forever", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Settlement looks at the latest Run, not every Run the Task ever had.
    // Do not take `bool_or(failure)` over the whole history: one failed
    // attempt then makes the Task permanently unclosable.
    const task = randomUUID();
    const failed = randomUUID();
    const retried = randomUUID();
    await makeTask(task);
    await makeRun(failed, task, "failed", "2026-08-27T00:00:00.000Z");
    await finalize(failed);
    await settleTasksForRun(db.pool!, SPACE, failed);
    expect((await taskRow(task)).status).toBe("waiting_for_review");

    await db.pool!.query(`UPDATE tasks SET status = 'in_progress' WHERE id = $1`, [task]);
    await makeRun(retried, task, "succeeded", "2026-08-27T01:00:00.000Z");
    await evaluate(task, retried, "accept");
    await finalize(retried);
    await settleTasksForRun(db.pool!, SPACE, retried);

    expect((await taskRow(task)).status).toBe("done");
  });

  it("counts a retry started after the hold, and ignores the Run that caused it", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A person re-running a Task from waiting_for_review is answering the
    // question. If the guard were by status, their retry's accept would be
    // discarded and the Task would wait forever.
    const task = randomUUID();
    const failed = randomUUID();
    const retried = randomUUID();
    await makeTask(task);
    await makeRun(failed, task, "failed", "2026-08-27T00:00:00.000Z");
    await finalize(failed);
    await settleTasksForRun(db.pool!, SPACE, failed);
    expect((await taskRow(task)).status).toBe("waiting_for_review");

    // No status reset this time: the Task stays parked while the retry runs.
    await makeRun(retried, task, "succeeded", "2026-08-27T01:00:00.000Z");
    await evaluate(task, retried, "accept");
    await finalize(retried);
    await settleTasksForRun(db.pool!, SPACE, retried);
    expect((await taskRow(task)).status).toBe("done");
  });

  it("does not close a Task under an Agent that just handed the decision back", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    // The Run was in flight when the Agent asked for a decision …
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await db.pool!.query(`UPDATE tasks SET status = 'waiting_for_review' WHERE id = $1`, [task]);
    const actor = await db.pool!.query<{ id: string }>(
      `INSERT INTO actors (id, space_id, actor_type, agent_id, status, metadata_json, created_at, updated_at)
       VALUES ($1, $2, 'agent', $1, 'active', '{}'::jsonb, now(), now()) RETURNING id`,
      [AGENT, SPACE],
    );
    await db.pool!.query(
      `INSERT INTO project_work_events (
         id, space_id, project_id, event_kind, subject_type, subject_id, actor_id,
         occurred_at, data_json, created_at
       ) VALUES ($1, $2, $3, 'task.flow_changed', 'task', $4, $5, '2026-08-27T00:30:00.000Z',
                 '{"from":"in_progress","to":"waiting_for_review","via":"agent"}'::jsonb, now())`,
      [randomUUID(), SPACE, PROJECT, task, actor.rows[0]!.id],
    );
    // … and then finished with an accept. The person has not answered yet.
    await evaluate(task, run, "accept");
    await finalize(run);
    await settleTasksForRun(db.pool!, SPACE, run);
    expect((await taskRow(task)).status).toBe("waiting_for_review");
  });

  it("leaves a deliberately blocked Task alone", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Runs never write `blocked`; they must not erase it either. A person
    // blocked this while the Run was in flight, and the Run finishing does
    // not lift whatever is holding the work up.
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await db.pool!.query(
      `UPDATE tasks SET status = 'blocked', blocked_reason = 'Waiting on the vendor' WHERE id = $1`, [task]);
    await evaluate(task, run, "accept");
    await finalize(run);
    await settleTasksForRun(db.pool!, SPACE, run);
    const row = await db.pool!.query<{ status: string; blocked_reason: string | null }>(
      `SELECT status, blocked_reason FROM tasks WHERE id = $1`, [task]);
    expect(row.rows[0]).toEqual({ status: "blocked", blocked_reason: "Waiting on the vendor" });
  });

  it("does not erase a block placed while settlement was deciding, and writes no event for a move it did not make", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, run, "accept");
    await finalize(run);
    const person = await db.pool!.connect();
    try {
      await person.query("BEGIN");
      await person.query(`UPDATE tasks SET status = 'blocked', blocked_reason = 'Waiting on the vendor' WHERE id = $1`, [task]);
      let settled = false;
      const settling = settleTasksForRun(db.pool!, SPACE, run).finally(() => { settled = true; });
      await waitForLockWaiter(db.pool!, { settled: () => settled });
      await person.query("COMMIT");
      await expect(settling).resolves.toEqual([]);
    } finally {
      await person.query("ROLLBACK").catch(() => undefined);
      person.release();
    }
    expect(await taskRow(task)).toMatchObject({ status: "blocked" });
    expect(await eventKindCounts(task)).toEqual({});
  });

  it("bubbles a Supervisor review hold up to the Task", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Do not omit `waiting_for_review` from the terminal set. A Run the
    // Supervisor has stopped retrying would settle nothing, and its Task
    // would sit in `in_progress` with no sign a person was needed.
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "waiting_for_review", "2026-08-27T00:00:00.000Z");
    // A Supervisor hold is written inside finalization, so it is always
    // finalized by the time settlement sees it.
    await finalize(run);

    await settleTasksForRun(db.pool!, SPACE, run);

    expect((await taskRow(task)).status).toBe("waiting_for_review");
    // Nothing was produced, so the Loop stage is left where it was.
    expect((await db.pool!.query(`SELECT to_regclass('task_loop_states') AS old`)).rows[0].old).toBeNull();
  });

  it("waits while another Run of the same Task is still going", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const finished = randomUUID();
    const running = randomUUID();
    await makeTask(task);
    await makeRun(finished, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await makeRun(running, task, "running", "2026-08-27T01:00:00.000Z");
    await evaluate(task, finished, "accept");
    await finalize(finished);

    await settleTasksForRun(db.pool!, SPACE, finished);

    expect((await taskRow(task)).status).toBe("in_progress");
    expect(await eventKindCounts(task)).toEqual({});
  });

  it("sees a newer Run admitted while settlement waits on the Task lock", async () => {
    const task = randomUUID();
    const finished = randomUUID();
    await makeTask(task);
    await makeRun(finished, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, finished, "accept");
    await finalize(finished);

    const admission = await db.pool.connect();
    try {
      await admission.query("BEGIN");
      await admission.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [task]);
      await makeRun(randomUUID(), task, "queued", "2026-08-27T01:00:00.000Z", "primary", admission);

      let settled = false;
      const settling = settleTasksForRun(db.pool, SPACE, finished).finally(() => { settled = true; });
      await waitForLockWaiter(db.pool, { settled: () => settled });
      await admission.query("COMMIT");
      await expect(settling).resolves.toEqual([]);
    } finally {
      await admission.query("ROLLBACK").catch(() => undefined);
      admission.release();
    }
    expect(await taskRow(task)).toMatchObject({ status: "in_progress", completed_at: null });
    expect(await eventKindCounts(task)).toEqual({});
  });

  it("waits on the Project before locking the Task and sees the admitted Run", async () => {
    const task = randomUUID();
    const finished = randomUUID();
    await makeTask(task);
    await makeRun(finished, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, finished, "accept");
    await finalize(finished);

    const admission = await db.pool.connect();
    let settling: ReturnType<typeof settleTasksForRun> | undefined;
    try {
      await admission.query("BEGIN");
      await admission.query("SET LOCAL lock_timeout = '1s'");
      const { rows: [backend] } = await admission.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await admission.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [PROJECT]);
      settling = settleTasksForRun(db.pool, SPACE, finished);
      void settling.catch(() => undefined);
      // Observe the wait before admission tries to lock the Task. On the
      // reversed path this wait is at the event FK, with the Task already held.
      await waitForBlockedBy(db.pool, backend!.pid);

      const repository = new PgTaskRepository(db.pool);
      const run = await repository.createTaskRun({ spaceId: SPACE, userId: USER }, task, { agent_id: AGENT }, admission);
      expect(run).toMatchObject({ status: "queued" });
      await admission.query("COMMIT");
      await expect(settling).resolves.toEqual([]);
    } finally {
      await admission.query("ROLLBACK").catch(() => undefined);
      admission.release();
      await settling?.catch(() => undefined);
    }
    expect(await taskRow(task)).toMatchObject({ status: "in_progress", completed_at: null });
    expect(await eventKindCounts(task)).not.toHaveProperty("task.run_settled");
  });

  it("retries settlement when the Task changes scope while waiting on its Project", async () => {
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, run, "accept");
    await finalize(run);

    const move = await db.pool.connect();
    let settling: ReturnType<typeof settleTasksForRun> | undefined;
    try {
      await move.query("BEGIN");
      const { rows: [backend] } = await move.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await move.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [PROJECT]);
      await move.query("UPDATE tasks SET project_id = NULL WHERE id = $1", [task]);
      settling = settleTasksForRun(db.pool, SPACE, run);
      void settling.catch(() => undefined);
      await waitForBlockedBy(db.pool, backend!.pid);
      await move.query("COMMIT");
      await expect(settling).rejects.toMatchObject({ code: "40001" });
    } finally {
      await move.query("ROLLBACK").catch(() => undefined);
      move.release();
      await settling?.catch(() => undefined);
    }
    expect(await taskRow(task)).toMatchObject({ status: "in_progress" });
    await expect(settleTasksForRun(db.pool, SPACE, run)).resolves.toEqual([task]);
    expect(await taskRow(task)).toMatchObject({ status: "done" });
    expect(await eventKindCounts(task)).toEqual({});
  });

  it("settles in-flight work after its Project is archived", async () => {
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, run, "accept");
    await db.pool.query("UPDATE projects SET status = 'archived' WHERE id = $1", [PROJECT]);
    await finalize(run);

    await expect(settleTasksForRun(db.pool, SPACE, run)).resolves.toEqual([task]);
    expect(await taskRow(task)).toMatchObject({ status: "done" });
    expect(await eventKindCounts(task)).toEqual({ "task.run_settled": 1, "task.accepted": 1 });
  });

  it("waits while a Run is still being recovered from a crash", async (ctx) => {
    if (!db.available) return ctx.skip();
    // `orphaned` is not a settled status: the Supervisor terminalises the
    // orphaned attempt and creates the next one, so settling on it would be
    // settling in the middle of a retry.
    const task = randomUUID();
    const orphaned = randomUUID();
    await makeTask(task);
    await makeRun(orphaned, task, "orphaned", "2026-08-27T00:00:00.000Z");

    await settleTasksForRun(db.pool!, SPACE, orphaned);

    expect((await taskRow(task)).status).toBe("in_progress");
  });

  it("holds an accepted result that is missing a declared output", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task, { requiredOutputs: ["report"] });
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, run, "accept");
    await finalize(run);

    await settleTasksForRun(db.pool!, SPACE, run);
    expect((await taskRow(task)).status).toBe("waiting_for_review");

    const artifact = randomUUID();
    await db.pool!.query(
      `INSERT INTO artifacts (
         id, space_id, run_id, artifact_type, title, export_formats_json,
         owner_user_id, visibility, created_at, updated_at
       ) VALUES ($1, $2, $3, 'report', 'Result', '[]'::jsonb, $4, 'space_shared', now(), now())`,
      [artifact, SPACE, run, USER],
    );
    await db.pool!.query(
      `INSERT INTO task_artifacts (id, space_id, task_id, artifact_id, role, created_at)
       VALUES ($1, $2, $3, $4, 'output', now())`,
      [randomUUID(), SPACE, task, artifact],
    );
    await db.pool!.query(`UPDATE tasks SET status = 'in_progress' WHERE id = $1`, [task]);

    await settleTasksForRun(db.pool!, SPACE, run);
    expect((await taskRow(task)).status).toBe("done");
    // The second settlement had different facts, so it is a second event.
    // Do not key it without the outcome. The status change would have nothing
    // in the stream saying why.
    expect(await eventKindCounts(task)).toEqual({
      "task.run_settled": 2,
      "task.accepted": 1,

    });
  });

  it("records a settlement once however often it is replayed", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Job retries and at-least-once delivery both re-enter with the same
    // facts. An advancement recorded twice is a Project that looks like it did
    // the work twice.
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, run, "accept");
    await finalize(run);

    await settleTasksForRun(db.pool!, SPACE, run);
    await settleTasksForRun(db.pool!, SPACE, run);
    await settleTasksForRun(db.pool!, SPACE, run);

    expect(await eventKindCounts(task)).toEqual({
      "task.run_settled": 1,
      "task.accepted": 1,

    });
  });

  it("leaves a Task that a person already finished alone", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await db.pool!.query(`UPDATE tasks SET status = 'done', completed_at = now() WHERE id = $1`, [task]);
    await makeRun(run, task, "failed", "2026-08-27T00:00:00.000Z");
    await finalize(run);

    await settleTasksForRun(db.pool!, SPACE, run);

    expect((await taskRow(task)).status).toBe("done");
    expect(await eventKindCounts(task)).toEqual({});
  });

  it("does not settle a finished Run that has not been finalized", async (ctx) => {
    if (!db.available) return ctx.skip();
    // The terminal status is written before finalization, and finalization is
    // what writes the evaluation and lets the Supervisor decide. Do not settle
    // at the status write. A successful Run would be held as
    // evaluation_missing, and a failed Run the Supervisor is about to retry
    // would be held too. The finalization reconciler is the trigger that runs
    // settlement once the facts exist.
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "succeeded", "2026-08-27T00:00:00.000Z");
    await evaluate(task, run, "accept");

    await settleTasksForRun(db.pool!, SPACE, run);
    expect((await taskRow(task)).status).toBe("in_progress");
    expect(await eventKindCounts(task)).toEqual({});

    await finalize(run);
    await settleTasksForRun(db.pool!, SPACE, run);
    expect((await taskRow(task)).status).toBe("done");
  });

  it("settles a cancelled Run without waiting for finalization", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Cancellation is a person's decision; there is nothing to evaluate and
    // nothing for the Supervisor to retry.
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "cancelled", "2026-08-27T00:00:00.000Z");

    await settleTasksForRun(db.pool!, SPACE, run);
    expect((await taskRow(task)).status).toBe("waiting_for_review");
  });

  it("ignores a policy pause, which is not a settled Run", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A Run paused for authorization is also waiting_for_review, but the same
    // attempt resumes after approval. It is not finalized, so settlement
    // leaves the Task alone — the work is still moving.
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "waiting_for_review", "2026-08-27T00:00:00.000Z");

    await settleTasksForRun(db.pool!, SPACE, run);
    expect((await taskRow(task)).status).toBe("in_progress");
  });

  it("does not let a planning Run close the Task it planned", async (ctx) => {
    if (!db.available) return ctx.skip();
    // "Ask Agent to plan" links a planning Run through task_runs. It does not
    // advance the work. A successful plan must not close its Task as done.
    const task = randomUUID();
    const planning = randomUUID();
    await makeTask(task);
    await makeRun(planning, task, "succeeded", "2026-08-27T00:00:00.000Z", "planning");
    await evaluate(task, planning, "accept");
    await finalize(planning);

    await settleTasksForRun(db.pool!, SPACE, planning);
    expect((await taskRow(task)).status).toBe("in_progress");
    expect(await eventKindCounts(task)).toEqual({});
  });

  it("lets a person run a Task again after it stopped for review", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Re-running is one of the decisions a review hold asks for.
    // Do not let the queue-settling status set double as the dispatch refusal
    // set, or the review hold becomes a dead end.
    const task = randomUUID();
    await makeTask(task);
    await db.pool!.query(`UPDATE tasks SET status = 'waiting_for_review' WHERE id = $1`, [task]);

    const repository = new PgTaskRepository(db.pool!);
    const created = await repository.createTaskRun({ spaceId: SPACE, userId: USER }, task, { agent_id: AGENT });
    expect(created).toBeTruthy();
    expect((await taskRow(task)).status).toBe("in_progress");
  });

  it("never writes blocked from a Run outcome", async (ctx) => {
    if (!db.available) return ctx.skip();
    // `blocked` means held up by something else and is only ever set
    // deliberately. A Run outcome does not write it. It goes to a person.
    const task = randomUUID();
    await makeTask(task);
    for (const [status, at] of [["failed", "00"], ["cancelled", "01"], ["degraded", "02"]] as const) {
      const run = randomUUID();
      await makeRun(run, task, status, `2026-08-27T${at}:00:00.000Z`);
      await finalize(run);
      await settleTasksForRun(db.pool!, SPACE, run);
      expect((await taskRow(task)).status, status).toBe("waiting_for_review");
      await db.pool!.query(`UPDATE tasks SET status = 'in_progress' WHERE id = $1`, [task]);
    }
  });

  it("finalizes a Task's terminal Run that nobody finalized, so its settlement has one trigger", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A queued Run whose job was cancelled, one recovery cancelled, one a
    // module ended by hand: none went through the job that would have
    // finalized it. The worker's sweep does, and a finalized one is not
    // touched again.
    const task = randomUUID();
    const cancelled = randomUUID();
    const finalized = randomUUID();
    await makeTask(task);
    await makeRun(cancelled, task, "cancelled", "2026-08-27T00:00:00.000Z");
    await makeRun(finalized, task, "failed", "2026-08-27T00:01:00.000Z");
    await finalize(finalized);
    const runs = new PgRunRepository(db.pool!);
    expect((await runs.listTaskRunsAwaitingFinalization()).map((run) => run.id)).toEqual([cancelled]);

    const finalizedRuns: string[] = [];
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" });
    await reconcileUnfinalizedTaskRuns(config, runs, undefined, {
      finalizeRun: async (run: RunRecord) => {
        finalizedRuns.push(run.id);
        await finalize(run.id);
        return { kind: "activity", status: "succeeded" };
      },
    });
    expect(finalizedRuns).toEqual([cancelled]);
    expect(await runs.listTaskRunsAwaitingFinalization()).toEqual([]);
  });

  it("recovers a Task's unfinalized retry even when an earlier attempt was finalized", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "queued", "2026-08-27T00:00:00.000Z");
    const runs = new PgRunRepository(db.pool!);
    await runs.markRunRunning({ space_id: SPACE, run_id: run, started_at: new Date().toISOString() });
    await runs.markRunTerminal({ space_id: SPACE, run_id: run, status: "failed", completed_at: new Date().toISOString() });
    const finalizer = new PostRunFinalizationService(runs);
    expect((await finalizer.finalize(run, SPACE)).attempt_number).toBe(1);
    expect(await runs.listTaskRunsAwaitingFinalization()).toEqual([]);

    await runs.requeueRunForRetry({ space_id: SPACE, run_id: run, attempt_number: 2,
      reason_code: "runtime_process_error", updated_at: new Date().toISOString() });
    expect(await runs.listTaskRunsAwaitingFinalization()).toEqual([]);
    // The retry's job is cancelled before dispatch, so only the recovery sweep
    // can finalize this attempt. Attempt one's evidence cannot satisfy it.
    await runs.markRunTerminal({ space_id: SPACE, run_id: run, status: "cancelled", completed_at: new Date().toISOString() });
    expect(await runs.listTaskRunsAwaitingFinalization()).toEqual([expect.objectContaining({ id: run, space_id: SPACE })]);

    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" });
    await reconcileUnfinalizedTaskRuns(config, runs, undefined, {
      finalizeRun: async (target: RunRecord) => {
        await finalizer.finalize(target.id, target.space_id);
        return { kind: "activity", status: "succeeded" };
      },
    });
    expect((await runs.listRunFinalizations(SPACE, run)).map((item) => item.attempt_number).sort()).toEqual([1, 2]);
    expect(await runs.listTaskRunsAwaitingFinalization()).toEqual([]);
  });

  it("keeps the completion gate open while a settlement reconciler fails, and resumes without redoing the rest", async (ctx) => {
    if (!db.available) return ctx.skip();
    // D12: the evaluation and its record are durable after the first pass;
    // what is owed is only settlement, which the sweep resumes. The Task is
    // settled once, the flaky reconciler retried, and nothing re-executes.
    const task = randomUUID();
    const run = randomUUID();
    await makeTask(task);
    await makeRun(run, task, "cancelled", "2026-08-27T00:00:00.000Z");
    const runs = new PgRunRepository(db.pool!);
    let flakyCalls = 0;
    let projectWorkCalls = 0;
    const finalizer = new PostRunFinalizationService(runs, undefined, undefined, undefined, {
      reconcilers: () => [
        { key: "project_work", settle: async (target) => { projectWorkCalls += 1; await settleTasksForRun(db.pool!, SPACE, target.id); } },
        {
          key: "plan_graph",
          settle: async () => {
            flakyCalls += 1;
            if (flakyCalls === 1) throw Object.assign(new Error("could not serialize access"), { code: "40001" });
          },
        },
      ],
    });
    const materializer = { finalizeRun: async (target: RunRecord) => {
      try {
        await finalizer.finalize(target.id, target.space_id);
        return { kind: "activity" as const, status: "succeeded" as const };
      } catch (error) {
        return { kind: "activity" as const, status: "failed" as const, error_code: (error as { code?: string }).code };
      }
    } };

    const first = await materializer.finalizeRun((await runs.getRun(SPACE, run))!);
    expect(first).toMatchObject({ status: "failed", error_code: "settlement_pending" });
    const owed = (await runs.getLatestRunFinalization(SPACE, run))!;
    expect(owed.settled_at).toBeNull();
    expect(owed.settlement_json).toMatchObject({
      completed: ["project_work"],
      last_failure: { key: "plan_graph", error_code: "40001" },
    });
    expect(runFinalizationToOut(owed, "full")).toMatchObject({
      settlement: { status: "pending", reason_code: "settlement_pending:plan_graph" },
    });
    // The Task itself is settled already: the reconciler that succeeded counted.
    expect(await eventKindCounts(task)).toMatchObject({ "task.run_settled": 1 });

    // Not due yet: the sweep waits out the backoff.
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" });
    expect(await runs.listUnsettledFinalizations()).toEqual([]);
    await db.pool!.query(`UPDATE run_finalizations SET settlement_json = settlement_json - 'next_attempt_at' WHERE run_id = $1`, [run]);
    await resumeUnsettledRuns(config, runs, undefined, materializer);

    const settled = (await runs.getLatestRunFinalization(SPACE, run))!;
    expect(settled.settled_at).not.toBeNull();
    expect(settled.settlement_attempts).toBe(2);
    expect(runFinalizationToOut(settled, "full")).toMatchObject({ settlement: { status: "settled", reason_code: null } });
    // Only the failed reconciler ran again; one evaluation, one settlement event.
    expect({ flakyCalls, projectWorkCalls }).toEqual({ flakyCalls: 2, projectWorkCalls: 1 });
    expect(await eventKindCounts(task)).toMatchObject({ "task.run_settled": 1 });
    const evaluations = await db.pool!.query(`SELECT 1 FROM run_evaluations WHERE run_id = $1`, [run]);
    expect(evaluations.rowCount).toBe(1);
    expect(await runs.listUnsettledFinalizations()).toEqual([]);
  });
});
