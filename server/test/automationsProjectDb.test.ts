import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { Pool } from "pg";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import type { ServerConfig } from "../src/config.js";

// Real-PostgreSQL tests for automation × project binding: automations.project_id
// persistence (create/update/clear), the composite (space_id, project_id) FK,
// the project-writer authorization on bind, the 422 for non-agent_run targets,
// and the fire path carrying project_id onto the created run row. Skips when
// Docker is unavailable.

const dbPoolMock: { current: Pool | undefined } = { current: undefined };

vi.mock("../src/db/pool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/pool.js")>();
  return {
    ...actual,
    getDbPool: vi.fn((databaseUrl: string) => dbPoolMock.current ?? actual.getDbPool(databaseUrl)),
  };
});

vi.mock("../src/modules/policy/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/policy/index.js")>();
  return {
    ...actual,
    enforce: vi.fn(async () => ({ status: "allow" as const })),
  };
});

vi.mock("../src/modules/policy/gateway.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/policy/gateway.js")>();
  return {
    ...actual,
    computeDecision: vi.fn(() => ({
      decision: { decision: "allow", message: null, reason_code: null, policy_rule_id: null, audit_code: null },
    })),
  };
});

import { AutomationService } from "../src/modules/automations/service.js";
import { PgAutomationRepository } from "../src/modules/automations/repository.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { assertBudgetSourcesAvailable, checkRunBudget } from "../src/modules/runs/budgetEnforcement.js";
import type { RunRecord } from "../src/modules/runs/runRepositoryTypes.js";
import { WorkflowExecutionService } from "../src/modules/automations/workflowExecutionService.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { seedMainlineRoomsForAllProjects, seedServerHost } from "./support/domainSeeds.js";
import { decidePersonaWrite } from "../src/modules/memory/memoryApplyRepository.js";
import { registerWorkflowExecutionProposalAppliers } from "../src/modules/automations/workflowExecutionProposalApplier.js";
import type { ProposalApplierRegistry, ProposalApplyContext } from "../src/modules/proposals/applierRegistry.js";
import { withTransaction } from "../src/db/tx.js";
import { operationTransaction } from "../src/db/operationTransaction.js";
import { AUTOMATION_FIRE_JOB } from "@rainver/protocol";
import { registerAutomationFireJob } from "../src/modules/automations/fireRequests.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";

const SPACE = "11111111-1111-4111-8111-111111111111";
const OTHER_SPACE = "22222222-2222-4222-8222-222222222222";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // space owner + project owner
const MEMBER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // plain space member, not a project member
const ADMIN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"; // may fire another member's automation
const PROJECT = "55555555-5555-4555-8555-555555555555";
const PROJECT_FOLDER = "50000000-0000-4000-8000-000000000001";
const OTHER_PROJECT = "66666666-6666-4666-8666-666666666666"; // lives in OTHER_SPACE
const AGENT = "77777777-7777-4777-8777-777777777777";
const AGENT_VERSION = "88888888-8888-4888-8888-888888888888";
const SERVER_HOST = "70000000-0000-4000-8000-000000000001";
const WORKFLOW_ASSET = "99999999-9999-4999-8999-999999999999";
const WORKFLOW_VERSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";

const config = {
  databaseUrl: "postgresql://test@test:5432/test",
} as unknown as ServerConfig;

const sharedPostgres = inject("sharedPostgres");
const describeWithPostgres = describe.skipIf(
  !sharedPostgres.available || !sharedPostgres.adminUri || !sharedPostgres.templateDatabase || !sharedPostgres.runId,
);

const db = useTestDatabase(import.meta.filename);

beforeAll(async () => {
  if (!db.available) return;
  dbPoolMock.current = db.pool;
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["evolvable_asset_pins", "evolvable_asset_versions", "evolvable_assets", "automation_runs", "automation_credential_grants", "automations", "scheduler_tasks", "jobs", "task_runs", "tasks", "sessions", "room_user_members", "rooms", "runs", "agent_runtime_profiles", "agent_versions", "agents", "source_items", "project_source_item_links", "project_source_bindings", "source_connections", "source_connectors", "project_folders", "project_members", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  await seedServerHost(db.pool, {
    id: SERVER_HOST,
    installations: {
      opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }],
    },
  });
  const now = new Date().toISOString();
  for (const [spaceId, name] of [[SPACE, "Main"], [OTHER_SPACE, "Other"]] as const) {
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1,$2,'personal',$3,$3)`,
      [spaceId, name, now],
    );
  }
  for (const userId of [OWNER, MEMBER, ADMIN]) {
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1,$1,'active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [userId, now],
    );
  }
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES ($1,$2,$3,'owner','active',$4,$4), ($5,$2,$6,'member','active',$4,$4),
            ($7,$2,$8,'admin','active',$4,$4)`,
    [randomUUID(), SPACE, OWNER, now, randomUUID(), MEMBER, randomUUID(), ADMIN],
  );
  await db.pool.query(
    `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
     VALUES ($1,$2,$3,'Research','active',$4,$4), ($5,$6,NULL,'Elsewhere','active',$4,$4)`,
    [PROJECT, SPACE, OWNER, now, OTHER_PROJECT, OTHER_SPACE],
  );
  await db.pool.query(
    `INSERT INTO project_folders (
       id, space_id, project_id, created_by_user_id, name, status,
       kind, is_primary, protected, system_managed, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,'Research code','active','code',true,false,false,$5,$5)`,
    [PROJECT_FOLDER, SPACE, PROJECT, OWNER, now],
  );
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query(
    `INSERT INTO agents (id, space_id, owner_user_id, name, status, current_version_id, created_at, updated_at, visibility)
     VALUES ($1,$2,$3,'Agent','active',NULL,$4,$4,'space_shared')`,
    [AGENT, SPACE, OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO agent_versions (
       id,
       agent_id,
       space_id,
       version_label,
       system_prompt,
       context_policy_json,
       memory_policy_json,
       capabilities_json,
       tool_permissions_json,
       created_at
     ) VALUES (
       $1,
       $2,
       $3,
       'v1',
       'Test agent',
       '{}'::jsonb,
       '{}'::jsonb,
       '[]'::jsonb,
       '{}'::jsonb,
       $4
     )`,
    [AGENT_VERSION, AGENT, SPACE, now],
  );
  await db.pool.query(`UPDATE agents SET current_version_id = $2 WHERE id = $1`, [AGENT, AGENT_VERSION]);
  await db.pool.query(
    `INSERT INTO agent_runtime_profiles (
       id,
       space_id,
       agent_id,
       name,
       runtime_key,
       backend_mode,
       execution_host_id,
       workspace_mode,
       runtime_installation,
       runtime_config_json,
       runtime_policy_json,
       enabled,
       is_default,
       created_at,
       updated_at
     ) VALUES (
       $1,
       $2,
       $3,
       'Default',
       'opencode',
       'runtime_native',
       $5,
       'managed',
       'managed:1.0.0',
       '{}'::jsonb,
       '{}'::jsonb,
       true,
       true,
       $4,
       $4
     )`,
    [randomUUID(), SPACE, AGENT, now, SERVER_HOST],
  );
  await db.pool.query(
    `INSERT INTO model_providers (
       id, space_id, owner_user_id, name, provider_type, enabled,
       capabilities_json, config_json, created_at, updated_at
     ) VALUES ($1,$2,$3,'Provider','anthropic',true,'{}'::jsonb,'{"is_default":true}'::jsonb,$4,$4)`,
    [randomUUID(), SPACE, OWNER, now],
  );
});

function service(): AutomationService {
  return new AutomationService(config, new PgAutomationRepository(db.pool));
}

function createAutomation(input: Parameters<AutomationService["create"]>[0]) {
  return service().create({
    ...input,
    body: {
      project_folder_id: PROJECT_FOLDER,
      ...input.body,
    },
  });
}

describeWithPostgres("Automation × Project binding (real Postgres)", () => {
  it("preflights the uncommitted Agent state on the configuration owner's port", async () => {
    const client = await db.pool.connect();
    const port = operationTransaction(client);
    try {
      await client.query("BEGIN");
      await client.query("UPDATE agents SET status='inactive' WHERE id=$1", [AGENT]);
      await expect(AutomationService.forConfigurationTransaction(config, port.db).create({
        spaceId: SPACE, ownerUserId: OWNER,
        body: { name: "Uncommitted Agent", agent_id: AGENT, project_folder_id: PROJECT_FOLDER },
      })).rejects.toThrow("Agent is not active (status=inactive)");
      expect((await db.pool.query("SELECT status FROM agents WHERE id=$1", [AGENT])).rows[0]?.status).toBe("active");
    } finally {
      await client.query("ROLLBACK");
      port.close();
      client.release();
    }
  });

  it("joins an existing transaction for project-fenced create and update", async () => {
    if (!db.available) return;
    const client = await db.pool.connect();
    let automationId = "";
    try {
      await client.query("BEGIN");
      const repository = new PgAutomationRepository(client);
      const created = await repository.create({
        spaceId: SPACE,
        ownerUserId: OWNER,
        name: "Transactional automation",
        agentId: AGENT,
        projectId: PROJECT,
        triggerType: "manual",
        configJson: { target_type: "agent_run" },
        preflightSnapshot: {},
      });
      automationId = created.id;
      const updated = await repository.update(SPACE, created.id, { name: "Updated in transaction" });
      expect(updated.name).toBe("Updated in transaction");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    const persisted = await db.pool.query(`SELECT 1 FROM automations WHERE id=$1`, [automationId]);
    expect(persisted.rows).toHaveLength(0);
  });

  it("creates a project-bound automation, exposes project_id, and clears it on update", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Paper digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run" },
      },
    });
    expect(created.project_id).toBe(PROJECT);

    const fetched = await new PgAutomationRepository(db.pool).get(SPACE, created.id);
    expect(fetched?.project_id).toBe(PROJECT);

    const cleared = await service().update({
      spaceId: SPACE,
      automationId: created.id,
      actorUserId: OWNER,
      body: { project_id: null },
    });
    expect(cleared.project_id).toBeNull();

    const rebound = await service().update({
      spaceId: SPACE,
      automationId: created.id,
      actorUserId: OWNER,
      body: { project_id: PROJECT },
    });
    expect(rebound.project_id).toBe(PROJECT);
  });

  it("does not let a member pull someone else's Automation into their own Project", async () => {
    if (!db.available) return;
    const personal = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: { name: "Owner's own", agent_id: AGENT, trigger_type: "manual", config_json: { target_type: "agent_run" } },
    });
    const theirProject = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ($1,$2,$3,'Member project','active',$4,$4)`,
      [theirProject, SPACE, MEMBER, now],
    );
    await seedMainlineRoomsForAllProjects(db.pool);

    await expect(service().update({
      spaceId: SPACE,
      automationId: personal.id,
      actorUserId: MEMBER,
      body: { project_id: theirProject, config_json: { target_type: "agent_run", prompt: "Do my bidding." } },
    })).rejects.toMatchObject({ statusCode: 404 });
    expect((await new PgAutomationRepository(db.pool).get(SPACE, personal.id))?.project_id).toBeNull();
  });

  it("lists automations filtered by project_id", async () => {
    if (!db.available) return;
    const bound = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Project digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run" },
      },
    });
    const unbound = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "General digest",
        agent_id: AGENT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run" },
      },
    });

    const repo = new PgAutomationRepository(db.pool);
    await expect(repo.list(SPACE, { projectId: PROJECT })).resolves.toMatchObject([
      { id: bound.id, project_id: PROJECT },
    ]);
    await expect(repo.list(SPACE, { projectId: null })).resolves.toMatchObject([
      { id: unbound.id, project_id: null },
    ]);
  });

  it("reads an Automation only where its Project and owner allow", async () => {
    if (!db.available) return;
    // A team Space, so Project membership decides who reads the Project.
    await db.pool.query(`UPDATE spaces SET type = 'team' WHERE id = $1`, [SPACE]);
    const bound = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Project digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run", prompt: "Summarize the Project's private notes" },
      },
    });
    const unbound = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: { name: "General digest", agent_id: AGENT, trigger_type: "manual", config_json: { target_type: "agent_run" } },
    });
    const tick = await new PgAutomationRepository(db.pool).upsertAutonomyAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      agentId: AGENT,
      name: "Always-on",
      configJson: { target_type: "autonomous_tick", project_ids: [PROJECT], cron: "0 * * * *", timezone: "UTC" },
      preflightSnapshot: {},
    });

    const repo = new PgAutomationRepository(db.pool);
    const ids = async (userId: string) =>
      (await repo.list(SPACE, { readableBy: userId })).map((row) => row.id).sort();
    // A personal Automation, a tick included, is its owner's content; a
    // Project-bound one is its Project readers'. The Space owner here is also
    // the Project owner.
    expect(await ids(MEMBER)).toEqual([]);
    await expect(repo.get(SPACE, bound.id, { readableBy: MEMBER })).resolves.toBeNull();
    await expect(repo.get(SPACE, unbound.id, { readableBy: MEMBER })).resolves.toBeNull();
    await expect(repo.get(SPACE, tick.id, { readableBy: MEMBER })).resolves.toBeNull();
    await expect(repo.listWorkflowExecutions(SPACE, bound.id, { readableBy: MEMBER })).rejects.toMatchObject({ statusCode: 404 });
    // A Space admin reads none of them by role…
    expect(await ids(ADMIN)).toEqual([]);
    expect(await ids(OWNER)).toEqual([bound.id, unbound.id, tick.id].sort());
    // …and gets the operations view instead: enough to stop each one, none
    // of its content.
    const opsView = await repo.list(SPACE, { readableBy: ADMIN, includeOpsView: true });
    expect(opsView.map((row) => row.id).sort()).toEqual([bound.id, unbound.id, tick.id].sort());
    for (const row of opsView) {
      expect(row).toMatchObject({ access: "ops", name: null, description: null, preflight_snapshot_json: null });
      expect(Object.keys(row.config_json ?? {})).toEqual(["target_type"]);
    }
    expect(JSON.stringify(opsView)).not.toContain("private notes");
    // A plain member gets no operations view at all.
    expect(await repo.list(SPACE, { readableBy: MEMBER, includeOpsView: true })).toEqual([]);
    const ownView = await repo.get(SPACE, bound.id, { readableBy: OWNER, includeOpsView: true });
    expect(ownView).toMatchObject({ access: "full", name: "Project digest" });
  });

  it("lets only the owner change an Automation; an admin may pause or archive it, never re-enable or rewrite it", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE spaces SET type = 'team' WHERE id = $1`, [SPACE]);
    const personal = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: { name: "Owner's prompt", agent_id: AGENT, trigger_type: "manual", config_json: { target_type: "agent_run", prompt: "Mine" } },
    });
    // The admin cannot read it, cannot rewrite it, cannot fire it…
    await expect(service().update({
      spaceId: SPACE, automationId: personal.id, actorUserId: ADMIN,
      body: { config_json: { target_type: "agent_run", prompt: "Theirs now" } },
    })).rejects.toMatchObject({ statusCode: 403 });
    await expect(service().update({
      spaceId: SPACE, automationId: personal.id, actorUserId: ADMIN, body: { name: "Renamed" },
    })).rejects.toMatchObject({ statusCode: 403 });
    await expect(service().fire({ spaceId: SPACE, automationId: personal.id, actorUserId: ADMIN }))
      .rejects.toMatchObject({ statusCode: 404 });
    // …but may stop it, and the answer is the operations view.
    const paused = await service().update({
      spaceId: SPACE, automationId: personal.id, actorUserId: ADMIN, body: { status: "paused" },
    });
    expect(paused).toMatchObject({ status: "paused", access: "ops", name: null });
    // Re-enabling is the owner's decision.
    await expect(service().update({
      spaceId: SPACE, automationId: personal.id, actorUserId: ADMIN, body: { status: "active" },
    })).rejects.toMatchObject({ statusCode: 403 });
    // A plain member cannot even stop it; it is absent to them.
    await expect(service().update({
      spaceId: SPACE, automationId: personal.id, actorUserId: MEMBER, body: { status: "archived" },
    })).rejects.toMatchObject({ statusCode: 404 });
    const resumed = await service().update({
      spaceId: SPACE, automationId: personal.id, actorUserId: OWNER, body: { status: "active", name: "Owner's prompt, renamed" },
    });
    expect(resumed).toMatchObject({ status: "active", name: "Owner's prompt, renamed" });
    const archived = await service().update({
      spaceId: SPACE, automationId: personal.id, actorUserId: ADMIN, body: { status: "archived" },
    });
    expect(archived.status).toBe("archived");
    const stored = await db.pool.query<{ config_json: { prompt?: string } }>(`SELECT config_json FROM automations WHERE id = $1`, [personal.id]);
    expect(stored.rows[0]!.config_json.prompt).toBe("Mine");
  });

  it("lets every Project writer manage a Project Automation as themselves; a viewer only reads it", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE spaces SET type = 'team' WHERE id = $1`, [SPACE]);
    const now = new Date().toISOString();
    const VIEWER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1,$1,'active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [VIEWER, now]);
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1,$2,$3,'member','active',$4,$4)`, [randomUUID(), SPACE, VIEWER, now]);
    await db.pool.query(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'member','active',$6,$6), ($5,$2,$3,$7,'viewer','active',$6,$6)`,
      [randomUUID(), SPACE, PROJECT, MEMBER, randomUUID(), now, VIEWER],
    );
    const repo = new PgAutomationRepository(db.pool);
    const bound = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Weekly review", agent_id: AGENT, project_id: PROJECT, trigger_type: "schedule",
        config_json: { target_type: "agent_run", prompt: "Review the week", schedule: { kind: "calendar", times: ["09:00"], timezone: "UTC" } },
      },
    });
    expect(bound).toMatchObject({ owner_user_id: OWNER, created_by_user_id: OWNER, manager_user_ids: null });
    const grants = async () => (await db.pool.query<{ granted_by_user_id: string; status: string; revoked_by_user_id: string | null }>(
      `SELECT granted_by_user_id, status, revoked_by_user_id FROM automation_credential_grants
        WHERE automation_id = $1 ORDER BY created_at, granted_by_user_id`, [bound.id])).rows;

    // Every reader sees whether they manage it.
    expect(await repo.get(SPACE, bound.id, { readableBy: MEMBER })).toMatchObject({ access: "full", can_manage: true });
    expect(await repo.get(SPACE, bound.id, { readableBy: VIEWER })).toMatchObject({ access: "full", can_manage: false });
    expect((await repo.list(SPACE, { readableBy: VIEWER })).map((row) => row.can_manage)).toEqual([false]);

    // A writer reschedules it in place and becomes the responsible person; the creator stays recorded and the
    // previous person's unattended-credential consent ends — nobody's schedule runs on another person's grant.
    const rescheduled = await service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER,
      body: { config_json: { target_type: "agent_run", prompt: "Review the week", schedule: { kind: "calendar", times: ["18:00"], timezone: "UTC" } } },
    });
    expect(rescheduled).toMatchObject({ owner_user_id: MEMBER, created_by_user_id: OWNER, status: "active", trigger_type: "schedule" });
    expect(await grants()).toEqual([
      { granted_by_user_id: OWNER, status: "revoked", revoked_by_user_id: MEMBER },
      { granted_by_user_id: MEMBER, status: "active", revoked_by_user_id: null },
    ]);

    // Pausing hands nothing over; resuming turns the work back on as the person who resumes it.
    const paused = await service().update({ spaceId: SPACE, automationId: bound.id, actorUserId: OWNER, body: { status: "paused" } });
    expect(paused).toMatchObject({ status: "paused", owner_user_id: MEMBER });
    const resumed = await service().update({ spaceId: SPACE, automationId: bound.id, actorUserId: OWNER, body: { status: "active" } });
    expect(resumed).toMatchObject({ status: "active", owner_user_id: OWNER });
    expect((await grants()).filter((grant) => grant.status === "active")).toEqual([
      { granted_by_user_id: OWNER, status: "active", revoked_by_user_id: null },
    ]);

    // A viewer reads it and changes or runs nothing.
    await expect(service().update({ spaceId: SPACE, automationId: bound.id, actorUserId: VIEWER, body: { status: "paused" } }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service().fire({ spaceId: SPACE, automationId: bound.id, actorUserId: VIEWER }))
      .rejects.toMatchObject({ statusCode: 403 });

    // Run now by another writer: the configured prompt stays the responsible person's work (ADR 0003 §5), the
    // person who pressed it is the audit fact, and the next slot does not move.
    const before = await repo.get(SPACE, bound.id);
    const fired = await service().fire({ spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER });
    const run = await db.pool.query<{ instructed_by_user_id: string }>(`SELECT instructed_by_user_id FROM runs WHERE id = $1`, [String(fired.run_id)]);
    expect(run.rows[0]?.instructed_by_user_id).toBe(OWNER);
    const audit = await db.pool.query<{ triggered_by_user_id: string }>(`SELECT triggered_by_user_id FROM automation_runs WHERE id = $1`, [String(fired.automation_run_id)]);
    expect(audit.rows[0]?.triggered_by_user_id).toBe(MEMBER);
    expect((await repo.get(SPACE, bound.id))?.next_run_at).toBe(before?.next_run_at);

    // An explicit restriction narrows who manages it; the Project owner keeps managing it.
    await expect(service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER, body: { manager_user_ids: [OWNER] },
    })).rejects.toMatchObject({ statusCode: 422 });
    await expect(service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: OWNER, body: { manager_user_ids: [VIEWER] },
    })).rejects.toMatchObject({ statusCode: 422 });
    const restricted = await service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: OWNER, body: { manager_user_ids: [OWNER] },
    });
    expect(restricted).toMatchObject({ manager_user_ids: [OWNER], owner_user_id: OWNER });
    expect(await repo.get(SPACE, bound.id, { readableBy: MEMBER })).toMatchObject({ access: "full", can_manage: false });
    await expect(service().update({ spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER, body: { status: "paused" } }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service().fire({ spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER }))
      .rejects.toMatchObject({ statusCode: 403 });
    // A manager the restriction admits may narrow it but never lift or widen what the Project owner set.
    await service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: OWNER, body: { manager_user_ids: [MEMBER, OWNER] },
    });
    for (const widened of [null, [], [MEMBER, OWNER, VIEWER], [ADMIN, MEMBER, OWNER]]) {
      await expect(service().update({
        spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER, body: { manager_user_ids: widened },
      })).rejects.toMatchObject({ statusCode: 403 });
    }
    expect((await repo.get(SPACE, bound.id))?.manager_user_ids).toEqual([MEMBER, OWNER].sort());
    const narrowed = await service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER, body: { manager_user_ids: [MEMBER] },
    });
    expect(narrowed.manager_user_ids).toEqual([MEMBER]);
    // Unbinding or moving it would hand the Project's content and history to another audience: a manager may not,
    // and the Project owner may not once it has run (it ran above).
    await expect(service().update({ spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER, body: { project_id: null } }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service().update({ spaceId: SPACE, automationId: bound.id, actorUserId: OWNER, body: { project_id: null } }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await repo.get(SPACE, bound.id))?.project_id).toBe(PROJECT);
    const reopened = await service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: OWNER, body: { manager_user_ids: null },
    });
    expect(reopened.manager_user_ids).toBeNull();

    // Leaving the Project ends the authority at once: the departed person's schedule no longer fires.
    await service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: MEMBER,
      body: { config_json: { target_type: "agent_run", prompt: "Review the week", schedule: { kind: "calendar", times: ["07:00"], timezone: "UTC" } } },
    });
    await db.pool.query(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, [PROJECT, MEMBER]);
    await db.pool.query(
      `UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute' WHERE task_type = 'automation' AND task_key = $1`, [bound.id]);
    const runsBefore = await db.pool.query(`SELECT count(*)::int AS n FROM automation_runs WHERE automation_id = $1`, [bound.id]);
    await expect(service().scanAndFire()).resolves.toBe(0);
    const runsAfter = await db.pool.query(`SELECT count(*)::int AS n FROM automation_runs WHERE automation_id = $1`, [bound.id]);
    expect(runsAfter.rows[0]).toEqual(runsBefore.rows[0]);
    expect(await db.pool.query(`SELECT 1 FROM jobs WHERE job_type = 'automation_fire'`)).toMatchObject({ rowCount: 0 });
    // A lost basis is permanent: the slot is consumed once (not refused again on every sweep), the fault is routed
    // content-free to the work's managers, and nobody gets a private alert with its name or the raw error.
    const slot = await db.pool.query<{ due: boolean }>(`SELECT next_run_at <= now() AS due FROM scheduler_tasks WHERE task_type='automation' AND task_key=$1`, [bound.id]);
    expect(slot.rows[0]?.due).toBe(false);
    expect((await db.pool.query(`SELECT code FROM work_failure_states WHERE category='automation' AND item_id=$1`, [bound.id])).rows)
      .toEqual([{ code: "automation_authority_changed" }]);
    expect((await db.pool.query(`SELECT 1 FROM activity_records WHERE payload_json->>'alert_kind'='automation_fire_failed'`)).rowCount).toBe(0);
    // The real notification chain: its current managers hear of it (content-free, by role); the person who left does not.
    const routed = (await db.pool.query<{ user_id: string; title: string; content: string; payload_json: Record<string, unknown> }>(
      `SELECT user_id,title,content,payload_json FROM activity_records WHERE payload_json->>'alert_kind'='work_failure' AND payload_json->>'work_id'=$1`, [bound.id])).rows;
    expect(routed.map((row) => row.user_id)).toContain(OWNER);
    expect(routed.map((row) => row.user_id)).not.toContain(MEMBER);
    expect(JSON.stringify(routed)).not.toMatch(/Weekly review|Review the week/);
    // Another writer takes it over by confirming its schedule; the creator is still recorded.
    const takenOver = await service().update({
      spaceId: SPACE, automationId: bound.id, actorUserId: OWNER,
      body: { config_json: { target_type: "agent_run", prompt: "Review the week", schedule: { kind: "calendar", times: ["07:00"], timezone: "UTC" } } },
    });
    expect(takenOver).toMatchObject({ owner_user_id: OWNER, created_by_user_id: OWNER, status: "active" });
  });

  it("a creator who handed it over and left stops nothing; an archived Project's Automation is not due", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'member','active',$5,$5)`, [randomUUID(), SPACE, PROJECT, MEMBER, now]);
    const schedule = { kind: "calendar", times: ["07:00"], timezone: "UTC" };
    const created = await createAutomation({ spaceId: SPACE, ownerUserId: MEMBER, body: {
      name: "Handed over", agent_id: AGENT, project_id: PROJECT, trigger_type: "schedule",
      config_json: { target_type: "agent_run", prompt: "Review", schedule } } });
    // The Project owner changes when it runs and so becomes its responsible person; the creator stays provenance.
    await service().update({ spaceId: SPACE, automationId: created.id, actorUserId: OWNER,
      body: { config_json: { target_type: "agent_run", prompt: "Review", schedule: { ...schedule, times: ["08:00"] } } } });
    await db.pool.query(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, [PROJECT, MEMBER]);
    const due = () => db.pool.query(`UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute' WHERE task_type = 'automation' AND task_key = $1`, [created.id]);
    await due();
    expect(await new PgAutomationRepository(db.pool).get(SPACE, created.id)).toMatchObject({ owner_user_id: OWNER, created_by_user_id: MEMBER });
    await expect(service().scanAndFire()).resolves.toBe(1);
    expect((await db.pool.query(`SELECT 1 FROM jobs WHERE job_type = 'automation_fire'`)).rowCount).toBe(1);

    // Archived: not due at all — nothing fired, refused or alerted, its slot left where it is.
    await db.pool.query(`DELETE FROM jobs WHERE job_type = 'automation_fire'`);
    await db.pool.query(`UPDATE projects SET status='archived', archived_at=now() WHERE id=$1`, [PROJECT]);
    await due();
    const before = (await db.pool.query<{ next_run_at: string }>(`SELECT next_run_at::text FROM scheduler_tasks WHERE task_type='automation' AND task_key=$1`, [created.id])).rows[0];
    await expect(service().scanAndFire()).resolves.toBe(0);
    expect((await db.pool.query(`SELECT 1 FROM jobs WHERE job_type = 'automation_fire'`)).rowCount).toBe(0);
    expect((await db.pool.query(`SELECT next_run_at::text FROM scheduler_tasks WHERE task_type='automation' AND task_key=$1`, [created.id])).rows[0]).toEqual(before);
    expect((await db.pool.query(`SELECT 1 FROM work_failure_states WHERE item_id=$1`, [created.id])).rowCount).toBe(0);
  });

  it("keeps identical Project Automations independent: each has its own schedule, state and history", async () => {
    if (!db.available) return;
    const body = {
      name: "Same task", agent_id: AGENT, project_id: PROJECT, trigger_type: "schedule",
      config_json: { target_type: "agent_run", prompt: "Same prompt", schedule: { kind: "calendar", times: ["09:00"], timezone: "UTC" } },
    };
    const first = await createAutomation({ spaceId: SPACE, ownerUserId: OWNER, body });
    const second = await createAutomation({ spaceId: SPACE, ownerUserId: OWNER, body });
    expect(first.id).not.toBe(second.id);
    await service().update({ spaceId: SPACE, automationId: first.id, actorUserId: OWNER, body: { status: "paused" } });
    const repo = new PgAutomationRepository(db.pool);
    expect(await repo.get(SPACE, first.id)).toMatchObject({ status: "paused", next_run_at: null });
    expect(await repo.get(SPACE, second.id)).toMatchObject({ status: "active" });
    expect((await repo.get(SPACE, second.id))?.next_run_at).toBeTruthy();
  });

  it("rejects project binding for non-agent_run targets with 422", async () => {
    if (!db.available) return;
    await expect(
      createAutomation({
        spaceId: SPACE,
        ownerUserId: OWNER,
        body: {
          name: "Maintenance",
          agent_id: AGENT,
          project_id: PROJECT,
          trigger_type: "manual",
          config_json: { target_type: "knowledge_retrieval_maintenance" },
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("requires project writer authority to bind: plain space member gets 403", async () => {
    if (!db.available) return;
    await expect(
      createAutomation({
        spaceId: SPACE,
        ownerUserId: MEMBER,
        body: {
          name: "Paper digest",
          agent_id: AGENT,
          project_id: PROJECT,
          trigger_type: "manual",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Becoming an active project member grants bind authority.
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'member','active',$5,$5)`,
      [randomUUID(), SPACE, PROJECT, MEMBER, now],
    );
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: MEMBER,
      body: {
        name: "Paper digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
      },
    });
    expect(created.project_id).toBe(PROJECT);
  });

  it("rejects binding a project from another space (404 from writer check)", async () => {
    if (!db.available) return;
    await expect(
      createAutomation({
        spaceId: SPACE,
        ownerUserId: OWNER,
        body: {
          name: "Cross-space",
          agent_id: AGENT,
          project_id: OTHER_PROJECT,
          trigger_type: "manual",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("database composite FK rejects a cross-space project even on direct insert", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await expect(
      db.pool.query(
        `INSERT INTO automations (
           id, space_id, owner_user_id, agent_id, project_id, name,
           trigger_type, status, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,'x','manual','active',$6,$6)`,
        [randomUUID(), SPACE, OWNER, AGENT, OTHER_PROJECT, now],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("fire creates the run with the automation's project_id, as the person who asked", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Paper digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run" },
      },
    });
    expect((await new PgAutomationRepository(db.pool).get(SPACE, created.id))?.last_fired_at).toBeNull();
    // A manual fire carrying the person's own prompt is that person asking,
    // not the automation running (ADR 0003 §5 / D1). The Run is theirs.
    const result = await service().fire({
      spaceId: SPACE,
      automationId: created.id,
      actorUserId: OWNER,
      prompt: "Analyze new papers",
    });
    expect(result).toMatchObject({ trigger_origin: "manual", preflight_executable: true });
    const run = await db.pool.query<{ project_id: string | null; trigger_origin: string; instructed_by_user_id: string; prompt: string | null }>(
      `SELECT project_id, trigger_origin, instructed_by_user_id, prompt FROM runs WHERE id = $1`,
      [String(result.run_id)],
    );
    expect(run.rows[0]?.project_id).toBe(PROJECT);
    expect(run.rows[0]?.trigger_origin).toBe("manual");
    expect(run.rows[0]?.instructed_by_user_id).toBe(OWNER);
    expect(run.rows[0]?.prompt).toBe("Analyze new papers");
    const fire = await db.pool.query<{ run_id: string | null }>(
      `SELECT run_id FROM automation_runs WHERE id = $1 AND automation_id = $2`,
      [String(result.automation_run_id), created.id],
    );
    expect(fire.rows).toEqual([{ run_id: String(result.run_id) }]);
    // A successful manual fire records when it fired, exactly once.
    const task = await db.pool.query<{ last_run_at: Date | null }>(
      `SELECT last_run_at FROM scheduler_tasks WHERE task_type = 'automation' AND task_key = $1`,
      [created.id],
    );
    expect(task.rows).toHaveLength(1);
    expect(task.rows[0]?.last_run_at).toBeInstanceOf(Date);
    expect((await new PgAutomationRepository(db.pool).get(SPACE, created.id))?.last_fired_at)
      .toBe(task.rows[0]!.last_run_at!.toISOString());
  });

  it("does not fire, or re-arm, a scheduled Automation paused after the scan read it", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Nightly digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "schedule",
        config_json: { target_type: "agent_run", prompt: "Digest", cron: "0 9 * * *", timezone: "UTC" },
      },
    });
    await db.pool.query(
      `UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute'
        WHERE task_type = 'automation' AND task_key = $1`,
      [created.id],
    );
    const repo = new PgAutomationRepository(db.pool);
    const scanner = new AutomationService(config, repo);
    // The scan holds the row it read while it works through the batch; the
    // person pauses it in that window.
    const listDue = repo.listDue.bind(repo);
    vi.spyOn(repo, "listDue").mockImplementation(async (nowIso) => {
      const due = await listDue(nowIso);
      await service().update({
        spaceId: SPACE, automationId: created.id, actorUserId: OWNER, body: { status: "paused" },
      });
      return due;
    });

    await expect(scanner.scanAndFire()).resolves.toBe(0);
    const runs = await db.pool.query(`SELECT id FROM automation_runs WHERE automation_id = $1`, [created.id]);
    expect(runs.rows).toEqual([]);
    const task = await db.pool.query<{ status: string; next_run_at: Date | null }>(
      `SELECT status, next_run_at FROM scheduler_tasks WHERE task_type = 'automation' AND task_key = $1`,
      [created.id],
    );
    expect(task.rows[0]).toEqual({ status: "paused", next_run_at: null });
  });

  it("advances only the slot the caller fired, never one another sweep or a reschedule already wrote", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Hourly check",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "schedule",
        config_json: { target_type: "agent_run", prompt: "Check", cron: "0 * * * *", timezone: "UTC" },
      },
    });
    const repo = new PgAutomationRepository(db.pool);
    const stale = (await repo.get(SPACE, created.id))!;
    // Another sweep consumed that slot (or the owner rescheduled) meanwhile.
    const written = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await db.pool.query(
      `UPDATE scheduler_tasks SET next_run_at = $2, last_run_at = NULL WHERE task_type = 'automation' AND task_key = $1`,
      [created.id, written],
    );
    expect(await repo.advanceSchedule(stale)).toBe(false);
    const task = async () => (await db.pool.query<{ next_run_at: Date | null; last_run_at: Date | null }>(
      `SELECT next_run_at, last_run_at FROM scheduler_tasks WHERE task_type = 'automation' AND task_key = $1`,
      [created.id],
    )).rows[0]!;
    expect(await task()).toEqual({ next_run_at: new Date(written), last_run_at: null });
    const manual = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Manual check",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run", prompt: "Check" },
      },
    });
    expect(await repo.list(SPACE, { projectId: PROJECT })).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: created.id, next_run_at: written, last_fired_at: null }),
      expect.objectContaining({ id: manual.id, next_run_at: null, last_fired_at: null }),
    ]));

    // The current slot still advances normally.
    const originalConfig = (await repo.get(SPACE, created.id))!;
    await db.pool.query("UPDATE automations SET config_json=config_json || '{\"prompt\":\"New check\"}', updated_at=clock_timestamp() WHERE id=$1",
      [created.id]);
    expect(await repo.advanceSchedule(originalConfig)).toBe(false);
    expect(await task()).toEqual({ next_run_at: new Date(written), last_run_at: null });
    expect(await repo.advanceSchedule((await repo.get(SPACE, created.id))!)).toBe(true);
    const advanced = await task();
    expect(advanced.last_run_at).not.toBeNull();
    expect(advanced.next_run_at!.getTime()).toBeLessThan(new Date(written).getTime());
  });

  it("runs the configured prompt as the automation's own work, whoever pressed fire", async () => {
    if (!db.available) return;
    // An admin or Project writer may fire another member's automation. Firing
    // it with nothing supplied runs the configured prompt, which is the
    // owner's work: the Run is stamped as the schedule would have stamped it,
    // so nothing the firer did makes them responsible for what it writes
    // (ADR 0003 §5 / D1). Who pressed it stays in `automation_runs`.
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Standing digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run", prompt: "Summarize what arrived" },
      },
    });
    const result = await service().fire({
      spaceId: SPACE,
      automationId: created.id,
      actorUserId: ADMIN,
    });
    expect(result.trigger_origin).toBe("automation");
    const run = await db.pool.query<{ trigger_origin: string; instructed_by_user_id: string; prompt: string | null }>(
      `SELECT trigger_origin, instructed_by_user_id, prompt FROM runs WHERE id = $1`,
      [String(result.run_id)],
    );
    expect(run.rows[0]).toMatchObject({
      trigger_origin: "automation",
      instructed_by_user_id: OWNER,
      prompt: "Summarize what arrived",
    });
    const fire = await db.pool.query<{ triggered_by_user_id: string }>(
      `SELECT triggered_by_user_id FROM automation_runs WHERE id = $1`,
      [String(result.automation_run_id)],
    );
    expect(fire.rows[0]?.triggered_by_user_id).toBe(ADMIN);
    // The seam: what this fire stamped is what ADR 0003 §5 reads. Asserting
    // the columns alone would leave the two halves of D1 tested apart, and
    // the rule is only as good as the stamping that feeds it.
    expect(decidePersonaWrite({
      ownerUserId: MEMBER, // an Agent belonging to someone other than the automation owner
      roomId: null,
      triggerOrigin: run.rows[0]!.trigger_origin,
      instructedByUserId: run.rows[0]!.instructed_by_user_id,
    })).toBe("proposal_owner");
    expect(decidePersonaWrite({
      ownerUserId: OWNER,
      roomId: null,
      triggerOrigin: run.rows[0]!.trigger_origin,
      instructedByUserId: run.rows[0]!.instructed_by_user_id,
    })).toBe("apply");
  });

  it("a scheduled fire runs the configured prompt as unattended automation work", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Paper sweep",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "schedule",
        config_json: { target_type: "agent_run", prompt: "Analyze the newly collected papers.", cron: "0 9 * * *", timezone: "UTC" },
      },
    });
    await db.pool.query(
      `UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute'
        WHERE task_type = 'automation' AND task_key = $1`,
      [created.id],
    );
    // The production path: the scheduler sweep queues the fire, the job
    // worker executes it with the schedule trigger.
    await expect(service().scanAndFire()).resolves.toBe(1);
    const registry = new JobHandlerRegistry();
    registerAutomationFireJob(registry, config);
    const worked = await new JobWorker(new PgJobQueueRepository(db.pool, settleRunBehindJob), registry, "schedule-test", [AUTOMATION_FIRE_JOB]).processOne();
    expect(worked.status).toBe("completed");

    const fired = await db.pool.query<{ trigger_type: string; triggered_by_user_id: string; prompt: string | null; trigger_origin: string; instructed_by_user_id: string }>(
      `SELECT ar.trigger_type, ar.triggered_by_user_id, r.prompt, r.trigger_origin, r.instructed_by_user_id
         FROM automation_runs ar JOIN runs r ON r.id = ar.run_id
        WHERE ar.automation_id = $1`,
      [created.id],
    );
    expect(fired.rows).toEqual([{
      trigger_type: "schedule",
      triggered_by_user_id: OWNER,
      prompt: "Analyze the newly collected papers.",
      trigger_origin: "automation",
      instructed_by_user_id: OWNER,
    }]);
  });

  it("enforces an automation max_runs cap across direct fires", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Single-fire automation",
        agent_id: AGENT,
        trigger_type: "manual",
        config_json: {
          target_type: "agent_run",
          contract_json: { max_runs: 1 },
        },
      },
    });
    await service().fire({ spaceId: SPACE, automationId: created.id, actorUserId: OWNER });
    await expect(
      service().fire({ spaceId: SPACE, automationId: created.id, actorUserId: OWNER }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const count = await db.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM automation_runs WHERE automation_id = $1`,
      [created.id],
    );
    expect(count.rows[0]?.total).toBe("1");
  });

  it("checks every effective max_runs source and rejects Task admission before task_runs", async () => {
    if (!db.available) return;
    const automation = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Inherited budget automation",
        agent_id: AGENT,
        trigger_type: "manual",
        config_json: { target_type: "agent_run", contract_json: { max_runs: 1 } },
      },
    });
    const fired = await service().fire({ spaceId: SPACE, automationId: automation.id, actorUserId: OWNER });

    const taskId = randomUUID();
    await db.pool.query(
      `INSERT INTO tasks (
         id, space_id, title, task_type, status, risk_level,
         created_by_user_id, owner_user_id, assigned_agent_id,
         policy_json, visibility, access_level, created_at, updated_at
       ) VALUES ($1, $2, 'Inherited budget task', 'general', 'inbox', 'low',
                 $3, $3, $4, $5::jsonb, 'space_shared', 'full', $6, $6)`,
      [
        taskId,
        SPACE,
        OWNER,
        AGENT,
        JSON.stringify({
          budget_sources: [{ source: { kind: "automation", id: automation.id }, max_runs: 1 }],
        }),
        new Date().toISOString(),
      ],
    );

    await expect(
      new PgTaskRepository(db.pool).createTaskRun(
        { spaceId: SPACE, userId: OWNER },
        taskId,
        { agent_id: AGENT },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "automation_max_runs_exceeded" });
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM task_runs WHERE space_id = $1 AND task_id = $2`,
      [SPACE, taskId],
    )).rows[0]?.count).toBe("0");

    await db.pool.query(
      `INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at)
       VALUES ($1, $2, $3, $4, 'primary', $5)`,
      [randomUUID(), SPACE, taskId, String(fired.run_id), new Date().toISOString()],
    );
    const multiSource = [
      { source: { kind: "task" as const, id: taskId }, max_runs: 1 },
      { source: { kind: "automation" as const, id: automation.id }, max_runs: 1 },
    ];
    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, multiSource)).rejects.toMatchObject({
      code: "task_max_runs_exceeded",
    });
    const dispatch = await checkRunBudget(db.pool, {
      id: randomUUID(),
      space_id: SPACE,
      root_run_id: null,
      contract_snapshot_json: {
        source: { kind: "task", id: taskId },
        budget_sources: multiSource,
      },
    } as Pick<RunRecord, "id" | "space_id" | "root_run_id" | "contract_snapshot_json">);
    expect(dispatch).toMatchObject({ allowed: false, error_code: "task_max_runs_exceeded" });
  });

  /**
   * A Room is a visibility boundary and `task_runs` is read through the Task,
   * so a Task Run may not be attached to a Room conversation. Do not write
   * such a row.
   */
  it("refuses to dispatch a Task Run into a Room conversation", async () => {
    if (!db.available) return;
    const taskId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO tasks (id, space_id, project_id, title, status, created_by_user_id, visibility, created_at, updated_at)
       VALUES ($1,$2,$3,'Roomed task','ready',$4,'space_shared',$5,$5)`,
      [taskId, SPACE, PROJECT, OWNER, now],
    );
    const room = await db.pool.query<{ id: string }>(
      `SELECT id FROM rooms WHERE space_id = $1 AND project_id = $2 AND is_mainline LIMIT 1`,
      [SPACE, PROJECT],
    );
    const sessionId = randomUUID();
    await db.pool.query(
      `INSERT INTO sessions (id, space_id, room_id, project_id, title, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'Conversation','active',$5,$5)`,
      [sessionId, SPACE, room.rows[0]!.id, PROJECT, now],
    );

    await expect(
      new PgTaskRepository(db.pool).createTaskRun(
        { spaceId: SPACE, userId: OWNER },
        taskId,
        { agent_id: AGENT, session_id: sessionId },
      ),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM task_runs WHERE space_id = $1 AND task_id = $2`,
      [SPACE, taskId],
    )).rows[0]?.count).toBe("0");
  });

  it("fails closed for missing sources and admits direct Workflow Runs atomically", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO evolvable_assets (
         id, space_id, asset_type, asset_key, display_name, description,
         owner_scope_type, status, metadata_json, created_at, updated_at
       ) VALUES ($1, NULL, 'workflow_template', 'workflow.budget-test', 'Budget workflow',
                 'Budget workflow', 'system', 'active', '{}'::jsonb, $2, $2)`,
      [WORKFLOW_ASSET, now],
    );
    await db.pool.query(
      `INSERT INTO evolvable_asset_versions (
         id, asset_id, space_id, scope_type, version, status, source,
         content_hash, content_json, created_at, updated_at
       ) VALUES ($1, $2, NULL, 'system', 1, 'approved', 'built_in', 'budget-test', '{}'::jsonb, $3, $3)`,
      [WORKFLOW_VERSION, WORKFLOW_ASSET, now],
    );

    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, [
      { source: { kind: "automation", id: randomUUID() }, max_runs: 1 },
    ])).rejects.toMatchObject({ code: "budget_source_not_found" });
    const invalidDispatch = await checkRunBudget(db.pool, {
      id: randomUUID(),
      space_id: SPACE,
      root_run_id: null,
      contract_snapshot_json: {
        source: { kind: "automation", id: randomUUID() },
        budget_sources: [{ source: { kind: "automation", id: randomUUID() }, max_runs: 1 }],
      },
    } as Pick<RunRecord, "id" | "space_id" | "root_run_id" | "contract_snapshot_json">);
    expect(invalidDispatch).toMatchObject({ allowed: false, error_code: "budget_source_not_found" });

    const repo = new PgRunRepository(db.pool);
    const input = {
      execution_kind: "agent" as const,
      agent_id: AGENT,
      space_id: SPACE,
      user_id: OWNER,
      mode: "live",
      run_type: "agent",
      trigger_origin: "manual",
      prompt: "Run the bounded workflow",
      workflow_version_id: WORKFLOW_VERSION,
      contract_snapshot: {
        source: { kind: "workflow" as const, id: WORKFLOW_VERSION },
        max_runs: 1,
      },
    };
    const first = await repo.createQueuedRunWithBudgetAdmission(input);
    expect(first.workflow_version_id).toBe(WORKFLOW_VERSION);
    await expect(repo.createQueuedRunWithBudgetAdmission(input)).rejects.toMatchObject({
      code: "workflow_max_runs_exceeded",
    });
    const runs = await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM runs WHERE space_id = $1`,
      [SPACE],
    );
    expect(runs.rows[0]?.count).toBe("1");

    await db.pool.query(`UPDATE evolvable_assets SET status = 'disabled' WHERE id = $1`, [WORKFLOW_ASSET]);
    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, [
      { source: { kind: "workflow", id: WORKFLOW_VERSION }, max_runs: 1 },
    ])).rejects.toMatchObject({ code: "budget_source_not_found" });
    await db.pool.query(`UPDATE evolvable_assets SET status = 'active' WHERE id = $1`, [WORKFLOW_ASSET]);
    // A catalog version cannot become a Space's version in place: the
    // database refuses a Space scope with no Space.
    await expect(db.pool.query(
      `UPDATE evolvable_asset_versions SET scope_type = 'space', scope_id = $2 WHERE id = $1`,
      [WORKFLOW_VERSION, SPACE],
    )).rejects.toMatchObject({ code: "23514", constraint: "ck_evolvable_asset_versions_system_scope_placement" });
  });

  it("rejects a space-scoped Workflow budget source that belongs to another space", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    const otherAsset = randomUUID();
    const otherVersion = randomUUID();
    await db.pool.query(
      `INSERT INTO evolvable_assets (
         id, space_id, asset_type, asset_key, display_name, description,
         owner_scope_type, status, metadata_json, created_at, updated_at
       ) VALUES ($1, $2, 'workflow_template', 'workflow.other-space', 'Other space workflow',
                 'Other space workflow', 'space', 'active', '{}'::jsonb, $3, $3)`,
      [otherAsset, OTHER_SPACE, now],
    );
    await db.pool.query(
      `INSERT INTO evolvable_asset_versions (
         id, asset_id, space_id, scope_type, scope_id, version, status, source,
         content_hash, content_json, created_at, updated_at
       ) VALUES ($1, $2, $3, 'space', $3, 1, 'approved', 'built_in', 'other-space-budget-test', '{}'::jsonb, $4, $4)`,
      [otherVersion, otherAsset, OTHER_SPACE, now],
    );

    // Approved, active, and correctly scoped — but only within OTHER_SPACE.
    // A caller in SPACE must never admit against it, and a caller in
    // OTHER_SPACE must be able to.
    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, [
      { source: { kind: "workflow", id: otherVersion }, max_runs: 1 },
    ])).rejects.toMatchObject({ code: "budget_source_not_found" });
    await expect(assertBudgetSourcesAvailable(db.pool, OTHER_SPACE, [
      { source: { kind: "workflow", id: otherVersion }, max_runs: 1 },
    ])).resolves.toBeUndefined();

    // A Space's version is never the system baseline.
    await expect(db.pool.query(
      `UPDATE evolvable_asset_versions
          SET scope_type = 'system', scope_id = NULL
        WHERE id = $1`,
      [otherVersion],
    )).rejects.toMatchObject({ code: "23514", constraint: "ck_evolvable_asset_versions_system_scope_placement" });
  });

  it("rejects a Workflow Version whose scope is forbidden by its parent Asset ownership", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    const privateAsset = randomUUID();
    const mismatchedVersion = randomUUID();
    await db.pool.query(
      `INSERT INTO evolvable_assets (
         id, space_id, asset_type, asset_key, display_name, description,
         owner_scope_type, owner_scope_id, status, metadata_json, created_at, updated_at
       ) VALUES ($1, $2, 'workflow_template', 'workflow.private-scope', 'Private workflow',
                 'Private workflow', 'user', $3, 'active', '{}'::jsonb, $4, $4)`,
      [privateAsset, SPACE, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO evolvable_asset_versions (
         id, asset_id, space_id, scope_type, scope_id, version, status, source,
         content_hash, content_json, created_at, updated_at
       ) VALUES ($1, $2, $3, 'space', $3, 1, 'approved', 'user_authored',
                 'private-scope-budget-test', '{}'::jsonb, $4, $4)`,
      [mismatchedVersion, privateAsset, SPACE, now],
    );

    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, [
      { source: { kind: "workflow", id: mismatchedVersion }, max_runs: 1 },
    ])).rejects.toMatchObject({ code: "budget_source_not_found" });

    await db.pool.query(
      `UPDATE evolvable_asset_versions
          SET scope_type = 'user', scope_id = $2
        WHERE id = $1`,
      [mismatchedVersion, OWNER],
    );
    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, [
      { source: { kind: "workflow", id: mismatchedVersion }, max_runs: 1 },
    ])).resolves.toBeUndefined();

    await db.pool.query(
      `UPDATE evolvable_assets
          SET owner_scope_type = 'space', owner_scope_id = NULL
        WHERE id = $1`,
      [privateAsset],
    );
    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, [
      { source: { kind: "workflow", id: mismatchedVersion }, max_runs: 1 },
    ])).rejects.toMatchObject({ code: "budget_source_not_found" });

    await db.pool.query(
      `UPDATE evolvable_assets
          SET metadata_json = '{"allow_user_override":true}'::jsonb
        WHERE id = $1`,
      [privateAsset],
    );
    await expect(assertBudgetSourcesAvailable(db.pool, SPACE, [
      { source: { kind: "workflow", id: mismatchedVersion }, max_runs: 1 },
    ])).resolves.toBeUndefined();
  });

  it("resolves a pinned workflow target and launches one execution with bounded input", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    const definition = {
      schema_version: "workflow_definition.v1",
      workflow_id: "workflow.automation-test",
      name: "Automation workflow",
      description: "A deterministic workflow target.",
      input_schema_json: { type: "object" },
      output_artifact_types: [],
      nodes: [{
        id: "step_one",
        title: "Step one",
        depends_on: [],
        capability_id: "research.search",
        prompt_asset_key: null,
        agent_id: null,
        runtime_profile_id: null,
        verification_recipe_refs: [],
        approval_checkpoint: { required: false, proposal_type: null },
        contract_json: {
          risk_level: "low",
          max_attempts: 1,
          required_outputs_json: [{ type: "output_schema", schema: { type: "object" } }],
        },
        metadata_json: { runtime_delegation_allowed: false },
      }],
      metadata_json: {
        budget_cap: 1,
        primary_objective: "Run the bounded automation workflow.",
        scope_json: { inputs: ["query"] },
      },
    };
    await db.pool.query(
      `INSERT INTO evolvable_assets (
         id, space_id, asset_type, asset_key, display_name, description,
         owner_scope_type, status, metadata_json, created_at, updated_at
       ) VALUES ($1,NULL,'workflow_template','workflow.automation-test','Automation workflow',$2,'system','active','{}'::jsonb,$3,$3)`,
      [WORKFLOW_ASSET, definition.description, now],
    );
    await db.pool.query(
      `INSERT INTO evolvable_asset_versions (
         id, asset_id, space_id, scope_type, version, status, source,
         content_hash, content_json, created_at, updated_at
       ) VALUES ($1,$2,NULL,'system',1,'approved','built_in','automation-test',$3::jsonb,$4,$4)`,
      [WORKFLOW_VERSION, WORKFLOW_ASSET, JSON.stringify(definition), now],
    );
    await db.pool.query(
      `UPDATE evolvable_assets SET current_system_version_id = $2 WHERE id = $1`,
      [WORKFLOW_ASSET, WORKFLOW_VERSION],
    );

    const configurationClient = await db.pool.connect();
    const configurationPort = operationTransaction(configurationClient);
    try {
      await configurationClient.query("BEGIN");
      await configurationClient.query("UPDATE evolvable_asset_versions SET status='draft' WHERE id=$1", [WORKFLOW_VERSION]);
      await expect(AutomationService.forConfigurationTransaction(config, configurationPort.db).create({
        spaceId: SPACE, ownerUserId: OWNER,
        body: {
          name: "Uncommitted version", agent_id: AGENT, project_folder_id: PROJECT_FOLDER,
          config_json: { target_type: "workflow", workflow_asset_key: "workflow.automation-test", workflow_resolution: "pin", workflow_version_id: WORKFLOW_VERSION },
        },
      })).rejects.toThrow("explicit_version_id must reference an approved version");
    } finally {
      await configurationClient.query("ROLLBACK");
      configurationPort.close();
      configurationClient.release();
    }

    const automation = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Workflow automation",
        agent_id: AGENT,
        project_id: PROJECT,
        config_json: {
          target_type: "workflow",
          workflow_asset_key: "workflow.automation-test",
          workflow_resolution: "pin",
          input_json: { query: "bounded" },
          contract_json: { max_runs: 1 },
        },
      },
    });
    expect(automation.config_json).toMatchObject({
      target_type: "workflow",
      workflow_resolution: "pin",
      workflow_version_id: WORKFLOW_VERSION,
    });

    // Fired by somebody who is not its owner, and with nothing supplied: the
    // execution is the owner's work, so every Run it creates names the owner
    // as responsible (ADR 0003 §5 / D1), not the admin who pressed it.
    const fired = await service().fire({
      spaceId: SPACE,
      automationId: automation.id,
      actorUserId: ADMIN,
    });
    expect(fired).toMatchObject({
      target_type: "workflow",
      workflow_version_id: WORKFLOW_VERSION,
      trigger_origin: "automation",
    });
    const execution = await db.pool.query<{ status: string; input_json: Record<string, unknown>; responsible_user_id: string }>(
      `SELECT status, input_json, responsible_user_id FROM workflow_executions WHERE id = $1`,
      [String(fired.workflow_execution_id)],
    );
    expect(execution.rows[0]?.status).toBe("running");
    expect(execution.rows[0]?.responsible_user_id).toBe(OWNER);
    expect(execution.rows[0]?.input_json).toMatchObject({ query: "bounded" });
    const root = await db.pool.query<{
      trigger_origin: string; instructed_by_user_id: string; workflow_input_json: Record<string, unknown>;
    }>(
      `SELECT trigger_origin, instructed_by_user_id,
              contract_snapshot_json->'workflow_input_json' AS workflow_input_json
         FROM runs WHERE id = $1`,
      [String(fired.root_run_id)],
    );
    expect(root.rows[0]).toMatchObject({
      trigger_origin: "automation",
      instructed_by_user_id: OWNER,
      workflow_input_json: { query: "bounded" },
    });
    const children = await db.pool.query<{ trigger_origin: string; instructed_by_user_id: string }>(
      `SELECT trigger_origin, instructed_by_user_id FROM runs WHERE parent_run_id = $1`,
      [String(fired.root_run_id)],
    );
    expect(children.rows.length).toBeGreaterThan(0);
    for (const child of children.rows) {
      expect(child).toMatchObject({ trigger_origin: "job", instructed_by_user_id: OWNER });
    }

    // An approval checkpoint decided by the admin is the admin's approval and
    // nothing more: it is recorded on the node, and the execution keeps its
    // responsible person for everything it schedules afterwards (D10).
    const checkpointProposal = randomUUID();
    const checkpointNode = randomUUID();
    await db.pool.query(
      `INSERT INTO proposals (id, space_id, proposal_type, status, risk_level, urgency, title, summary, payload_json,
         created_at, updated_at, created_by_user_id, owner_user_id, project_id, project_folder_id)
       VALUES ($1,$2,'workflow_execution_checkpoint','pending','medium','normal','Approve','Checkpoint',$3::jsonb,$4,$4,$5,$5,$6,$7)`,
      [checkpointProposal, SPACE, JSON.stringify({ workflow_execution_id: String(fired.workflow_execution_id), node_id: checkpointNode }),
        now, OWNER, PROJECT, PROJECT_FOLDER],
    );
    await db.pool.query(
      `INSERT INTO workflow_execution_nodes (id, space_id, execution_id, node_key, node_kind, title, status,
         approval_proposal_id, risk_level, contract_json, input_bindings_json, metadata_json, created_at, updated_at)
       VALUES ($1,$2,$3,'checkpoint','approval_checkpoint','Checkpoint','waiting_for_review',$4,'low','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$5)`,
      [checkpointNode, SPACE, String(fired.workflow_execution_id), checkpointProposal, now],
    );
    let applyCheckpoint: ((context: ProposalApplyContext) => Promise<unknown>) | undefined;
    registerWorkflowExecutionProposalAppliers({
      register: (_type: string, applier: (context: ProposalApplyContext) => Promise<unknown>) => { applyCheckpoint = applier; },
    } as unknown as ProposalApplierRegistry);
    await withTransaction(db.pool, async (client) => {
      const proposal = await client.query(`SELECT * FROM proposals WHERE id = $1`, [checkpointProposal]);
      await applyCheckpoint!({ config, db: client, proposal: proposal.rows[0], userId: ADMIN });
    });
    const decided = await db.pool.query<{ status: string; metadata_json: Record<string, unknown> }>(
      `SELECT status, metadata_json FROM workflow_execution_nodes WHERE id = $1`, [checkpointNode],
    );
    expect(decided.rows[0]).toMatchObject({ status: "done", metadata_json: { approved_by_user_id: ADMIN, approval_proposal_id: checkpointProposal } });
    const afterApproval = await db.pool.query<{ responsible_user_id: string }>(
      `SELECT responsible_user_id FROM workflow_executions WHERE id = $1`, [String(fired.workflow_execution_id)],
    );
    expect(afterApproval.rows[0]?.responsible_user_id).toBe(OWNER);
    const childrenAfter = await db.pool.query<{ instructed_by_user_id: string }>(
      `SELECT instructed_by_user_id FROM runs WHERE parent_run_id = $1`, [String(fired.root_run_id)],
    );
    expect(childrenAfter.rows.every((row) => row.instructed_by_user_id === OWNER)).toBe(true);
    // The checkpoint was this assertion's fixture, not part of the workflow.
    await db.pool.query(`DELETE FROM workflow_execution_nodes WHERE id = $1`, [checkpointNode]);

    // The same workflow fired with a prompt of the person's own is that person
    // asking. The coordinator Run has to say so: the preflight admitted it as
    // `manual`, the response reports `manual`, and the credential authority
    // later walks up to this row — three answers about one fire, and they are
    // the same answer only if the row carries the decision too.
    const asked = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Workflow automation on request",
        agent_id: AGENT,
        project_id: PROJECT,
        config_json: {
          target_type: "workflow",
          workflow_asset_key: "workflow.automation-test",
          workflow_resolution: "pin",
          input_json: { query: "bounded" },
        },
      },
    });
    const askedFire = await service().fire({
      spaceId: SPACE,
      automationId: asked.id,
      actorUserId: ADMIN,
      prompt: "Run this one for me",
    });
    expect(askedFire).toMatchObject({ trigger_origin: "manual" });
    const askedRoot = await db.pool.query<{ trigger_origin: string; instructed_by_user_id: string }>(
      `SELECT trigger_origin, instructed_by_user_id FROM runs WHERE id = $1`,
      [String(askedFire.root_run_id)],
    );
    expect(askedRoot.rows[0]).toMatchObject({ trigger_origin: "manual", instructed_by_user_id: ADMIN });
    await expect(
      service().fire({ spaceId: SPACE, automationId: automation.id, actorUserId: OWNER }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const linkedBeforeArchive = await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM workflow_execution_node_runs link
         JOIN workflow_execution_nodes node ON node.id=link.node_id AND node.space_id=link.space_id
        WHERE node.space_id=$1 AND node.execution_id=$2`,
      [SPACE, String(fired.workflow_execution_id)],
    );
    await new PgProjectRepository(db.pool).archive({ spaceId: SPACE, userId: OWNER }, PROJECT);
    await expect(new WorkflowExecutionService(config).reconcile(
      db.pool, SPACE, String(fired.workflow_execution_id),
    )).rejects.toMatchObject({ statusCode: 409 });
    const stopped = await db.pool.query<{ execution_status: string; linked_runs: number }>(
      `SELECT execution.status AS execution_status,
              count(link.id)::int AS linked_runs
         FROM workflow_executions execution
         LEFT JOIN workflow_execution_nodes node
           ON node.space_id=execution.space_id AND node.execution_id=execution.id
         LEFT JOIN workflow_execution_node_runs link
           ON link.space_id=node.space_id AND link.node_id=node.id
        WHERE execution.space_id=$1 AND execution.id=$2
        GROUP BY execution.status`,
      [SPACE, String(fired.workflow_execution_id)],
    );
    expect(stopped.rows[0]).toEqual({
      execution_status: "cancelled",
      linked_runs: linkedBeforeArchive.rows[0]!.count,
    });
    const terminal = await db.pool.query<{
      root_status: string;
      node_statuses: string[];
      child_statuses: string[];
      job_statuses: string[];
    }>(
      `SELECT
         (SELECT status FROM runs WHERE id=$3) AS root_status,
         ARRAY(SELECT status FROM workflow_execution_nodes WHERE space_id=$1 AND execution_id=$2 ORDER BY id) AS node_statuses,
         ARRAY(
           SELECT run.status
             FROM workflow_execution_node_runs link
             JOIN workflow_execution_nodes node ON node.id=link.node_id AND node.space_id=link.space_id
             JOIN runs run ON run.id=link.run_id AND run.space_id=link.space_id
            WHERE node.space_id=$1 AND node.execution_id=$2 ORDER BY run.id
         ) AS child_statuses,
         ARRAY(
           SELECT job.status FROM jobs job
            WHERE job.space_id=$1
              AND job.payload_json->>'workflow_execution_id'=$2
            ORDER BY job.id
         ) AS job_statuses`,
      [SPACE, String(fired.workflow_execution_id), String(fired.root_run_id)],
    );
    expect(terminal.rows[0]?.root_status).toBe("cancelled");
    expect(terminal.rows[0]?.node_statuses).toEqual(["blocked"]);
    expect(terminal.rows[0]?.child_statuses).toEqual(["cancelled"]);
    expect(terminal.rows[0]?.job_statuses).toEqual(["cancelled"]);
  });

  it("rejects follow resolution for unattended workflow triggers", async () => {
    if (!db.available) return;
    await expect(
      createAutomation({
        spaceId: SPACE,
        ownerUserId: OWNER,
        body: {
          name: "Unattended workflow",
          agent_id: AGENT,
          trigger_type: "schedule",
          config_json: {
            target_type: "workflow",
            workflow_asset_key: "workflow.automation-test",
            workflow_resolution: "follow",
            cron: "*/5 * * * *",
          },
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("rejects source event automations", async () => {
    if (!db.available) return;
    await expect(
      createAutomation({
        spaceId: SPACE,
        ownerUserId: OWNER,
        body: {
          name: "Bad event",
          agent_id: AGENT,
          project_id: PROJECT,
          trigger_type: "event",
          config_json: { target_type: "agent_run" },
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("fire preflight refuses a Server Runtime copy that is still being installed", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Paper digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
      },
    });
    // Routing refuses this copy. Do not let preflight check only the runtime
    // key. That would report `executable: true` and the fire would die
    // `route_no_candidate`.
    await db.pool.query(
      `UPDATE agent_runtime_profiles SET runtime_installation = 'managed:pending'
        WHERE space_id = $1 AND agent_id = $2`,
      [SPACE, AGENT],
    );
    await expect(
      service().fire({ spaceId: SPACE, automationId: created.id, actorUserId: OWNER }),
    ).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining("Server Runtime") });
  });

  it("fire preflight fails when the bound project was soft-deleted after binding", async () => {
    if (!db.available) return;
    const created = await createAutomation({
      spaceId: SPACE,
      ownerUserId: OWNER,
      body: {
        name: "Paper digest",
        agent_id: AGENT,
        project_id: PROJECT,
        trigger_type: "manual",
      },
    });
    await db.pool.query(`UPDATE projects SET deleted_at = NOW(), status = 'deleted' WHERE id = $1`, [PROJECT]);
    await expect(
      service().fire({
        spaceId: SPACE,
        automationId: created.id,
        actorUserId: OWNER,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
