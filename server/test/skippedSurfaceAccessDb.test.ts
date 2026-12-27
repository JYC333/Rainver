import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgActivityRepository } from "../src/modules/activity/repository.js";
import { PgAgentRepository } from "../src/modules/agents/repository.js";
import { PgArtifactFileReader } from "../src/modules/artifacts/fileReader.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { insertProposalRow } from "../src/modules/proposals/reviewPackets.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { __setRunsIdentityForTests } from "../src/modules/runs/routes.js";
import { runToOut } from "../src/modules/runs/runReadModel.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { seedAgentWithVersion, seedMainlineRoomsForAllProjects, seedSpaceMember } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const SPACE = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";
const RUN = "55555555-5555-4555-8555-555555555555";
const ACTIVITY = "66666666-6666-4666-8666-666666666666";
const ARTIFACT = "77777777-7777-4777-8777-777777777777";

const db = useTestDatabase(import.meta.filename, { max: 2 });
const owner = { spaceId: SPACE, userId: OWNER };
const other = { spaceId: SPACE, userId: OTHER };

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    [
      "task_runs",
      "tasks",
      "policy_decision_records",
      "proposals",
      "artifacts",
      "activity_records",
      "source_items",
      "runs",
      "agent_versions",
      "agents",
      "project_members",
      "projects",
      "space_memberships",
      "users",
      "spaces",
    ],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1,'Team','household',$2,$2)`,
    [SPACE, now],
  );
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1,'Owner','active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES ($1,$2,$3,'owner','active',$4,$4)`,
    [randomUUID(), SPACE, OWNER, now],
  );
  await seedSpaceMember(db.pool, { space: SPACE, user: OTHER, role: "member", now });
  await db.pool.query(
    `INSERT INTO projects (id, space_id, name, status, owner_user_id, created_at, updated_at)
     VALUES ($1,$2,'Project','active',$3,$4,$4)`,
    [PROJECT, SPACE, OWNER, now],
  );
  await seedMainlineRoomsForAllProjects(db.pool, now);
  await seedAgentWithVersion(db.pool, {
    agent: AGENT,
    version: VERSION,
    space: SPACE,
    owner: OWNER,
    systemPrompt: "SECRET AGENT PROMPT",
    now,
  });
});

describe("skipped-surface access (real Postgres)", () => {
  it("hides private Agent versions and restore from another member", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE agents SET visibility='private' WHERE id=$1`, [AGENT]);
    const repo = new PgAgentRepository(db.pool);

    await expect(repo.getCurrentVersion(SPACE, OTHER, AGENT)).rejects.toMatchObject({ statusCode: 404 });
    await expect(repo.listVersions(SPACE, OTHER, AGENT)).rejects.toMatchObject({ statusCode: 404 });
    await expect(repo.getVersion(SPACE, OTHER, AGENT, VERSION)).rejects.toMatchObject({ statusCode: 404 });
    await expect(repo.restoreVersion(SPACE, AGENT, VERSION, OTHER)).rejects.toMatchObject({ statusCode: 404 });

    expect(await repo.getCurrentVersion(SPACE, OWNER, AGENT)).toMatchObject({
      id: VERSION,
      system_prompt: "SECRET AGENT PROMPT",
    });
    await expect(repo.restoreVersion(SPACE, AGENT, VERSION, OWNER)).resolves.toMatchObject({ id: AGENT });
  });

  it("withholds Agent system_prompt from summary viewers and refuses their restore", async () => {
    if (!db.available) return;
    await db.pool.query(
      `UPDATE agents SET visibility='space_shared', access_level='summary' WHERE id=$1`,
      [AGENT],
    );
    const repo = new PgAgentRepository(db.pool);

    expect(await repo.getVisible(SPACE, OTHER, AGENT)).toMatchObject({ system_prompt: null });
    expect(await repo.getCurrentVersion(SPACE, OTHER, AGENT)).toMatchObject({
      id: VERSION,
      system_prompt: null,
    });
    expect(await repo.getVisible(SPACE, OWNER, AGENT)).toMatchObject({
      system_prompt: "SECRET AGENT PROMPT",
    });
    await expect(repo.restoreVersion(SPACE, AGENT, VERSION, OTHER)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("withholds Activity, Artifact, and Run bodies from summary viewers", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO activity_records
         (id, space_id, user_id, owner_user_id, activity_type, title, content,
          payload_json, occurred_at, created_at, updated_at, status, source_trust,
          visibility, access_level)
       VALUES ($1,$2,$3,$3,'user_capture','Shared note','SECRET ACTIVITY BODY',
               '{"secret":"payload"}'::jsonb,$4,$4,$4,'raw','user_confirmed','space_shared','summary')`,
      [ACTIVITY, SPACE, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO artifacts
         (id, space_id, artifact_type, title, content, export_formats_json, visibility,
          access_level, owner_user_id, created_at, updated_at)
       VALUES ($1,$2,'note','Shared artifact','SECRET ARTIFACT BODY','[]'::jsonb,
               'space_shared','summary',$3,$4,$4)`,
      [ARTIFACT, SPACE, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, owner_user_id, visibility, access_level, output_json, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, 'space_shared', 'summary', '{"text":"SECRET RUN OUTPUT"}'::jsonb, $6, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [RUN, SPACE, AGENT, VERSION, OWNER, now],
    );

    const activity = new PgActivityRepository(db.pool);
    const listed = await activity.list(other, { limit: 10, offset: 0 });
    expect(listed).toEqual([expect.objectContaining({
      id: ACTIVITY,
      title: "Shared note",
      content: "",
      metadata_json: {},
    })]);
    expect(await activity.getOut(other, ACTIVITY)).toMatchObject({ content: "", metadata_json: {} });
    expect(await activity.getOut(owner, ACTIVITY)).toMatchObject({
      content: "SECRET ACTIVITY BODY",
      metadata_json: { secret: "payload" },
    });
    await expect(activity.consolidate(other, ACTIVITY)).rejects.toMatchObject({ statusCode: 404 });

    const artifacts = new PgArtifactFileReader(db.pool, {
      artifactStorageRoot: "/tmp",
      sandboxRoot: "/tmp",
    });
    expect(await artifacts.getVisible(SPACE, OTHER, ARTIFACT, true)).toMatchObject({
      title: "Shared artifact",
      content: null,
    });
    expect(await artifacts.exportVisible(SPACE, OTHER, ARTIFACT)).toBeNull();
    expect(await artifacts.getVisible(SPACE, OWNER, ARTIFACT, true)).toMatchObject({
      content: "SECRET ARTIFACT BODY",
    });

    const runs = new PgRunRepository(db.pool);
    const otherRun = await runs.getVisibleRun(SPACE, OTHER, RUN);
    expect(otherRun?.effective_access_level).toBe("summary");
    expect(runToOut(otherRun!)).toMatchObject({ output_json: null });
    const ownerRun = await runs.getVisibleRun(SPACE, OWNER, RUN);
    expect(runToOut(ownerRun!)).toMatchObject({ output_json: { text: "SECRET RUN OUTPUT" } });
  });

  it("withholds a Run's output from summary viewers of its Task's run list", async () => {
    const now = new Date().toISOString();
    const TASK = "88888888-8888-4888-8888-888888888888";
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, owner_user_id, visibility, access_level, output_json, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, 'space_shared', 'summary', '{"text":"SECRET RUN OUTPUT"}'::jsonb, $6, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [RUN, SPACE, AGENT, VERSION, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO tasks (id, space_id, title, owner_user_id, visibility, access_level, created_at, updated_at)
       VALUES ($1,$2,'Shared task',$3,'space_shared','full',$4,$4)`,
      [TASK, SPACE, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at) VALUES ($1,$2,$3,$4,'primary',$5)`,
      [randomUUID(), SPACE, TASK, RUN, now],
    );

    const tasks = new PgTaskRepository(db.pool);
    const forOther = await tasks.listTaskRuns(other, TASK, 10, 0);
    expect(forOther.items).toEqual([expect.objectContaining({ run: expect.objectContaining({ output_json: null }) })]);
    const forOwner = await tasks.listTaskRuns(owner, TASK, 10, 0);
    expect(forOwner.items[0]?.run).toMatchObject({ output_json: { text: "SECRET RUN OUTPUT" } });
  });

  it("serves an Agent's owner their own prompt in every write response", async () => {
    const repo = new PgAgentRepository(db.pool);
    expect(await repo.update(SPACE, OWNER, AGENT, { status: "active" })).toMatchObject({
      system_prompt: "SECRET AGENT PROMPT",
    });
    expect(await repo.updateConfig(SPACE, AGENT, { userId: OWNER, systemPrompt: "NEW OWNER PROMPT" })).toMatchObject({
      system_prompt: "NEW OWNER PROMPT",
    });
  });

  it("withholds a Run's error text from summary viewers while keeping its status", async () => {
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, owner_user_id, visibility, access_level, error_message, error_json, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'manual', 'failed', 'live', $5, 'space_shared', 'summary', 'SECRET FAILURE TEXT', '{"detail":"SECRET"}'::jsonb, $6, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [RUN, SPACE, AGENT, VERSION, OWNER, now],
    );
    const runs = new PgRunRepository(db.pool);
    const forOther = runToOut((await runs.getVisibleRun(SPACE, OTHER, RUN))!);
    expect(forOther).toMatchObject({ status: "failed", error_message: null, error_json: null });
    expect(runToOut((await runs.getVisibleRun(SPACE, OWNER, RUN))!)).toMatchObject({
      error_message: "SECRET FAILURE TEXT",
    });
  });

  it("withholds a Run contract's inputs from summary viewers while keeping its budget", async () => {
    const now = new Date().toISOString();
    const contract = {
      contract_version: "run_contract.v1",
      max_runs: 3,
      definition_of_done: "SECRET DONE",
      acceptance_criteria_json: { secret: "criteria" },
      workflow_input_json: { query: "SECRET WORKFLOW INPUT" },
      upstream_inputs_json: { values: { prior: "SECRET UPSTREAM OUTPUT" } },
      attachment_manifest_json: [{ locator: "SECRET LOCATOR" }],
    };
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, owner_user_id, visibility, access_level, contract_snapshot_json, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, 'space_shared', 'summary', $7::jsonb, $6, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [RUN, SPACE, AGENT, VERSION, OWNER, now, JSON.stringify(contract)],
    );
    const runs = new PgRunRepository(db.pool);
    // `/io` withholds the assembled input from this viewer; the contract it is
    // assembled from must not hand it over instead.
    const forOther = runToOut((await runs.getVisibleRun(SPACE, OTHER, RUN))!);
    expect(JSON.stringify(forOther.contract_snapshot_json)).not.toContain("SECRET");
    expect(forOther.contract_snapshot_json).toMatchObject({ contract_version: "run_contract.v1", max_runs: 3 });
    expect(runToOut((await runs.getVisibleRun(SPACE, OWNER, RUN))!).contract_snapshot_json).toEqual(contract);
  });

  it("lets Space oversight read another member's private Activity but not act on it", async () => {
    await db.pool.query(`UPDATE spaces SET oversight_mode = 'content' WHERE id = $1`, [SPACE]);
    const activity = new PgActivityRepository(db.pool);
    const theirs = await activity.create(other, { source_type: "user_capture", content: "MEMBER PRIVATE NOTE", visibility: "private" });
    const id = String(theirs.id);

    expect(await activity.get(owner, id)).not.toBeNull();
    await expect(activity.setStatus(owner, id, "archived")).rejects.toMatchObject({ statusCode: 404 });
    await expect(activity.consolidate(owner, id)).rejects.toMatchObject({ statusCode: 404 });
    const row = await db.pool.query<{ status: string }>(`SELECT status FROM activity_records WHERE id = $1`, [id]);
    expect(row.rows[0]?.status).not.toBe("archived");
  });

  it("records a Project Folder event under the source type the table stores", async () => {
    const activity = new PgActivityRepository(db.pool);
    const created: string[] = [];
    // Callers send the older spellings. They land on the same value. The
    // table's check constraint knows only `project_folder_event`. Do not
    // reject those spellings.
    for (const sourceType of ["project_folder_event", "task_log", "workspace_event"]) {
      const row = await activity.create(owner, { source_type: sourceType, content: "Folder changed" });
      expect(row, sourceType).toMatchObject({ source_type: "project_folder_event" });
      created.push(String(row.id));
    }
    const listed = await activity.list(owner, { sourceType: "project_folder_event", limit: 10, offset: 0 });
    expect(listed.map((row) => row.id)).toEqual(expect.arrayContaining(created));
  });

  it("returns an Activity's body to its author on create", async () => {
    const created = await new PgActivityRepository(db.pool).create(owner, {
      source_type: "user_capture",
      content: "SECRET CREATED BODY",
    });
    expect(created).toMatchObject({ content: "SECRET CREATED BODY" });
  });

  it("returns a source item's URI to its creator on manual-URL create", async () => {
    const created = await new PgSourcesRepository(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }))
      .createManualUrl(owner, { url: "https://example.com/secret-page", visibility: "private" });
    expect(created).toMatchObject({
      source_uri: "https://example.com/secret-page",
      effective_access_level: "full",
    });
  });

  it("gives each member their own personal save of a URL another member saved privately", async () => {
    const sources = new PgSourcesRepository(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
    const first = await sources.createManualUrl(owner, { url: "https://example.com/shared-slot", visibility: "private" }) as { id: string };

    // Another member's private save neither blocks nor reveals anything.
    const theirs = await sources.createManualUrl(other, { url: "https://example.com/shared-slot" }) as { id: string; created_by_user_id: string };
    expect(theirs.id).not.toBe(first.id);
    expect(theirs.created_by_user_id).toBe(OTHER);
    // The caller's own repeat still lands on its own row.
    const again = await sources.createManualUrl(owner, { url: "https://example.com/shared-slot" }) as { id: string };
    expect(again.id).toBe(first.id);
  });

  it("lets a Project owner who is only a Space member reject what they could accept", async () => {
    if (!db.available) return;
    // Accept reads `required_approver_role: "owner"` on a Project
    // proposal as the Project's owner. Do not compare the Space role
    // alone on reject. That answered the same person 404.
    const theirProject = randomUUID();
    await db.pool.query(
      `INSERT INTO projects (id, space_id, name, status, owner_user_id, created_at, updated_at)
       VALUES ($1, $2, 'Their project', 'active', $3, now(), now())`,
      [theirProject, SPACE, OTHER],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    const proposal = await insertProposalRow(db.pool, {
      spaceId: SPACE,
      proposalType: "follow_up_task",
      title: "Needs the Project owner",
      payload: {},
      rationale: "fixture",
      createdByUserId: OWNER,
      ownerUserId: OWNER,
      visibility: "space_shared",
      riskLevel: "medium",
      requiredApproverRole: "owner",
      projectId: theirProject,
    });
    const apply = PgProposalApplyService.fromConfig(loadConfig({
      SERVER_DATABASE_URL: db.connectionUri,
      SERVER_INTERNAL_TOKEN: "test-internal-token",
    }));

    const rejected = await apply.reject(proposal.id, other);
    expect(rejected).toMatchObject({ id: proposal.id, status: "rejected" });
  });

  it("refuses code_patch rollback without the apply gate", async () => {
    if (!db.available) return;
    const proposal = await insertProposalRow(db.pool, {
      spaceId: SPACE,
      proposalType: "code_patch",
      title: "Accepted patch",
      payload: { file_count: 1 },
      rationale: "fixture",
      createdByUserId: OWNER,
      ownerUserId: OWNER,
      visibility: "space_shared",
      status: "accepted",
      riskLevel: "high",
      requiredApproverRole: "owner",
    });
    const apply = PgProposalApplyService.fromConfig(loadConfig({
      SERVER_DATABASE_URL: db.connectionUri,
      SERVER_INTERNAL_TOKEN: "test-internal-token",
    }));
    await expect(apply.rollback(proposal.id, other)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("run trace over HTTP (real Postgres)", () => {
  afterEach(() => {
    __setRunsIdentityForTests(null);
  });

  it("lists on /trace only the Proposals the viewer could open", async () => {
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, owner_user_id, visibility, access_level, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, 'space_shared', 'full', $6, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [RUN, SPACE, AGENT, VERSION, OWNER, now],
    );
    await insertProposalRow(db.pool, {
      spaceId: SPACE,
      createdByRunId: RUN,
      createdByAgentId: AGENT,
      createdByUserId: OWNER,
      proposalType: "memory_create",
      title: "PRIVATE MEMORY TITLE",
      payload: { content: "private" },
      rationale: "fixture",
      visibility: "private",
    });
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [runsModule]);
    try {
      __setRunsIdentityForTests({ spaceId: SPACE, userId: OTHER });
      expect((await app.inject({ method: "GET", url: `/api/v1/runs/${RUN}/trace` })).json().proposals).toEqual([]);
      __setRunsIdentityForTests({ spaceId: SPACE, userId: OWNER });
      expect((await app.inject({ method: "GET", url: `/api/v1/runs/${RUN}/trace` })).json().proposals).toEqual([
        expect.objectContaining({ title: "PRIVATE MEMORY TITLE" }),
      ]);
    } finally {
      await app.close();
    }
  });

  it("withholds step text on /trace from a summary viewer and serves it to the owner", async () => {
    const now = new Date().toISOString();
    const actorId = randomUUID();
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, owner_user_id, visibility, access_level, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, 'space_shared', 'summary', $6, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [RUN, SPACE, AGENT, VERSION, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO actors (id, actor_type, metadata_json, created_at, updated_at) VALUES ($1,'agent','{}'::jsonb,$2,$2)`,
      [actorId, now],
    );
    await db.pool.query(
      `INSERT INTO run_steps (id, space_id, run_id, actor_id, step_index, step_type, status, title,
                             output_summary, metadata_json, created_at, updated_at)
       VALUES ($1,$2,$3,$4,0,'adapter_completed','succeeded','Call model','SECRET STEP OUTPUT','{}'::jsonb,$5,$5)`,
      [randomUUID(), SPACE, RUN, actorId, now],
    );
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [runsModule]);
    try {
      __setRunsIdentityForTests({ spaceId: SPACE, userId: OTHER });
      const forOther = await app.inject({ method: "GET", url: `/api/v1/runs/${RUN}/trace` });
      expect(forOther.statusCode).toBe(200);
      expect(forOther.json().steps).toEqual([
        expect.objectContaining({ title: "Call model", output_summary: null }),
      ]);
      __setRunsIdentityForTests({ spaceId: SPACE, userId: OWNER });
      const forOwner = await app.inject({ method: "GET", url: `/api/v1/runs/${RUN}/trace` });
      expect(forOwner.json().steps).toEqual([
        expect.objectContaining({ output_summary: "SECRET STEP OUTPUT" }),
      ]);
    } finally {
      await app.close();
    }
  });
});
