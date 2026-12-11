import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect } from "vitest";
import { createQuestionThreadScope, seedArxivSourceChain, seedResearchOperation } from "./researchSeeds.js";
import { seedTestModelProvider } from "./providerTaskFixture.js";
import { seedAgentWithVersion, seedServerRuntimeProfile, seedSpaceMember, seedSpaceOwnerProject } from "./domainSeeds.js";
import { resetTables } from "./resetTables.js";
import type { ServerConfig } from "../../src/config.js";
import { ProjectResearchSynthesisCoordinator } from "../../src/modules/projectResearch/pipeline/synthesisCoordinator.js";
import { syncBuiltinPrompts } from "../../src/modules/prompts/builtins.js";
import { insertResearchWorkflowFixture } from "./researchWorkflow.js";

// The synthesis critique world the critique attempt and send-admission suites share: a team Space
// whose owner and a Project member (PEER) read the Project, its one granted provider, the research
// workflow at synthesis, and a report Run whose Archive the critique renders. Nothing here sends.

export const SPACE = "c1111111-1111-4111-8111-111111111111";
export const OWNER = "caaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const PEER = "cbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** A Space admin outside the Project whose id sorts before every Project reader. */
export const ADMIN = "c0aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const PROJECT = "c5555555-5555-4555-8555-555555555555";
export const WORKFLOW = "c6666666-6666-4666-8666-666666666666";
export const OPERATION = "c7777777-7777-4777-8777-777777777777";
export const AGENT = "c9999999-9999-4999-8999-999999999999";
export const VERSION = "c4444444-4444-4444-8444-444444444444";
export const RUNTIME_PROFILE = "c3333333-3333-4333-8333-333333333333";
export const PROVIDER = "c8111111-1111-4111-8111-111111111111";
export const SERVER_HOST = "c8222222-2222-4222-8222-222222222222";
export const CONNECTION = "cd111111-1111-4111-8111-111111111111";
export const CATALOG_ROOT = join(process.cwd(), "..", "catalog");
export const ARCHIVE_MARKER = "Archive-only finding: X improves Y in cohort 7.";

/** Resets and seeds the shared world; the provider's pool holds one encrypted test key. */
export async function seedCritiqueWorld(pool: Pool, config: ServerConfig): Promise<void> {
  await resetTables(pool, [
    "provider_task_snapshots", "provider_task_deliveries", "provider_task_controls", "model_provider_space_grants", "model_providers",
    "jobs", "runs", "artifacts", "agent_versions", "agents", "project_research_workflows", "project_operations", "project_members",
    "projects", "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors",
    "space_memberships", "users", "spaces",
  ], { cascade: true });
  const { now } = await seedSpaceOwnerProject(pool, { space: SPACE, owner: OWNER, project: PROJECT, spaceType: "team" });
  await seedSpaceMember(pool, { space: SPACE, user: PEER, now });
  await pool.query(
    `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',$5,$5)`,
    [randomUUID(), SPACE, PROJECT, PEER, now],
  );
  await seedTestModelProvider(pool, { space: SPACE, owner: OWNER, provider: PROVIDER, config: config, now });
  const threadScope = [await createQuestionThreadScope(pool, { spaceId: SPACE, userId: OWNER }, PROJECT, "Does X improve Y?")];
  await insertResearchWorkflowFixture(pool, {
    id: WORKFLOW, spaceId: SPACE, projectId: PROJECT, startedByUserId: OWNER,
    currentStage: "synthesis", primaryThreadId: threadScope[0]!.thread_id,
    state: { research_question: "Does X improve Y?", thread_scope: threadScope }, now,
  });
  await seedAgentWithVersion(pool, { agent: AGENT, version: VERSION, space: SPACE, owner: OWNER, systemPrompt: "Test agent.", seedDefaultRuntimeProfile: false, now });
  await seedServerRuntimeProfile(pool, { profileId: RUNTIME_PROFILE, agent: AGENT, space: SPACE, hostId: SERVER_HOST, now });
  await pool.query(
    "UPDATE agent_runtime_profiles SET backend_mode='model_provider', model_provider_id=$2, model_name='test-model' WHERE id=$1",
    [RUNTIME_PROFILE, PROVIDER],
  );
  await syncBuiltinPrompts(pool, CATALOG_ROOT);
}

/** A succeeded report Run, its Archive and the Operation waiting to queue that Archive's critique. */
export async function seedCritiqueCandidate(pool: Pool): Promise<{ reportRunId: string; archiveId: string }> {
  const now = new Date().toISOString();
  const reportRunId = randomUUID(), archiveId = randomUUID();
  // The report Run as the reconcile suite seeds a succeeded synthesis Run.
  await pool.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, instructed_by_user_id, owner_user_id, project_id, contract_snapshot_json, created_at, updated_at, started_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json) VALUES ($1, $2, $3, $4, 'agent', 'system', 'succeeded', 'live', $5, $5, $6, $7::jsonb, $8, $8, $8, 'agent', $9, 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.id = $9::varchar(36)), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.id = $9::varchar(36)))`,
    [reportRunId, SPACE, AGENT, VERSION, OWNER, PROJECT, JSON.stringify({ workflow_input_json: { project_research: { workflow_id: WORKFLOW, operation_id: OPERATION, stage_key: "synthesis" } } }), now, RUNTIME_PROFILE],
  );
  const report = {
    schema_version: "research_report.v1", research_question: "Does X improve Y?", summary: ARCHIVE_MARKER,
    findings: [{ claim: "X may improve Y.", support: "multi-source evidence", references: [{ arxiv_id: "2601.12345" }] }],
    limitations: ["Coverage ends in 2026."], sources: [], ideas: [],
  };
  await pool.query(
    `INSERT INTO artifacts (id,space_id,run_id,project_id,artifact_type,surface_role,title,content,mime_type,exportable,export_formats_json,canonical_format,preview,created_at,updated_at,visibility,owner_user_id,trust_level)
     VALUES ($1,$2,$3,$4,'research_report.archive.v1','system_archive','Draft',$5,'application/json',true,'["json"]'::jsonb,'json',false,$6,$6,'space_shared',$7,'high')`,
    [archiveId, SPACE, reportRunId, PROJECT, JSON.stringify(report), now, OWNER],
  );
  await seedResearchOperation(pool, {
    id: OPERATION, space: SPACE, project: PROJECT, owner: OWNER, now,
    progress: {
      schema_version: "project_research_operation.v1", run_kind: "baseline", workflow_id: WORKFLOW,
      research_question: "Does X improve Y?", research_question_version: 1, report_depth: "full",
      agent_id: AGENT, runtime_profile_id: RUNTIME_PROFILE, current_stage: "synthesis", stage_state: "running",
      source_item_ids: [], channel_ids: [], checkpoint_ids: [], artifact_ids: [], synthesis_run_id: null,
      synthesis_critique: {
        status: "needs_queue", run_id: null, report_run_id: reportRunId, archive_artifact_id: archiveId,
        round: 0, revision_count: 0, issues: [], all_issues: [], artifact_ids: [],
      },
    },
  });
  return { reportRunId, archiveId };
}

/** Queues the critique through the formal coordinator as `userId`; returns its Run. */
export async function queueCritiqueAs(pool: Pool, userId: string = PEER): Promise<string> {
  const coordinator = new ProjectResearchSynthesisCoordinator(pool, {} as ConstructorParameters<typeof ProjectResearchSynthesisCoordinator>[1]);
  await coordinator.queueCritique({ spaceId: SPACE, userId, projectId: PROJECT, operationId: OPERATION, workflowId: WORKFLOW });
  const run = (await pool.query<{ id: string }>(
    `SELECT id FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'project_research'->>'stage_key'='synthesis_critique'`,
  )).rows;
  expect(run).toHaveLength(1);
  return run[0]!.id;
}

/** A Source the Archive names, whose owner admits only a trusted local model. */
export async function nameLocalOnlySource(pool: Pool, archiveId: string): Promise<void> {
  await seedArxivSourceChain(pool, { connector: randomUUID(), connection: CONNECTION, channel: randomUUID(), space: SPACE, owner: OWNER, now: new Date().toISOString() });
  await pool.query(
    `UPDATE source_connections SET policy_json=jsonb_set(policy_json,'{source_egress_class}','"local_provider_allowed"'),
       consent_json=consent_json || jsonb_build_object('allow_external_model_egress', false, 'allowed_reader_user_ids', jsonb_build_array($2::text))
     WHERE id=$1`,
    [CONNECTION, PEER],
  );
  await pool.query(
    `UPDATE artifacts SET metadata_json=COALESCE(metadata_json,'{}'::jsonb) || jsonb_build_object('source_connection_ids', jsonb_build_array($2::text)) WHERE id=$1`,
    [archiveId, CONNECTION],
  );
}

/** The provider declared a trusted deployment inside this instance's network. */
export async function makeProviderLocal(pool: Pool, baseUrl = "http://127.0.0.1:11434/v1"): Promise<void> {
  await pool.query(
    `UPDATE model_providers SET base_url=$2, config_json='{"deployment":"trusted_local"}'::jsonb WHERE id=$1`,
    [PROVIDER, baseUrl],
  );
}

/** The critique runs on the Provider's own default model: none frozen, none configured. */
export async function useTransportDefaultModel(pool: Pool, runId: string): Promise<void> {
  await pool.query(`UPDATE model_providers SET default_model=NULL WHERE id=$1`, [PROVIDER]);
  await pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{route_hints_json,model}' WHERE id=$1`, [runId]);
}
