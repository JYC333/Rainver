import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createQuestionThreadScope, seedFailedSynthesisOperation, seedRelevantCorpusItem, seedResearchOperation } from "./support/researchSeeds.js";
import {
  performQueuedProviderTask,
  providerTaskTestConfig,
  replyWithProviderFailure,
  replyWithStructuredOutput,
  seedTestModelProvider,
} from "./support/providerTaskFixture.js";
import { buildJobHandlerRegistry } from "../src/composition/jobsWorker.js";
import { __setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import { openAiChatResponse } from "./support/piAiHttp.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedSpaceOwnerProject, seedAgentWithVersion, seedServerRuntimeProfile } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { ProjectResearchOrchestrator } from "../src/modules/projectResearch/orchestrator.js";
import { ProjectResearchSynthesisCoordinator } from "../src/modules/projectResearch/pipeline/synthesisCoordinator.js";
import { ProjectOperationService } from "../src/modules/projects/projectOperationService.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { __setRunsIdentityForTests } from "../src/modules/runs/routes.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { registerProjectResearchExecutionHandlers } from "../src/modules/projectResearch/executionRegistration.js";
import { canonicalRunOutput } from "../src/modules/runs/orchestrationResults.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import type { SpaceUserIdentity } from "../src/modules/routeUtils/common.js";
import { insertResearchWorkflowFixture } from "./support/researchWorkflow.js";
import { evidenceMatrixVersion, ProjectResearchArtifactService, researchContentSha256 } from "../src/modules/projectResearch/artifactService.js";
import { annotateRunModelInputs } from "../src/modules/runs/runModelClosure.js";
import { RUN_MODEL_INPUTS } from "../src/modules/runs/runModelProjection.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";

// Real-Postgres coverage for reconcileOperation's synthesis and comparison
// stages. A stage Run is a bounded ProviderTask Run performed by the
// `provider_task_run` worker; its terminal state is also projected by the
// `project_research_execution_nudge` the worker queues. The periodic
// reconciler covers the stages too. Do not leave it to the one-shot hook: the
// UI then has no live run-status while synthesis executes, and a missed
// projection waits forever.

const SPACE = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "55555555-5555-4555-8555-555555555555";
const WORKFLOW = "66666666-6666-4666-8666-666666666666";
const OPERATION = "77777777-7777-4777-8777-777777777777";
const AGENT = "99999999-9999-4999-8999-999999999999";
const VERSION = "84444444-4444-4444-8444-444444444444";
const RUNTIME_PROFILE = "83333333-3333-4333-8333-333333333333";
const PROVIDER = "81111111-1111-4111-8111-111111111111";
const SERVER_HOST = "82222222-2222-4222-8222-222222222222";
const CATALOG_ROOT = join(process.cwd(), "..", "catalog");
const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };
// Replaced with a database-backed config once the test database exists: the
// stage Runs encrypt and spend a pool key.
let CONFIG: ServerConfig = loadConfig({});

let threadScope: Array<{ thread_id: string; version: number; kind: "question"; statement: string }> = [];

const db = useTestDatabase(import.meta.filename);

beforeAll(async () => {
  if (!db.available) return;
  CONFIG = providerTaskTestConfig(db.connectionUri, "/tmp/rainver-research-stage-provider-task-test");
  registerProjectResearchExecutionHandlers();
  await syncBuiltinPrompts(db.pool, CATALOG_ROOT);
});

// The cancellation case installs its own provider client; reset it here.
afterEach(() => { __setProviderHttpClientForTests(null); __setRunsIdentityForTests(null); });

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["provider_task_snapshots", "provider_task_deliveries", "provider_task_controls", "model_provider_space_grants", "model_providers",
     "jobs", "runs", "agent_versions", "agents", "project_research_checkpoints", "project_research_workflows", "project_operations", "project_members", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const { now } = await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
  await seedTestModelProvider(db.pool, { space: SPACE, owner: OWNER, provider: PROVIDER, config: CONFIG, now });
    threadScope = [await createQuestionThreadScope(db.pool, identity, PROJECT, "Does X improve Y?")];
  await insertResearchWorkflowFixture(db.pool, {
    id: WORKFLOW, spaceId: SPACE, projectId: PROJECT, startedByUserId: OWNER,
    currentStage: "synthesis", primaryThreadId: threadScope[0]!.thread_id,
    state: { research_question: "Does X improve Y?", thread_scope: threadScope }, now,
  });
  await seedAgentWithVersion(db.pool, { agent: AGENT, version: VERSION, space: SPACE, owner: OWNER, systemPrompt: "Test agent.", seedDefaultRuntimeProfile: false, now });
  await db.pool.query(
    `UPDATE agent_versions
        SET risk_level='low', capabilities_json='["research.monitor_compare"]'::jsonb
      WHERE id=$1 AND space_id=$2`,
    [VERSION, SPACE],
  );
  await seedServerRuntimeProfile(db.pool, {
    profileId: RUNTIME_PROFILE,
    agent: AGENT,
    space: SPACE,
    hostId: SERVER_HOST,
    now,
  });
  await db.pool.query(
    "UPDATE agent_runtime_profiles SET backend_mode='model_provider', model_provider_id=$2, model_name='test-model' WHERE id=$1",
    [RUNTIME_PROFILE, PROVIDER],
  );
  await syncBuiltinPrompts(db.pool, CATALOG_ROOT);
});

/** Every terminal Run stores the canonical envelope; a stage's result is its `.result`. */
function stageOutput(result: Record<string, unknown>): string {
  return JSON.stringify(canonicalRunOutput({ success: true, outputText: "", outputJson: result }));
}

async function operationState(operationId: string): Promise<Record<string, unknown>> {
  return (await db.pool.query<{ progress_json: Record<string, unknown> }>(
    `SELECT progress_json FROM project_operations WHERE id=$1`, [operationId],
  )).rows[0]!.progress_json;
}

/**
 * The follow-up the `provider_task_run` worker queues for a terminal research
 * Run, dispatched through the registered handler as the job worker would.
 */
async function nudgeTerminalRun(runId: string): Promise<void> {
  const nudges = await db.pool.query<{ id: string }>(
    `SELECT id FROM jobs WHERE space_id=$1 AND job_type='project_research_execution_nudge' AND payload_json->>'run_id'=$2`,
    [SPACE, runId],
  );
  expect(nudges.rows).toHaveLength(1);
  await buildJobHandlerRegistry(CONFIG).dispatch({
    job_id: nudges.rows[0]!.id, space_id: SPACE, user_id: OWNER, job_type: "project_research_execution_nudge",
    attempts: 1, max_attempts: 3, worker_id: "test-worker", payload: { run_id: runId, reason: "run_terminal" },
  });
}

async function seedSynthesisRun(runId: string, status: string, contract: Record<string, unknown> | null, errorMessage: string | null = null): Promise<void> {
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, instructed_by_user_id, owner_user_id, project_id, contract_snapshot_json, error_message, created_at, updated_at, started_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'system', $5, 'live', $6, $6, $7, $8::jsonb, $9, $10, $10, $11, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
    [
      runId, SPACE, AGENT, VERSION, status, OWNER, PROJECT,
      JSON.stringify(contract ?? {}),
      errorMessage,
      now,
      status === "queued" ? null : now,
    ],
  );
}

// A project's notebook is ordinary Notes (see notebookNotes.ts /
// areaService.ts), filed under the project's auto-created folder and
// tagged with primary_project_id.
async function seedUnderstandingNote(now: string, opts?: { contentJson?: Record<string, unknown>; plainText?: string; version?: number }): Promise<string> {
  const folderId = randomUUID();
  await db.pool.query(
    `INSERT INTO note_collections (id,space_id,parent_id,name,system_role,sort_order,is_system,is_hidden,project_id,created_at,updated_at)
     VALUES ($1,$2,NULL,'Project','project',0,true,false,$3,$4,$4)
     ON CONFLICT (space_id,project_id) WHERE project_id IS NOT NULL DO NOTHING`,
    [folderId, SPACE, PROJECT, now],
  );
  const folder = await db.pool.query<{ id: string }>(`SELECT id FROM note_collections WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT]);
  const objectId = randomUUID();
  await db.pool.query(
    `INSERT INTO space_objects (id, space_id, object_type, title, visibility, owner_user_id, primary_project_id, created_by_user_id, created_at, updated_at)
     VALUES ($1,$2,'note','Current understanding','space_shared',$3,$4,$3,$5,$5)`,
    [objectId, SPACE, OWNER, PROJECT, now],
  );
  // The `understanding` role is what makes this note the comparison baseline.
  // The title is a default. Do not set only the title. Monitoring comparison
  // refuses a project whose baseline is the title alone.
  await db.pool.query(
    `INSERT INTO notes (object_id,space_id,content_json,content_format,content_schema_version,plain_text,version,content_hash,role_project_id,project_role)
     VALUES ($1,$2,$3::jsonb,'prosemirror_json',1,$4,$5,'hash',$6,'understanding')`,
    [objectId, SPACE, JSON.stringify(opts?.contentJson ?? { type: "doc", content: [] }), opts?.plainText ?? "Current claim", opts?.version ?? 1, PROJECT],
  );
  await db.pool.query(
    `INSERT INTO note_collection_items (id,space_id,collection_id,note_id,sort_order,created_at) VALUES ($1,$2,$3,$4,0,$5)`,
    [randomUUID(), SPACE, folder.rows[0]!.id, objectId, now],
  );
  return objectId;
}

/**
 * A note's current refs. They live on the note's latest revision. Do not
 * keep a second copy on the note row.
 */
async function latestRefs(noteId: string): Promise<string[]> {
  const result = await db.pool.query<{ refs_json: string[] }>(
    `SELECT refs_json FROM note_revisions WHERE note_id=$1 AND space_id=$2 ORDER BY version DESC LIMIT 1`,
    [noteId, SPACE],
  );
  return result.rows[0]?.refs_json ?? [];
}

async function seedSynthesisOperation(runId: string | null): Promise<void> {
  const now = new Date().toISOString();
  const progress = {
    schema_version: "project_research_operation.v1",
    run_kind: "baseline",
    workflow_id: WORKFLOW,
    research_question: "Does X improve Y?",
    thread_scope: threadScope,
    agent_id: AGENT,
    runtime_profile_id: RUNTIME_PROFILE,
    source_backfill_plan_ids: [],
    source_backfill_plan_id: null,
    current_stage: "synthesis",
    stage_state: "running",
    partial: false,
    channel_ids: [],
    source_item_ids: [],
    checkpoint_ids: [],
    artifact_ids: [],
    synthesis_run_id: runId,
    watermark: { before: null, after: null, overlap_hours: 48 },
  };
  await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: progress, now });
}

function synthesisContract(): Record<string, unknown> {
  return {
    workflow_input_json: {
      project_research: { workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "baseline", stage_key: "synthesis" },
    },
  };
}

function critiqueContract(): Record<string, unknown> {
  return {
    workflow_input_json: {
      project_research: { workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "baseline", stage_key: "synthesis_critique" },
    },
  };
}

const report = {
  schema_version: "research_report.v1",
  research_question: "Does X improve Y?",
  summary: "A bounded synthesis.",
  findings: [{ claim: "X may improve Y.", support: "multi-source evidence", references: [{ arxiv_id: "2601.12345" }] }],
  limitations: ["Coverage ends in 2026."],
  sources: [{ title: "Paper", authors: ["Author"], year: 2026, relevance: "relevant", summary: "Evidence.", references: [{ arxiv_id: "2601.12345" }] }],
  ideas: [],
};

async function seedCritiqueScenario(input: { depth: "quick" | "full"; round: number; revisionCount: number; output: Record<string, unknown> }): Promise<{ candidateRunId: string; critiqueRunId: string; archiveArtifactId: string }> {
  const candidateRunId = randomUUID();
  const critiqueRunId = randomUUID();
  const archiveArtifactId = randomUUID();
  await seedSynthesisRun(candidateRunId, "succeeded", synthesisContract());
  await seedSynthesisRun(critiqueRunId, "succeeded", critiqueContract());
  // Runs persist output_json through canonicalRunOutput() (schema_version:
  // "run_output.v1" wrapping the actual result under `.result`); match that
  // shape so reconcileCompletedCritique's runOutputResult() unwrap finds it.
  await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [critiqueRunId, JSON.stringify({
    schema_version: "run_output.v1",
    status: "succeeded",
    summary: "",
    result: input.output,
    output_manifest: [],
  })]);
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO artifacts (
       id,space_id,run_id,project_id,artifact_type,surface_role,title,content,mime_type,
       exportable,export_formats_json,canonical_format,preview,created_at,updated_at,visibility,owner_user_id,trust_level
     ) VALUES ($1,$2,$3,$4,'research_report.archive.v1','system_archive','Draft',$5,'application/json',
       true,'["json"]'::jsonb,'json',false,$6,$6,'space_shared',$7,'high')`,
    [archiveArtifactId, SPACE, candidateRunId, PROJECT, JSON.stringify(report), now, OWNER],
  );
  await seedSynthesisOperation(critiqueRunId);
  await seedRelevantCorpusItem(db.pool, { space: SPACE, project: PROJECT, owner: OWNER });
  await db.pool.query(
    `UPDATE project_operations SET progress_json=progress_json || $2::jsonb WHERE id=$1`,
    [OPERATION, JSON.stringify({
      research_question: report.research_question,
      research_question_version: 1,
      report_depth: input.depth,
      question_refine_skipped: false,
      agent_id: AGENT,
      runtime_profile_id: RUNTIME_PROFILE,
      synthesis_critique: {
        status: "queued", run_id: critiqueRunId, report_run_id: candidateRunId,
        archive_artifact_id: archiveArtifactId, round: input.round, revision_count: input.revisionCount,
        issues: [], all_issues: [], artifact_ids: [],
      },
    })],
  );
  return { candidateRunId, critiqueRunId, archiveArtifactId };
}

// Seeds a single-provider query strategy bound to the workflow so the
// critique-completion join in synthesisCoordinator.ts (reconcileCompletedCritique)
// has a matching research_query_strategies row to pick up.
async function seedQueryStrategy(): Promise<string> {
  const now = new Date().toISOString();
  const contextVersionId = randomUUID();
  await db.pool.query(
    `INSERT INTO project_research_context_versions (id,space_id,project_id,created_by_user_id,version,objective,context_json,created_at)
     VALUES ($1,$2,$3,$4,1,'Objective','{}'::jsonb,$5)`,
    [contextVersionId, SPACE, PROJECT, OWNER, now],
  );
  const strategyId = randomUUID();
  await db.pool.query(
    `INSERT INTO research_query_strategies (id,space_id,project_id,research_context_version_id,created_by_user_id,question_snapshot,status,policy_version,version,created_at)
     VALUES ($1,$2,$3,$4,$5,'Does X improve Y?','materialized','v1',1,$6)`,
    [strategyId, SPACE, PROJECT, contextVersionId, OWNER, now],
  );
  const planId = randomUUID();
  await db.pool.query(
    `INSERT INTO research_query_provider_plans (id,space_id,strategy_id,provider_key,status,coverage_warning,created_at,updated_at)
     VALUES ($1,$2,$3,'arxiv','selected',NULL,$4,$4)`,
    [planId, SPACE, strategyId, now],
  );
  const attemptId = randomUUID();
  await db.pool.query(
    `INSERT INTO research_query_attempts (
       id,space_id,provider_plan_id,sequence,direction,semantic_query_json,compiled_query_json,
       query_fingerprint,provider_hit_count,accessible_hit_count,created_at
     ) VALUES ($1,$2,$3,1,'initial','{}'::jsonb,$4::jsonb,'fp-1',1047,1047,$5)`,
    [attemptId, SPACE, planId, JSON.stringify({ query: { search_query: "llm agent memory" } }), now],
  );
  await db.pool.query(
    `INSERT INTO research_query_provider_selections (provider_plan_id,attempt_id,space_id,selected_at) VALUES ($1,$2,$3,$4)`,
    [planId, attemptId, SPACE, now],
  );
  await db.pool.query(
    `UPDATE project_research_workflows SET state_json = state_json || $2::jsonb WHERE object_id=$1`,
    [WORKFLOW, JSON.stringify({ query_strategy_id: strategyId })],
  );
  return strategyId;
}

describe("ProjectResearchOrchestrator.reconcileOperation synthesis stage (real Postgres)", () => {
  it("materializes a report only after a passing critique", async () => {
    if (!db.available) return;
    const seeded = await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: { verdict: "pass", issues: [] } });

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    // idea_review records the synthesis result and does not gate on it, so the
    // operation is still active here.
    expect(operation.rows[0]).toMatchObject({ status: "active", progress_json: { current_stage: "idea_review" } });
    const reports = await db.pool.query<{ synthesis_run_id: string }>(`SELECT synthesis_run_id FROM project_research_reports WHERE operation_id=$1`, [OPERATION]);
    expect(reports.rows).toEqual([{ synthesis_run_id: seeded.candidateRunId }]);
    const critiques = await db.pool.query<{ id: string; visibility: string; owner_user_id: string }>(
      `SELECT id,visibility,owner_user_id FROM artifacts WHERE run_id=$1 AND artifact_type='research_critique'`,
      [seeded.critiqueRunId],
    );
    expect(critiques.rows).toEqual([expect.objectContaining({ visibility: "private", owner_user_id: OWNER })]);
  });

  it("lets a superseded draft Run's late completion neither fail the operation nor replace its current candidate", async () => {
    if (!db.available) return;
    const seeded = await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: { verdict: "pass", issues: [] } });
    const before = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    // An earlier draft attempt the operation no longer waits for finishes late,
    // first with output that would fail validation.
    const staleRunId = randomUUID();
    await seedSynthesisRun(staleRunId, "succeeded", synthesisContract());
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [staleRunId, stageOutput({ materialization: [] })]);
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileCompletedRun(SPACE, staleRunId);
    const afterStale = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    expect(afterStale.rows[0]).toEqual(before.rows[0]);

    // Then as a valid candidate reaching the staging write directly.
    const staleArchive = randomUUID();
    await db.pool.query(
      `INSERT INTO artifacts (id,space_id,run_id,project_id,artifact_type,surface_role,title,content,mime_type,
         exportable,export_formats_json,canonical_format,preview,created_at,updated_at,visibility,owner_user_id,trust_level)
       VALUES ($1,$2,$3,$4,'research_report.archive.v1','system_archive','Stale draft',$5,'application/json',
         true,'["json"]'::jsonb,'json',false,now(),now(),'space_shared',$6,'high')`,
      [staleArchive, SPACE, staleRunId, PROJECT, JSON.stringify(report), OWNER],
    );
    const coordinator = new ProjectResearchSynthesisCoordinator(db.pool, {} as ConstructorParameters<typeof ProjectResearchSynthesisCoordinator>[1]);
    await expect(coordinator.stageCandidate({
      spaceId: SPACE, projectId: PROJECT, workflowId: WORKFLOW, operationId: OPERATION, runId: staleRunId,
      report: { ...report, summary: "Stale summary." }, archiveArtifactId: staleArchive,
    })).resolves.toBe(false);
    const afterStage = await db.pool.query<{ progress_json: { synthesis_critique: { report_run_id: string; archive_artifact_id: string } } }>(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    expect(afterStage.rows[0]!.progress_json.synthesis_critique).toMatchObject({ report_run_id: seeded.candidateRunId, archive_artifact_id: seeded.archiveArtifactId });
    const archives = await db.pool.query<{ id: string; content: string; metadata_json: Record<string, unknown> | null }>(`SELECT id,content,metadata_json FROM artifacts WHERE id = ANY($1::varchar[]) ORDER BY id`, [[seeded.archiveArtifactId, staleArchive]]);
    for (const archive of archives.rows) {
      expect(JSON.parse(archive.content).summary).toBe(report.summary);
      expect(archive.metadata_json?.superseded_by_run_id).toBeUndefined();
    }
  });

  it("stages a draft Archive only for a non-terminal operation in synthesis bound to that Run, and resumes only its unqueued critique", async () => {
    if (!db.available) return;
    const runId = randomUUID();
    const archiveId = randomUUID();
    await seedSynthesisRun(runId, "succeeded", synthesisContract());
    await db.pool.query(
      `INSERT INTO artifacts (id,space_id,run_id,project_id,artifact_type,surface_role,title,content,mime_type,
         exportable,export_formats_json,canonical_format,preview,created_at,updated_at,visibility,owner_user_id,trust_level)
       VALUES ($1,$2,$3,$4,'research_report.archive.v1','system_archive','Draft',$5,'application/json',
         true,'["json"]'::jsonb,'json',false,now(),now(),'space_shared',$6,'high')`,
      [archiveId, SPACE, runId, PROJECT, JSON.stringify(report), OWNER],
    );
    await seedSynthesisOperation(runId);
    const coordinator = new ProjectResearchSynthesisCoordinator(db.pool, {} as ConstructorParameters<typeof ProjectResearchSynthesisCoordinator>[1]);
    const stage = (summary: string) => coordinator.stageCandidate({
      spaceId: SPACE, projectId: PROJECT, workflowId: WORKFLOW, operationId: OPERATION, runId,
      report: { ...report, summary }, archiveArtifactId: archiveId,
    });
    const archiveSummary = async () => JSON.parse((await db.pool.query<{ content: string }>(`SELECT content FROM artifacts WHERE id=$1`, [archiveId])).rows[0]!.content).summary;
    const snapshot = async () => (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];

    // A terminal operation that still names the Run, and one that left synthesis.
    for (const [status, stageName] of [["failed", "synthesis"], ["active", "idea_review"]] as const) {
      await db.pool.query(
        `UPDATE project_operations SET status=$2, progress_json=jsonb_set(progress_json,'{current_stage}',to_jsonb($3::text)) WHERE id=$1`,
        [OPERATION, status, stageName],
      );
      const before = await snapshot();
      await expect(stage("Late draft.")).resolves.toBe(false);
      expect(await archiveSummary()).toBe(report.summary);
      expect(await snapshot()).toEqual(before);
    }

    await db.pool.query(`UPDATE project_operations SET status='active', progress_json=jsonb_set(progress_json,'{current_stage}','"synthesis"') WHERE id=$1`, [OPERATION]);
    await expect(stage("Current draft.")).resolves.toBe(true);
    expect(await archiveSummary()).toBe("Current draft.");
    expect((await snapshot()).progress_json.synthesis_critique).toMatchObject({ status: "needs_queue", report_run_id: runId });
    // The same candidate re-entering while its critique is unqueued may retry queueing it.
    await expect(stage("Current draft.")).resolves.toBe(true);
    // Once that critique is queued, a re-entry resumes nothing and writes nothing.
    await db.pool.query(`UPDATE project_operations SET progress_json=jsonb_set(progress_json,'{synthesis_critique,status}','"queued"') WHERE id=$1`, [OPERATION]);
    await expect(stage("Re-delivered draft.")).resolves.toBe(false);
    expect(await archiveSummary()).toBe("Current draft.");
  });

  it("ignores superseded draft and critique Runs that failed or returned invalid output, even beside the current critique", async () => {
    if (!db.available) return;
    const seeded = await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: { verdict: "pass", issues: [] } });
    const before = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    const staleFailedDraft = randomUUID();
    await seedSynthesisRun(staleFailedDraft, "failed", synthesisContract(), "provider_rate_limited: stale attempt");
    const staleFailedCritique = randomUUID();
    await seedSynthesisRun(staleFailedCritique, "failed", critiqueContract(), "stale critique attempt");
    const staleInvalidCritique = randomUUID();
    await seedSynthesisRun(staleInvalidCritique, "succeeded", critiqueContract());
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [staleInvalidCritique, stageOutput({ verdict: "maybe" })]);

    for (const stale of [staleFailedDraft, staleFailedCritique, staleInvalidCritique]) {
      await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileCompletedRun(SPACE, stale);
    }
    const afterStale = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    expect(afterStale.rows[0]).toEqual(before.rows[0]);

    // Overlapping callbacks: only the current critique decides the outcome.
    await Promise.all([
      new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileCompletedRun(SPACE, seeded.critiqueRunId),
      ...[staleFailedDraft, staleFailedCritique, staleInvalidCritique]
        .map((stale) => new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileCompletedRun(SPACE, stale)),
    ]);
    const operation = await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    expect(operation.rows[0]).toMatchObject({ status: "active", progress_json: { current_stage: "idea_review" } });
    expect(operation.rows[0]!.progress_json.error).toBeUndefined();
    const reports = await db.pool.query<{ synthesis_run_id: string }>(`SELECT synthesis_run_id FROM project_research_reports WHERE operation_id=$1`, [OPERATION]);
    expect(reports.rows).toEqual([{ synthesis_run_id: seeded.candidateRunId }]);
  });

  it("never leaks the provider query-strategy diagnostics into report.limitations", async () => {
    if (!db.available) return;
    await seedQueryStrategy();
    await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: { verdict: "pass", issues: [] } });

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const stored = await db.pool.query<{ content_json: { limitations: string[] } }>(`SELECT content_json FROM project_research_reports WHERE operation_id=$1`, [OPERATION]);
    expect(stored.rows[0]!.content_json.limitations).toEqual(["Coverage ends in 2026."]);
    expect(stored.rows[0]!.content_json.limitations.some((item) => item.includes("provider_plans"))).toBe(false);
  });

  it("keeps quick reports bounded by recording critical critique issues without a revision run", async () => {
    if (!db.available) return;
    await seedCritiqueScenario({ depth: "quick", round: 0, revisionCount: 0, output: {
      verdict: "revise",
      issues: [{ severity: "critical", kind: "unsupported_claim", detail: "The main claim is too strong.", affected_refs: ["ref-1"] }],
    } });

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const stored = await db.pool.query<{ content_json: { limitations: string[] } }>(`SELECT content_json FROM project_research_reports WHERE operation_id=$1`, [OPERATION]);
    expect(stored.rows[0]!.content_json.limitations.some((item) => item.includes("[unresolved critique]") && item.includes("too strong"))).toBe(true);
    // Square brackets, not parentheses — the reader only turns "[...ref-N...]"
    // groups into clickable citations (ReadOnlyTiptapReader.tsx), so a
    // parenthesized "(ref-1)" here would render as inert text.
    expect(stored.rows[0]!.content_json.limitations.some((item) => item.includes("[ref-1]"))).toBe(true);
    const revisionRuns = await db.pool.query(`SELECT id FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'project_research'->>'stage_key'='synthesis_revision'`);
    expect(revisionRuns.rows).toHaveLength(0);
  });

  it("stops after one full-report revision and records a still-critical second critique", async () => {
    if (!db.available) return;
    await seedCritiqueScenario({ depth: "full", round: 1, revisionCount: 1, output: {
      verdict: "revise",
      issues: [{ severity: "critical", kind: "missing_contradiction", detail: "Contradictory evidence remains omitted.", affected_refs: ["ref-1"] }],
    } });

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const stored = await db.pool.query<{ content_json: { limitations: string[] } }>(`SELECT content_json FROM project_research_reports WHERE operation_id=$1`, [OPERATION]);
    expect(stored.rows[0]!.content_json.limitations.some((item) => item.includes("[unresolved critique]") && item.includes("Contradictory evidence"))).toBe(true);
    const operation = await db.pool.query<{ progress_json: Record<string, unknown> }>(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    expect(operation.rows[0]!.progress_json).toMatchObject({ current_stage: "idea_review", synthesis_critique: { revision_count: 1, status: "completed" } });
  });

  it("queues exactly one full-report revision after the first critical critique", async () => {
    if (!db.available) return;
    await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: {
      verdict: "revise",
      issues: [{ severity: "critical", kind: "overreach", detail: "The conclusion exceeds the evidence.", affected_refs: ["ref-1"] }],
    } });

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const revisionRuns = await db.pool.query<{ id: string; contract_snapshot_json: Record<string, unknown> }>(
      `SELECT id,contract_snapshot_json FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'project_research'->>'stage_key'='synthesis_revision'`,
    );
    expect(revisionRuns.rows).toHaveLength(1);
    // The queue freezes on the Run the version of the evidence matrix it is given (rewritten in place by a later queue).
    const given = (revisionRuns.rows[0]!.contract_snapshot_json.workflow_input_json as { project_research: Record<string, unknown> }).project_research;
    const version = await evidenceMatrixVersion(db.pool, SPACE, PROJECT, given.evidence_matrix_artifact_id as string);
    expect(given).toMatchObject({ evidence_matrix_sha256: version.sha256, evidence_matrix_source_connection_ids: version.sourceConnectionIds });
    const operation = await db.pool.query<{ progress_json: Record<string, unknown> }>(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION]);
    expect(operation.rows[0]!.progress_json).toMatchObject({
      current_stage: "synthesis",
      synthesis_run_id: revisionRuns.rows[0]!.id,
      synthesis_critique: { revision_count: 1, status: "queued", run_id: revisionRuns.rows[0]!.id },
    });
  });

  it("freezes on the critique Run the Archive version it renders", async () => {
    if (!db.available) return;
    const seeded = await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: { verdict: "pass", issues: [] } });
    await db.pool.query(`UPDATE project_operations SET progress_json=jsonb_set(progress_json,'{synthesis_critique,status}','"needs_queue"') WHERE id=$1`, [OPERATION]);
    const coordinator = new ProjectResearchSynthesisCoordinator(db.pool, {} as ConstructorParameters<typeof ProjectResearchSynthesisCoordinator>[1]);
    await coordinator.queueCritique({ spaceId: SPACE, userId: OWNER, projectId: PROJECT, operationId: OPERATION, workflowId: WORKFLOW });
    const queued = (await operationState(OPERATION)).synthesis_critique as { run_id: string };
    expect(queued.run_id).not.toBe(seeded.critiqueRunId);
    const contract = (await db.pool.query(`SELECT contract_snapshot_json AS c FROM runs WHERE id=$1`, [queued.run_id])).rows[0].c;
    const content = (await db.pool.query<{ content: string }>(`SELECT content FROM artifacts WHERE id=$1`, [seeded.archiveArtifactId])).rows[0]!.content;
    expect(contract.workflow_input_json.project_research).toMatchObject({
      stage_key: "synthesis_critique", report_run_id: seeded.candidateRunId,
      archive_artifact_id: seeded.archiveArtifactId, archive_sha256: researchContentSha256(content),
    });
  });

  it("records the limitations a passing critique's settlement appends to the Archive version it read, so the critique's text stays attributable to it", async () => {
    if (!db.available) return;
    const seeded = await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: { verdict: "pass", issues: [
      { severity: "minor", kind: "overreach", detail: "One estimate is stated without its range.", affected_refs: ["ref-1"] },
    ] } });
    // The report Run over the matrix version the formal queue would have frozen, the critique over the Archive version.
    const matrix = await new ProjectResearchArtifactService(db.pool).ensureEvidenceMatrix({ spaceId: SPACE, projectId: PROJECT, workflowId: WORKFLOW, operationId: OPERATION, ownerUserId: OWNER });
    const version = await evidenceMatrixVersion(db.pool, SPACE, PROJECT, matrix);
    const read = (await db.pool.query<{ content: string }>(`SELECT content FROM artifacts WHERE id=$1`, [seeded.archiveArtifactId])).rows[0]!.content;
    const stage = (runId: string, input: Record<string, unknown>) => db.pool.query(
      `UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json,'{workflow_input_json,project_research}',
         (contract_snapshot_json->'workflow_input_json'->'project_research') || $2::jsonb) WHERE id=$1`, [runId, JSON.stringify(input)]);
    await stage(seeded.candidateRunId, { evidence_matrix_artifact_id: matrix, evidence_matrix_sha256: version.sha256, evidence_matrix_source_connection_ids: version.sourceConnectionIds });
    await stage(seeded.critiqueRunId, { report_run_id: seeded.candidateRunId, archive_artifact_id: seeded.archiveArtifactId, archive_sha256: researchContentSha256(read) });
    const closure = async () => {
      const row = (await new PgRunRepository(db.pool).getVisibleRun(SPACE, OWNER, seeded.critiqueRunId)) as unknown as Record<string, unknown>;
      await annotateRunModelInputs(db.pool, identity, [row]);
      return row[RUN_MODEL_INPUTS] as { pointers: Array<{ resource_type: string; id: string }> } | null;
    };
    expect((await closure())?.pointers).toContainEqual(expect.objectContaining({ resource_type: "artifact", id: seeded.archiveArtifactId }));

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const archive = (await db.pool.query<{ content: string; metadata_json: Record<string, unknown>; access_revision: number }>(
      `SELECT content, metadata_json, access_revision FROM artifacts WHERE id=$1`, [seeded.archiveArtifactId])).rows[0]!;
    expect(archive.content).not.toBe(read);
    // With the revisions of the row it replaced and the one its write gave it, so a context released at the version
    // the critique read continues past this append alone (`personalSourceRelease.ts`, `personalRunModelClosureDb`).
    expect(archive.metadata_json.critique_limitations).toEqual({
      run_id: seeded.critiqueRunId, from_sha256: researchContentSha256(read), to_sha256: researchContentSha256(archive.content),
      from_revision: archive.access_revision - 1, to_revision: archive.access_revision,
    });
    // The Archive is the version read with this critique's own limitations appended: still attributable.
    expect((await closure())?.pointers).toContainEqual(expect.objectContaining({ resource_type: "artifact", id: seeded.archiveArtifactId }));
    // An append recorded for another Run, or a further rewrite, is not the version this critique read.
    await db.pool.query(`UPDATE artifacts SET metadata_json=jsonb_set(metadata_json,'{critique_limitations,run_id}','"another-run"') WHERE id=$1`, [seeded.archiveArtifactId]);
    expect(await closure()).toBeNull();
  });

  it("never publishes the superseded draft when the critique Run that asked for a revision is delivered again", async () => {
    if (!db.available) return;
    const seeded = await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: {
      verdict: "revise",
      issues: [{ severity: "critical", kind: "overreach", detail: "The conclusion exceeds the evidence.", affected_refs: ["ref-1"] }],
    } });
    // The verdict was applied but the revision is not queued yet: the
    // critique Run is still named on the candidate awaiting its revision.
    await db.pool.query(
      `UPDATE project_operations
          SET progress_json = jsonb_set(jsonb_set(progress_json, '{synthesis_critique,status}', '"revision_needed"'), '{synthesis_critique,revision_count}', '1')
                              || '{"synthesis_run_id": null}'::jsonb
        WHERE id=$1`,
      [OPERATION],
    );
    const archiveBefore = (await db.pool.query(`SELECT content FROM artifacts WHERE id=$1`, [seeded.archiveArtifactId])).rows[0];

    const orchestrator = new ProjectResearchOrchestrator(db.pool, CONFIG);
    await orchestrator.reconcileCompletedRun(SPACE, seeded.critiqueRunId);
    // A late failure of the same Run is not the operation's failure either.
    await db.pool.query(`UPDATE runs SET status='failed', error_message='late duplicate' WHERE id=$1`, [seeded.critiqueRunId]);
    await orchestrator.reconcileCompletedRun(SPACE, seeded.critiqueRunId);

    expect((await db.pool.query(`SELECT id FROM project_research_reports WHERE operation_id=$1`, [OPERATION])).rows).toEqual([]);
    expect((await db.pool.query(`SELECT content FROM artifacts WHERE id=$1`, [seeded.archiveArtifactId])).rows[0]).toEqual(archiveBefore);
    const operation = (await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0]!;
    expect(operation.status).not.toBe("failed");
    expect(operation.progress_json).toMatchObject({
      current_stage: "synthesis",
      synthesis_critique: { status: "revision_needed", run_id: seeded.critiqueRunId, revision_count: 1 },
    });
  });

  it("applies a revise verdict once: a repeated delivery after the revision is queued neither publishes nor queues another", async () => {
    if (!db.available) return;
    const seeded = await seedCritiqueScenario({ depth: "full", round: 0, revisionCount: 0, output: {
      verdict: "revise",
      issues: [{ severity: "critical", kind: "overreach", detail: "The conclusion exceeds the evidence.", affected_refs: ["ref-1"] }],
    } });
    const orchestrator = new ProjectResearchOrchestrator(db.pool, CONFIG);
    await orchestrator.reconcileOperation(SPACE, OPERATION);
    await orchestrator.reconcileCompletedRun(SPACE, seeded.critiqueRunId);

    const revisionRuns = await db.pool.query<{ id: string }>(
      `SELECT id FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'project_research'->>'stage_key'='synthesis_revision'`,
    );
    expect(revisionRuns.rows).toHaveLength(1);
    expect((await db.pool.query(`SELECT id FROM project_research_reports WHERE operation_id=$1`, [OPERATION])).rows).toEqual([]);
    const operation = (await db.pool.query<{ progress_json: Record<string, unknown> }>(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0]!;
    expect(operation.progress_json).toMatchObject({
      current_stage: "synthesis",
      synthesis_run_id: revisionRuns.rows[0]!.id,
      synthesis_critique: { status: "queued", run_id: revisionRuns.rows[0]!.id, revision_count: 1 },
    });
  });

  it("writes a live synthesis_progress read model while the run is still executing", async () => {
    if (!db.available) return;
    const runId = randomUUID();
    await seedSynthesisRun(runId, "running", synthesisContract());
    const now = new Date().toISOString();
    const jobId = randomUUID();
    await db.pool.query(
      `INSERT INTO jobs (
         id, space_id, user_id, agent_id, job_type, status, priority, payload_json,
         attempts, max_attempts, created_at, updated_at, heartbeat_at
       ) VALUES ($1,$2,$3,$4,'agent_run','running',0,$5::jsonb,1,3,$6,$6,$6)`,
      [jobId, SPACE, OWNER, AGENT, JSON.stringify({ run_id: runId }), now],
    );
    await db.pool.query(
      `INSERT INTO run_events (
         id, space_id, run_id, event_index, event_type, status, summary, created_at
       ) VALUES ($1,$2,$3,0,'adapter_invoked','running','Synthesis adapter invoked',$4)`,
      [randomUUID(), SPACE, runId, now],
    );
    await seedSynthesisOperation(runId);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{ status: string; progress_json: { current_stage?: string; synthesis_progress?: Record<string, unknown> } }>(
      `SELECT status, progress_json FROM project_operations WHERE id=$1`,
      [OPERATION],
    );
    expect(operation.rows[0]!.status).toBe("active");
    expect(operation.rows[0]!.progress_json.current_stage).toBe("synthesis");
    expect(operation.rows[0]!.progress_json.synthesis_progress).toMatchObject({
      run_id: runId,
      run_status: "running",
      job_id: jobId,
      job_status: "running",
      job_attempts: 1,
      last_event_type: "adapter_invoked",
    });
    expect(operation.rows[0]!.progress_json.synthesis_progress!.started_at).toBeTruthy();
    expect(operation.rows[0]!.progress_json.synthesis_progress!.job_heartbeat_at).toBeTruthy();
    expect(operation.rows[0]!.progress_json.synthesis_progress!.last_event_at).toBeTruthy();
  });

  it("fails the operation with the run's actual error detail when the synthesis run already failed (missed one-shot projection)", async () => {
    if (!db.available) return;
    const runId = randomUUID();
    await seedSynthesisRun(runId, "failed", synthesisContract(), "provider_rate_limited: model quota exhausted");
    await seedSynthesisOperation(runId);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{ status: string; progress_json: { error?: { message?: string } } }>(
      `SELECT status, progress_json FROM project_operations WHERE id=$1`,
      [OPERATION],
    );
    expect(operation.rows[0]!.status).toBe("failed");
    expect(String(operation.rows[0]!.progress_json.error?.message ?? "")).toContain("provider_rate_limited: model quota exhausted");
  });

  it("treats a model-side rejection for a non-empty corpus as invalid output", async () => {
    if (!db.available) return;
    const runId = randomUUID();
    await seedSynthesisRun(runId, "succeeded", synthesisContract());
    await db.pool.query(
      `UPDATE runs SET output_json=$2::jsonb WHERE id=$1 AND space_id=$3`,
      [runId, JSON.stringify({
        status: "rejected",
        artifacts: [],
        rejection: {
          code: "research_question_not_actionable",
          message: "The research question does not define an actionable synthesis target.",
          reason: "The value `test` is too vague to connect the approved papers into a defensible synthesis.",
          suggestions: ["Provide a specific research question or thematic lens."],
        },
        materialization: [],
      }), SPACE],
    );
    await seedSynthesisOperation(runId);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{
      status: string;
      progress_json: { error?: { code?: string; message?: string } };
    }>(
      `SELECT status, progress_json FROM project_operations WHERE id=$1`,
      [OPERATION],
    );
    expect(operation.rows[0]!.status).toBe("failed");
    expect(operation.rows[0]!.progress_json.error).toMatchObject({
      code: "synthesis_output_invalid",
      message: "Synthesis output status must be succeeded",
    });
  });

  it("never leaves a terminal run silently stuck: a succeeded run whose output cannot be applied fails the operation with a retryable message", async () => {
    if (!db.available) return;
    const runId = randomUUID();
    // Contract missing the project_research block — reconcileCompletedRun
    // cannot project it, so the fallback guard must fail the operation
    // instead of waiting forever.
    await seedSynthesisRun(runId, "succeeded", {});
    await seedSynthesisOperation(runId);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{ status: string; progress_json: { error?: { message?: string } } }>(
      `SELECT status, progress_json FROM project_operations WHERE id=$1`,
      [OPERATION],
    );
    expect(operation.rows[0]!.status).toBe("failed");
    expect(String(operation.rows[0]!.progress_json.error?.message ?? "")).toContain("could not be applied");
  });

  it("adopts the newest synthesis run for the operation when the binding was lost and applies its terminal state", async () => {
    if (!db.available) return;
    const staleRunId = randomUUID();
    const latestRunId = randomUUID();
    await seedSynthesisRun(staleRunId, "degraded", synthesisContract(), "Research artifact research_report.archive.v1 is not valid JSON");
    await db.pool.query(`UPDATE runs SET created_at=created_at - interval '1 hour' WHERE id=$1`, [staleRunId]);
    await seedSynthesisRun(latestRunId, "failed", synthesisContract(), "structured_output_invalid: stub tool call");
    // The binding write was lost (e.g. skipped as a stale transition), so the
    // operation sits in synthesis with no bound run and would otherwise only
    // ever refresh its heartbeat.
    await seedSynthesisOperation(null);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{ status: string; progress_json: { synthesis_run_id?: string | null; error?: { message?: string } } }>(
      `SELECT status, progress_json FROM project_operations WHERE id=$1`,
      [OPERATION],
    );
    expect(operation.rows[0]!.status).toBe("failed");
    expect(operation.rows[0]!.progress_json.synthesis_run_id).toBe(latestRunId);
    expect(String(operation.rows[0]!.progress_json.error?.message ?? "")).toContain("structured_output_invalid: stub tool call");
  });

  it("fails the operation into a retryable state when the synthesis stage has no bound run and no synthesis run exists", async () => {
    if (!db.available) return;
    await seedSynthesisOperation(null);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{ status: string; progress_json: { failed_stage?: string; error?: { message?: string } } }>(
      `SELECT status, progress_json FROM project_operations WHERE id=$1`,
      [OPERATION],
    );
    expect(operation.rows[0]!.status).toBe("failed");
    expect(operation.rows[0]!.progress_json.failed_stage).toBe("synthesis");
    expect(String(operation.rows[0]!.progress_json.error?.message ?? "")).toContain("no synthesis run bound");
  });

  it("fails the operation with a clear message when the queued synthesis run row no longer exists", async () => {
    if (!db.available) return;
    await seedSynthesisOperation(randomUUID());

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const operation = await db.pool.query<{ status: string; progress_json: { error?: { message?: string } } }>(
      `SELECT status, progress_json FROM project_operations WHERE id=$1`,
      [OPERATION],
    );
    expect(operation.rows[0]!.status).toBe("failed");
    expect(String(operation.rows[0]!.progress_json.error?.message ?? "")).toContain("no longer exists");
  });

  it("completes an incremental comparison and raises a contradiction Signal without editing the notebook", async () => {
    if (!db.available) return;
    const now = new Date().toISOString(); const runId = randomUUID(); const sourceItem = randomUUID();
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(now);
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','feed_entry','Contradicting paper','No effect under stronger controls.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
      [sourceItem, SPACE, OWNER, now],
    );
    const corpusItemId = randomUUID();
    await db.pool.query(
      `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
      [corpusItemId, SPACE, PROJECT, sourceItem, now],
    );
    await db.pool.query(
      `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), corpusItemId, SPACE, PROJECT, sourceItem, now],
    );
    await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: {}, now, title: "Monitor comparison" });
    await db.pool.query(
      `INSERT INTO research_scan_summaries (id,space_id,project_id,workflow_id,operation_id,scan_key,scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,1,1,0,0,$7)`,
      [randomUUID(), SPACE, PROJECT, WORKFLOW, OPERATION, `operation:${OPERATION}`, now],
    );
    await seedSynthesisRun(runId, "succeeded", { workflow_input_json: { project_research: {
      workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", baseline_note_id: understandingId, source_item_ids: [sourceItem],
    } } });
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [runId, stageOutput({ comparisons: [
      { source_item_id: sourceItem, stance: "contradicts", detail: "No effect under stronger controls.", affected_sections: ["understanding"] },
    ] })]);
    const progress = {
      schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
      research_question: "Does X improve Y?", thread_scope: threadScope,
      agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
      current_stage: "comparison", stage_state: "running", comparison_run_id: runId,
      comparison_source_item_ids: [sourceItem], source_item_ids: [sourceItem], channel_ids: [], checkpoint_ids: [], artifact_ids: [],
      source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
      watermark: { before: null, after: now, overlap_hours: 48 },
    };
    await db.pool.query(
      `UPDATE project_operations
          SET progress_json = $4::jsonb, updated_at = $5
        WHERE id = $1 AND space_id = $2 AND project_id = $3`,
      [OPERATION, SPACE, PROJECT, JSON.stringify(progress), now],
    );
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const operation = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(operation).toMatchObject({ status: "completed", progress_json: { current_stage: "complete", monitoring_active: true } });
    expect((await db.pool.query(`SELECT stance,comparison_detail FROM research_evidence_cards WHERE source_item_id=$1`, [sourceItem])).rows[0]).toEqual({ stance: "contradicts", comparison_detail: "No effect under stronger controls." });
    // The notebook is untouched. Monitoring does not edit it. A disruptive
    // comparison raises an Evidence Signal.
    const section = (await db.pool.query(`SELECT version FROM notes WHERE object_id=$1`, [understandingId])).rows[0];
    expect(section).toMatchObject({ version: 1 });
    expect(await latestRefs(understandingId)).toEqual([]);
    const signal = (await db.pool.query<{ classification: string; corpus_item_id: string; status: string }>(
      `SELECT classification,corpus_item_id,status FROM inquiry_evidence_signals WHERE space_id=$1 AND project_id=$2`,
      [SPACE, PROJECT],
    )).rows[0];
    expect(signal).toEqual({ classification: "contradicts", corpus_item_id: corpusItemId, status: "consolidated" });
  });

  it("ignores a comparison Run delivered after its operation left the comparison stage", async () => {
    if (!db.available) return;
    const now = new Date().toISOString(); const runId = randomUUID(); const sourceItem = randomUUID();
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(now);
    await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: {}, now, title: "Monitor comparison" });
    await seedSynthesisRun(runId, "succeeded", { workflow_input_json: { project_research: {
      workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", baseline_note_id: understandingId, source_item_ids: [sourceItem],
    } } });
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [runId, stageOutput({ comparisons: [
      { source_item_id: sourceItem, stance: "contradicts", detail: "Late result.", affected_sections: ["understanding"] },
    ] })]);
    // The operation moved on to another stage but still names this Run.
    const progress = {
      schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
      research_question: "Does X improve Y?", thread_scope: threadScope,
      agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
      current_stage: "idea_review", stage_state: "waiting_review", comparison_run_id: runId,
      comparison_source_item_ids: [sourceItem], source_item_ids: [sourceItem], channel_ids: [], checkpoint_ids: [], artifact_ids: [],
      source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
      watermark: { before: null, after: now, overlap_hours: 48 },
    };
    await db.pool.query(
      `UPDATE project_operations SET status='waiting_review', progress_json=$2::jsonb, updated_at=$3 WHERE id=$1`,
      [OPERATION, JSON.stringify(progress), now],
    );

    const orchestrator = new ProjectResearchOrchestrator(db.pool, CONFIG);
    await orchestrator.reconcileCompletedRun(SPACE, runId);
    await orchestrator.reconcileCompletedRun(SPACE, runId);

    const operation = (await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0]!;
    expect(operation.status).toBe("waiting_review");
    expect(operation.progress_json).toMatchObject({ current_stage: "idea_review", comparison_run_id: runId });
    expect(operation.progress_json.comparison_results_json).toBeUndefined();
    expect((await db.pool.query(`SELECT id FROM research_evidence_cards WHERE source_item_id=$1`, [sourceItem])).rows).toEqual([]);
  });

  it("never merges an already terminal comparison result whose baseline was not frozen or is Source-derived", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(new Date().toISOString());
    // A Run sent before the baseline rule finished with a result still to merge; the worker's
    // redelivery reaches the focused merge (reconcileOperation → the completed Run) only now.
    for (const variant of ["not_frozen", "source_derived"] as const) {
      const now = new Date().toISOString(); const runId = randomUUID(); const sourceItem = randomUUID(); const corpusItemId = randomUUID();
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','feed_entry','Contradicting paper','No effect under stronger controls.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
        [sourceItem, SPACE, OWNER, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
        [corpusItemId, SPACE, PROJECT, sourceItem, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), corpusItemId, SPACE, PROJECT, sourceItem, now],
      );
      if (variant === "source_derived") {
        await db.pool.query(`INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,created_at) VALUES($1,$2,'note',$3,'source_item',$4,$5)`, [randomUUID(), SPACE, understandingId, sourceItem, now]);
      }
      await db.pool.query(`DELETE FROM project_operations WHERE id=$1`, [OPERATION]);
      await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: {}, now, title: "Monitor comparison" });
      await seedSynthesisRun(runId, "succeeded", { workflow_input_json: { project_research: {
        workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", source_item_ids: [sourceItem],
        ...(variant === "source_derived" ? { baseline_note_id: understandingId } : {}),
      } } });
      await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [runId, stageOutput({ comparisons: [
        { source_item_id: sourceItem, stance: "contradicts", detail: "UNMERGED_DETAIL", affected_sections: ["understanding"] },
      ] })]);
      const progress = {
        schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
        research_question: "Does X improve Y?", thread_scope: threadScope,
        agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
        current_stage: "comparison", stage_state: "running", comparison_run_id: runId,
        comparison_source_item_ids: [sourceItem], source_item_ids: [sourceItem], channel_ids: [], checkpoint_ids: [], artifact_ids: [],
        source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
        watermark: { before: null, after: now, overlap_hours: 48 },
      };
      await db.pool.query(`UPDATE project_operations SET progress_json=$4::jsonb, updated_at=$5 WHERE id=$1 AND space_id=$2 AND project_id=$3`, [OPERATION, SPACE, PROJECT, JSON.stringify(progress), now]);
      await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
      const operation = (await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0]!;
      expect(operation.status, variant).not.toBe("completed");
      expect(JSON.stringify(operation.progress_json), variant).toContain(variant === "not_frozen" ? "baseline was not frozen" : "baseline is no longer admissible");
      expect(JSON.stringify(operation.progress_json.comparison_results_json ?? [])).not.toContain("UNMERGED_DETAIL");
      expect((await db.pool.query(`SELECT 1 FROM research_evidence_cards WHERE source_item_id=$1`, [sourceItem])).rows).toEqual([]);
      expect((await db.pool.query(`SELECT 1 FROM inquiry_evidence_signals WHERE space_id=$1 AND corpus_item_id=$2`, [SPACE, corpusItemId])).rows).toEqual([]);
    }
  });

  /**
   * Two comparison batches through the real reconcile entry: batch 1 is staged, `tamper` runs,
   * then batch 2 (under its own admissible frozen baseline) finishes and the stage finalizes.
   */
  async function finalizeAfterStagedBatch(tamper: (run1: string) => Promise<unknown>, finalDb: typeof db.pool = db.pool) {
    const now = new Date().toISOString();
    const items = Array.from({ length: 7 }, () => randomUUID());
    const [batch1, batch2] = [items.slice(0, 6), items.slice(6)];
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(now);
    for (const item of items) {
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','feed_entry','Paper','Detail.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
        [item, SPACE, OWNER, now],
      );
      const corpusItemId = randomUUID();
      await db.pool.query(
        `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
        [corpusItemId, SPACE, PROJECT, item, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), corpusItemId, SPACE, PROJECT, item, now],
      );
    }
    await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: {}, now, title: "Monitor comparison" });
    await db.pool.query(
      `INSERT INTO research_scan_summaries (id,space_id,project_id,workflow_id,operation_id,scan_key,scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,7,7,0,0,$7)`,
      [randomUUID(), SPACE, PROJECT, WORKFLOW, OPERATION, `operation:${OPERATION}`, now],
    );
    const batchRun = async (batch: string[], detail: string) => {
      const runId = randomUUID();
      await seedSynthesisRun(runId, "succeeded", { workflow_input_json: { project_research: {
        workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", baseline_note_id: understandingId, source_item_ids: batch,
      } } });
      await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [runId, stageOutput({
        comparisons: batch.map((item) => ({ source_item_id: item, stance: "contradicts", detail, affected_sections: ["understanding"] })),
      })]);
      return runId;
    };
    const run1 = await batchRun(batch1, "STAGED_BATCH_DETAIL");
    await db.pool.query(
      `UPDATE project_operations SET progress_json = $2::jsonb, updated_at = $3 WHERE id = $1`,
      [OPERATION, JSON.stringify({
        schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
        research_question: "Does X improve Y?", thread_scope: threadScope, agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
        current_stage: "comparison", stage_state: "running", comparison_run_id: run1,
        comparison_source_item_ids: batch1, comparison_pending_source_item_ids: batch2, comparison_results_json: [],
        source_item_ids: items, channel_ids: [], checkpoint_ids: [], artifact_ids: [],
        source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
        watermark: { before: null, after: now, overlap_hours: 48 },
      }), now],
    );
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    expect((await operationState(OPERATION)).comparison_results_json).toHaveLength(6);
    await tamper(run1);
    const run2 = await batchRun(batch2, "FINAL_BATCH_DETAIL");
    await db.pool.query(
      `UPDATE project_operations SET progress_json = jsonb_set(jsonb_set(progress_json, '{comparison_run_id}', to_jsonb($2::text)), '{comparison_pending_source_item_ids}', '[]'::jsonb) WHERE id=$1`,
      [OPERATION, run2],
    );
    await new ProjectResearchOrchestrator(finalDb, CONFIG).reconcileOperation(SPACE, OPERATION);
    return { items, batch1, batch2 };
  }

  it("a generic Project Operation read keeps focused staging progress but withholds the staged comparison text", async () => {
    if (!db.available) return;
    let staged: Record<string, any> | undefined;
    await finalizeAfterStagedBatch(async () => { staged = await new ProjectOperationService(db.pool).get(identity, PROJECT, OPERATION) as Record<string, any>; });
    const progress = staged!.progress_json;
    expect(progress.current_stage).toBe("comparison");
    expect(progress.comparison_pending_source_item_ids).toHaveLength(1);
    // One id-only entry per staged result: the count still renders.
    expect(progress.comparison_results_json).toHaveLength(6);
    expect(Object.keys(progress.comparison_results_json[0])).toEqual(["source_item_id"]);
    expect(progress.comparison_result_run_ids).toBeUndefined();
    expect(JSON.stringify(staged)).not.toContain("STAGED_BATCH_DETAIL");
    expect(JSON.stringify(staged)).not.toContain("contradicts");
    // The stored state is unchanged for the final publication.
    expect(JSON.stringify((await operationState(OPERATION)).comparison_results_json)).toContain("STAGED_BATCH_DETAIL");
  });

  it("the generic Run reads keep a staged focused batch Run's status but withhold its text; the final publication still merges it", async () => {
    if (!db.available) return;
    // A synthesis Run in the same Project is not a comparison and keeps its ordinary read.
    const synthesisRun = randomUUID();
    await seedSynthesisRun(synthesisRun, "succeeded", { workflow_input_json: { project_research: { workflow_id: WORKFLOW, operation_id: OPERATION, stage_key: "synthesis" } } });
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [synthesisRun, stageOutput({ draft: "SYNTHESIS_RUN_OUTPUT" })]);
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [runsModule]);
    __setRunsIdentityForTests(identity);
    const bodies: string[] = [];
    try {
      const { batch1 } = await finalizeAfterStagedBatch(async (run1) => {
        const detailRead = await app.inject({ method: "GET", url: `/api/v1/runs/${run1}` });
        expect(detailRead.statusCode).toBe(200);
        expect(detailRead.json()).toMatchObject({ status: "succeeded", output_json: null, contract_snapshot_json: { workflow_input_json: null } });
        const io = await app.inject({ method: "GET", url: `/api/v1/runs/${run1}/io` });
        expect(io.json()).toMatchObject({ input: null, output: null });
        const list = await app.inject({ method: "GET", url: `/api/v1/runs?project_id=${PROJECT}` });
        expect(list.json().find((run: { id: string }) => run.id === run1)).toMatchObject({ status: "succeeded", output_json: null });
        const trace = await app.inject({ method: "GET", url: `/api/v1/runs/${run1}/trace` });
        bodies.push(detailRead.body, io.body, list.body, trace.body);
        expect(list.body).toContain("SYNTHESIS_RUN_OUTPUT");
      });
      expect((await app.inject({ method: "GET", url: `/api/v1/runs/${synthesisRun}/io` })).body).toContain("SYNTHESIS_RUN_OUTPUT");
      for (const body of bodies) expect(body).not.toContain("STAGED_BATCH_DETAIL");
      // The internal merge read the stored batch: the final publication carries it.
      expect((await db.pool.query(`SELECT comparison_detail FROM research_evidence_cards WHERE source_item_id=$1`, [batch1[0]])).rows[0])
        .toEqual({ comparison_detail: "STAGED_BATCH_DETAIL" });
    } finally {
      await app.close();
    }
  });

  it.each([
    ["staged before each result's Run was recorded", () => db.pool.query(`UPDATE project_operations SET progress_json = progress_json - 'comparison_result_run_ids' WHERE id=$1`, [OPERATION])],
    ["whose Run's baseline was not frozen", (run1: string) => db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{workflow_input_json,project_research,baseline_note_id}' WHERE id=$1`, [run1])],
  ])("the final focused publication rechecks every staged batch: a staged result %s is refused and requeued, nothing is published", async (_label, tamper) => {
    if (!db.available) return;
    const { items, batch1 } = await finalizeAfterStagedBatch(tamper);
    const operation = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(operation.status).toBe("failed");
    expect(operation.progress_json.error?.message).toContain("could not be re-verified");
    // Only the refused batch leaves the staged results; it goes back to be compared again.
    expect(operation.progress_json.comparison_results_json.map((c: { source_item_id: string }) => c.source_item_id)).not.toEqual(expect.arrayContaining(batch1));
    expect(operation.progress_json.comparison_pending_source_item_ids).toEqual(expect.arrayContaining(batch1));
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM research_evidence_cards WHERE source_item_id=ANY($1::text[])`, [items])).rows[0].n).toBe(0);
    expect(JSON.stringify((await db.pool.query(`SELECT comparisons_json FROM research_scan_summaries WHERE operation_id=$1`, [OPERATION])).rows[0].comparisons_json)).not.toContain("STAGED_BATCH_DETAIL");
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM inquiry_evidence_signals WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT])).rows[0].n).toBe(0);
  });

  /**
   * Runs `interleave` once, just after the final publication has observed the
   * staged results and is rechecking batch 1's Run (outside any lock), so a
   * concurrent writer lands between that observation and the locked write.
   */
  async function finalizeWithInterleavedWriter(interleave: (query: (text: string, params?: unknown[]) => Promise<unknown>) => Promise<void>) {
    let run1: string | null = null;
    let fired = false;
    // The pass runs in its own transaction; the write lands on that same client,
    // after the unlocked observation and before the locked recheck.
    const intercept = <T extends object>(target: T, client: boolean): T => new Proxy(target, {
      get(inner, prop) {
        const value = Reflect.get(inner, prop, inner);
        if (prop === "connect" && !client) return async () => intercept(await (inner as typeof db.pool).connect(), true);
        if (prop === "query") {
          return async (...args: unknown[]) => {
            const [text, params] = args as [unknown, unknown[] | undefined];
            if (client && !fired && run1 && typeof text === "string" && params?.[0] === run1
              && /^SELECT contract_snapshot_json FROM runs WHERE id=\$1/.test(text.trim())) {
              fired = true;
              await interleave((sql, values) => (inner as typeof db.pool).query(sql, values));
            }
            return (value as (...a: unknown[]) => unknown).apply(inner, args);
          };
        }
        return typeof value === "function" ? value.bind(inner) : value;
      },
    });
    // Batch 1's frozen baseline is refused, so the final publication takes the refusal branch.
    const seeded = await finalizeAfterStagedBatch(async (staged) => {
      run1 = staged;
      await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{workflow_input_json,project_research,baseline_note_id}' WHERE id=$1`, [staged]);
    }, intercept(db.pool, false));
    expect(fired).toBe(true);
    return seeded;
  }

  it("a refused final publication neither requeues nor fails over a newer comparison Run queued after it observed the staged batch", async () => {
    if (!db.available) return;
    const newerRun = randomUUID();
    await seedSynthesisRun(newerRun, "queued", { workflow_input_json: { project_research: { workflow_id: WORKFLOW, operation_id: OPERATION, stage_key: "monitor_compare" } } });
    const { items, batch1 } = await finalizeWithInterleavedWriter(async (query) => {
      await query(`UPDATE project_operations SET progress_json = jsonb_set(progress_json, '{comparison_run_id}', to_jsonb($2::text)) WHERE id=$1`, [OPERATION, newerRun]);
    });
    const operation = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(operation.status).not.toBe("failed");
    expect(operation.progress_json).toMatchObject({ current_stage: "comparison", comparison_run_id: newerRun, comparison_pending_source_item_ids: [] });
    expect(operation.progress_json.error).toBeUndefined();
    expect(operation.progress_json.comparison_results_json.map((c: { source_item_id: string }) => c.source_item_id)).toEqual(expect.arrayContaining(batch1));
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM research_evidence_cards WHERE source_item_id=ANY($1::text[])`, [items])).rows[0].n).toBe(0);
  });

  it("an error after a comparison batch was staged does not fail an operation now governed by another execution", async () => {
    if (!db.available) return;
    const { items } = await finalizeWithInterleavedWriter(async (query) => {
      await query(
        `UPDATE project_operations SET current_execution_id = (
           SELECT id FROM workflow_executions WHERE space_id=$2 AND id IS DISTINCT FROM project_operations.current_execution_id
            ORDER BY created_at LIMIT 1)
          WHERE id=$1`,
        [OPERATION, SPACE],
      );
      throw new Error("finalize read failed after staging");
    });
    const operation = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(operation.status).not.toBe("failed");
    expect(operation.progress_json).toMatchObject({ current_stage: "comparison", comparison_run_id: null });
    expect(operation.progress_json.error).toBeUndefined();
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM research_evidence_cards WHERE source_item_id=ANY($1::text[])`, [items])).rows[0].n).toBe(0);
  });

  it("stops the comparison stage and names the missing role when the project has no baseline", async () => {
    if (!db.available) return;
    // The baseline is `notes.project_role`, not the title. A project with no
    // baseline note stops the stage and names the missing role. The papers
    // stay queued until a note is given the role. Do not compare against an
    // empty string and report nothing.
    const now = new Date().toISOString();
    const items = Array.from({ length: 2 }, () => randomUUID());
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(now);
    // The note exists and still has its title. Only the role is absent.
    // A rename must not drop the baseline without saying so.
    await db.pool.query(`UPDATE notes SET project_role=NULL, role_project_id=NULL WHERE object_id=$1`, [understandingId]);
    for (const item of items) {
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','feed_entry','Paper','Detail.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
        [item, SPACE, OWNER, now],
      );
      const corpusItemId = randomUUID();
      await db.pool.query(
        `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
        [corpusItemId, SPACE, PROJECT, item, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), corpusItemId, SPACE, PROJECT, item, now],
      );
    }
    await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: {}, now, title: "Monitor comparison" });
    await db.pool.query(
      `INSERT INTO research_scan_summaries (id,space_id,project_id,workflow_id,operation_id,scan_key,scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,2,2,0,0,$7)`,
      [randomUUID(), SPACE, PROJECT, WORKFLOW, OPERATION, `operation:${OPERATION}`, now],
    );
    await db.pool.query(
      `UPDATE project_operations SET progress_json = $4::jsonb, updated_at = $5 WHERE id = $1 AND space_id = $2 AND project_id = $3`,
      [OPERATION, SPACE, PROJECT, JSON.stringify({
        schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
        research_question: "Does X improve Y?", thread_scope: threadScope,
        agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
        current_stage: "comparison", stage_state: "running", comparison_run_id: null,
        comparison_source_item_ids: [], comparison_pending_source_item_ids: items, comparison_results_json: [],
        source_item_ids: items, channel_ids: [], checkpoint_ids: [], artifact_ids: [],
        source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
        watermark: { before: null, after: now, overlap_hours: 48 },
      }), now],
    );

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);

    const state = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(state.progress_json.comparison_missing_baseline_role).toBe("understanding");
    // No run was queued, and the papers were not consumed — the stage is
    // waiting, not finished. Do not finalize here. That would look like a
    // successful scan that found nothing.
    expect(state.progress_json.comparison_run_id).toBeNull();
    expect(state.progress_json.comparison_pending_source_item_ids).toEqual(items);
    expect(state).toMatchObject({ status: "active", progress_json: { current_stage: "comparison" } });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM research_evidence_cards WHERE source_item_id=ANY($1::text[])`, [items])).rows[0].n).toBe(0);

    // Giving a note the role releases the stage: the same reconcile now queues.
    await db.pool.query(
      `UPDATE notes SET project_role='understanding', role_project_id=$2 WHERE object_id=$1`,
      [understandingId, PROJECT],
    );
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const resumed = (await db.pool.query(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(resumed.progress_json.comparison_run_id).toBeTruthy();
    expect(resumed.progress_json.comparison_missing_baseline_role).toBeUndefined();
  });

  it("compares a large paper set in multiple batches, accumulating results until the last batch completes", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    // COMPARISON_BATCH_SIZE is 6 — 7 papers forces a second batch. Models
    // drop or invent ids as the list grows. Do not send the whole set as one
    // structured-output call.
    const items = Array.from({ length: 7 }, () => randomUUID());
    const [batch1, batch2] = [items.slice(0, 6), items.slice(6)];
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(now);
    for (const item of items) {
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','feed_entry','Paper','Detail.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
        [item, SPACE, OWNER, now],
      );
      const corpusItemId = randomUUID();
      await db.pool.query(
        `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
        [corpusItemId, SPACE, PROJECT, item, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), corpusItemId, SPACE, PROJECT, item, now],
      );
    }
    await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: {}, now, title: "Monitor comparison" });
    await db.pool.query(
      `INSERT INTO research_scan_summaries (id,space_id,project_id,workflow_id,operation_id,scan_key,scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,7,7,0,0,$7)`,
      [randomUUID(), SPACE, PROJECT, WORKFLOW, OPERATION, `operation:${OPERATION}`, now],
    );
    const run1 = randomUUID();
    await seedSynthesisRun(run1, "succeeded", { workflow_input_json: { project_research: {
      workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", baseline_note_id: understandingId, source_item_ids: batch1,
    } } });
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [run1, stageOutput({
      comparisons: batch1.map((item) => ({ source_item_id: item, stance: "supports", detail: "Replicates the effect.", affected_sections: ["understanding"] })),
    })]);
    const progress = {
      schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
      research_question: "Does X improve Y?", thread_scope: threadScope,
      agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
      current_stage: "comparison", stage_state: "running", comparison_run_id: run1,
      comparison_source_item_ids: batch1, comparison_pending_source_item_ids: batch2, comparison_results_json: [],
      source_item_ids: items, channel_ids: [], checkpoint_ids: [], artifact_ids: [],
      source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
      watermark: { before: null, after: now, overlap_hours: 48 },
    };
    await db.pool.query(
      `UPDATE project_operations SET progress_json = $4::jsonb, updated_at = $5 WHERE id = $1 AND space_id = $2 AND project_id = $3`,
      [OPERATION, SPACE, PROJECT, JSON.stringify(progress), now],
    );

    // First batch completes: results accumulate, but the operation must stay
    // in "comparison" — batch 2 hasn't run yet — with nothing persisted to
    // the scan summary or notebook.
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const afterFirstBatch = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(afterFirstBatch).toMatchObject({ status: "active", progress_json: { current_stage: "comparison" } });
    expect(afterFirstBatch.progress_json.comparison_run_id).toBeNull();
    expect(afterFirstBatch.progress_json.comparison_pending_source_item_ids).toEqual(batch2);
    expect(afterFirstBatch.progress_json.comparison_results_json).toHaveLength(6);
    expect((await db.pool.query(`SELECT comparisons_json FROM research_scan_summaries WHERE operation_id=$1`, [OPERATION])).rows[0].comparisons_json).toEqual([]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM research_evidence_cards WHERE source_item_id=ANY($1::text[])`, [items])).rows[0].n).toBe(0);

    // Second (final) batch completes: everything accumulated across both
    // batches is persisted together, exactly once.
    const run2 = randomUUID();
    await seedSynthesisRun(run2, "succeeded", { workflow_input_json: { project_research: {
      workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", baseline_note_id: understandingId, source_item_ids: batch2,
    } } });
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [run2, stageOutput({
      comparisons: batch2.map((item) => ({ source_item_id: item, stance: "contradicts", detail: "No effect under stronger controls.", affected_sections: ["understanding"] })),
    })]);
    // Simulates queueComparison having dequeued batch 2: it is the run in
    // flight now, and nothing is left pending behind it.
    await db.pool.query(
      `UPDATE project_operations
          SET progress_json = jsonb_set(jsonb_set(progress_json, '{comparison_run_id}', to_jsonb($2::text)), '{comparison_pending_source_item_ids}', '[]'::jsonb)
        WHERE id=$1`,
      [OPERATION, run2],
    );
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const final = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(final).toMatchObject({ status: "completed", progress_json: { current_stage: "complete", monitoring_active: true } });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM research_evidence_cards WHERE source_item_id=ANY($1::text[])`, [items])).rows[0].n).toBe(7);
    const scan = (await db.pool.query(`SELECT supports_count,contradicts_count,comparisons_json FROM research_scan_summaries WHERE operation_id=$1`, [OPERATION])).rows[0];
    expect(scan).toMatchObject({ supports_count: 6, contradicts_count: 1 });
    expect(scan.comparisons_json).toHaveLength(7);
    // The notebook is untouched — the batch-2 contradiction instead raises an Evidence Signal.
    const section = (await db.pool.query(`SELECT version FROM notes WHERE object_id=$1`, [understandingId])).rows[0];
    expect(section).toMatchObject({ version: 1 });
    expect(await latestRefs(understandingId)).toEqual([]);
    const signal = (await db.pool.query<{ classification: string }>(
      `SELECT classification FROM inquiry_evidence_signals
        WHERE space_id=$1 AND project_id=$2 AND classification='contradicts'`,
      [SPACE, PROJECT],
    )).rows[0];
    expect(signal).toEqual({ classification: "contradicts" });
  });

  it("retrying a failed comparison batch resumes instead of discarding earlier batches' results", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    // Same 7-paper/2-batch shape as the "multiple batches" test above, but
    // batch 2 (the run in flight) failed — e.g. the model returned a
    // duplicate/invented source_item_id (parseMonitorComparisons throws,
    // see monitorComparisonService.ts) — while batch 1 already succeeded.
    const items = Array.from({ length: 7 }, () => randomUUID());
    const [batch1, batch2] = [items.slice(0, 6), items.slice(6)];
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    await seedUnderstandingNote(now);
    for (const item of items) {
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','feed_entry','Paper','Detail.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
        [item, SPACE, OWNER, now],
      );
      const corpusItemId = randomUUID();
      await db.pool.query(
        `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
        [corpusItemId, SPACE, PROJECT, item, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), corpusItemId, SPACE, PROJECT, item, now],
      );
    }
    const batch1Results = batch1.map((item) => ({ source_item_id: item, stance: "supports", detail: "Replicates the effect.", affected_sections: ["understanding"] }));
    const progress = {
      schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
      research_question: "Does X improve Y?", thread_scope: threadScope,
      agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
      current_stage: "failed", failed_stage: "comparison", stage_state: "failed",
      comparison_run_id: "stale-failed-run-id", comparison_source_item_ids: batch2,
      comparison_pending_source_item_ids: [], comparison_results_json: batch1Results,
      source_item_ids: items, channel_ids: [], checkpoint_ids: [], artifact_ids: [],
      source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
      watermark: { before: null, after: now, overlap_hours: 48 },
      error: { code: "research_operation_failed", message: "Monitoring comparison returned an unexpected or duplicate source_item_id", at: now },
    };
    await db.pool.query(
      `INSERT INTO project_operations (id, space_id, project_id, kind, title, status, created_by_user_id, progress_json, created_at, updated_at)
       VALUES ($1,$2,$3,'research','Monitor comparison','failed',$4,$5::jsonb,$6,$6)`,
      [OPERATION, SPACE, PROJECT, OWNER, JSON.stringify(progress), now],
    );
    await db.pool.query(
      `INSERT INTO research_scan_summaries (id,space_id,project_id,workflow_id,operation_id,scan_key,scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,7,7,0,0,$7)`,
      [randomUUID(), SPACE, PROJECT, WORKFLOW, OPERATION, `operation:${OPERATION}`, now],
    );

    await new ProjectResearchOrchestrator(db.pool, CONFIG).retryFailedOperation(identity, PROJECT, OPERATION);

    const after = (await db.pool.query<{
      status: string;
      progress_json: {
        current_stage?: string; stage_state?: string; failed_stage?: string;
        comparison_run_id?: string | null; comparison_pending_source_item_ids?: string[];
        comparison_results_json?: unknown[];
      };
    }>(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0]!;
    expect(after.status).toBe("active");
    expect(after.progress_json.current_stage).toBe("comparison");
    expect(after.progress_json.stage_state).toBe("running");
    expect(after.progress_json.failed_stage).toBeUndefined();
    // Batch 2 (the one that failed) was re-queued as a fresh run, not left
    // stuck on the stale, now-abandoned run id.
    expect(after.progress_json.comparison_run_id).toBeTruthy();
    expect(after.progress_json.comparison_run_id).not.toBe("stale-failed-run-id");
    expect(after.progress_json.comparison_pending_source_item_ids).toEqual([]);
    // Batch 1's already-accumulated results survive the retry. Do not wipe
    // comparison_results_json on a retry. That discards real output over one
    // bad batch.
    expect(after.progress_json.comparison_results_json).toEqual(batch1Results);

    const run = await db.pool.query<{ status: string; contract_snapshot_json: { workflow_input_json?: { project_research?: { source_item_ids?: string[] } } } }>(
      `SELECT status, contract_snapshot_json FROM runs WHERE id=$1 AND space_id=$2`,
      [after.progress_json.comparison_run_id, SPACE],
    );
    expect(run.rows[0]?.status).toBe("queued");
    expect(run.rows[0]?.contract_snapshot_json.workflow_input_json?.project_research?.source_item_ids).toEqual(batch2);
  });

  it("salvages the matched entries from a batch, retries only the unmatched papers one at a time, and drops a paper that still doesn't match its solo retry", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    const items = Array.from({ length: 6 }, () => randomUUID());
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(now);
    for (const item of items) {
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','feed_entry','Paper','Detail.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
        [item, SPACE, OWNER, now],
      );
      const corpusItemId = randomUUID();
      await db.pool.query(
        `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
        [corpusItemId, SPACE, PROJECT, item, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), corpusItemId, SPACE, PROJECT, item, now],
      );
    }
    const progress = {
      schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
      research_question: "Does X improve Y?", thread_scope: threadScope,
      agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
      current_stage: "comparison", stage_state: "running",
      comparison_run_id: "run-1", comparison_source_item_ids: items,
      comparison_pending_source_item_ids: [], comparison_results_json: [],
      source_item_ids: items, channel_ids: [], checkpoint_ids: [], artifact_ids: [],
      source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
      watermark: { before: null, after: now, overlap_hours: 48 },
    };
    await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: progress, now, title: "Monitor comparison" });
    await db.pool.query(
      `INSERT INTO research_scan_summaries (id,space_id,project_id,workflow_id,operation_id,scan_key,scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,6,6,0,0,$7)`,
      [randomUUID(), SPACE, PROJECT, WORKFLOW, OPERATION, `operation:${OPERATION}`, now],
    );
    await seedSynthesisRun("run-1", "succeeded", { workflow_input_json: { project_research: {
      workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", baseline_note_id: understandingId, source_item_ids: items,
    } } });
    // 4 valid matches; item[4] gets a structurally invalid entry (stance
    // outside the enum); item[5] is simply missing from the response —
    // both must be salvaged as "retry solo", not sunk with the whole batch.
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, ["run-1", stageOutput({
      comparisons: [
        ...items.slice(0, 4).map((item) => ({ source_item_id: item, stance: "supports", detail: "Replicates the effect.", affected_sections: ["understanding"] })),
        { source_item_id: items[4], stance: "maybe", detail: "Invalid stance value.", affected_sections: ["understanding"] },
      ],
    })]);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const afterBatch = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(afterBatch).toMatchObject({ status: "active", progress_json: { current_stage: "comparison" } });
    expect(afterBatch.progress_json.comparison_run_id).toBeNull();
    expect(afterBatch.progress_json.comparison_results_json).toHaveLength(4);
    expect(afterBatch.progress_json.comparison_failed_source_item_ids).toEqual([items[4], items[5]]);

    // Reconciling again with no run in flight dispatches the next chunk —
    // now the failed db.pool, one paper at a time.
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const soloQueued = (await db.pool.query(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0].progress_json;
    const soloRunId = soloQueued.comparison_run_id;
    expect(soloRunId).toBeTruthy();
    expect(soloQueued.comparison_source_item_ids).toEqual([items[4]]);
    expect(soloQueued.comparison_failed_source_item_ids).toEqual([items[5]]);
    // The solo retry is a bounded ProviderTask Run the worker performs. Its
    // finalization settles the pass node delegating to it; the nudge the
    // worker queues is the terminal hook.
    replyWithStructuredOutput({
      comparisons: [{ source_item_id: items[4], stance: "contradicts", detail: "Solo retry succeeded.", affected_sections: ["understanding"] }],
    });
    await performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: OWNER, runId: soloRunId });
    const soloRun = (await db.pool.query<{
      execution_kind: string; status: string; agent_id: string | null; runtime_profile_id: string | null; model_provider_id: string | null;
      output_json: unknown;
      contract_snapshot_json: { workflow_input_json?: { project_research?: { source_item_ids?: string[] } } };
    }>(
      `SELECT execution_kind,status,agent_id,runtime_profile_id,model_provider_id,output_json,contract_snapshot_json FROM runs WHERE id=$1`,
      [soloRunId],
    )).rows[0]!;
    expect(soloRun).toMatchObject({
      execution_kind: "provider_task", status: "succeeded", agent_id: null, runtime_profile_id: null, model_provider_id: PROVIDER,
    });
    expect(soloRun.contract_snapshot_json.workflow_input_json?.project_research?.source_item_ids).toEqual([items[4]]);
    expect(soloRun.output_json).toMatchObject({
      schema_version: "run_output.v1",
      result: { comparisons: [expect.objectContaining({ source_item_id: items[4], stance: "contradicts" })] },
    });
    expect((await db.pool.query(`SELECT outcome_status FROM run_evaluations WHERE run_id=$1`, [soloRunId])).rows)
      .toEqual([{ outcome_status: "passed" }]);
    await nudgeTerminalRun(soloRunId);
    // The nudge closes the pass that delegated to the solo Run; the next
    // reconcile (the periodic nudger in production) opens the pass that
    // dispatches the remaining paper.
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const soloExecutions = await db.pool.query<{ status: string }>(
      `SELECT status FROM workflow_executions
        WHERE space_id=$1 AND research_operation_id=$2
        ORDER BY created_at`,
      [SPACE, OPERATION],
    );
    expect(soloExecutions.rows.length).toBeGreaterThan(1);
    expect(soloExecutions.rows.at(-1)?.status).not.toBe("failed");
    const afterSoloSuccess = (await db.pool.query(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0].progress_json;
    expect(afterSoloSuccess.comparison_results_json).toHaveLength(5);
    expect(afterSoloSuccess.comparison_failed_source_item_ids).toEqual([]);
    expect(afterSoloSuccess.comparison_source_item_ids).toEqual([items[5]]);

    // The bounded apply chain immediately dispatches item[5]'s solo retry.
    // Have it fail again — a paper that still doesn't match after its solo
    // retry is dropped for good, not requeued into another loop.
    const secondSoloRunId = afterSoloSuccess.comparison_run_id;
    expect(secondSoloRunId).toBeTruthy();
    replyWithStructuredOutput({ comparisons: [] });
    await performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: OWNER, runId: secondSoloRunId });
    await nudgeTerminalRun(secondSoloRunId);
    const final = (await db.pool.query(`SELECT status,progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0];
    expect(final).toMatchObject({ status: "completed", progress_json: { current_stage: "complete", monitoring_active: true } });
    expect(final.progress_json.comparison_pending_source_item_ids).toEqual([]);
    expect(final.progress_json.comparison_failed_source_item_ids).toEqual([]);
    const scan = (await db.pool.query(`SELECT comparisons_json FROM research_scan_summaries WHERE operation_id=$1`, [OPERATION])).rows[0];
    expect(scan.comparisons_json).toHaveLength(5);
    const cards = await db.pool.query(`SELECT source_item_id FROM research_evidence_cards WHERE source_item_id=ANY($1::text[])`, [items]);
    expect(cards.rows.map((row) => row.source_item_id).sort()).toEqual(items.slice(0, 5).sort());
  });

  it("drops to one-at-a-time for every remaining paper once a whole batch matches nothing", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    const items = Array.from({ length: 12 }, () => randomUUID());
    const [batch1, rest] = [items.slice(0, 6), items.slice(6)];
    await db.pool.query(`UPDATE project_research_workflows SET current_stage='comparison' WHERE object_id=$1`, [WORKFLOW]);
    const understandingId = await seedUnderstandingNote(now);
    for (const item of items) {
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,item_type,title,excerpt,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','feed_entry','Paper','Detail.',$4,$4,'excerpt_saved','summary_only',$4,$4)`,
        [item, SPACE, OWNER, now],
      );
      const corpusItemId = randomUUID();
      await db.pool.query(
        `INSERT INTO project_corpus_items (id,space_id,project_id,source_item_id,role,status,triage_status,triage_confirmed_by_user,read_status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'candidate','active','relevant',true,'unread',$5,$5)`,
        [corpusItemId, SPACE, PROJECT, item, now],
      );
      await db.pool.query(
        `INSERT INTO project_corpus_item_sources (id,corpus_item_id,space_id,project_id,source_item_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), corpusItemId, SPACE, PROJECT, item, now],
      );
    }
    const progress = {
      schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
      research_question: "Does X improve Y?", thread_scope: threadScope,
      agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE,
      current_stage: "comparison", stage_state: "running",
      comparison_run_id: "run-1", comparison_source_item_ids: batch1,
      comparison_pending_source_item_ids: rest, comparison_results_json: [],
      source_item_ids: items, channel_ids: [], checkpoint_ids: [], artifact_ids: [],
      source_backfill_plan_ids: [], source_backfill_plan_id: null, partial: false, monitoring_active: false,
      watermark: { before: null, after: now, overlap_hours: 48 },
    };
    await seedResearchOperation(db.pool, { id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, progress: progress, now, title: "Monitor comparison" });
    await db.pool.query(
      `INSERT INTO research_scan_summaries (id,space_id,project_id,workflow_id,operation_id,scan_key,scanned_at,new_item_count,relevant_count,maybe_count,excluded_count,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,12,12,0,0,$7)`,
      [randomUUID(), SPACE, PROJECT, WORKFLOW, OPERATION, `operation:${OPERATION}`, now],
    );
    await seedSynthesisRun("run-1", "succeeded", { workflow_input_json: { project_research: {
      workflow_id: WORKFLOW, operation_id: OPERATION, run_kind: "incremental", stage_key: "monitor_compare", baseline_note_id: understandingId, source_item_ids: batch1,
    } } });
    // Every entry is fabricated — none of batch1's real ids appear anywhere
    // in the response. The run returned comparisons for papers that were
    // never sent and do not exist.
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, ["run-1", stageOutput({
      comparisons: [
        { source_item_id: randomUUID(), stance: "supports", detail: "Fabricated paper unrelated to this batch.", affected_sections: ["understanding"] },
      ],
    })]);

    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const afterZeroMatch = (await db.pool.query(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0].progress_json;
    expect(afterZeroMatch.comparison_degraded).toBe(true);
    expect(afterZeroMatch.comparison_failed_source_item_ids).toEqual(batch1);
    expect(afterZeroMatch.comparison_pending_source_item_ids).toEqual(rest);
    expect(afterZeroMatch.comparison_results_json).toEqual([]);

    // The next dispatch pulls from the (still non-empty) pending db.pool, but
    // degraded mode forces it to a single paper, not another 6-paper batch.
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileOperation(SPACE, OPERATION);
    const nextDispatch = (await db.pool.query(`SELECT progress_json FROM project_operations WHERE id=$1`, [OPERATION])).rows[0].progress_json;
    expect(nextDispatch.comparison_source_item_ids).toEqual([rest[0]]);
    expect(nextDispatch.comparison_pending_source_item_ids).toEqual(rest.slice(1));
  });

  it("performs queued synthesis and critique as bounded ProviderTask Runs and builds the report from the materialized archive", async () => {
    if (!db.available) return;
    await seedRelevantCorpusItem(db.pool, { space: SPACE, project: PROJECT, owner: OWNER });
    const operationId = await seedFailedSynthesisOperation(db.pool, identity, {
      project: PROJECT, workflow: WORKFLOW, researchQuestion: "Does X improve Y?", threadScope, previousRunId: null,
      // The pass coordinator Run still names the managed research Agent.
      agentId: AGENT,
    });
    const orchestrator = new ProjectResearchOrchestrator(db.pool, CONFIG);
    await orchestrator.retryFailedOperation(identity, PROJECT, operationId);
    const synthesisRunId = (await operationState(operationId)).synthesis_run_id as string;
    expect((await db.pool.query(
      `SELECT execution_kind,status,agent_id,runtime_profile_id,capability_id,contract_snapshot_json FROM runs WHERE id=$1`,
      [synthesisRunId],
    )).rows[0]).toMatchObject({
      execution_kind: "provider_task", status: "queued", agent_id: null, runtime_profile_id: null,
      capability_id: "research.brief_synthesize",
      contract_snapshot_json: {
        required_outputs_json: { artifact_types: ["research_report.archive.v1"] },
        route_hints_json: { provider_id: PROVIDER, stage: "synthesis" },
        workflow_input_json: { project_research: { operation_id: operationId, stage_key: "synthesis" } },
      },
    });

    // Synthesis: the declared archive is materialized by the canonical
    // materializer, named in the Run's output, and verified downstream.
    replyWithStructuredOutput({
      status: "succeeded",
      artifacts: [{ title: "Research report", artifact_type: "research_report.archive.v1", mime_type: "application/json", content: report }],
    });
    await performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: OWNER, runId: synthesisRunId });
    const synthesisRun = (await db.pool.query<{ status: string; output_json: { result?: { materialization?: Array<{ kind: string; status: string; artifact_id?: string }> } } }>(
      `SELECT status,output_json FROM runs WHERE id=$1`, [synthesisRunId],
    )).rows[0]!;
    expect(synthesisRun.status).toBe("succeeded");
    expect(synthesisRun.output_json.result?.materialization).toEqual([
      expect.objectContaining({ kind: "artifact", status: "succeeded", artifact_id: expect.any(String) }),
    ]);
    const archiveId = synthesisRun.output_json.result!.materialization![0]!.artifact_id!;
    expect((await db.pool.query(`SELECT run_id,project_id,artifact_type FROM artifacts WHERE id=$1`, [archiveId])).rows[0])
      .toEqual({ run_id: synthesisRunId, project_id: PROJECT, artifact_type: "research_report.archive.v1" });
    expect((await db.pool.query(
      `SELECT status FROM run_events WHERE run_id=$1 AND event_type='artifact_ingested' AND artifact_id=$2`, [synthesisRunId, archiveId],
    )).rows).toEqual([{ status: "succeeded" }]);
    expect((await db.pool.query(`SELECT outcome_status FROM run_evaluations WHERE run_id=$1`, [synthesisRunId])).rows)
      .toEqual([{ outcome_status: "passed" }]);
    await nudgeTerminalRun(synthesisRunId);

    // The validated draft is staged and the critique is admitted the same way.
    const staged = await operationState(operationId);
    expect(staged).toMatchObject({
      current_stage: "synthesis",
      synthesis_critique: { status: "queued", report_run_id: synthesisRunId, archive_artifact_id: archiveId },
    });
    const critiqueRunId = (staged.synthesis_critique as { run_id: string }).run_id;
    expect((await db.pool.query(`SELECT execution_kind,status,capability_id,contract_snapshot_json FROM runs WHERE id=$1`, [critiqueRunId])).rows[0])
      .toMatchObject({
        execution_kind: "provider_task", status: "queued", capability_id: "research.brief_synthesize",
        contract_snapshot_json: { workflow_input_json: { project_research: { stage_key: "synthesis_critique", report_run_id: synthesisRunId } } },
      });
    expect((await db.pool.query(`SELECT job_type FROM jobs WHERE payload_json->>'run_id'=$1`, [critiqueRunId])).rows)
      .toEqual([{ job_type: "provider_task_run" }]);

    replyWithStructuredOutput({ verdict: "pass", issues: [] });
    await performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: OWNER, runId: critiqueRunId });
    await nudgeTerminalRun(critiqueRunId);

    expect(await operationState(operationId)).toMatchObject({ current_stage: "idea_review", synthesis_critique: { status: "completed" } });
    expect((await db.pool.query(`SELECT synthesis_run_id FROM project_research_reports WHERE operation_id=$1`, [operationId])).rows)
      .toEqual([{ synthesis_run_id: synthesisRunId }]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM artifacts WHERE run_id=$1 AND artifact_type='research_critique'`, [critiqueRunId])).rows[0].n)
      .toBe(1);
    // No stage manufactured an Agent: every stage Run is a ProviderTask Run.
    expect((await db.pool.query(
      `SELECT DISTINCT execution_kind FROM runs WHERE capability_id='research.brief_synthesize'`,
    )).rows).toEqual([{ execution_kind: "provider_task" }]);
  });

  it("retries a failing stage on its own job, then fails the operation with the Run's error, and an operation retry admits a fresh Run", async () => {
    if (!db.available) return;
    await seedRelevantCorpusItem(db.pool, { space: SPACE, project: PROJECT, owner: OWNER });
    const operationId = await seedFailedSynthesisOperation(db.pool, identity, {
      project: PROJECT, workflow: WORKFLOW, researchQuestion: "Does X improve Y?", threadScope, previousRunId: null,
      // The pass coordinator Run still names the managed research Agent.
      agentId: AGENT,
    });
    const orchestrator = new ProjectResearchOrchestrator(db.pool, CONFIG);
    await orchestrator.retryFailedOperation(identity, PROJECT, operationId);
    const failingRunId = (await operationState(operationId)).synthesis_run_id as string;

    replyWithProviderFailure();
    // With attempts left the job throws for its next attempt; the Run stays
    // live and the operation keeps waiting on it.
    await expect(performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: OWNER, runId: failingRunId, attempts: 1, maxAttempts: 2 }))
      .rejects.toThrow();
    expect((await db.pool.query(`SELECT status FROM runs WHERE id=$1`, [failingRunId])).rows[0]).toEqual({ status: "running" });
    await orchestrator.reconcileOperation(SPACE, operationId);
    expect((await db.pool.query(`SELECT status FROM project_operations WHERE id=$1`, [operationId])).rows[0]).toEqual({ status: "active" });
    expect(await operationState(operationId)).toMatchObject({ current_stage: "synthesis", synthesis_run_id: failingRunId });

    // The last attempt settles the Run failed, and the operation fails with
    // the Run's own error as its retryable cause.
    await performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: OWNER, runId: failingRunId, attempts: 2, maxAttempts: 2 });
    const failedRun = (await db.pool.query<{ status: string; error_json: { error_code?: string } }>(
      `SELECT status,error_json FROM runs WHERE id=$1`, [failingRunId],
    )).rows[0]!;
    expect(failedRun.status).toBe("failed");
    expect(failedRun.error_json.error_code).toBeTruthy();
    await nudgeTerminalRun(failingRunId);
    const failed = (await db.pool.query<{ status: string; progress_json: { failed_stage?: string; error?: { code?: string; diagnostics?: { run_id?: string } } } }>(
      `SELECT status,progress_json FROM project_operations WHERE id=$1`, [operationId],
    )).rows[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.progress_json.failed_stage).toBe("synthesis");
    expect(failed.progress_json.error).toMatchObject({ code: failedRun.error_json.error_code, diagnostics: { run_id: failingRunId } });

    await orchestrator.retryFailedOperation(identity, PROJECT, operationId);
    const retriedRunId = (await operationState(operationId)).synthesis_run_id as string;
    expect(retriedRunId).not.toBe(failingRunId);
    expect((await db.pool.query(`SELECT id,status,execution_kind FROM runs WHERE id=ANY($1::varchar[]) ORDER BY created_at`, [[failingRunId, retriedRunId]])).rows)
      .toEqual([
        { id: failingRunId, status: "failed", execution_kind: "provider_task" },
        { id: retriedRunId, status: "queued", execution_kind: "provider_task" },
      ]);
  });

  it("publishes nothing for a stage Run cancelled while its provider was answering", async () => {
    if (!db.available) return;
    await seedRelevantCorpusItem(db.pool, { space: SPACE, project: PROJECT, owner: OWNER });
    const operationId = await seedFailedSynthesisOperation(db.pool, identity, {
      project: PROJECT, workflow: WORKFLOW, researchQuestion: "Does X improve Y?", threadScope, previousRunId: null,
      agentId: AGENT,
    });
    await new ProjectResearchOrchestrator(db.pool, CONFIG).retryFailedOperation(identity, PROJECT, operationId);
    const runId = (await operationState(operationId)).synthesis_run_id as string;
    __setProviderHttpClientForTests({
      fetch: async () => {
        // The person stops the operation while the provider is answering.
        await db.pool.query(`UPDATE runs SET status='cancelled', ended_at=now(), updated_at=now() WHERE id=$1`, [runId]);
        return openAiChatResponse({
          choices: [{ message: { content: JSON.stringify({
            status: "succeeded",
            artifacts: [{ title: "Research report", artifact_type: "research_report.archive.v1", mime_type: "application/json", content: report }],
          }) } }],
          model: "test-model",
          usage: {},
        });
      },
    });
    await performQueuedProviderTask(CONFIG, { spaceId: SPACE, userId: OWNER, runId });
    expect((await db.pool.query(`SELECT status FROM runs WHERE id=$1`, [runId])).rows[0]).toEqual({ status: "cancelled" });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM artifacts WHERE run_id=$1`, [runId])).rows[0].n).toBe(0);
  });

  it("applies ad-hoc notebook ops on run completion and degrades to a labeled append after a conflict", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    const understandingId = await seedUnderstandingNote(now, {
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Old claim" }] }, { type: "paragraph", content: [{ type: "text", text: "Kept block" }] }] },
      plainText: "Old claim\n\nKept block",
      version: 3,
    });
    const adhocContract = (baseVersion: number) => ({ route_hints_json: { owner_domain: 'projectResearch', stage: 'research_adhoc', provider_id: PROVIDER, model: 'test-model' }, workflow_input_json: { research_adhoc: {
      note_id: understandingId, base_version: baseVersion, source_item_ids: [], note_source_connection_ids: [],
    } } });
    const output = canonicalRunOutput({
      success: true,
      outputText: "",
      outputJson: { notebook_update: { refs: ["source-9"], ops: [
        { op: "replace", index: 0, count: 1, markdown: "Revised claim", },
      ] } },
    });
    const runId = randomUUID();
    await seedSynthesisRun(runId, "succeeded", adhocContract(3));
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [runId, JSON.stringify(output)]);
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileRun(SPACE, runId);
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileRun(SPACE, runId);
    const applied = (await db.pool.query(`SELECT version,plain_text FROM notes WHERE object_id=$1`, [understandingId])).rows[0];
    expect(applied).toMatchObject({ version: 4, plain_text: "Revised claim\n\nKept block" });
    expect(await latestRefs(understandingId)).toEqual(["source-9"]);
    expect(Number((await db.pool.query(`SELECT count(*) AS count FROM note_revisions WHERE note_id=$1`, [understandingId])).rows[0]?.count)).toBe(1);
    const staleRun = randomUUID();
    await seedSynthesisRun(staleRun, "succeeded", adhocContract(3));
    await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`, [staleRun, JSON.stringify(output)]);
    await new ProjectResearchOrchestrator(db.pool, CONFIG).reconcileRun(SPACE, staleRun);
    const conflicted = (await db.pool.query(`SELECT version,plain_text FROM notes WHERE object_id=$1`, [understandingId])).rows[0];
    expect(conflicted?.version).toBe(5);
    expect(String(conflicted?.plain_text)).toContain("AI update (note changed since v3)");
    expect(String(conflicted?.plain_text)).toContain("Kept block");
    expect((await db.pool.query(`SELECT source,diff_json FROM note_revisions WHERE note_id=$1 AND version=5`, [understandingId])).rows[0])
      .toMatchObject({ source: "ai_adhoc", diff_json: { conflict: true } });
  });

});
