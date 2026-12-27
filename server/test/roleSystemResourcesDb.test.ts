import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { assertResumedSkillsAndDataPacksAuthorized, discoverResumedResources, RevokedResumeResourceError } from "../src/modules/runtimeContext/resumedResources.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { PgAgentRepository } from "../src/modules/agents/repository.js";
import { loadRoleSystemResources } from "../src/modules/runtimeContext/roleSystemResources.js";
import { skillsModule } from "../src/modules/skills/index.js";
import { listPublishedDataPackReleases, publishSystemDataPacks } from "../src/modules/dataPacks/releases.js";
import { listSystemResources } from "../src/modules/dataPacks/library.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionControlSnapshot, RainverPlugin, RuntimeContextEnvelope } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedMainlineRoomsForAllProjects, seedServerHost } from "./support/domainSeeds.js";
import { createProductionRuntimeContextPlanningService } from "../src/modules/runtimeContext/productionAcquisition.js";
import { InvocationSnapshotService } from "../src/modules/runtimeContext/invocationSnapshotService.js";
import { PgInvocationDeliveryAuthorizer } from "../src/modules/runtimeContext/gateway.js";
import { BUILTIN_SKILL_PACKAGES, builtinSkillPackageId, type BuiltinSkillPackage } from "../src/modules/skills/builtinSkillCatalog.js";
import { seedBuiltinSkillPackages } from "../src/modules/skills/builtinPackages.js";
import { PHD_OPPORTUNITY_SOURCES } from "../src/modules/dataPacks/packs/phdOpportunitySources.js";
import {
  SYSTEM_DATA_PACKS, dataPackContentSha256, dataPackDeliveryVersion, type SystemDataPack,
} from "../src/modules/dataPacks/catalog.js";
import { PgSkillsRepository } from "../src/modules/skills/repository.js";
import { PgRuntimeSkillProvider } from "../src/modules/skills/runtimeSkillProvider.js";
import { loadSkillPackageContent } from "../src/modules/skills/skillPackageContent.js";
import { builtinSkillFixture } from "./support/builtinSkillFixture.js";
import { BUILT_IN_PLUGINS } from "../src/modules/plugins/builtInPlugins.js";
import { migrateOperationPlugin } from "../src/modules/plugins/operationMigrations.js";
import { pluginServiceFor } from "../src/modules/plugins/service.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { withTransaction } from "../src/db/tx.js";
import { loadConfig } from "../src/config.js";
import { createPluginHost } from "../src/composition/pluginHost.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { insertArtifactRow } from "../src/modules/artifacts/reviewArtifactWriter.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { projectBriefContextText, projectBriefVersionFields } from "../src/modules/projects/briefConversationProjection.js";
import { normalizeContextItem } from "../src/modules/runtimeContext/itemNormalizer.js";
import { RuntimeContextPlanner } from "../src/modules/runtimeContext/planner.js";
import { waitForBlockedBy } from "./support/lockWait.js";
import { runtimeContextModule } from "../src/modules/runtimeContext/routeModule.js";
import { registerRuntimeContextPreviewJob } from "../src/modules/runtimeContext/previewRequests.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { RUNTIME_CONTEXT_PREVIEW_JOB } from "@rainver/protocol";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { claimJobForHandler } from "./support/jobClaim.js";

/**
 * Role system resources reach a Run only through Runtime Context: the PhD
 * Application Role's builtin Skill rides in `Delivery.skill_packages` and its
 * Data Pack is a versioned reference item, both re-resolved by the Delivery
 * gate. Nothing is bound or selectable, and either side of the controlled
 * reference (Agent provenance, resource allowlist) can withhold them. The Role
 * is the `phd_application` plugin's, so its Agent also needs that plugin's
 * companion admission: an enabled plugin bound to the Run's Project, in a Room
 * of that Project that has the Agent.
 */
const SPACE = "31000000-0000-4000-8000-000000000001";
const USER = "31000000-0000-4000-8000-000000000002";
const AGENT = "31000000-0000-4000-8000-000000000003";
const VERSION = "31000000-0000-4000-8000-000000000004";
const RUN = "31000000-0000-4000-8000-000000000005";
const CONTROL = "31000000-0000-4000-8000-000000000006";
const SETUP = "31000000-0000-4000-8000-000000000009";
const HOST = "31000000-0000-4000-8000-000000000014";
const PROFILE = "31000000-0000-4000-8000-000000000015";
const PROJECT = "31000000-0000-4000-8000-000000000016";
const ROOM = "31000000-0000-4000-8000-000000000017";
const THREAD = "31000000-0000-4000-8000-000000000018";
const ROLE = "phd_application.assistant";
const SKILL = BUILTIN_SKILL_PACKAGES.find(pkg => pkg.key === "phd-opportunity-discovery")!;
const DECLARATION = { system_resources: { skills: [SKILL.key], data_packs: [PHD_OPPORTUNITY_SOURCES.id] } };

const plugin = BUILT_IN_PLUGINS.find(entry => entry.id === "phd_application") as RainverPlugin;

const db = useTestDatabase(import.meta.filename, { max: 4 });
let config: ReturnType<typeof loadConfig>;
let app: ReturnType<typeof buildModuleServer> | undefined;
let session: string;

beforeAll(async () => {
  if (!db.available) return;
  expect(plugin?.operationManifest, "build the official plugins first (server/scripts/build-official-plugins.mjs)").toBeDefined();
  await migrateOperationPlugin(db.pool, plugin);
});

afterEach(async () => { vi.restoreAllMocks(); __setAuthIdentityForTests(null); await app?.close(); app = undefined; });

beforeEach(async () => {
  if (!db.available) return;
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  // Activating the plugin registers its package for this config, as at startup.
  app = buildModuleServer(config, [runtimeContextModule, skillsModule, agentsModule, systemActionsModule]);
  createPluginHost([plugin]).activate(app, config);
  await app.ready();
  await resetTables(db.pool, ["system_data_pack_releases", "skill_bindings", "skill_package_files", "skill_packages", "skill_sources", "invocation_snapshots", "invocation_deliveries", "context_window_reconciliations",
    "execution_control_snapshots", "official_plugin_project_bindings", "official_plugin_enablements", "host_threads", "workspace_locations", "users", "spaces", "hosts", "machines"], { cascade: true });
  await publishSystemDataPacks(db.pool);
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Roles','personal',now(),now())`, [SPACE]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
    VALUES ($1,'Owner','active',now(),now(),lower(gen_random_uuid()::text || '@test.invalid'),'system')`, [USER]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,'owner','active',now(),now())`, [randomUUID(), SPACE, USER]);
  await seedServerHost(db.pool, { id: HOST, installations: {
    opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }],
  } });
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Applications','active',now(),now())`, [PROJECT, SPACE, USER]);
  await seedMainlineRoomsForAllProjects(db.pool);
  await withTransaction(db.pool, tx => pluginServiceFor(config).enablePlugin(tx, "phd_application", SPACE, USER, {}));
  await db.pool.query(`INSERT INTO official_plugin_project_bindings (id,plugin_id,space_id,project_id,status,bound_by_user_id,bound_at,created_at,updated_at)
    VALUES ($1,'phd_application',$2,$3,'bound',$4,now(),now(),now())`, [randomUUID(), SPACE, PROJECT, USER]);
  await db.pool.query(`INSERT INTO agents (id,space_id,owner_user_id,name,status,agent_kind,created_at,updated_at,visibility,access_level,source_role_id,source_role_version_id,access_project_id)
    VALUES ($1,$2,$3,'PhD','active','standard',now(),now(),'private','full',$4,$5,$6)`, [AGENT, SPACE, USER, ROLE, `${ROLE}:v2`, PROJECT]);
  await db.pool.query(`INSERT INTO rooms (id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'Applications','active',now(),now())`, [ROOM, SPACE, PROJECT, USER]);
  await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'owner','active',now(),now())`, [randomUUID(), SPACE, ROOM, USER]);
  await db.pool.query(`INSERT INTO room_agent_members (id,space_id,room_id,agent_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), SPACE, ROOM, AGENT]);
  session = (await new PgSessionRepository(db.pool).createRoomConversation({ space_id: SPACE, room_id: ROOM, project_id: PROJECT, project_folder_id: null, title: "Applications", metadata: {} })).id;
  await db.pool.query(`INSERT INTO agent_versions (id,agent_id,space_id,version_label,system_prompt,context_policy_json,memory_policy_json,capabilities_json,tool_permissions_json,created_at)
    VALUES ($1,$2,$3,'v1','You help with PhD applications.',$4::jsonb,'{}','[]','{}',now())`, [VERSION, AGENT, SPACE, JSON.stringify(DECLARATION)]);
  await db.pool.query(`UPDATE agents SET current_version_id=$2 WHERE id=$1`, [AGENT, VERSION]);
  await db.pool.query(`INSERT INTO agent_runtime_profiles (id,space_id,agent_id,execution_host_id,workspace_mode,runtime_installation,
      name,runtime_key,backend_mode,runtime_config_json,runtime_policy_json,enabled,is_default,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'managed','managed:1.0.0','Default','opencode','runtime_native','{}','{}',true,true,now(),now())`, [PROFILE, SPACE, AGENT, HOST]);
  await db.pool.query(`INSERT INTO runs (id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
      runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,
      required_sandbox_level,instructed_by_user_id,owner_user_id,created_at,updated_at,execution_kind,prompt,project_id,session_id)
    VALUES ($1,$2,$3,$4,'agent','manual','running','live',$6::varchar,'default','opencode',
      jsonb_build_object('id',$6::varchar,'runtime_key','opencode','backend_mode','runtime_native','runtime_config_json','{}'::jsonb,'runtime_policy_json','{}'::jsonb),
      'none',$5,$5,now(),now(),'agent','Find funded PhD positions in computational biology in the Netherlands.',$7,$8)`,
  [RUN, SPACE, AGENT, VERSION, USER, PROFILE, PROJECT, session]);
  const decision = randomUUID();
  await db.pool.query(`INSERT INTO policy_decision_records (id,space_id,actor_type,actor_id,action,resource_type,resource_id,
      decision,risk_level,policy_source,metadata_json,created_at)
    VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,'allow','medium','test','{}',now())`, [decision, SPACE, USER, SETUP]);
  await db.pool.query(`INSERT INTO work_context_setups (id,space_id,work_context_scope_id,scope_kind,version,user_id,
      project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,
      continuity_preferences_json,project_brief_version_id,project_instruction_version_id,project_instruction_enabled,
      governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,policy_decision_record_id,created_by_user_id,created_at)
    VALUES ($1,$2,$3,'root_task',1,$4,$7,NULL,$5,NULL,'[]','[]','{"enabled":false}','{}',NULL,NULL,TRUE,'[]','role-setup',NULL,'{}',
      'test',$6,$4,now())`, [SETUP, SPACE, RUN, USER, AGENT, decision, PROJECT]);
  await db.pool.query(`INSERT INTO execution_control_snapshots (id,space_id,run_id,snapshot_json,created_at) VALUES ($1,$2,$3,$4::jsonb,now())`,
    [CONTROL, SPACE, RUN, JSON.stringify(control())]);
});

function control(): ExecutionControlSnapshot {
  return {
    id: CONTROL, version: 2, space_id: SPACE, actor: { type: "user", user_id: USER },
    project_id: PROJECT, project_folder_id: null, agent_id: AGENT, work_context_scope_id: RUN,
    work_context_setup_ref: { type: "work_context_setup", id: SETUP, version: "1" },
    project_brief_ref: null, project_instruction_ref: null,
    readable_scope: {
      space_id: SPACE, allowed_source_types: [], unrestricted_source_categories: [], explicit_reference_types: [],
      explicit_reference_max: 0, pinned_reference_types: [], pinned_reference_max: 0, retrieval_enabled: false,
      retrieval_max_candidates: 0, explicit_reference_sensitivity_ceiling: "normal", allowed_source_ids: [],
      excluded_source_ids: [], sensitivity_ceiling: "highly_restricted",
    },
    egress: { destination_type: "local_cli", destination_id: "opencode", sensitivity_ceiling: "highly_restricted",
      external_egress_allowed: true, allowed_provider_ids: [] },
    tool_grant_refs: [], credential_channel_ref: null, sandbox_profile_ref: null, approval_refs: [],
    persistence: { event_capture_allowed: true, checkpoint_allowed: true, memory_proposals_allowed: false, sealed_payload_retention_seconds: 60 },
    output_contract: { schema_ref: null, unstructured_output_allowed: true, max_output_tokens: 1000 },
    governing_policy_version_refs: [{ type: "runtime_context_policy_version", id: "policy-v1", version: "1" }],
    policy_decision_refs: [], created_at: "2026-11-26T00:00:00.000Z",
  };
}

async function plan(messageId?: string): Promise<RuntimeContextEnvelope> {
  const result = await createProductionRuntimeContextPlanningService(db.pool, config).planExecution({
    identity: { spaceId: SPACE, userId: USER }, invocationId: RUN, deliveryId: randomUUID(),
    turn: { work_context_scope_id: RUN, expected_setup_version: 1, current_message_ref: messageId ? { type: "message", id: messageId } : { type: "run_request", id: RUN },
      one_off_refs: [], invocation_purpose: "agent_task" },
  });
  return result.envelope;
}

function deliver(envelope: RuntimeContextEnvelope) {
  return new InvocationSnapshotService(db.pool, undefined, new PgInvocationDeliveryAuthorizer(config)).createAttempt({
    spaceId: SPACE, invocationId: RUN, envelope, control: control(), runtimeKey: "opencode", providerId: null,
    model: envelope.window_plan.model, usageSourceId: `run:${RUN}:${randomUUID()}`, viewerUserId: USER, requireLiveAuthorization: true,
  });
}

const roleItems = (envelope: RuntimeContextEnvelope) =>
  envelope.items.filter(item => item.source_ref.type === "role_system_skill" || item.source_ref.type === "system_data_pack");
const packRefs = (refs: ReadonlyArray<{ type: string; id: string; version?: string | null }>) =>
  refs.filter(ref => ref.type === "system_data_pack").map(ref => `${ref.id}@${ref.version}`);
const packDelivery = (envelope: RuntimeContextEnvelope) => envelope.items.filter(item => item.source_ref.type === "system_data_pack")
  .map(item => (item.payload.data_pack as { delivery: string }).delivery);

/** The preview-release pass of the Gateway for a stored envelope, as a preview reader runs it. */
function previewRelease(envelope: RuntimeContextEnvelope) {
  return withTransaction(db.pool, tx => new PgInvocationDeliveryAuthorizer(config).authorizePreviewRelease(tx,
    { spaceId: SPACE, userId: USER }, envelope, { retrievalGroups: [], workContextProject: null, afterGate: async () => "released" }));
}

const PREVIEW_TURN = { work_context_scope_id: RUN, expected_setup_version: 1, current_message_ref: { type: "run_request", id: RUN },
  one_off_refs: [], invocation_purpose: "agent_task" };

/**
 * A preview request through its real entry: the Job the preview command
 * enqueues, run by the worker's registered handler (which stores the envelope
 * only if the release gate passes), then read back through the result route.
 */
async function requestPreview(): Promise<string> {
  const job = await new PgJobQueueRepository(db.pool).enqueue({ job_type: RUNTIME_CONTEXT_PREVIEW_JOB, space_id: SPACE, user_id: USER,
    max_attempts: 1, payload: { user_id: USER, turn: PREVIEW_TURN } });
  const registry = new JobHandlerRegistry();
  registerRuntimeContextPreviewJob(registry, config);
  const result = await registry.dispatch(await claimJobForHandler(db.pool, job.id));
  await new PgJobQueueRepository(db.pool).completeJob(job.id, result, "test");
  return job.id;
}
async function readPreview(job: string): Promise<{ status: string; result: RuntimeContextEnvelope | null; withheld: number }> {
  __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
  const res = await app!.inject({ method: "GET", url: `/api/v1/runtime-context/preview-requests/${job}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

/** Swap the shipped catalog's pack for this test, as a new release or a broken one would. */
function shipPack(pack: SystemDataPack): void {
  (SYSTEM_DATA_PACKS as SystemDataPack[])[0] = pack;
}
afterEach(() => { shipPack(PHD_OPPORTUNITY_SOURCES); });

/**
 * Make the Run resume the vendor session of a Host thread that already holds
 * the standing items of the plan just made (as a landed Run records).
 */
async function resumeHeldSession(): Promise<void> {
  await db.pool.query(`INSERT INTO host_threads (id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
      container_kind, runtime_key, vendor_session_id, retired_vendor_session_ids, status, created_by_user_id, created_at, updated_at)
    VALUES ($1,$2,$3,'managed',$4,$5,'conversation','opencode','vendor-1','[]','active',$6,now(),now())
    ON CONFLICT (id) DO NOTHING`, [THREAD, SPACE, HOST, session, AGENT, USER]);
  await db.pool.query(`UPDATE runs SET host_task_thread_id=$2,
      model_override_json=jsonb_build_object('host_thread', jsonb_build_object('schema_version','host_thread.v1','thread_id',$2::varchar,'runtime_session_id','vendor-1','fresh',false))
    WHERE id=$1`, [RUN, THREAD]);
}
async function checkResume(runId: string) {
  const held = await discoverResumedResources(db.pool, SPACE, runId);
  return assertResumedSkillsAndDataPacksAuthorized(db.pool, SPACE, held, [], {
    viewerUserId: USER, projectId: PROJECT, agentId: AGENT, sessionId: session, destination: "external_provider",
  });
}

async function launch(runId: string): Promise<string> {
  const launchId = randomUUID();
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,launch_isolation_json,started_at,created_at,updated_at)
    VALUES ($1,$2,$3,1,'running',$4::varchar,jsonb_build_object('launch_id',$4::varchar,'host_id',$5::varchar),now(),now(),now())`,
  [randomUUID(), SPACE, runId, launchId, HOST]);
  return launchId;
}

async function threadRun(requestedSession: string | null): Promise<string> {
  const id = randomUUID();
  await db.pool.query(`INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs, to_jsonb(r) ||
      jsonb_build_object('id',$2::text,'created_at',clock_timestamp(),'output_json',NULL,
        'model_override_json',jsonb_build_object('host_thread',jsonb_build_object('runtime_session_id',$3::text))))).*
    FROM runs r WHERE id=$1`, [RUN, id, requestedSession]);
  return id;
}

async function reportSession(runId: string, vendorSession: string): Promise<void> {
  await db.pool.query(`UPDATE runs SET output_json=jsonb_build_object(
    'schema_version','run_output.v1','result',jsonb_build_object('external_session_id',$2::text)) WHERE id=$1`, [runId, vendorSession]);
}

async function recordHeld(): Promise<void> {
  const digest = (await db.pool.query<{ digest: string }>(`SELECT model_override_json->'host_thread'->>'standing_digest' AS digest FROM runs WHERE id=$1`, [RUN])).rows[0]!.digest;
  expect(digest).toBeTruthy();
  await db.pool.query(`UPDATE host_threads SET standing_digest=$2, standing_digest_run_id=$3 WHERE id=$1`, [THREAD, digest, RUN]);
}

describe("Role system Skill and Data Pack delivery", () => {
  it("delivers the Role's builtin Skill files and versioned Data Pack without a binding, and re-checks both", async () => {
    if (!db.available) return;
    await seedBuiltinSkillPackages(db.pool, SPACE);
    const packageId = builtinSkillPackageId(SPACE, SKILL);
    const envelope = await plan();
    const skill = envelope.items.find(item => item.source_ref.type === "role_system_skill")!;
    const pack = envelope.items.find(item => item.source_ref.type === "system_data_pack")!;
    expect(skill).toMatchObject({ selection: "required", semantic_role: "delegated_instruction", trust: "system_approved",
      source_ref: { id: packageId, version: expect.stringMatching(new RegExp(`:${RUN}$`)) } });
    expect(pack).toMatchObject({ selection: "required", semantic_role: "reference_data",
      source_ref: { id: PHD_OPPORTUNITY_SOURCES.id, version: dataPackDeliveryVersion(PHD_OPPORTUNITY_SOURCES) } });
    expect(String(pack.payload.text)).toContain(`[Rainver Data Pack: phd_opportunity_sources @ ${PHD_OPPORTUNITY_SOURCES.content_version}]`);

    const accepted = await deliver(envelope);
    expect(accepted.delivery.skill_packages).toEqual([{ source_item_id: skill.id, content: expect.objectContaining({
      skill_package_id: packageId,
      files: [expect.objectContaining({ path: "SKILL.md", content_base64: SKILL.files[0]!.content_base64 })],
    }) }]);
    expect(accepted.delivery.message_blocks.some(block => block.content.includes("Rainver Data Pack: phd_opportunity_sources"))).toBe(true);
    // Delivered without any binding, and never offered as an explicit selection.
    expect((await db.pool.query("SELECT 1 FROM skill_bindings WHERE space_id=$1", [SPACE])).rows).toEqual([]);
    expect(await new PgSkillsRepository(db.pool).listAvailableSkills({ spaceId: SPACE, userId: USER }, { agent_id: AGENT })).toEqual([]);

    const forgedPack = structuredClone(envelope);
    forgedPack.items.find(item => item.id === pack.id)!.payload.text = "Forged sources";
    await expect(deliver(forgedPack)).rejects.toMatchObject({ statusCode: 409, message: "Role system resource changed after planning" });
    const forgedSkill = structuredClone(envelope);
    (forgedSkill.items.find(item => item.id === skill.id)!.payload.skill_package as { files: Array<{ content_base64: string }> })
      .files[0]!.content_base64 = "Zm9yZ2Vk";
    await expect(deliver(forgedSkill)).rejects.toMatchObject({ statusCode: 409 });
    // Provenance is the other half of the controlled reference: a plan made
    // before the Agent stopped being this Role's is refused at Delivery.
    await db.pool.query("UPDATE agents SET source_role_id='research_reader', source_role_version_id='research_reader:v1' WHERE id=$1", [AGENT]);
    await expect(deliver(envelope)).rejects.toMatchObject({ statusCode: 409 });
    // Losing Role provenance removes resource content and metadata.
    const replanned = await plan();
    expect(roleItems(replanned)).toEqual([]);
  });

  it("withholds declared resources from an Agent of another or no Role", async () => {
    if (!db.available) return;
    await seedBuiltinSkillPackages(db.pool, SPACE);
    for (const [role, version] of [["research_reader", "research_reader:v1"], [null, null]] as const) {
      await db.pool.query("UPDATE agents SET source_role_id=$2, source_role_version_id=$3 WHERE id=$1", [AGENT, role, version]);
      const envelope = await plan();
      // A non-plugin Role needs no plugin admission but is not a listed
      // consumer: its copied declaration yields no notice or content.
      expect(packDelivery(envelope)).toEqual([]);
      expect(roleItems(envelope).filter(item => item.source_ref.type === "role_system_skill")).toEqual([]);
      expect((await deliver(envelope)).delivery.skill_packages).toBeUndefined();
    }
  });

  it("shows role resources to an authorized member and withholds them from another Space member", async () => {
    await seedBuiltinSkillPackages(db.pool, SPACE);
    const member = randomUUID();
    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
      VALUES ($1,'Other member','active',now(),now(),$1::varchar || '@test.invalid','system')`, [member]);
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), SPACE, member]);
    const allowed = await listSystemResources(db.pool, config, { spaceId: SPACE, userId: USER });
    expect(allowed.data_packs.map(pack => pack.id)).toEqual([PHD_OPPORTUNITY_SOURCES.id]);
    expect(allowed.skills[0]).toMatchObject({ id: SKILL.key, references: [{ id: AGENT, name: "PhD" }] });
    __setAuthIdentityForTests({ spaceId: SPACE, userId: member });
    const catalog = await app!.inject({ url: "/api/v1/system-resources" });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toEqual({ data_packs: [], skills: [] });
    const packagePath = `/api/v1/skill-packages/${builtinSkillPackageId(SPACE, SKILL)}`;
    for (const path of [packagePath, `${packagePath}/content`, `${packagePath}/bindings`]) {
      expect((await app!.inject({ url: path })).statusCode).toBe(404);
    }
    const id = builtinSkillPackageId(SPACE, SKILL);
    const overlayPath = `/api/v1/skills/${id}/local-overlay`;
    expect((await app!.inject({ url: "/api/v1/skills/index" })).json()).toEqual({ items: [] });
    expect((await app!.inject({ url: `${overlayPath}?scope_type=user` })).statusCode).toBe(404);
    expect((await app!.inject({ method: "PUT", url: overlayPath, headers: { "idempotency-key": randomUUID() },
      payload: { scope_type: "user", overlay_json: { display_name: "Hidden" } } })).statusCode).toBe(404);
    for (const action of ["binding", "review"]) {
      expect((await app!.inject({ method: "POST", url: `${packagePath}/${action}-proposal`,
        headers: { "idempotency-key": randomUUID() },
        payload: action === "binding" ? { scope_type: "user", scope_id: member, enabled: true } : {} })).statusCode).toBe(404);
    }
    const skills = await app!.inject({ url: "/api/v1/skill-packages" });
    expect(skills.statusCode).toBe(200);
    expect(skills.json()).toMatchObject({ items: [], total: 0 });
    __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
    expect((await app!.inject({ url: packagePath })).statusCode).toBe(200);
    expect((await app!.inject({ url: `${packagePath}/content` })).statusCode).toBe(200);
  });

  it("shares general resources across a Role-free Agent and a managed Assistant under their owner gates", async () => {
    const skill = { ...builtinSkillFixture(), autonomous: true };
    const pack = { ...PHD_OPPORTUNITY_SOURCES, id: "general_fixture", consumers: [] };
    const selected = { skills: [skill.key], data_packs: [pack.id] };
    const empty = { skills: [], data_packs: [] };
    const packs = SYSTEM_DATA_PACKS as SystemDataPack[];
    const skills = BUILTIN_SKILL_PACKAGES as BuiltinSkillPackage[];
    packs.push(pack);
    skills.push(skill);
    try {
      await seedBuiltinSkillPackages(db.pool, SPACE, [skill]);
      await publishSystemDataPacks(db.pool, [pack]);
      await db.pool.query("UPDATE agents SET source_role_id=NULL,source_role_version_id=NULL WHERE id=$1", [AGENT]);
      __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
      const optionsPath = "/api/v1/system-resources/options";
      const options = await app!.inject({ url: `${optionsPath}?role_id=coding_reviewer` });
      expect(options.statusCode, options.body).toBe(200);
      expect(options.json()).toEqual({
        skills: [{ id: skill.key, title: "delivery-skill" }],
        data_packs: [{ id: pack.id, title: pack.title }],
      });
      for (const roleId of [ROLE, "personal_assistant", "unknown-role"]) {
        expect((await app!.inject({ url: `${optionsPath}?role_id=${roleId}` })).statusCode).toBe(404);
      }
      const repo = new PgAgentRepository(db.pool);
      const first = await repo.updateConfig(SPACE, AGENT, { userId: USER, expectedCurrentVersionId: VERSION, systemResources: selected });
      await db.pool.query("UPDATE runs SET agent_version_id=$2 WHERE id=$1", [RUN, first.current_version_id]);
      const resolved = await loadRoleSystemResources(db.pool, { spaceId: SPACE, runId: RUN, agentId: AGENT, config });
      expect(resolved.data_packs).toEqual([pack]);
      expect(resolved.skills.map(entry => entry.content.skill_package_id)).toEqual([builtinSkillPackageId(SPACE, skill)]);

      const managed = randomUUID();
      const version = randomUUID();
      await db.pool.query(`INSERT INTO agents (id,space_id,project_id,name,status,agent_kind,visibility,created_at,updated_at)
        VALUES ($1,$2,$3,'Managed','active','system_assistant','space_shared',now(),now())`, [managed, SPACE, PROJECT]);
      await db.pool.query(`INSERT INTO agent_versions (id,agent_id,space_id,version_label,system_prompt,context_policy_json,
        memory_policy_json,capabilities_json,tool_permissions_json,follows_seed_key,created_at)
        VALUES ($1,$2,$3,'v1','Managed prompt','{}','{}','[]','{}','seed:test',now())`, [version, managed, SPACE]);
      await db.pool.query("UPDATE agents SET current_version_id=$2 WHERE id=$1", [managed, version]);
      __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
      const path = `/api/v1/agents/${managed}`;
      const key = randomUUID();
      const payload = { expected_current_version_id: version, system_resources: selected };
      const save = await app!.inject({ method: "POST", url: `${path}/config`, headers: { "idempotency-key": key }, payload });
      expect(save.statusCode, save.body).toBe(200);
      const saved = { current_version_id: save.json().data.created_version_id as string };
      const replay = await app!.inject({ method: "POST", url: "/api/v1/actions/agent.config.update",
        headers: { "idempotency-key": key }, payload: { agent_id: managed, ...payload } });
      expect(replay.json()).toEqual(save.json());
      const read = await app!.inject({ url: `${path}/versions/${saved.current_version_id}` });
      expect(read.statusCode, read.body).toBe(200);
      const configuration = read.json();
      expect(configuration).toMatchObject({ system_prompt: "Managed prompt", follows_seed_key: "seed:test",
        context_policy_json: { system_resources: selected } });
      const member = randomUUID();
      await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
        VALUES ($1,'Member','active',now(),now(),$1::varchar || '@test.invalid','system')`, [member]);
      await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
        VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), SPACE, member]);
      __setAuthIdentityForTests({ spaceId: SPACE, userId: member });
      const denied = await app!.inject({ method: "POST", url: `${path}/config`,
        headers: { "idempotency-key": randomUUID() },
        payload: { expected_current_version_id: saved.current_version_id, system_resources: empty } });
      expect(denied.statusCode, denied.body).toBe(404);
      __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
      expect((await app!.inject({ url: path })).json().current_version_id).toBe(saved.current_version_id);
      const catalog = await listSystemResources(db.pool, config, { spaceId: SPACE, userId: USER });
      for (const resource of [catalog.skills.find(entry => entry.id === skill.key), catalog.data_packs.find(entry => entry.id === pack.id)]) {
        expect(resource?.references.map(ref => ref.id).sort()).toEqual([AGENT, managed].sort());
      }
      await expect(repo.updateConfig(SPACE, managed, { userId: USER, expectedCurrentVersionId: version, systemResources: empty }))
        .rejects.toMatchObject({ statusCode: 409 });
      await expect(repo.updateConfig(SPACE, managed, { userId: USER, expectedCurrentVersionId: saved.current_version_id!,
        systemResources: { ...selected, skills: [SKILL.key] } })).rejects.toMatchObject({ statusCode: 422 });
      await expect(repo.updateConfig(SPACE, managed, { userId: USER, expectedCurrentVersionId: saved.current_version_id!,
        systemResources: empty, systemPrompt: "Unauthorized edit" })).rejects.toMatchObject({ statusCode: 422 });
      await expect(repo.updateConfig(SPACE, managed, { userId: randomUUID(), expectedCurrentVersionId: saved.current_version_id!,
        systemResources: empty })).rejects.toMatchObject({ statusCode: 404 });
      const reseed = (systemPrompt: string) => withTransaction(db.pool, tx => repo.reconcileSystemManagedAgentInTransaction(tx, {
        spaceId: SPACE, projectId: PROJECT, agentId: managed, name: "Managed", description: null, systemPrompt,
        promptProvenanceJson: null, riskLevel: "low", maxRunTimeSeconds: 120, contextPolicyJson: { test_seed: true },
        memoryPolicyJson: {}, capabilitiesJson: [], toolPermissionsJson: {}, toolPolicyJson: {}, outputPolicyJson: {},
        scheduleConfigJson: {}, outputSchemaJson: {}, followsSeedKey: "seed:test",
      }));
      const upgraded = await reseed("Updated seed");
      await expect(repo.getVersion(SPACE, USER, managed, upgraded.current_version_id!)).resolves.toMatchObject({
        system_prompt: "Updated seed", follows_seed_key: "seed:test",
        context_policy_json: { test_seed: true, system_resources: selected },
      });
      const cleared = await repo.updateConfig(SPACE, managed, { userId: USER, expectedCurrentVersionId: upgraded.current_version_id!, systemResources: empty });
      const reseeded = await reseed("Another seed");
      expect(reseeded.current_version_id).not.toBe(cleared.current_version_id);
      await expect(repo.getVersion(SPACE, USER, managed, reseeded.current_version_id!))
        .resolves.toMatchObject({ context_policy_json: { system_resources: empty } });
      await db.pool.query("UPDATE spaces SET type='team',created_by_user_id=$2 WHERE id=$1", [SPACE, USER]);
      await db.pool.query("UPDATE agents SET project_id=NULL WHERE id=$1", [managed]);
      __setAuthIdentityForTests({ spaceId: SPACE, userId: member });
      expect((await app!.inject({ url: path })).statusCode).toBe(404);
      const memberCatalog = await listSystemResources(db.pool, config, { spaceId: SPACE, userId: member });
      const managedCandidates = [...memberCatalog.skills, ...memberCatalog.data_packs]
        .flatMap(resource => [...resource.applicable_agent_ids, ...resource.references.map(ref => ref.id)]);
      expect(managedCandidates).not.toContain(managed);
    } finally {
      packs.pop();
      skills.pop();
    }
  });

  it("refuses native resume after a previously delivered resource is removed", async () => {
    await seedBuiltinSkillPackages(db.pool, SPACE);
    await resumeHeldSession();
    await deliver(await plan());
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,started_at,created_at,updated_at)
      VALUES ($1,$2,$3,1,'running',$4,now(),now(),now())`, [randomUUID(), SPACE, RUN, randomUUID()]);
    const nextVersion = randomUUID();
    await db.pool.query(`INSERT INTO agent_versions (id,agent_id,space_id,version_label,system_prompt,context_policy_json,
       memory_policy_json,capabilities_json,tool_permissions_json,created_at)
      VALUES ($1,$2,$3,'v2','Updated assistant','{}','{}','[]','{}',now())`, [nextVersion, AGENT, SPACE]);
    await db.pool.query("UPDATE runs SET agent_version_id=$2 WHERE id=$1", [RUN, nextVersion]);
    const rejected = await deliver(await plan()).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(RevokedResumeResourceError);
    await (rejected as RevokedResumeResourceError).retireSession(db.pool);
    expect((await db.pool.query("SELECT vendor_session_id,status,retired_vendor_session_ids FROM host_threads WHERE id=$1", [THREAD])).rows[0])
      .toEqual({ vendor_session_id: null, status: "session_reset", retired_vendor_session_ids: ["vendor-1"] });
    await db.pool.query(`UPDATE runs SET model_override_json = model_override_json #- '{host_thread,runtime_session_id}' WHERE id=$1`, [RUN]);
    const fresh = await deliver(await plan());
    expect(fresh.delivery.skill_packages).toBeUndefined();
    expect(packRefs(fresh.snapshot.source_refs)).toEqual([]);
  });

  it("waits for ownership of a previously delivered Brief's Source before resuming", async () => {
    await seedBuiltinSkillPackages(db.pool, SPACE);
    await resumeHeldSession();
    const earlier = await deliver(await plan());
    await launch(RUN);
    const item = randomUUID(), brief = randomUUID();
    const connection = await seedSourceConnection(db.pool, { spaceId: SPACE, ownerUserId: USER });
    await db.pool.query(
      `INSERT INTO source_items(id,space_id,owner_user_id,connection_id,item_type,title,source_uri,canonical_uri,
        first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
       VALUES($1,$2,$3,$4,'external_url','Cited URL','https://example.test/held','https://example.test/held',
        now(),now(),'metadata_only','metadata_only','{"created_by":"manual_url"}',now(),now())`,
      [item, SPACE, USER, connection],
    );
    await db.pool.query(
      `INSERT INTO project_brief_versions(id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES($1,$2,$3,'v1','Prior context','active',$4,'published',now(),$5,now())`,
      [brief, SPACE, PROJECT, JSON.stringify([{ source_type: "source_item", source_id: item }]), USER],
    );
    await db.pool.query(
      `UPDATE invocation_snapshots SET safe_snapshot_json=jsonb_set(safe_snapshot_json, '{source_refs}',
        (safe_snapshot_json->'source_refs') || $2::jsonb) WHERE id=$1`,
      [earlier.snapshot.id, JSON.stringify([{ type: "project_brief_version", id: brief, version: "v1" }])],
    );
    const next = await plan();
    expect(next.items.some(item => item.source_ref.type === "project_brief_version")).toBe(false);
    const briefRow = (await db.pool.query("SELECT * FROM project_brief_versions WHERE id=$1", [brief])).rows[0]!;
    const overlapping = new RuntimeContextPlanner().plan({
      executionControlSnapshotId: CONTROL, setupRef: next.setup_ref, turn: next.turn_request,
      model: next.window_plan.model, directItems: next.items, explicitItems: [normalizeContextItem({
        sourceRef: { type: "project_brief_version", id: brief, version: "v1" }, acquisition: "explicit",
        selection: "required", semanticRole: "reference_data", text: projectBriefContextText(projectBriefVersionFields(briefRow)),
        trust: "system_approved", sensitivity: "normal", visibility: "private", spaceId: SPACE, ownerUserId: USER, egressEligible: true,
        revalidation: { status: "live", checked_at: new Date().toISOString() },
      })],
    });
    await expect(deliver(overlapping)).resolves.toBeDefined();
    const policy = { spaceId: SPACE, ownerUserId: USER };
    await setSourceConnectionPolicy(db.pool, connection, { ...policy, consent: { allowed_agent_ids: [randomUUID()] } });
    await expect(deliver(overlapping)).rejects.toBeInstanceOf(RevokedResumeResourceError);
    await setSourceConnectionPolicy(db.pool, connection, policy);
    const writer = await db.pool.connect();
    let finished = false;
    let racing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await writer.query("BEGIN");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await new PgSourcesRepository(writer, config).updateItem({ spaceId: SPACE, userId: USER }, item, { connection_id: null });
      racing = Promise.allSettled([deliver(next).finally(() => { finished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => finished });
      expect(finished).toBe(false);
      await writer.query("COMMIT");
      const result = (await racing)[0];
      expect(result).toMatchObject({ status: "rejected", reason: { statusCode: 409,
        message: "Invocation Delivery Project Brief source lineage changed; read again" } });
      expect((result as PromiseRejectedResult).reason).not.toBeInstanceOf(RevokedResumeResourceError);
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      writer.release();
      await racing;
    }
    await expect(deliver(next)).resolves.toBeDefined();
  });

  it("waits on a publication bound through an Artifact cited by a held Brief", async () => {
    await seedBuiltinSkillPackages(db.pool, SPACE);
    await resumeHeldSession();
    const earlier = await deliver(await plan());
    await launch(RUN);
    const identity = { spaceId: SPACE, userId: USER };
    const repo = new PgProjectRepository(db.pool);
    const citedProject = String((await repo.create(identity, { name: "Cited by held Brief" })).id);
    await repo.upsertPublicSummary(identity, citedProject, { summary_text: "Synthetic public summary" });
    await repo.publishPublicSummary(identity, citedProject, 1);
    const { id: publication, published_at: publishedAt } = (await db.pool.query<{ id: string; published_at: Date }>(
      "SELECT id,published_at FROM project_public_summary_publications WHERE project_id=$1", [citedProject],
    )).rows[0]!;
    const artifact = await insertArtifactRow(db.pool, {
      spaceId: SPACE, ownerUserId: USER, artifactType: "retrieval_brief", title: "Synthetic retrieval Brief",
      content: "Synthetic result", visibility: "private", canonicalFormat: "retrieval_brief.v1",
      metadata: { item_refs: [{
        object_type: "project_public_summary", object_id: citedProject, publication_id: publication, source_draft_version: 1,
      }] },
    });
    const brief = randomUUID();
    await db.pool.query(
      `INSERT INTO project_brief_versions(id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES($1,$2,$3,'v1','Prior context','active',$4,'published',now(),$5,now())`,
      [brief, SPACE, PROJECT, JSON.stringify([{ source_type: "artifact", source_id: artifact }]), USER],
    );
    await db.pool.query(
      `UPDATE invocation_snapshots SET safe_snapshot_json=jsonb_set(safe_snapshot_json, '{source_refs}',
        (safe_snapshot_json->'source_refs') || $2::jsonb) WHERE id=$1`,
      [earlier.snapshot.id, JSON.stringify([{ type: "project_brief_version", id: brief, version: "v1" }])],
    );
    const next = await plan();
    await expect(deliver(next)).resolves.toBeDefined();
    const ranked = normalizeContextItem({
      sourceRef: { type: "project_public_summary", id: citedProject }, acquisition: "retrieval",
      selection: "ranked", semanticRole: "reference_data", text: "Cited by held Brief\nSynthetic public summary",
      trust: "derived", sensitivity: "normal", visibility: "space_shared", spaceId: SPACE, ownerUserId: USER,
      egressEligible: true, rank: 1, revalidation: {
        status: "live", checked_at: publishedAt.toISOString(), source_updated_at: publishedAt.toISOString(),
        source_connection_ids: [], publication_id: publication, source_draft_version: 1,
      },
    });
    const overlapping = new RuntimeContextPlanner().plan({
      executionControlSnapshotId: CONTROL, setupRef: next.setup_ref, turn: next.turn_request,
      model: next.window_plan.model, directItems: next.items, retrievalItems: [ranked],
    });
    expect((await deliver(overlapping)).snapshot.source_refs).toContainEqual(
      expect.objectContaining({ type: "project_public_summary", id: citedProject }),
    );
    const writer = await db.pool.connect();
    let finished = false;
    let racing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await writer.query("BEGIN");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await new PgProjectRepository(writer).revokePublicSummary(identity, citedProject);
      racing = Promise.allSettled([deliver(overlapping).finally(() => { finished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => finished });
      expect(finished).toBe(false);
      await writer.query("COMMIT");
      expect((await racing)[0]).toMatchObject({
        status: "rejected", reason: { statusCode: 409, message: "Invocation Delivery Project Brief source lineage changed; read again" },
      });
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      writer.release();
      await racing;
    }
    await expect(deliver(next)).rejects.toBeInstanceOf(RevokedResumeResourceError);
    await expect(deliver(overlapping)).rejects.toBeInstanceOf(RevokedResumeResourceError);
  });

  it("does not attribute a different current session's fresh launch to an unbound resume", async () => {
    await seedBuiltinSkillPackages(db.pool, SPACE);
    await resumeHeldSession();
    await deliver(await plan());
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,started_at,created_at,updated_at)
      VALUES ($1,$2,$3,1,'running',$4,now(),now(),now())`, [randomUUID(), SPACE, RUN, randomUUID()]);
    const target = randomUUID();
    await db.pool.query(`INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,
      to_jsonb(r) || jsonb_build_object('id',$2::text))).* FROM runs r WHERE id=$1`, [RUN, target]);
    await db.pool.query("UPDATE runs SET model_override_json='{}' WHERE id=$1", [RUN]);
    await db.pool.query("UPDATE host_threads SET vendor_session_id='vendor-2' WHERE id=$1", [THREAD]);
    await expect(checkResume(target)).resolves.toBeUndefined();
    // A prior explicit delivery can be the only snapshot entry when it was
    // deduplicated against the Agent's autonomous Skill.
    await db.pool.query(`UPDATE invocation_snapshots SET safe_snapshot_json=jsonb_set(
      safe_snapshot_json, '{source_refs}', jsonb_build_array(jsonb_build_object(
        'type','skill_package_binding','id',$2::text,'version','fingerprint')))
      WHERE invocation_id=$1`, [RUN, randomUUID()]);
    await db.pool.query(`UPDATE runs SET model_override_json='{"host_thread":{"runtime_session_id":"vendor-1"}}'
      WHERE id=$1`, [RUN]);
    const refusal = await checkResume(target).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(RevokedResumeResourceError);
    await (refusal as RevokedResumeResourceError).retireSession(db.pool);
    expect((await db.pool.query("SELECT vendor_session_id,retired_vendor_session_ids FROM host_threads WHERE id=$1", [THREAD])).rows[0])
      .toEqual({ vendor_session_id: "vendor-2", retired_vendor_session_ids: ["vendor-1"] });
  });

  it("keeps a fresh parked session separate from an older retired session", async () => {
    await seedBuiltinSkillPackages(db.pool, SPACE);
    await resumeHeldSession();
    await db.pool.query(`UPDATE runs SET model_override_json=model_override_json #- '{host_thread,runtime_session_id}' WHERE id=$1`, [RUN]);
    await deliver(await plan());
    await launch(RUN);
    await reportSession(RUN, "vendor-1");
    await new RevokedResumeResourceError(THREAD, "vendor-1").retireSession(db.pool);

    const parked = await threadRun(null);
    const launchId = await launch(parked);
    await db.pool.query("UPDATE runs SET status='waiting_for_review' WHERE id=$1", [parked]);
    await new PgRunRepository(db.pool).recordParkedHostThreadSession({
      run_id: parked, space_id: SPACE, vendor_session_id: "vendor-2", launch_id: launchId,
    });
    expect((await db.pool.query(`SELECT model_override_json #>> '{host_thread,runtime_session_id}' AS session
      FROM runs WHERE id=$1`, [parked])).rows[0]?.session).toBe("vendor-2");
    await expect(checkResume(parked)).resolves.toBeUndefined();
    await db.pool.query("UPDATE host_threads SET vendor_session_id='vendor-2',vendor_session_launch_id=$2 WHERE id=$1", [THREAD, launchId]);
    await expect(checkResume(await threadRun("vendor-2"))).resolves.toBeUndefined();
  });

  it("checks the session's original delivery across an interleaved launch for a different session", async () => {
    await seedBuiltinSkillPackages(db.pool, SPACE);
    await resumeHeldSession();
    await db.pool.query(`UPDATE runs SET model_override_json=model_override_json #- '{host_thread,runtime_session_id}' WHERE id=$1`, [RUN]);
    await deliver(await plan());
    await launch(RUN);
    await reportSession(RUN, "vendor-1");
    await launch(await threadRun("vendor-0"));
    const continuation = await threadRun("vendor-1");
    const launchId = await launch(continuation);
    await db.pool.query("UPDATE host_threads SET vendor_session_launch_id=$2 WHERE id=$1", [THREAD, launchId]);
    await expect(checkResume(await threadRun("vendor-1"))).rejects.toBeInstanceOf(RevokedResumeResourceError);
  });

  it.each([false, true])("reauthorizes a historical explicit selection without requiring reselection (autonomous=%s)", async autonomous => {
    const fixture = { ...builtinSkillFixture(), autonomous };
    const shipped = BUILTIN_SKILL_PACKAGES as BuiltinSkillPackage[];
    if (autonomous) shipped.push(fixture);
    try {
      await seedBuiltinSkillPackages(db.pool, SPACE, [fixture]);
      await resumeHeldSession();
      const pkg = await loadSkillPackageContent(db.pool, SPACE, builtinSkillPackageId(SPACE, fixture));
      await db.pool.query(`UPDATE agent_versions SET context_policy_json=$2::jsonb WHERE id=$1`,
        [VERSION, JSON.stringify({ system_resources: { skills: autonomous ? [fixture.key] : [] } })]);
      const identity = { spaceId: SPACE, userId: USER };
      const binding = await new PgSkillsRepository(db.pool).createSkillBindingProposal(identity, pkg.skill_package_id, {
        scope_type: "project", scope_id: PROJECT, enabled: true,
      });
      await new PgProposalApplyService(config, createDefaultProposalApplierRegistry()).accept(binding.id, identity);
      const messageId = randomUUID();
      await db.pool.query(`INSERT INTO messages (id,space_id,session_id,user_id,role,content,path_depth,branch_path,created_at)
        VALUES ($1,$2,$3,$4,'user','Use this Skill.',0,'/',now())`, [messageId, SPACE, session, USER]);
      await db.pool.query(`INSERT INTO message_input_parts
        (id,space_id,session_id,message_id,position,kind,skill_package_id,display_name,media_type,byte_size,sha256)
        VALUES ($1,$2,$3,$4,0,'skill',$5,$6,'application/vnd.rainver.skill',0,$7)`,
      [randomUUID(), SPACE, session, messageId, pkg.skill_package_id, pkg.package_name, pkg.package_hash]);
      await db.pool.query(`UPDATE runs SET model_override_json=model_override_json || jsonb_build_object(
        'chat_turn',jsonb_build_object('schema_version','chat_turn.v1','user_message_id',$2::text)) WHERE id=$1`, [RUN, messageId]);
      const original = await deliver(await plan(messageId));
      expect(original.delivery.skill_packages).toHaveLength(1);
      expect(original.snapshot.source_refs.map(ref => ref.type)).toContain("skill_package_binding");
      expect(original.snapshot.source_refs.filter(ref => ref.type === "role_system_skill")).toHaveLength(autonomous ? 1 : 0);
      await launch(RUN);

      const followup = await plan();
      expect(followup.items.some(item => item.source_ref.type === "skill_package_binding")).toBe(false);
      await expect(previewRelease(followup)).resolves.toBe("released");
      await expect(deliver(followup)).resolves.toBeDefined();

      if (autonomous) {
        // Simulate an older Delivery with the binding as its only provenance.
        await db.pool.query(`UPDATE invocation_snapshots SET safe_snapshot_json=jsonb_set(safe_snapshot_json, '{source_refs}',
          (SELECT jsonb_agg(ref) FROM jsonb_array_elements(safe_snapshot_json->'source_refs') AS refs(ref)
            WHERE ref->>'type'<>'role_system_skill'))
          WHERE invocation_id=$1`, [RUN]);
        const nextVersion = randomUUID();
        await db.pool.query(`INSERT INTO agent_versions (id,agent_id,space_id,version_label,system_prompt,context_policy_json,
          memory_policy_json,capabilities_json,tool_permissions_json,created_at)
          VALUES ($1,$2,$3,'v2','Updated assistant','{}','{}','[]','{}',now())`, [nextVersion, AGENT, SPACE]);
        const next = await threadRun("vendor-1");
        await db.pool.query("UPDATE runs SET agent_version_id=$2 WHERE id=$1", [next, nextVersion]);
        await expect(checkResume(next)).rejects.toBeInstanceOf(RevokedResumeResourceError);
      } else {
        await db.pool.query("UPDATE skill_bindings SET enabled=false WHERE proposal_id=$1", [binding.id]);
        await expect(previewRelease(followup)).rejects.toBeInstanceOf(RevokedResumeResourceError);
        await expect(deliver(followup)).rejects.toBeInstanceOf(RevokedResumeResourceError);
      }
    } finally {
      if (autonomous) shipped.pop();
    }
  });

  it("leaves out unseeded Skills and arbitrary Data Pack declarations", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE agent_versions SET context_policy_json=$2::jsonb WHERE id=$1`, [VERSION,
      JSON.stringify({ system_resources: { skills: [SKILL.key], data_packs: ["unknown_pack", PHD_OPPORTUNITY_SOURCES.id] } })]);
    const envelope = await plan();
    expect(roleItems(envelope).map(item => `${item.source_ref.type}:${item.source_ref.id}@${item.source_ref.version}`).sort()).toEqual([
      `system_data_pack:${PHD_OPPORTUNITY_SOURCES.id}@${dataPackDeliveryVersion(PHD_OPPORTUNITY_SOURCES)}`,
    ]);
    const accepted = await deliver(envelope);
    expect(accepted.delivery.skill_packages).toBeUndefined();
    expect(packRefs(accepted.snapshot.source_refs)).not.toContain("unknown_pack@unavailable");
  });

  it("notifies only an applicable Role of audience withdrawal and refuses resume with a held copy", async () => {
    if (!db.available) return;
    await resumeHeldSession();
    await deliver(await plan());
    await launch(RUN);
    await recordHeld();

    const content = "Current release for another Role";
    const restricted = { ...PHD_OPPORTUNITY_SOURCES, content_version: "2099.01.01", content,
      content_sha256: dataPackContentSha256(content), consumers: ["another.role"] };
    const neverApplicable = { ...restricted, id: "never_applicable" };
    await publishSystemDataPacks(db.pool, [restricted, neverApplicable]);
    shipPack(restricted);
    await db.pool.query("UPDATE agent_versions SET context_policy_json=$2::jsonb WHERE id=$1", [VERSION,
      JSON.stringify({ system_resources: { ...DECLARATION.system_resources, data_packs: [restricted.id, neverApplicable.id, "unknown_pack"] } })]);

    const withdrawn = await plan();
    expect(packDelivery(withdrawn)).toEqual(["unavailable"]);
    await expect(previewRelease(withdrawn)).rejects.toBeInstanceOf(RevokedResumeResourceError);
    await expect(deliver(withdrawn)).rejects.toBeInstanceOf(RevokedResumeResourceError);

    await db.pool.query(`UPDATE runs SET model_override_json=model_override_json #- '{host_thread,runtime_session_id}' WHERE id=$1`, [RUN]);
    const fresh = await deliver(await plan());
    expect(packRefs(fresh.snapshot.source_refs)).toEqual([`${restricted.id}@unavailable`]);
    const prompt = fresh.delivery.message_blocks.map(block => block.content).join("\n");
    expect(prompt).toContain("Do not use any copy of it from earlier in this session");
    expect(prompt).not.toContain(PHD_OPPORTUNITY_SOURCES.content);
    expect(prompt).not.toContain(content);
  });

  it("records the Data Pack version each Run relies on when a session resumes, upgrades or loses the pack", async () => {
    if (!db.available) return;
    await seedBuiltinSkillPackages(db.pool, SPACE);
    const current = `${PHD_OPPORTUNITY_SOURCES.id}@${dataPackDeliveryVersion(PHD_OPPORTUNITY_SOURCES)}`;
    await resumeHeldSession();
    // The thread holds nothing yet: the whole pack is sent and recorded.
    const first = await plan();
    expect(packDelivery(first)).toEqual(["full"]);
    expect(packRefs((await deliver(first)).snapshot.source_refs)).toEqual([current]);
    await launch(RUN);
    await recordHeld();

    // Same version, resumed session: the content is not sent again, but this
    // Run's snapshot still names the exact version it relies on.
    const resumed = await plan();
    expect(packDelivery(resumed)).toEqual(["held"]);
    expect(resumed.items.some(item => item.source_ref.type === "agent_version")).toBe(false);
    const resumedDelivery = await deliver(resumed);
    expect(packRefs(resumedDelivery.snapshot.source_refs)).toEqual([current]);
    expect(resumedDelivery.delivery.message_blocks.map(block => block.content).join("\n"))
      .toContain(`[Rainver Data Pack: ${PHD_OPPORTUNITY_SOURCES.id} @ ${PHD_OPPORTUNITY_SOURCES.content_version} — unchanged]`);
    // A held reference cannot pass for different content or another version.
    const forgedHeld = structuredClone(resumed);
    forgedHeld.items.find(item => item.source_ref.type === "system_data_pack")!.payload.text = "Forged sources";
    await expect(deliver(forgedHeld)).rejects.toMatchObject({ statusCode: 409, message: "Role system resource changed after planning" });

    // A new pack release changes the standing digest: the new version is sent and recorded.
    const upgradedContent = `${PHD_OPPORTUNITY_SOURCES.content}\n- Added in the next release.`;
    const upgradedPack = { ...PHD_OPPORTUNITY_SOURCES, content_version: "2099.01.01", content: upgradedContent,
      content_sha256: dataPackContentSha256(upgradedContent) };
    await publishSystemDataPacks(db.pool, [upgradedPack]);
    shipPack(upgradedPack);
    const visible = await listSystemResources(db.pool, config, { spaceId: SPACE, userId: USER });
    expect(visible.data_packs[0]).toMatchObject({
      current_version: upgradedPack.content_version, references: [{ id: AGENT, name: "PhD" }],
      releases: expect.arrayContaining([expect.objectContaining({ content_version: PHD_OPPORTUNITY_SOURCES.content_version,
        content: PHD_OPPORTUNITY_SOURCES.content })]),
    });
    await expect(publishSystemDataPacks(db.pool, [{ ...upgradedPack, content: "changed", content_sha256: dataPackContentSha256("changed") }]))
      .rejects.toThrow("immutable");
    expect((await listPublishedDataPackReleases(db.pool)).find(release => release.content_version === upgradedPack.content_version))
      .toEqual(upgradedPack);
    // A plan made before the release is refused rather than delivered stale.
    await expect(deliver(resumed)).rejects.toMatchObject({ statusCode: 409 });
    const upgraded = await plan();
    expect(packDelivery(upgraded)).toEqual(["full"]);
    expect(packRefs((await deliver(upgraded)).snapshot.source_refs)).toEqual([`${PHD_OPPORTUNITY_SOURCES.id}@2099.01.01+sha256:${dataPackContentSha256(upgradedContent)}`]);
    await recordHeld();
    expect(packDelivery(await plan())).toEqual(["held"]);

    // A retained copy blocks native resume when the pack fails its hash.
    // A fresh session may receive the unavailable notice.
    shipPack({ ...PHD_OPPORTUNITY_SOURCES, content: upgradedContent });
    const missing = await plan();
    expect(packDelivery(missing)).toEqual(["unavailable"]);
    await expect(previewRelease(missing)).rejects.toBeInstanceOf(RevokedResumeResourceError);
    await expect(deliver(missing)).rejects.toBeInstanceOf(RevokedResumeResourceError);
    await db.pool.query(`UPDATE runs SET model_override_json=model_override_json #- '{host_thread,runtime_session_id}' WHERE id=$1`, [RUN]);
    const missingDelivery = await deliver(await plan());
    expect(packRefs(missingDelivery.snapshot.source_refs)).toEqual([`${PHD_OPPORTUNITY_SOURCES.id}@unavailable`]);
    expect(missingDelivery.delivery.message_blocks.map(block => block.content).join("\n"))
      .toContain("Do not use any copy of it from earlier in this session");
    // A notice cannot be replayed once the pack is deliverable again.
    shipPack(PHD_OPPORTUNITY_SOURCES);
    await expect(deliver(missing)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("delivers the Role system Skill alongside four explicit selections", async () => {
    if (!db.available) return;
    await seedBuiltinSkillPackages(db.pool, SPACE);
    const fixtures = ["1.0.0", "2.0.0", "3.0.0", "4.0.0"].map(version => builtinSkillFixture(version));
    await seedBuiltinSkillPackages(db.pool, SPACE, fixtures);
    const selected = await Promise.all(fixtures.map(async pkg => ({
      binding_id: randomUUID(), content: await loadSkillPackageContent(db.pool, SPACE, builtinSkillPackageId(SPACE, pkg)),
    })));
    // The selection path itself (bindings, message parts) is covered by
    // runtimeContextDeliveryDb; here it yields four explicit selections, for
    // planning and for the Delivery gate's locked re-check alike.
    vi.spyOn(PgRuntimeSkillProvider.prototype, "loadCandidatesForRun").mockResolvedValue(selected);
    const envelope = await plan();
    expect(envelope.items.filter(item => item.source_ref.type === "skill_package_binding")).toHaveLength(4);
    const accepted = await deliver(envelope);
    expect(accepted.delivery.skill_packages?.map(skill => skill.content.skill_package_id).sort()).toEqual([
      ...selected.map(skill => skill.content.skill_package_id), builtinSkillPackageId(SPACE, SKILL),
    ].sort());
    expect(accepted.delivery.message_blocks.map(block => block.content).join("\n")).toContain("Your Agent configuration includes the Rainver system Skill");
  });

  it("follows the plugin's companion admission in acquisition, preview release and Delivery", async () => {
    if (!db.available) return;
    await seedBuiltinSkillPackages(db.pool, SPACE);
    const admitted = await plan();
    expect(roleItems(admitted)).toHaveLength(2);
    await expect(previewRelease(admitted)).resolves.toBe("released");
    const preview = await createProductionRuntimeContextPlanningService(db.pool, config).preview({
      identity: { spaceId: SPACE, userId: USER },
      turn: { work_context_scope_id: RUN, expected_setup_version: 1, current_message_ref: { type: "run_request", id: RUN },
        one_off_refs: [], invocation_purpose: "agent_task" },
    });
    expect(roleItems(preview)).toHaveLength(2);

    const cases: Array<[string, string, string]> = [
      ["the plugin is disabled", "UPDATE official_plugin_enablements SET enabled=false WHERE plugin_id='phd_application' AND $1::varchar IS NOT NULL", "UPDATE official_plugin_enablements SET enabled=true WHERE plugin_id='phd_application' AND $1::varchar IS NOT NULL"],
      ["the Project unbinds the plugin", "UPDATE official_plugin_project_bindings SET status='unbound' WHERE space_id=$1", "UPDATE official_plugin_project_bindings SET status='bound' WHERE space_id=$1"],
      ["the Agent leaves the Room", "UPDATE room_agent_members SET status='removed' WHERE space_id=$1", "UPDATE room_agent_members SET status='active' WHERE space_id=$1"],
      ["the Run leaves its Project", "UPDATE runs SET project_id=NULL WHERE space_id=$1", `UPDATE runs SET project_id='${PROJECT}' WHERE space_id=$1`],
    ];
    for (const [label, revoke, restore] of cases) {
      await db.pool.query(revoke, [SPACE]);
      // A plan made while admitted is not delivered or previewed afterwards.
      await expect(deliver(admitted), label).rejects.toMatchObject({ statusCode: 409 });
      await expect(previewRelease(admitted), label).rejects.toMatchObject({ statusCode: 409 });
      if (label !== "the Run leaves its Project") {
        expect(roleItems(await plan()), label).toEqual([]);
        expect(roleItems(await createProductionRuntimeContextPlanningService(db.pool, config).preview({
          identity: { spaceId: SPACE, userId: USER },
          turn: { work_context_scope_id: RUN, expected_setup_version: 1, current_message_ref: { type: "run_request", id: RUN },
            one_off_refs: [], invocation_purpose: "agent_task" },
        })), label).toEqual([]);
      }
      await db.pool.query(restore, [SPACE]);
    }
    expect(roleItems(await plan())).toHaveLength(2);
  });

  it("stores and releases a companion Agent's preview through the preview Job and result route, and withholds it after unbind", async () => {
    if (!db.available) return;
    await seedBuiltinSkillPackages(db.pool, SPACE);
    const job = await requestPreview();
    const released = await readPreview(job);
    expect(released.withheld).toBe(0);
    expect(roleItems(released.result!).map(item => item.source_ref.type).sort()).toEqual(["role_system_skill", "system_data_pack"]);

    await db.pool.query(`UPDATE official_plugin_project_bindings SET status='unbound' WHERE space_id=$1`, [SPACE]);
    expect(await readPreview(job)).toEqual({ job_id: job, status: "completed", result: null, withheld: 1 });
    await db.pool.query(`UPDATE official_plugin_project_bindings SET status='bound' WHERE space_id=$1`, [SPACE]);
    expect((await readPreview(job)).withheld).toBe(0);
  });
});
