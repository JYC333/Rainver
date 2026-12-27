import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { COMPARISON_BATCH_SIZE } from "../src/modules/projectResearch/monitorComparisonService.js";
import {
  ProjectResearchStandingComparisonService,
  STANDING_COMPARISON_DAILY_RUN_LIMIT,
  STANDING_COMPARISON_JOB_TYPE,
} from "../src/modules/projectResearch/standingComparisonService.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { ProjectSourceBindingService } from "../src/modules/projects/projectSourceBindingService.js";
import { materializeProjectSourceItemLinks } from "../src/modules/projects/projectSourceRoutingService.js";
import { syncProjectCorpusForSourceItem } from "../src/modules/projects/corpusRepository.js";
import { ProjectResearchRepository } from "../src/modules/projectResearch/repository.js";
import { ProjectResearchAreaService } from "../src/modules/projectResearch/areaService.js";
import { insertResearchWorkflowFixture } from "./support/researchWorkflow.js";
import { ensureDefaultRuntimeProfile, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { canonicalRunOutput } from "../src/modules/runs/orchestrationResults.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { __setRunsIdentityForTests } from "../src/modules/runs/routes.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { runToOut, runViewFor } from "../src/modules/runs/runReadModel.js";
import {
  performQueuedProviderTask,
  providerTaskTestConfig,
  replyWithStructuredOutput,
  resetProviderReplies,
  seedTestModelProvider,
} from "./support/providerTaskFixture.js";

// The standing service has no Workflow or Inquiry Thread
// prerequisite. These tests keep PostgreSQL, Project ACLs, durable Jobs, Run
// records, advice materialization, and the explicit user action real; only the
// model-produced terminal output is seeded at the Run boundary.

const SPACE = "11111111-1111-4111-8111-111111111111";
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VIEWER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";
const identity = { spaceId: SPACE, userId: USER };


const db = useTestDatabase(import.meta.filename);

afterEach(() => { resetProviderReplies(); __setRunsIdentityForTests(null); });

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["provider_task_snapshots", "provider_task_deliveries", "provider_task_controls", "model_provider_space_grants", "model_providers",
     "project_research_standing_advice", "project_research_standing_batches", "research_scan_summaries", "research_evidence_cards", "project_corpus_item_sources", "project_corpus_items", "source_items", "jobs", "runs", "note_revisions", "note_collection_items", "note_collections", "notes", "space_objects", "project_source_item_links", "project_source_bindings", "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "agent_versions", "agents", "project_members", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Space','team',$2,$2)`, [SPACE, now]);
  await db.pool.query(
    `INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source)
     VALUES ($1,'Owner','active',$3,$3, lower(gen_random_uuid()::text || '@test.invalid'), 'system'),($2,'Viewer','active',$3,$3, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [USER, VIEWER, now],
  );
  await db.pool.query(
    `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$3,$4,'owner','active',$5,$5),($2,$3,$6,'member','active',$5,$5)`,
    [randomUUID(), randomUUID(), SPACE, USER, now, VIEWER],
  );
  await db.pool.query(
    `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
     VALUES ($1,$2,$3,'Standing research','active',$4,$4)`,
    [PROJECT, SPACE, USER, now],
  );
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query(
    `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'viewer','active',$5,$5)`,
    [randomUUID(), SPACE, PROJECT, VIEWER, now],
  );
  await db.pool.query(
    `INSERT INTO agents (id,space_id,owner_user_id,name,status,current_version_id,visibility,created_at,updated_at)
     VALUES ($1,$2,$3,'Research agent','active',NULL,'space_shared',$4,$4)`,
    [AGENT, SPACE, USER, now],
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
     ) VALUES ($1, $2, $3, 'v1', 'Test', '{}', '{}', '[]', '{}', $4)`,
    [VERSION, AGENT, SPACE, now],
  );
  await db.pool.query(`UPDATE agents SET current_version_id=$2 WHERE id=$1`, [AGENT, VERSION]);
  await ensureDefaultRuntimeProfile(db.pool, { agent: AGENT, space: SPACE, now });
});

async function seedBaseline(): Promise<void> {
  const knowledge = new PgKnowledgeRepository(db.pool);
  const note = await knowledge.createNote(identity, {
    title: "Current understanding",
    primary_project_id: PROJECT,
    plain_text: "The present project baseline.",
  }) as { id: string };
  await knowledge.updateNote(identity, note.id, { project_role: "understanding" });
}

async function seedSourceInCorpus(): Promise<string> {
  const now = new Date().toISOString();
  const sourceItemId = randomUUID();
  const corpusItemId = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items (
       id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,
       content_state,retention_policy,created_at,updated_at
     ) VALUES ($1,$2,$3,'space_shared','external_url','Unexpected finding','A new direction.',$4,$4,
       'excerpt_saved','summary_only',$4,$4)`,
    [sourceItemId, SPACE, USER, now],
  );
  await db.pool.query(
    `INSERT INTO project_corpus_items (
       id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at
     ) VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
    [corpusItemId, SPACE, PROJECT, sourceItemId, now],
  );
  await db.pool.query(
    `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [randomUUID(), corpusItemId, SPACE, PROJECT, sourceItemId, now],
  );
  return sourceItemId;
}

async function seedRun(input: { status: string; output?: unknown; createdAt?: Date }): Promise<string> {
  const id = randomUUID();
  const now = (input.createdAt ?? new Date()).toISOString();
  // A comparison Run freezes the Project's `understanding` baseline it was sent with.
  const baseline = (await db.pool.query<{ id: string }>(
    `SELECT object_id AS id FROM notes WHERE space_id=$1 AND role_project_id=$2 AND project_role='understanding' AND status='active' LIMIT 1`,
    [SPACE, PROJECT],
  )).rows[0]?.id;
  await db.pool.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, instructed_by_user_id, owner_user_id, project_id, capability_id, contract_snapshot_json, output_json, created_at, updated_at, started_at, ended_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'system', $5, 'live', $6, $6, $7, 'research.monitor_compare', $8::jsonb, $9::jsonb, $10, $10, $10, $10, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
    [id, SPACE, AGENT, VERSION, input.status, USER, PROJECT,
      JSON.stringify({ workflow_input_json: { project_research_standing: { test: true, ...(baseline ? { baseline_note_id: baseline } : {}) } } }),
      // Every terminal Run stores the canonical envelope; the comparisons are its result.
      JSON.stringify(input.output === undefined
        ? null
        : canonicalRunOutput({ success: true, outputText: "", outputJson: input.output })), now],
  );
  return id;
}

async function seedSourceChannel(kind: "rss" | "web_page"): Promise<string> {
  const connectorId = randomUUID();
  const providerId = randomUUID();
  const mappingId = randomUUID();
  const connectionId = randomUUID();
  const channelId = randomUUID();
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO source_connectors (
       id,connector_key,display_name,connector_type,ingestion_mode,status,capabilities_json,created_at,updated_at
     ) VALUES ($1,$2,$3,'external_feed','pull','active','{}'::jsonb,$4,$4)`,
    [connectorId, kind, kind === "rss" ? "RSS" : "Web page", now],
  );
  await db.pool.query(
    `INSERT INTO source_providers (
       id,provider_key,display_name,provider_kind,category,status,capabilities_json,created_at,updated_at
     ) VALUES ($1,$2,$3,'generic','general','active','{}'::jsonb,$4,$4)`,
    [providerId, `generic_${kind}`, kind === "rss" ? "RSS" : "Web page", now],
  );
  await db.pool.query(
    `INSERT INTO source_provider_connectors (
       id,provider_id,connector_id,status,priority,capabilities_json,created_at,updated_at
     ) VALUES ($1,$2,$3,'active',0,'{}'::jsonb,$4,$4)`,
    [mappingId, providerId, connectorId, now],
  );
  await db.pool.query(
    `INSERT INTO source_connections (
       id,space_id,provider_connector_id,owner_user_id,name,status,capture_policy,trust_level,
       consent_json,policy_json,config_json,created_at,updated_at
     ) VALUES ($1,$2,$3,$4,$5,'active','reference_only','normal',$6::jsonb,$7::jsonb,'{}'::jsonb,$8,$8)`,
    [connectionId, SPACE, mappingId, USER, `${kind} source`, JSON.stringify({
      schema_version: 1, owner_user_id: USER, allowed_reader_user_ids: [], allowed_agent_ids: [],
      allow_space_admins: true, allow_local_provider_egress: true, allow_external_model_egress: true,
    }), JSON.stringify({ schema_version: 1, source_egress_class: "external_provider_allowed" }), now],
  );
  await db.pool.query(
    `INSERT INTO source_channels (
       id,space_id,source_connection_id,created_by_user_id,name,channel_type,endpoint_url,
       query_json,provider_query_json,query_fingerprint,status,fetch_frequency,schedule_rule_json,created_at,updated_at
     ) VALUES ($1,$2,$3,$4,$5,'feed',$6,'{}'::jsonb,'{}'::jsonb,$1,'active','daily',
       '{"frequency":"daily","hour":0,"minute":0}'::jsonb,$7,$7)`,
    [channelId, SPACE, connectionId, USER, `${kind} channel`, `https://example.test/${kind}`, now],
  );
  await db.pool.query(
    `INSERT INTO source_channel_user_subscriptions (
       id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at
     ) VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`,
    [randomUUID(), SPACE, channelId, USER, now],
  );
  return channelId;
}

describe("project research standing comparison (real Postgres)", () => {
  it("names each bound channel and its connection in the Project's source health", async () => {
    if (!db.available) return;
    const rssChannelId = await seedSourceChannel("rss");
    const bindings = new ProjectSourceBindingService(db.pool);
    const binding = await bindings.createBinding(identity, { project_id: PROJECT, source_channel_id: rssChannelId }) as { id: string };
    const channel = await db.pool.query<{ source_connection_id: string }>(
      `SELECT source_connection_id FROM source_channels WHERE id = $1`, [rssChannelId],
    );
    expect(await bindings.health(identity, PROJECT)).toEqual([expect.objectContaining({
      binding_id: binding.id,
      source_channel_id: rssChannelId,
      source_connection_id: channel.rows[0]!.source_connection_id,
    })]);
  });

  it("runs the non-academic source-to-standing-to-focus evidence workflow", async () => {
    if (!db.available) return;
    const rssChannelId = await seedSourceChannel("rss");
    const webChannelId = await seedSourceChannel("web_page");
    const bindings = new ProjectSourceBindingService(db.pool);
    const rssBinding = await bindings.createBinding(identity, {
      project_id: PROJECT,
      source_channel_id: rssChannelId,
      standing_comparison_enabled: true,
    }) as { extraction_profile: { key: string } };
    const webBinding = await bindings.createBinding(identity, {
      project_id: PROJECT,
      source_channel_id: webChannelId,
      standing_comparison_enabled: true,
    }) as { extraction_profile: { key: string } };
    expect([rssBinding.extraction_profile.key, webBinding.extraction_profile.key])
      .toEqual(["generic_document_v1", "generic_document_v1"]);
    expect((await db.pool.query<{ project_role: string }>(
      `SELECT project_role FROM notes WHERE role_project_id=$1 ORDER BY project_role`,
      [PROJECT],
    )).rows.map(row => row.project_role)).toEqual(["experiments", "ideas", "questions", "understanding"]);

    const sourceItemId = randomUUID();
    const now = new Date().toISOString();
    const connection = await db.pool.query<{ source_connection_id: string }>(
      `SELECT source_connection_id FROM source_channels WHERE id=$1`,
      [webChannelId],
    );
    await db.pool.query(
      `INSERT INTO source_items (
         id,space_id,owner_user_id,visibility,connection_id,item_type,title,source_uri,canonical_uri,
         source_domain,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at
       ) VALUES ($1,$2,$3,'space_shared',$4,'external_url','General policy update',$5,$5,
         'example.test','A non-academic change worth investigating.',$6,$6,'excerpt_saved','summary_only','{}'::jsonb,$6,$6)`,
      [sourceItemId, SPACE, USER, connection.rows[0]!.source_connection_id, "https://example.test/policy", now],
    );
    await materializeProjectSourceItemLinks(db.pool, { spaceId: SPACE, sourceItemId });
    const batch = await db.pool.query<{ id: string }>(
      `SELECT id FROM project_research_standing_batches WHERE project_id=$1 AND status='pending'`,
      [PROJECT],
    );
    expect(batch.rows).toHaveLength(1);

    await db.pool.query(
      `UPDATE project_corpus_items SET triage_status='relevant',triage_confirmed_by_user=true
        WHERE project_id=$1 AND source_item_id=$2`,
      [PROJECT, sourceItemId],
    );
    await syncProjectCorpusForSourceItem(db.pool, { spaceId: SPACE, projectId: PROJECT, sourceItemId });
    const object = await db.pool.query<{ object_id: string; source_type: string }>(
      `SELECT pci.object_id,s.source_type FROM project_corpus_items pci
         JOIN sources s ON s.object_id=pci.object_id AND s.space_id=pci.space_id
        WHERE pci.project_id=$1 AND pci.source_item_id IS NULL`,
      [PROJECT],
    );
    expect(object.rows[0]).toMatchObject({ source_type: "webpage" });

    const detail = "Investigate how the policy update changes the current implementation.";
    const runId = await seedRun({
      status: "succeeded",
      output: { comparisons: [{ source_item_id: sourceItemId, stance: "new_direction", detail, affected_sections: ["questions"] }] },
    });
    await db.pool.query(
      `UPDATE project_research_standing_batches SET status='running',run_id=$2 WHERE id=$1`,
      [batch.rows[0]!.id, runId],
    );
    await new ProjectResearchStandingComparisonService(db.pool).reconcileRun(SPACE, runId);
    const advice = await db.pool.query<{ id: string }>(
      `SELECT id FROM project_research_standing_advice WHERE batch_id=$1`,
      [batch.rows[0]!.id],
    );
    const action = await new ProjectResearchStandingComparisonService(db.pool).actionAdvice(identity, PROJECT, advice.rows[0]!.id) as {
      thread: { id: string };
    };
    const workflowId = randomUUID();
    await insertResearchWorkflowFixture(db.pool, {
      id: workflowId,
      spaceId: SPACE,
      projectId: PROJECT,
      startedByUserId: USER,
      primaryThreadId: action.thread.id,
      status: "completed",
      currentStage: "completed",
      state: { research_question: detail },
    });
    const matrix = await new ProjectResearchRepository(db.pool).getEvidenceMatrix(identity, PROJECT);
    expect(matrix).toContainEqual(expect.objectContaining({
      object_id: object.rows[0]!.object_id,
      title: "General policy update",
      academic: null,
    }));
    expect((await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM academic_papers`,
    )).rows[0]!.count).toBe(0);
  });

  it("batches workflow-free inflow once and reports an explicit missing baseline", async () => {
    if (!db.available) return;
    const service = new ProjectResearchStandingComparisonService(db.pool);
    const first = randomUUID();
    const second = randomUUID();

    const batchId = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: first });
    expect(await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: second })).toBe(batchId);
    expect(await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: first })).toBe(batchId);

    const batch = (await db.pool.query<{ workflow_count: number; source_item_ids_json: string[] }>(
      `SELECT (SELECT count(*)::int FROM project_research_workflows WHERE project_id=$1) AS workflow_count,
              source_item_ids_json FROM project_research_standing_batches WHERE id=$2`,
      [PROJECT, batchId],
    )).rows[0]!;
    expect(batch).toEqual({ workflow_count: 0, source_item_ids_json: [first, second] });
    expect((await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs WHERE job_type=$1 AND payload_json->>'batch_id'=$2`,
      [STANDING_COMPARISON_JOB_TYPE, batchId],
    )).rows[0]?.count).toBe(1);

    await expect(service.dispatchBatch(SPACE, batchId)).resolves.toMatchObject({
      status: "blocked_baseline",
      missing_baseline_role: "understanding",
    });

    await new ProjectResearchAreaService(db.pool).initializeArea(identity, PROJECT);
    await expect(service.retryBatch(identity, PROJECT, batchId)).resolves.toMatchObject({
      status: "pending",
      missing_baseline_role: null,
    });
    expect((await db.pool.query<{ status: string; count: number }>(
      `SELECT b.status,(SELECT count(*)::int FROM jobs j
          WHERE j.job_type=$2 AND j.payload_json->>'batch_id'=b.id) AS count
         FROM project_research_standing_batches b WHERE b.id=$1`,
      [batchId, STANDING_COMPARISON_JOB_TYPE],
    )).rows[0]).toEqual({ status: "pending", count: 2 });
  });

  it("refuses to retry a batch while another is already pending, instead of failing on the unique index", async () => {
    if (!db.available) return;
    const service = new ProjectResearchStandingComparisonService(db.pool);
    const blocked = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: randomUUID() });
    await expect(service.dispatchBatch(SPACE, blocked)).resolves.toMatchObject({ status: "blocked_baseline" });
    // Material that arrived meanwhile opened the Project's one pending batch.
    const pending = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: randomUUID() });
    expect(pending).not.toBe(blocked);

    await new ProjectResearchAreaService(db.pool).initializeArea(identity, PROJECT);
    await expect(service.retryBatch(identity, PROJECT, blocked)).rejects.toMatchObject({ statusCode: 409 });
    expect((await db.pool.query<{ status: string }>(`SELECT status FROM project_research_standing_batches WHERE id=$1`, [blocked])).rows[0])
      .toEqual({ status: "blocked_baseline" });
  });

  it("lets a batch whose Run was orphaned be retried instead of showing running forever", async () => {
    if (!db.available) return;
    const service = new ProjectResearchStandingComparisonService(db.pool);
    const batchId = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: randomUUID() });
    // The job behind the Run exhausted its attempts: the Run is orphaned and
    // no reconcile followed it.
    const runId = await seedRun({ status: "orphaned" });
    await db.pool.query(
      `UPDATE project_research_standing_batches SET status='running', run_id=$2, updated_at=now() WHERE id=$1`,
      [batchId, runId],
    );

    await expect(service.retryBatch(identity, PROJECT, batchId)).resolves.toMatchObject({ status: "pending" });
    expect((await db.pool.query<{ status: string; run_id: string | null }>(
      `SELECT status, run_id FROM project_research_standing_batches WHERE id=$1`, [batchId],
    )).rows[0]).toEqual({ status: "pending", run_id: null });
  });

  it("re-arms a pending batch whose dispatch job gave up", async () => {
    if (!db.available) return;
    const service = new ProjectResearchStandingComparisonService(db.pool);
    const start = new Date("2026-09-01T00:00:00.000Z");
    const batchId = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: randomUUID() }, start);
    const dispatchJobs = async () => (await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs WHERE job_type=$1 AND payload_json->>'batch_id'=$2`,
      [STANDING_COMPARISON_JOB_TYPE, batchId],
    )).rows[0]?.count;
    expect(await dispatchJobs()).toBe(1);

    // A day later the only job has failed for good and the batch is still pending.
    const later = new Date(start.getTime() + 24 * 60 * 60_000);
    await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: randomUUID() }, later);
    expect(await dispatchJobs()).toBe(2);
    await expect(service.retryBatch(identity, PROJECT, batchId, later)).resolves.toMatchObject({ status: "pending" });
    expect(await dispatchJobs()).toBe(3);
  });

  it("passes the items past the first comparison slice on when that slice had nothing eligible", async () => {
    if (!db.available) return;
    await seedBaseline();
    const now = new Date().toISOString();
    const provider = randomUUID();
    await db.pool.query(
      `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at)
       VALUES ($1,$2,$3,'Test Provider','openai','https://example.invalid/v1','test-model',true,'{}'::jsonb,'{}'::jsonb,$4,$4)`,
      [provider, SPACE, USER, now],
    );
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$4,true,true,$5,$5)`,
      [randomUUID(), provider, SPACE, USER, now],
    );
    const service = new ProjectResearchStandingComparisonService(db.pool, loadConfig({
      SERVER_DATABASE_URL: db.connectionUri,
      SERVER_INTERNAL_TOKEN: "test-internal-token",
    }));
    // The first slice is items that never reached the corpus; the eligible one comes after it.
    const unscreened = Array.from({ length: COMPARISON_BATCH_SIZE }, () => randomUUID());
    const eligible = await seedSourceInCorpus();
    let batchId = "";
    for (const id of [...unscreened, eligible]) batchId = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: id });

    await expect(service.dispatchBatch(SPACE, batchId)).resolves.toMatchObject({ status: "completed", compared: 0 });
    const followup = await db.pool.query<{ source_item_ids_json: string[] }>(
      `SELECT source_item_ids_json FROM project_research_standing_batches WHERE project_id=$1 AND status='pending'`,
      [PROJECT],
    );
    expect(followup.rows).toEqual([{ source_item_ids_json: [eligible] }]);
  });

  it("enforces the daily Project budget before attempting another execution", async () => {
    if (!db.available) return;
    await seedBaseline();
    const service = new ProjectResearchStandingComparisonService(db.pool);
    const batchId = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId: randomUUID() });
    for (let index = 0; index < STANDING_COMPARISON_DAILY_RUN_LIMIT; index += 1) {
      await seedRun({ status: "succeeded" });
    }

    await expect(service.dispatchBatch(SPACE, batchId)).resolves.toMatchObject({
      status: "budget_exhausted",
      daily_used: STANDING_COMPARISON_DAILY_RUN_LIMIT,
      daily_limit: STANDING_COMPARISON_DAILY_RUN_LIMIT,
    });
  });

  it("dispatches a standing comparison as a bounded ProviderTask Run and settles the batch from its output", async () => {
    if (!db.available) return;
    const config = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-standing-provider-task-test");
    const provider = await seedTestModelProvider(db.pool, { space: SPACE, owner: USER, config });
    await syncBuiltinPrompts(db.pool, join(process.cwd(), "..", "catalog"));
    await seedBaseline();
    const sourceItemId = await seedSourceInCorpus();
    const service = new ProjectResearchStandingComparisonService(db.pool, config);
    const batchId = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId });

    const dispatched = await service.dispatchBatch(SPACE, batchId) as { status: string; run_id: string; job_id: string };
    expect(dispatched).toMatchObject({ status: "running" });
    // Admission freezes the Space default into the Run and queues the shared
    // worker job; it manufactures no Agent and no Runtime Profile.
    const queued = (await db.pool.query<{
      execution_kind: string; status: string; agent_id: string | null; runtime_profile_id: string | null;
      capability_id: string; contract_snapshot_json: { route_hints_json?: { provider_id?: string; model?: string } };
    }>(
      `SELECT execution_kind,status,agent_id,runtime_profile_id,capability_id,contract_snapshot_json FROM runs WHERE id=$1`,
      [dispatched.run_id],
    )).rows[0]!;
    expect(queued).toMatchObject({
      execution_kind: "provider_task", status: "queued", agent_id: null, runtime_profile_id: null,
      capability_id: "research.monitor_compare",
      contract_snapshot_json: { route_hints_json: { provider_id: provider, model: "test-model" } },
    });
    expect((await db.pool.query(`SELECT job_type FROM jobs WHERE id=$1`, [dispatched.job_id])).rows[0])
      .toEqual({ job_type: "provider_task_run" });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM agents WHERE space_id=$1 AND agent_kind='system_research'`, [SPACE])).rows[0].n).toBe(0);

    const detail = "Investigate whether the effect reverses in a new setting.";
    replyWithStructuredOutput({ comparisons: [{ source_item_id: sourceItemId, stance: "new_direction", detail, affected_sections: ["questions"] }] });
    await performQueuedProviderTask(config, { spaceId: SPACE, userId: USER, runId: dispatched.run_id });

    const performed = (await db.pool.query<{ status: string; model_provider_id: string | null; provider_task_control_id: string | null; output_json: { result?: unknown } }>(
      `SELECT status,model_provider_id,provider_task_control_id,output_json FROM runs WHERE id=$1`, [dispatched.run_id],
    )).rows[0]!;
    expect(performed).toMatchObject({ status: "succeeded", model_provider_id: provider });
    expect(performed.provider_task_control_id).toBeTruthy();
    expect(performed.output_json.result).toMatchObject({ comparisons: [expect.objectContaining({ source_item_id: sourceItemId })] });
    // The terminal Run is finalized and its standing reconcile is queued.
    expect((await db.pool.query(`SELECT outcome_status FROM run_evaluations WHERE run_id=$1`, [dispatched.run_id])).rows)
      .toEqual([{ outcome_status: "passed" }]);
    expect((await db.pool.query(
      `SELECT count(*)::int AS n FROM jobs WHERE job_type='project_research_standing_reconcile' AND payload_json->>'run_id'=$1`,
      [dispatched.run_id],
    )).rows[0].n).toBe(1);

    await expect(service.reconcileRun(SPACE, dispatched.run_id)).resolves.toMatchObject({ status: "completed", comparison_count: 1 });
    expect((await db.pool.query(`SELECT stance,comparison_detail FROM research_evidence_cards WHERE source_item_id=$1`, [sourceItemId])).rows[0])
      .toEqual({ stance: "new_direction", comparison_detail: detail });
    expect((await db.pool.query(`SELECT created_by_run_id FROM project_research_standing_advice WHERE source_item_id=$1`, [sourceItemId])).rows[0])
      .toEqual({ created_by_run_id: dispatched.run_id });
  });

  it("serves a standing comparison Run's status but never its batch text through the generic Run reads; only settlement publishes it", async () => {
    if (!db.available) return;
    const config = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-standing-provider-task-test");
    await seedTestModelProvider(db.pool, { space: SPACE, owner: USER, config });
    await syncBuiltinPrompts(db.pool, join(process.cwd(), "..", "catalog"));
    await seedBaseline();
    const sourceItemId = await seedSourceInCorpus();
    const service = new ProjectResearchStandingComparisonService(db.pool, config);
    const batchId = await service.collect({ spaceId: SPACE, projectId: PROJECT, sourceItemId });
    const dispatched = await service.dispatchBatch(SPACE, batchId) as { run_id: string };
    const detail = "STANDING_BATCH_DETAIL before settlement";
    replyWithStructuredOutput({ comparisons: [{ source_item_id: sourceItemId, stance: "contradicts", detail, affected_sections: ["understanding"] }] });
    await performQueuedProviderTask(config, { spaceId: SPACE, userId: USER, runId: dispatched.run_id });
    // A non-comparison Run in the same Project keeps its ordinary full read.
    const ordinary = await seedRun({ status: "succeeded", output: { ordinary: "ORDINARY_RUN_OUTPUT" } });
    await db.pool.query(`UPDATE runs SET contract_snapshot_json='{}'::jsonb, capability_id=NULL WHERE id=$1`, [ordinary]);

    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [runsModule]);
    try {
      // The instructing owner and a Project viewer: neither reads the batch body before settlement.
      for (const userId of [USER, VIEWER]) {
        __setRunsIdentityForTests({ spaceId: SPACE, userId });
        const detailRead = await app.inject({ method: "GET", url: `/api/v1/runs/${dispatched.run_id}` });
        expect(detailRead.statusCode, userId).toBe(200);
        expect(detailRead.json()).toMatchObject({ status: "succeeded", output_json: null, error_json: null });
        const io = await app.inject({ method: "GET", url: `/api/v1/runs/${dispatched.run_id}/io` });
        expect(io.json()).toMatchObject({ input: null, output: null, events: [] });
        const list = await app.inject({ method: "GET", url: `/api/v1/runs?project_id=${PROJECT}` });
        expect(list.json().find((run: { id: string }) => run.id === dispatched.run_id)).toMatchObject({ status: "succeeded", output_json: null });
        const surfaces = await Promise.all(["", "/io", "/trace", "/attempts", "/finalizations", "/evaluations"].map(
          (suffix) => app.inject({ method: "GET", url: `/api/v1/runs/${dispatched.run_id}${suffix}` }),
        ));
        for (const surface of [...surfaces, list]) expect(surface.body).not.toContain("STANDING_BATCH_DETAIL");
        expect((await app.inject({ method: "GET", url: `/api/v1/runs/${dispatched.run_id}/turn` })).statusCode).toBe(404);
      }
      __setRunsIdentityForTests({ spaceId: SPACE, userId: USER });
      expect((await app.inject({ method: "GET", url: `/api/v1/runs/${ordinary}` })).body).toContain("ORDINARY_RUN_OUTPUT");
      expect((await app.inject({ method: "GET", url: `/api/v1/runs/${ordinary}/io` })).json().output).not.toBeNull();
    } finally {
      await app.close();
    }
    // Adjacent projections that do not go through getVisibleRun: a Task's Run
    // list and the owner-side response view keep the same summary cap.
    const task = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO tasks (id, space_id, title, owner_user_id, visibility, access_level, created_at, updated_at) VALUES ($1,$2,'Linked task',$3,'space_shared','full',$4,$4)`,
      [task, SPACE, USER, now],
    );
    for (const runId of [dispatched.run_id, ordinary]) {
      await db.pool.query(`INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at) VALUES ($1,$2,$3,$4,'primary',$5)`, [randomUUID(), SPACE, task, runId, now]);
    }
    const taskRuns = await new PgTaskRepository(db.pool).listTaskRuns(identity, task, 10, 0);
    const taskRun = (id: string) => taskRuns.items.find((item) => item.run.id === id)?.run;
    expect(taskRun(dispatched.run_id)).toMatchObject({ status: "succeeded", output_json: null });
    expect(JSON.stringify(taskRun(dispatched.run_id))).not.toContain("STANDING_BATCH_DETAIL");
    expect(JSON.stringify(taskRun(ordinary))).toContain("ORDINARY_RUN_OUTPUT");
    const stored = (await new PgRunRepository(db.pool).getRun(SPACE, dispatched.run_id))!;
    expect(runToOut(runViewFor(stored, USER))).toMatchObject({ status: "succeeded", output_json: null });
    const storedOrdinary = (await new PgRunRepository(db.pool).getRun(SPACE, ordinary))!;
    expect(JSON.stringify(runToOut(runViewFor(storedOrdinary, USER)))).toContain("ORDINARY_RUN_OUTPUT");
    // The stored output is unchanged and the standing settlement still merges it.
    await expect(service.reconcileRun(SPACE, dispatched.run_id)).resolves.toMatchObject({ status: "completed", comparison_count: 1 });
    expect((await db.pool.query(`SELECT comparison_detail FROM research_evidence_cards WHERE source_item_id=$1`, [sourceItemId])).rows[0])
      .toEqual({ comparison_detail: detail });
  });

  it("turns a new direction into advice that creates one Thread when actioned repeatedly", async () => {
    if (!db.available) return;
    await seedBaseline();
    const sourceItemId = await seedSourceInCorpus();
    const contradictingItemIds = [await seedSourceInCorpus(), await seedSourceInCorpus()];
    const detail = "Investigate whether the effect reverses in a new setting.";
    const runId = await seedRun({
      status: "succeeded",
      output: { comparisons: [
        { source_item_id: sourceItemId, stance: "new_direction", detail, affected_sections: ["questions"] },
        ...contradictingItemIds.map(source_item_id => ({
          source_item_id, stance: "contradicts", detail: "This finding contradicts the baseline.", affected_sections: [],
        })),
      ] },
    });
    const batchId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO project_research_standing_batches (
         id,space_id,project_id,status,source_item_ids_json,window_started_at,ready_at,run_id,created_at,updated_at
       ) VALUES ($1,$2,$3,'running',$4::jsonb,$5,$5,$6,$5,$5)`,
      [batchId, SPACE, PROJECT, JSON.stringify([sourceItemId, ...contradictingItemIds]), now, runId],
    );

    const result = await new ProjectResearchStandingComparisonService(db.pool).reconcileRun(SPACE, runId);
    expect(result).toMatchObject({ status: "completed", comparison_count: 3 });
    expect((await db.pool.query(`SELECT stance,comparison_detail FROM research_evidence_cards WHERE source_item_id=$1`, [sourceItemId])).rows[0])
      .toEqual({ stance: "new_direction", comparison_detail: detail });
    const advice = (await db.pool.query<{ id: string; action_id: string; action_input_json: Record<string, unknown>; idempotency_key: string }>(
      `SELECT id,action_id,action_input_json,idempotency_key FROM project_research_standing_advice WHERE source_item_id=$1`,
      [sourceItemId],
    )).rows[0]!;
    expect(advice.action_id).toBe("source.raise_as_question");
    expect(advice.action_input_json).toEqual({
      kind: "question",
      statement: detail,
      producer_idempotency_key: advice.idempotency_key,
    });
    expect((await db.pool.query(`SELECT workflow_id,supports_count,contradicts_count,new_direction_count FROM research_scan_summaries WHERE scan_key=$1`, [`standing:${batchId}`])).rows[0])
      .toEqual({ workflow_id: null, supports_count: 0, contradicts_count: 2, new_direction_count: 1 });
    expect((await db.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM inquiry_threads WHERE project_id=$1`, [PROJECT])).rows[0]?.count).toBe(0);

    const standing = new ProjectResearchStandingComparisonService(db.pool);
    const first = await standing.actionAdvice(identity, PROJECT, advice.id);
    const second = await standing.actionAdvice(identity, PROJECT, advice.id);
    expect(first).toMatchObject({ advice: { status: "actioned" }, thread: { statement: detail } });
    expect(second).toMatchObject({ advice: { status: "actioned" }, thread: { statement: detail } });
    expect((await db.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM inquiry_threads WHERE project_id=$1`, [PROJECT])).rows[0]?.count).toBe(1);
  });

  it("does not disclose standing advice for a SourceItem the Project viewer cannot read", async () => {
    if (!db.available) return;
    await seedBaseline();
    const sourceItemId = await seedSourceInCorpus();
    const detail = "Private direction from the source owner.";
    const runId = await seedRun({
      status: "succeeded",
      output: { comparisons: [{ source_item_id: sourceItemId, stance: "new_direction", detail, affected_sections: ["questions"] }] },
    });
    const batchId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO project_research_standing_batches (
         id,space_id,project_id,status,source_item_ids_json,window_started_at,ready_at,run_id,created_at,updated_at
       ) VALUES ($1,$2,$3,'running',$4::jsonb,$5,$5,$6,$5,$5)`,
      [batchId, SPACE, PROJECT, JSON.stringify([sourceItemId]), now, runId],
    );
    const standing = new ProjectResearchStandingComparisonService(db.pool);
    await standing.reconcileRun(SPACE, runId);
    await db.pool.query(`UPDATE source_items SET visibility='private' WHERE id=$1 AND space_id=$2`, [sourceItemId, SPACE]);

    expect((await standing.status(identity, PROJECT) as { advice: unknown[] }).advice).toHaveLength(1);
    expect((await standing.status({ spaceId: SPACE, userId: VIEWER }, PROJECT) as { advice: unknown[] }).advice).toEqual([]);
  });
});
