import {seedRun} from './support/domainSeeds.js';
import { loadRuntimeConfig as loadConfig } from './support/runtimeConfig.js';
import {CliAgentToolTransport} from '../src/modules/runs/cliToolTransport.js';
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { POLICY_ACTION_REGISTRY, SYSTEM_ACTION_REGISTRY } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { engineCheck } from "../src/modules/policy/decisionCore.js";
import { enforceDeclaredResourcePolicy } from "../src/modules/systemActions/systemActionDispatcher.js";
import { registerProjectWorkSystemActionExecutors } from "../src/modules/projectWork/projectWorkSystemActionExecutors.js";
import type { SystemActionExecutor } from "../src/modules/systemActions/gateway.js";
import type { SystemActionId } from "@rainver/protocol";
import { loadSystemActionRegistry } from "../src/modules/systemActions/registry.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import { ROOM_CONVERSATION_TOOL_ALLOWANCE } from "../src/modules/systemActions/scenarioToolAllowance.js";
import { resolveAgentActorId } from "../src/db/actorResolver.js";
import {
  setTaskStatus,
  handoffTask,
  reportOnTask,
  completeTask,
  requestTaskReview,
} from "../src/modules/projectWork/taskActions.js";
import { linkTaskEntities } from "../src/modules/projectWork/taskLinks.js";
import { HttpError } from "../src/modules/routeUtils/common.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { ensureDefaultRuntimeProfile, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { waitForLockWaiter } from "./support/lockWait.js";

/**
 * The Agent's Project write surface.
 *
 * Two things need proving: that a person asking in a conversation and an
 * unattended wake-up are gated differently through one action definition, and
 * that each verb writes both its row and its event.
 */

const SPACE = "51111111-1111-4111-8111-111111111111";
const OWNER = "5aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OUTSIDER = "5bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT = "5ccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_PROJECT = "5fffffff-ffff-4fff-8fff-ffffffffffff";
const AGENT = "5ddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OTHER_AGENT = "5eeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const ASSISTANT = "59999999-9999-4999-8999-999999999999";
const VERSION = "58888888-8888-4888-8888-888888888888";

const db = useTestDatabase(import.meta.filename);
const registry = new Map(POLICY_ACTION_REGISTRY.map((entry) => [entry.action, entry]));

async function makeTask(id: string, projectId: string | null = PROJECT, status = "in_progress"): Promise<void> {
  await db.pool!.query(
    `INSERT INTO tasks (id, space_id, project_id, title, status, created_by_user_id, owner_user_id, visibility, created_at, updated_at)
     VALUES ($1, $2, $3, 'Work item', $4, $5, $5, 'space_shared', now(), now())`,
    [id, SPACE, projectId, status, OWNER],
  );
}

/** An Experiment is a `space_objects` subtype, so it needs both rows. */
async function makeExperiment(objectId: string): Promise<void> {
  await db.pool!.query(
    `INSERT INTO space_objects (
       id, space_id, object_type, title, visibility, access_level, owner_user_id,
       primary_project_id, created_by_user_id, created_at, updated_at
     ) VALUES ($1, $2, 'experiment', 'Depth repair', 'space_shared', 'full', $3, $4, $3, now(), now())`,
    [objectId, SPACE, OWNER, PROJECT],
  );
  await db.pool!.query(
    `INSERT INTO experiment_definitions (object_id, space_id, project_id, status)
     VALUES ($1, $2, $3, 'draft')`,
    [objectId, SPACE, PROJECT],
  );
}

async function agentContext() {
  return {
    spaceId: SPACE,
    actorId: await resolveAgentActorId(db.pool!, SPACE, AGENT),
    agentId: AGENT,
    runId: randomUUID(),
    instructedByUserId: OWNER,
    projectId: PROJECT,
    idempotencyKey: randomUUID(),
  };
}

async function events(taskId: string): Promise<{ kind: string; data: Record<string, unknown> }[]> {
  const result = await db.pool!.query<{ event_kind: string; data_json: Record<string, unknown> }>(
    `SELECT event_kind, data_json FROM project_work_events
      WHERE space_id = $1 AND subject_id = $2 ORDER BY created_at, seq`,
    [SPACE, taskId],
  );
  return result.rows.map((row) => ({ kind: row.event_kind, data: row.data_json }));
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool!,
    [
      "project_work_events", "task_entity_links", "tasks",
      "experiment_definitions", "space_objects",
      "actors", "runs", "agent_versions", "agents", "project_members", "projects", "users", "spaces",
    ],
    { cascade: true },
  );
  for (const [id, name] of [[OWNER, "Owner"], [OUTSIDER, "Outsider"]] as const) {
    await db.pool!.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1, $2, 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [id, name],
    );
  }
  await db.pool!.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
     VALUES ($1, 'Action Space', 'household', $2, now(), now())`,
    [SPACE, OWNER],
  );
  for (const id of [OWNER, OUTSIDER]) {
    await db.pool!.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'member', 'active', now(), now())`,
      [randomUUID(), SPACE, id],
    );
  }
  for (const [id, name] of [[PROJECT, "Action Project"], [OTHER_PROJECT, "Elsewhere"]] as const) {
    await db.pool!.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'active', now(), now())`,
      [id, SPACE, OWNER, name],
    );
    await seedMainlineRoomsForAllProjects(db.pool!);
  }
  await db.pool!.query(
    `INSERT INTO agents (id, space_id, owner_user_id, name, status, agent_kind, visibility, created_at, updated_at)
     VALUES ($1, $2, $3, 'Worker', 'active', 'standard', 'space_shared', now(), now())`,
    [AGENT, SPACE, OWNER],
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
  await ensureDefaultRuntimeProfile(db.pool!, { agent: AGENT, space: SPACE });
  // The Room manager, which can never be dispatched to run a Task.
  await db.pool!.query(
    `INSERT INTO agents (id, space_id, owner_user_id, name, status, agent_kind, visibility, created_at, updated_at)
     VALUES ($1, $2, NULL, 'Space Assistant', 'active', 'system_assistant', 'space_shared', now(), now())`,
    [ASSISTANT, SPACE],
  );
  // Bound to a different Project, so it is not available to this Task's.
  await db.pool!.query(
    `INSERT INTO agents (id, space_id, project_id, owner_user_id, name, status, agent_kind, visibility, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'Elsewhere specialist', 'active', 'standard', 'space_shared', now(), now())`,
    [OTHER_AGENT, SPACE, OTHER_PROJECT, OWNER],
  );
});

describe("origin gate", () => {
  // The whole Project-internal write class (ADR 0017 §2), not only Tasks.
  // Who may act is whether anybody asked, not who wrote it. Do not treat
  // the absence of a proposal gate as a wider set of actors.
  const gated = [
    "task.create",
    "task.status.set",
    "task.delete",
    "board.configure",
    "task.column.move",
    "task.complete",
    "inquiry.thread.create",
    "inquiry.iteration.record",

    "research.acquisition.start",
  ];
  const ungated = ["task.report", "task.handoff", "task.request_review"];

  it("allows a structural write a person asked for in the turn", () => {
    for (const action of gated) {
      const decision = engineCheck(registry, { action, space_id: SPACE, trigger_origin: "manual" });
      expect(decision.decision, action).toBe("allow");
    }
  });

  it("requires approval for the same write from an unattended run", () => {
    // The write is the same write; what differs is that nobody asked for it.
    for (const action of gated) {
      for (const origin of ["autonomous", "automation"]) {
        const decision = engineCheck(registry, { action, space_id: SPACE, trigger_origin: origin });
        expect(decision.decision, `${action}/${origin}`).toBe("require_approval");
        expect(decision.reason_code).toBe("unattended_project_write");
      }
    }
  });

  it("leaves the append-only and self-limiting verbs alone whatever the origin", () => {
    // A report only records, a handoff can only give work away, and a review
    // request can only stop work. Gating them would mean an Agent advancing
    // work unattended could not say what it had done.
    for (const action of ungated) {
      for (const origin of ["manual", "autonomous", "automation"]) {
        expect(engineCheck(registry, { action, space_id: SPACE, trigger_origin: origin }).decision, `${action}/${origin}`)
          .toBe("allow");
      }
    }
  });
});

describe("registry wiring", () => {
  it("registers the whole Project write surface on the Room conversation surface", () => {
    for (const id of ["task.create", "task.report", "task.handoff", "task.set_status", "task.complete", "task.request_review"]) {
      expect(ROOM_CONVERSATION_TOOL_ALLOWANCE, id).toContain(id);
    }
  });

  it("keeps every action's policy action registered", () => {
    // The gateway resolves the policy action by name; an unregistered one
    // fails closed at dispatch rather than at boot.
    for (const definition of SYSTEM_ACTION_REGISTRY.filter((entry) => entry.id.startsWith("task."))) {
      expect(registry.has(definition.policy_action), definition.id).toBe(true);
    }
  });
});

describe("task.report", () => {
  it("appends a readable account and nothing else", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    const context = await agentContext();

    await reportOnTask(db.pool!, context, { task_id: task, summary: "Ran the sweep; 3 of 40 failed", outcome: "progress" });

    expect(await events(task)).toEqual([{
      kind: "task.reported",
      data: expect.objectContaining({ summary: "Ran the sweep; 3 of 40 failed", outcome: "progress" }),
    }]);
    const status = await db.pool!.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [task]);
    expect(status.rows[0]?.status).toBe("in_progress");
  });

  it("refuses a Task outside any Project", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task, null);
    await expect(reportOnTask(db.pool!, await agentContext(), { task_id: task, summary: "x" }))
      .rejects.toBeInstanceOf(HttpError);
  });

  it("records one advancement however often the call is redispatched", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    const context = await agentContext();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await reportOnTask(db.pool!, context, { task_id: task, summary: "same call" });
    }
    expect(await events(task)).toHaveLength(1);
  });
});

describe("task.handoff", () => {
  it("moves the claim and records who it went to", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);

    await handoffTask(db.pool!, await agentContext(), {
      task_id: task,
      to: { kind: "user", id: OWNER },
      note: "needs your call on the baseline",
    });

    const row = await db.pool!.query<{ claimed_by_user_id: string | null }>(
      `SELECT claimed_by_user_id FROM tasks WHERE id = $1`, [task]);
    expect(row.rows[0]?.claimed_by_user_id).toBe(OWNER);
    expect((await events(task))[0]).toMatchObject({
      kind: "task.responsibility_changed",
      data: expect.objectContaining({ via: "agent", released: false }),
    });
  });

  it("releases the Task back to its assignment chain", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    await db.pool!.query(`UPDATE tasks SET claimed_by_agent_id = $2 WHERE id = $1`, [task, AGENT]);

    await handoffTask(db.pool!, await agentContext(), { task_id: task, to: null });

    const row = await db.pool!.query<{ claimed_by_agent_id: string | null; claimed_by_user_id: string | null }>(
      `SELECT claimed_by_agent_id, claimed_by_user_id FROM tasks WHERE id = $1`, [task]);
    expect(row.rows[0]).toEqual({ claimed_by_agent_id: null, claimed_by_user_id: null });
  });

  it("refuses to hand work to someone who cannot see the Project", async (ctx) => {
    if (!db.available) return ctx.skip();
    // An Agent that could hand a Task to anyone in the Space would be a way to
    // disclose it.
    const task = randomUUID();
    await makeTask(task);
    await expect(handoffTask(db.pool!, await agentContext(), { task_id: task, to: { kind: "user", id: OUTSIDER } }))
      .rejects.toMatchObject({ statusCode: 422 });
  });

  it("refuses an Agent bound to a different Project", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    await expect(handoffTask(db.pool!, await agentContext(), { task_id: task, to: { kind: "agent", id: OTHER_AGENT } }))
      .rejects.toMatchObject({ statusCode: 422 });
  });
});

describe("task.set_status", () => {
  it("moves the Board status and records the Agent without a Loop", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task, PROJECT, "ready");

    await setTaskStatus(db.pool!, await agentContext(), {
      task_id: task, status: "in_progress", reason: "the run produced a result",
    });

    expect((await db.pool!.query(`SELECT to_regclass('task_loop_states') AS old`)).rows[0].old).toBeNull();
    expect((await db.pool!.query("SELECT status FROM tasks WHERE id = $1", [task])).rows[0].status).toBe("in_progress");
    expect((await events(task))[0]).toMatchObject({
      kind: "task.flow_changed",
      data: expect.objectContaining({ via: "agent", to: "in_progress" }),
    });
  });
});

describe("task.set_status completion and review gates", () => {
  it("cannot bypass required outputs by setting the Board status to done", async ctx => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    await db.pool!.query("UPDATE tasks SET required_outputs_json = '[\"report\"]'::jsonb WHERE id = $1", [task]);
    await expect(setTaskStatus(db.pool!, await agentContext(), { task_id: task, status: "done", reason: "Finished" })).rejects.toMatchObject({ statusCode: 422 });
    expect((await db.pool!.query("SELECT status FROM tasks WHERE id = $1", [task])).rows[0].status).toBe("in_progress");
  });
  it("uses the existing review action when the Board status needs a person", async ctx => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    await setTaskStatus(db.pool!, await agentContext(), { task_id: task, status: "waiting_for_review", reason: "Choose the next mentor" });
    expect((await db.pool!.query("SELECT status FROM tasks WHERE id = $1", [task])).rows[0].status).toBe("waiting_for_review");
    expect((await events(task)).some(event => event.kind === "task.flow_changed")).toBe(true);
  });
});

describe("task.complete", () => {
  it("closes the Task and records the close as the Agent", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);

    const result = await completeTask(db.pool!, await agentContext(), {
      task_id: task, summary: "created the file the Task asked for",
    });

    expect(result.status).toBe("done");
    const row = await db.pool!.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [task]);
    expect(row.rows[0]?.status).toBe("done");
    const kinds = (await events(task)).map((event) => event.kind);
    expect(kinds).toContain("task.flow_changed");
    expect(kinds).toContain("task.reported");
  });

  it("stamps completed_at when the Agent closes the Task, as the Board and settlement do", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);

    await completeTask(db.pool!, await agentContext(), { task_id: task, summary: "done" });

    const row = await db.pool!.query<{ completed_at: string | null }>(`SELECT completed_at FROM tasks WHERE id = $1`, [task]);
    expect(row.rows[0]?.completed_at).not.toBeNull();
  });

  it("does not overwrite a cancel made while the Agent was completing the Task", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    const person = await db.pool!.connect();
    try {
      await person.query("BEGIN");
      await person.query(`UPDATE tasks SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [task]);
      let settled = false;
      const closing = completeTask(db.pool!, await agentContext(), { task_id: task, summary: "finished" })
        .finally(() => { settled = true; });
      await waitForLockWaiter(db.pool!, { settled: () => settled });
      await person.query("COMMIT");
      await expect(closing).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await person.query("ROLLBACK").catch(() => undefined);
      person.release();
    }
    const row = await db.pool!.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [task]);
    expect(row.rows[0]?.status).toBe("cancelled");
    expect((await events(task)).map((event) => event.kind)).not.toContain("task.flow_changed");
  });

  it("refuses a Task that is already closed rather than writing the move twice", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task, PROJECT, "done");
    await expect(completeTask(db.pool!, await agentContext(), { task_id: task, summary: "again" }))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  for (const declaration of [
    { path: "report.md", artifact_type: "document" },
    { type: "artifact_exists", artifact_type: "document" },
  ]) {
    it(`refuses to close with a missing output declared as ${JSON.stringify(declaration)}`, async (ctx) => {
      if (!db.available) return ctx.skip();
      const task = randomUUID();
      await makeTask(task);
      // Closing here would make the Task say it produced a file it did not.
      await db.pool!.query(
        `UPDATE tasks SET required_outputs_json = $2::jsonb WHERE id = $1`,
        [task, JSON.stringify([declaration])],
      );

      await expect(completeTask(db.pool!, await agentContext(), { task_id: task, summary: "done anyway" }))
        .rejects.toMatchObject({
          statusCode: 422,
          message: expect.stringContaining("required file outputs are missing: document"),
        });
      const row = await db.pool!.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [task]);
      expect(row.rows[0]?.status).not.toBe("done");
    });
  }

  it("checks required outputs added while the Agent is waiting for the Task lock", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    const context = await agentContext();
    const person = await db.pool!.connect();
    try {
      await person.query("BEGIN");
      await person.query(
        `UPDATE tasks SET required_outputs_json = $2::jsonb WHERE id = $1`,
        [task, JSON.stringify(["report"])],
      );
      let settled = false;
      const closing = completeTask(db.pool!, context, { task_id: task, summary: "finished" })
        .finally(() => { settled = true; });
      await waitForLockWaiter(db.pool!, { settled: () => settled });
      await person.query("COMMIT");
      await expect(closing).rejects.toMatchObject({
        statusCode: 422,
        message: expect.stringContaining("required file outputs are missing: report"),
      });
    } finally {
      await person.query("ROLLBACK").catch(() => undefined);
      person.release();
    }
  });

  it("closes without an evaluation but records that it went past one", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    // Most Tasks never get an evaluation — it comes from an execution Run's
    // review — so refusing on it would refuse almost every real close. It is
    // named in the record instead.
    await completeTask(db.pool!, await agentContext(), { task_id: task, summary: "did the work" });

    const flow = (await events(task)).find((event) => event.kind === "task.flow_changed");
    expect(flow?.data).toMatchObject({ to: "done", overridden: ["evaluation"] });
  });
});

describe("task.request_review", () => {
  it("stops the work and says why, in one transaction", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Without a deliberate way to hand the decision back, the only signals a
    // person gets are failures.
    const task = randomUUID();
    await makeTask(task);

    await requestTaskReview(db.pool!, await agentContext(), {
      task_id: task,
      reason: "Experiment #12 contradicts the assumption the plan rests on",
      options: ["Return to the method", "Accept the new baseline"],
    });

    const row = await db.pool!.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [task]);
    expect(row.rows[0]?.status).toBe("waiting_for_review");
    const recorded = await events(task);
    expect(recorded.map((event) => event.kind)).toEqual(["task.flow_changed", "task.reported"]);
    expect(recorded[1]?.data).toMatchObject({
      outcome: "stuck",
      options: ["Return to the method", "Accept the new baseline"],
    });
  });

  it("refuses a Task a person already finished", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task, PROJECT, "done");
    await expect(requestTaskReview(db.pool!, await agentContext(), { task_id: task, reason: "x" }))
      .rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("an Agent's reach is the instructing person's", () => {
  it("refuses every Task action when the person behind it is a viewer", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    await db.pool!.query(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'viewer', 'active', now(), now())`,
      [randomUUID(), SPACE, PROJECT, OUTSIDER],
    );
    const context = { ...(await agentContext()), instructedByUserId: OUTSIDER };

    // A viewer can read every shared Task and change none of them — through
    // an Agent exactly as directly.
    await expect(reportOnTask(db.pool!, context, { task_id: task, summary: "x", outcome: "progress" }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(handoffTask(db.pool!, context, { task_id: task, to: null }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(setTaskStatus(db.pool!, context, { task_id: task, status: "in_progress", reason: "x" }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(requestTaskReview(db.pool!, context, { task_id: task, reason: "x" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(await events(task)).toEqual([]);
  });

  it("asks once: a second review request while the first is pending is refused", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    await requestTaskReview(db.pool!, await agentContext(), { task_id: task, reason: "which way?" });
    await expect(requestTaskReview(db.pool!, await agentContext(), { task_id: task, reason: "again?" }))
      .rejects.toMatchObject({ statusCode: 409 });
    // One flow event, one report — not two of each.
    const kinds = (await events(task)).map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "task.flow_changed")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "task.reported")).toHaveLength(1);
  });

  it("cannot hand off work that is finished", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task, PROJECT, "done");
    await expect(handoffTask(db.pool!, await agentContext(), { task_id: task, to: null }))
      .rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("task_entity_links", () => {
  it("binds a Task to what it advances", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const experiment = randomUUID();
    await makeTask(task);
    await makeExperiment(experiment);
    const context = await agentContext();

    await linkTaskEntities(db.pool!, context, task, [
      { entity_type: "experiment", entity_id: experiment, role: "executes" },
    ]);
    // The same link twice is one edge, not two.
    await linkTaskEntities(db.pool!, context, task, [
      { entity_type: "experiment", entity_id: experiment, role: "executes" },
    ]);

    const links = await db.pool!.query<{ entity_type: string; role: string }>(
      `SELECT entity_type, role FROM task_entity_links WHERE task_id = $1`, [task]);
    expect(links.rows).toEqual([{ entity_type: "experiment", role: "executes" }]);
  });

  it("refuses an id that exists but is a different kind of object", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    const experiment = randomUUID();
    await makeTask(task);
    await makeExperiment(experiment);

    // Every ontology subtype shares one table, so the id alone proves only
    // that something exists. Declaring it as the wrong kind would be accepted
    // and then rendered as that kind on the Work tab.
    await expect(linkTaskEntities(db.pool!, await agentContext(), task, [
      { entity_type: "decision_case", entity_id: experiment, role: "references" },
    ])).rejects.toMatchObject({ statusCode: 404 });

    const links = await db.pool!.query(
      `SELECT 1 FROM task_entity_links WHERE task_id = $1`, [task]);
    expect(links.rowCount).toBe(0);
  });

  it("refuses an entity type nothing registered", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await makeTask(task);
    // A domain joins by registering, not by writing a new string here.
    await expect(linkTaskEntities(db.pool!, await agentContext(), task, [
      { entity_type: "unicorn", entity_id: randomUUID(), role: "executes" },
    ])).rejects.toMatchObject({ statusCode: 422 });
  });

  it("refuses an entity this Space does not contain", async (ctx) => {
    if (!db.available) return ctx.skip();
    // The row carries no FK on `entity_id`, so an unchecked id would assert a
    // binding to something that is not here — and the first consumer that
    // joins through it to resolve a title turns that into a cross-Space read.
    const task = randomUUID();
    await makeTask(task);
    await expect(linkTaskEntities(db.pool!, await agentContext(), task, [
      { entity_type: "experiment", entity_id: randomUUID(), role: "executes" },
    ])).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("task.create attribution", () => {
  it("credits the Agent that made the Task, not the person who asked", async (ctx) => {
    if (!db.available) return ctx.skip();
    // The Task is owned by the person — they asked, and it inherits their
    // access — but the timeline records who did what, and a Task the Agent
    // decomposed out of a request did not appear because the person typed it.
    // The event is keyed on the Task, so a second write cannot correct this
    // afterwards: the attribution has to be right the first time.
    const context = await agentContext();
    const created = await new PgTaskRepository(db.pool!).createTask(
      { spaceId: SPACE, userId: OWNER },
      { project_id: PROJECT, title: "Split out by the Agent" },
      db.pool!,
      context.actorId,
    );

    const attribution = await db.pool!.query<{ agent_id: string | null; user_id: string | null }>(
      `SELECT a.agent_id, a.user_id
         FROM project_work_events e
         JOIN actors a ON a.id = e.actor_id
        WHERE e.subject_id = $1 AND e.event_kind = 'task.created'`,
      [created.id],
    );
    expect(attribution.rows).toHaveLength(1);
    expect(attribution.rows[0]).toEqual({ agent_id: AGENT, user_id: null });

    const owner = await db.pool!.query<{ owner_user_id: string }>(
      `SELECT owner_user_id FROM tasks WHERE id = $1`, [created.id]);
    expect(owner.rows[0]?.owner_user_id).toBe(OWNER);
  });

  it("still credits the person on the ordinary create path", async (ctx) => {
    if (!db.available) return ctx.skip();
    const created = await new PgTaskRepository(db.pool!).createTask(
      { spaceId: SPACE, userId: OWNER },
      { project_id: PROJECT, title: "Typed by a person" },
    );
    const attribution = await db.pool!.query<{ user_id: string | null }>(
      `SELECT a.user_id FROM project_work_events e
         JOIN actors a ON a.id = e.actor_id
        WHERE e.subject_id = $1 AND e.event_kind = 'task.created'`,
      [created.id],
    );
    expect(attribution.rows[0]?.user_id).toBe(OWNER);
  });
});

describe("the origin gate at the dispatch path", () => {
  /**
   * The band the decision-table cases above cannot reach.
   *
   * `engineCheck` with a hand-built ctx proves the rule. The dispatch path
   * must also supply `trigger_origin`. A gate whose unit cases pass while no
   * caller supplies the origin does nothing.
   */
  async function enforceFor(runOverrides: Partial<AgentRunRecord> & { trigger_origin: string }, actionId: string) {
    const registry = await loadSystemActionRegistry();
    const definition = [...registry.values()].find((entry) => entry.id === actionId)!;
    const run = {
      id: randomUUID(),
      space_id: SPACE,
      agent_id: AGENT,
      agent_version_id: "version-1",
      execution_kind: "agent",
      project_id: PROJECT,
      instructed_by_user_id: OWNER,
      status: "running",
      ...runOverrides,
    } as unknown as AgentRunRecord;
    return enforceDeclaredResourcePolicy(
      db.connectionUri,
      definition,
      definition.policy_resource!,
      { project_id: PROJECT, task_id: randomUUID() },
      run,
    );
  }

  it("lets through a structural write a person asked for", async (ctx) => {
    if (!db.available) return ctx.skip();
    for (const actionId of ["task.create", "task.set_status"]) {
      const decision = await enforceFor({ trigger_origin: "manual" }, actionId);
      expect(decision.allowed, actionId).toBe(true);
    }
  });

  it("refuses the same write from an unattended run, through the real path", async (ctx) => {
    if (!db.available) return ctx.skip();
    for (const actionId of ["task.create", "task.set_status"]) {
      for (const origin of ["autonomous", "automation", "job", "system"]) {
        const decision = await enforceFor({ trigger_origin: origin }, actionId);
        expect(decision.allowed, `${actionId}/${origin}`).toBe(false);
      }
    }
  });

  it("does not let a delegated child launder its root's origin", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A delegated child carries `delegation` whoever started the chain, so
    // reading its own origin would let an autonomous root hand a gated write
    // to a specialist and have it go through unasked.
    const root = randomUUID();
    await db.pool!.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, project_id, trust_mode, run_type, trigger_origin, status, mode, owner_user_id, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $6, $4, 'sandboxed', 'agent', 'autonomous', 'running', 'live', $5, now(), now(), 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [root, SPACE, AGENT, PROJECT, OWNER, VERSION],
    );
    const decision = await enforceFor({ trigger_origin: "delegation", root_run_id: root, parent_run_id: root }, "task.create");
    expect(decision.allowed).toBe(false);
  });

  it("still lets a delegated child of a person's turn through", async (ctx) => {
    if (!db.available) return ctx.skip();
    const root = randomUUID();
    await db.pool!.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, project_id, trust_mode, run_type, trigger_origin, status, mode, owner_user_id, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $6, $4, 'sandboxed', 'agent', 'manual', 'running', 'live', $5, now(), now(), 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [root, SPACE, AGENT, PROJECT, OWNER, VERSION],
    );
    const decision = await enforceFor({ trigger_origin: "delegation", root_run_id: root, parent_run_id: root }, "task.create");
    expect(decision.allowed).toBe(true);
  });

  it("lets a person's turn carry a proposal decision, and nothing else", async (ctx) => {
    if (!db.available) return ctx.skip();
    // The Agent carries the decision; it never authors one. A scheduled
    // wake-up or a delegation saying "accept it" is the Agent deciding.
    expect((await enforceFor({ trigger_origin: "manual" }, "proposal.decide")).allowed).toBe(true);
    for (const origin of ["autonomous", "automation", "delegation"]) {
      expect((await enforceFor({ trigger_origin: origin }, "proposal.decide")).allowed, origin).toBe(false);
    }
  });

  it("leaves the append-only and self-limiting verbs alone at any origin", async (ctx) => {
    if (!db.available) return ctx.skip();
    for (const actionId of ["task.report", "task.handoff", "task.request_review"]) {
      for (const origin of ["manual", "autonomous", "automation"]) {
        const decision = await enforceFor({ trigger_origin: origin }, actionId);
        expect(decision.allowed, `${actionId}/${origin}`).toBe(true);
      }
    }
  });
});

describe("the executor band", () => {
  /**
   * Between the policy adapter and the domain functions.
   *
   * The cases above prove the rule and the domain writes; the executors are
   * where the Project scope, the actor, and the idempotency key are actually
   * composed. Do not compose them anywhere else.
   */
  function executorsFor(overrides: Record<string, unknown> = {}) {
    const executors = new Map<SystemActionId, SystemActionExecutor>();
    const run = {
      id: randomUUID(),
      space_id: SPACE,
      agent_id: AGENT,
      agent_version_id: VERSION,
      project_id: PROJECT,
      instructed_by_user_id: OWNER,
      trigger_origin: "manual",
      status: "running",
      ...overrides,
    } as never;
    registerProjectWorkSystemActionExecutors(
      executors,
      { databaseUrl: db.connectionUri } as never,
      run,
    );
    return { executors, run };
  }

  async function reportThroughCore(run:any,input:object,key:string){
    if(!(await db.pool.query('SELECT id FROM runs WHERE id=$1',[run.id])).rowCount)
      await seedRun(db.pool,{id:run.id,space:SPACE,owner:OWNER,agent:AGENT,version:VERSION,existingAgent:true});
    await db.pool.query("UPDATE runs SET project_id=$2,instructed_by_user_id=$3,status='running',permission_snapshot_json=$4::jsonb WHERE id=$1",
      [run.id,run.project_id,run.instructed_by_user_id,JSON.stringify({tool_grants:[{action_id:'task.report'}]})]);
    const record=(await db.pool.query('SELECT * FROM runs WHERE id=$1',[run.id])).rows[0];
    const result:any=await new CliAgentToolTransport(loadConfig({SERVER_DATABASE_URL:db.connectionUri})).call(record,{id:key,name:'task.report',arguments:input});
    if(result.httpStatus>=400)throw new HttpError(result.httpStatus,result.body.error.message);
    return result;
  }

  async function createThroughCore(run:any,input:object,key:string){
    if(!(await db.pool.query('SELECT id FROM runs WHERE id=$1',[run.id])).rowCount)
      await seedRun(db.pool,{id:run.id,space:SPACE,owner:OWNER,agent:AGENT,version:VERSION,existingAgent:true});
    await db.pool.query("UPDATE runs SET project_id=$2,instructed_by_user_id=$3,status='running',trigger_origin=$5,permission_snapshot_json=$4::jsonb WHERE id=$1",
      [run.id,run.project_id,run.instructed_by_user_id,JSON.stringify({tool_grants:[{action_id:'task.create'}]}),run.trigger_origin]);
    const record=(await db.pool.query('SELECT * FROM runs WHERE id=$1',[run.id])).rows[0];
    const result:any=await new CliAgentToolTransport(loadConfig({SERVER_DATABASE_URL:db.connectionUri})).call(record,{id:key,name:'task.create',arguments:input});
    if(result.httpStatus>=400)throw new HttpError(result.httpStatus,result.body.error.message);
    return result;
  }

  const dispatch = (key: string) => ({
    actor: { type: "agent" as const, id: AGENT },
    visibility: "agent_tool" as const,
    idempotency_key: key,
  } as never);

  it("lists this Project's Tasks with the ids a later action must carry", async (ctx) => {
    if (!db.available) return ctx.skip();
    const mine = randomUUID();
    const elsewhere = randomUUID();
    const done = randomUUID();
    await makeTask(mine);
    await makeTask(elsewhere, OTHER_PROJECT);
    await makeTask(done, PROJECT, "done");
    const { executors } = executorsFor();

    const all = await executors.get("task.list" as SystemActionId)!({}, dispatch(randomUUID())) as { modelResult: Record<string, unknown>; summary: Record<string, unknown> };
    const listed = (all.modelResult as { tasks: Array<{ task_id: string; status: string }> }).tasks;
    expect(listed.map((task) => task.task_id).sort()).toEqual([mine, done].sort());
    expect(listed[0]).toMatchObject({ title: "Work item", status: expect.any(String) });

    const open = await executors.get("task.list" as SystemActionId)!({ status: "in_progress" }, dispatch(randomUUID())) as { modelResult: Record<string, unknown>; summary: Record<string, unknown> };
    expect((open.modelResult as { tasks: Array<{ task_id: string }> }).tasks.map((task) => task.task_id)).toEqual([mine]);
  });

  it("keeps a missing Task refusal uniform and directs the Agent to authorized reads", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Safe discovery uses only this authorized Run Project's visible Tasks.
    const real = randomUUID();
    await makeTask(real);
    const { run } = executorsFor();
    await expect(reportThroughCore(run,
      { task_id: "memory-chapter", summary: "done" },
      randomUUID(),
    )).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringContaining('objects returned by authorized reads'),
    });
  });

  it("creates the Task in the Run's own Project, recording the Run it came from", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { run } = executorsFor();
    const runId = (run as { id: string }).id;
    // The executing Run exists, as it always does outside a test: the Task
    // records it, so what becomes of the Task can be told where it came from.
    await db.pool!.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, project_id, trust_mode, run_type, trigger_origin, status, mode, owner_user_id, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $6, $4, 'sandboxed', 'agent', 'manual', 'running', 'live', $5, now(), now(), 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [runId, SPACE, AGENT, PROJECT, OWNER, VERSION],
    );
    await createThroughCore(run, { title: "Split out by the Agent" }, randomUUID());
    const row = await db.pool!.query<{ project_id: string; source_run_id: string | null }>(
      `SELECT project_id, source_run_id FROM tasks WHERE title = 'Split out by the Agent'`);
    expect(row.rows[0]).toEqual({ project_id: PROJECT, source_run_id: runId });
  });

  async function persistBatchRun(run: unknown) {
    const runId = (run as { id: string }).id;
    await db.pool!.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, project_id, trust_mode, run_type, trigger_origin, status, mode, owner_user_id, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $6, $4, 'sandboxed', 'agent', 'manual', 'running', 'live', $5, now(), now(), 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [runId, SPACE, AGENT, PROJECT, OWNER, VERSION],
    );
  }

  it("creates a requested list beyond five, deduplicates retries, and retains the ordinary ceiling", async ctx => {
    if (!db.available) return ctx.skip();
    const { executors, run } = executorsFor();
    await persistBatchRun(run);
    const tasks = Array.from({ length: 8 }, (_, i) => ({ title: `Mentor ${i}`, due_at: "2026-12-01" }));
    const batch = executors.get("task.create_batch" as SystemActionId)!;
    const result = await batch({ request_summary: "Create one Task for every mentor in the list", tasks }, dispatch("batch")) as { modelResult: { created_count: number; existing_count: number } };
    expect(result.modelResult).toMatchObject({ created_count: 8, existing_count: 0 });
    const retry = await batch({ request_summary: "Same requested list", tasks: [...tasks, { title: " Mentor 0 " }] }, dispatch("retry")) as { modelResult: unknown };
    expect(retry.modelResult).toMatchObject({ created_count: 0, existing_count: 9 });
    const rows = await db.pool!.query("SELECT source_run_id, due_at, visibility FROM tasks WHERE project_id = $1", [PROJECT]);
    expect(rows.rows).toHaveLength(8);
    expect(rows.rows.every(row => row.source_run_id === (run as { id: string }).id && row.due_at && row.visibility === "space_shared")).toBe(true);
    await expect(createThroughCore(run, { title: "Extra unsolicited task" }, "extra")).rejects.toMatchObject({ statusCode: 429 });
  });

  it("serializes concurrent batches without duplicating the same requested Task", async ctx => {
    if (!db.available) return ctx.skip();
    const { executors, run } = executorsFor();
    await persistBatchRun(run);
    const input = { request_summary: "Create the listed Task", tasks: [{ title: "Same mentor" }] };
    const batch = executors.get("task.create_batch" as SystemActionId)!;
    const results = await Promise.all([batch(input, dispatch("a")), batch(input, dispatch("b"))]) as Array<{ modelResult: { created_count: number } }>;
    expect(results.map(result => result.modelResult.created_count).sort()).toEqual([0, 1]);
    expect((await db.pool!.query("SELECT id FROM tasks WHERE project_id = $1", [PROJECT])).rows).toHaveLength(1);
  });

  it("rejects unattended batches, foreign Projects and unauthorized writers", async ctx => {
    if (!db.available) return ctx.skip();
    const input = { request_summary: "Create these Tasks", tasks: [{ title: "Requested" }] };
    const unattended = executorsFor({ trigger_origin: "automation" });
    await expect(unattended.executors.get("task.create_batch" as SystemActionId)!(input, dispatch("auto"))).rejects.toMatchObject({ statusCode: 403 });
    const manual = executorsFor();
    await expect(manual.executors.get("task.create_batch" as SystemActionId)!({ ...input, tasks: [{ title: "Elsewhere", project_id: OTHER_PROJECT }] }, dispatch("foreign"))).rejects.toMatchObject({ statusCode: 422 });
    const outsider = executorsFor({ instructed_by_user_id: OUTSIDER });
    await expect(outsider.executors.get("task.create_batch" as SystemActionId)!(input, dispatch("outsider"))).rejects.toBeInstanceOf(HttpError);
  });

  it("rolls back the whole batch if a later Task cannot be written", async ctx => {
    if (!db.available) return ctx.skip();
    const { executors, run } = executorsFor();
    await persistBatchRun(run);
    await expect(executors.get("task.create_batch" as SystemActionId)!({
      request_summary: "Create both requested Tasks",
      tasks: [{ title: "First" }, { title: "Second", links: [{ entity_type: "task", entity_id: randomUUID(), role: "references" }] }],
    }, dispatch("rollback"))).rejects.toThrow();
    expect((await db.pool!.query("SELECT id FROM tasks WHERE project_id = $1", [PROJECT])).rows).toEqual([]);
  });

  it("refuses a Project the model named that is not the Run's", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Do not take the Project from the input. An Agent could write into one
    // the person it acts for is not a member of.
    // The core does not disclose another Project: the refusal is the canonical hidden 404.
    const { run } = executorsFor();
    await expect(createThroughCore(run, { project_id: OTHER_PROJECT, title: "Elsewhere" }, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
    expect((await db.pool!.query("SELECT id FROM tasks WHERE title = 'Elsewhere'")).rows).toEqual([]);
  });

  it("refuses to create a Task from a Run with no Project", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { run } = executorsFor({ project_id: null });
    await expect(createThroughCore(run, { title: "Unscoped" }, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });

  it("refuses when the person it acts for is not a Project writer", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Authority is the instructing person's, re-checked under the aggregate
    // lock rather than assumed from the Run having a Project.
    const { run } = executorsFor({ instructed_by_user_id: OUTSIDER });
    await expect(createThroughCore(run, { title: "Not mine to make" }, randomUUID())).rejects.toBeInstanceOf(HttpError);
    expect((await db.pool!.query("SELECT id FROM tasks WHERE title = 'Not mine to make'")).rows).toEqual([]);
  });

  it("refuses to touch a Task the person it acts for cannot see", async (ctx) => {
    if (!db.available) return ctx.skip();
    const task = randomUUID();
    await db.pool!.query(
      `INSERT INTO tasks (id, space_id, project_id, title, status, created_by_user_id, owner_user_id, visibility, created_at, updated_at)
       VALUES ($1, $2, $3, 'Private work', 'in_progress', $4, $4, 'private', now(), now())`,
      [task, SPACE, PROJECT, OWNER],
    );
    // An Agent's reach is the instructing person's, never wider: without the
    // read predicate any Room's Agent could name a private Task's id.
    const { run } = executorsFor({ instructed_by_user_id: OUTSIDER });
    await expect(reportThroughCore(run,
      { task_id: task, summary: "peeking" },
      randomUUID(),
    )).rejects.toMatchObject({ statusCode: 404 });
  });

  it("keeps distinct caller keys across Supervisor attempts", async (ctx) => {
    if (!db.available) return ctx.skip();
    // Separate logical reports use distinct explicit caller keys, including
    // across physical attempts. The core owns replay/conflict for reused keys.
    const taskA = randomUUID();
    const taskB = randomUUID();
    await makeTask(taskA);
    await makeTask(taskB);
    const { run } = executorsFor();
    const runId = (run as { id: string }).id;
    await db.pool!.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, project_id, trust_mode, run_type, trigger_origin, status, mode, owner_user_id, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, $5, 'sandboxed', 'agent', 'manual', 'running', 'live', $6, now(), now(), 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [runId, SPACE, AGENT, VERSION, PROJECT, OWNER],
    );
    const attempt = async (n: number, taskId: string) => {
      await db.pool!.query(
        `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'running', now(), now())`,
        [randomUUID(), SPACE, runId, n],
      );
      // The caller supplies a fresh explicit identity for the new report.
      await reportThroughCore(run,
        { task_id: taskId, summary: `attempt ${n}` },
        `attempt:${n}:1`,
      );
    };
    await attempt(1, taskA);
    await attempt(2, taskB);

    expect(await events(taskA)).toHaveLength(1);
    expect(await events(taskB)).toHaveLength(1);
  });
});
