import {adminSession} from './support/adminSession.js';
import {waitForBlockedBy} from './support/lockWait.js';
import { mkdtemp, rm } from "node:fs/promises";
import { TWO_ARTICLE_HTML, CUSTOM_SOURCE_LIST_PIPELINE } from "./support/customSourceFixtures.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedLegacyCustomSourceVersion, seedCustomSourceWorld, upsertCustomSourceSpacePolicy } from "./support/customSourceWorld.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { runtimeConfig } from "./support/runtimeConfig.js";
import { CustomSourceCreateFlowService } from "../src/modules/sources/customSources/customSourceCreateFlowService.js";
import { CustomSourceRepairService } from "../src/modules/sources/customSources/customSourceRepairService.js";
import { HttpError } from "../src/modules/routeUtils/common.js";
import { PgCustomSourceHandlerRepository } from "../src/modules/sources/customSources/customSourceHandlerRepository.js";
import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";

// Real-Postgres integration tests for repair and rollback.
// The suite skips when that database is unreachable. CI sets
// REQUIRE_TEST_POSTGRES, which fails the run instead of skipping.

const SPACE_A = "space-a";
const IDENTITY = { spaceId: SPACE_A, userId: "user-1" };

let config: ServerConfig | undefined;
let createFlow: CustomSourceCreateFlowService | undefined;
let repairService: CustomSourceRepairService | undefined;
let artifactStorageRoot: string | undefined;

const db = useTestDatabase(import.meta.filename, { max: 10 });

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["jobs", "retrieval_edges", "retrieval_chunks", "retrieval_aliases", "retrieval_objects", "policy_decision_records", "proposal_approvals", "proposals", "runs", "space_memberships", "source_handler_runs", "source_handler_versions", "source_recipe_versions", "source_connections", "source_connectors", "scheduler_tasks", "settings", "artifacts", "extraction_jobs", "source_items", "source_snapshots", "extracted_evidence", "credentials", "source_provider_connectors", "source_providers", "users", "spaces"],
    { cascade: true },
  );
  await seedCustomSourceWorld(db.pool, IDENTITY);
  artifactStorageRoot = await mkdtemp(join(tmpdir(), "custom-source-repair-artifacts-"));
  config = runtimeConfig({
    ...loadConfig({}),
    databaseUrl: db.connectionUri,
    artifactStorageRoot,
    customSourceAllowedLanguages: ["typescript_node", "declarative_pipeline_v1"],
  });
  createFlow = new CustomSourceCreateFlowService(db.pool, config);
  repairService = new CustomSourceRepairService(db.pool, config);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (artifactStorageRoot) await rm(artifactStorageRoot, { recursive: true, force: true });
});

const FIXTURE_HTML = TWO_ARTICLE_HTML;

const PIPELINE = CUSTOM_SOURCE_LIST_PIPELINE;

async function createActivePipelineConnection(): Promise<{ connectionId: string; activeVersionId: string }> {
  const connection = await createFlow!.createDraft(IDENTITY, {
    name: "Example Pipeline Source",
    endpoint_url: "https://example.com/list",
    config: {},
  });
  const connectionId = connection.source_connection_id;
  const version = await createFlow!.generateHandler(IDENTITY, connectionId, {
    generation_mode: "pipeline",
    pipeline: PIPELINE,
  });
  expect(version.language).toBe("declarative_pipeline_v1");
  await createFlow!.testHandler(IDENTITY, connectionId, {
    handler_version_id: version.id,
    fixture_html: FIXTURE_HTML,
  });
  const activation = await createFlow!.activateHandler(IDENTITY, connectionId, { handler_version_id: version.id });
  expect(activation.status).toBe("active");
  return { connectionId, activeVersionId: version.id };
}

describe("CustomSourceRepairService.repairHandler (declarative_pipeline_v1)", () => {
  it("auto-activates an unchanged-envelope repair reusing the active version's stored pipeline", async () => {
    if (!db.available) return;
    const { connectionId, activeVersionId } = await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });

    const result = await repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML });
    expect(result.status).toBe("active");
    if (result.status !== "active") throw new Error("unreachable");
    expect(result.handler_version.language).toBe("declarative_pipeline_v1");
    expect(result.previous_handler_version_id).toBe(activeVersionId);

    const connectionRow = await db.pool.query<{ active_handler_version_id: string }>(
      `SELECT active_handler_version_id FROM source_connections WHERE id = $1`,
      [connectionId],
    );
    expect(connectionRow.rows[0]?.active_handler_version_id).toBe(result.handler_version.id);
  });

  it("accepts an explicit pipeline override in the repair request instead of reusing the active version's", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });
    const updatedPipeline = {
      ...PIPELINE,
      steps: [...PIPELINE.steps, { type: "follow_link", items_var: "items", max_follow: 0 }],
    };

    const result = await repairService!.repairHandler(IDENTITY, connectionId, {
      fixture_html: FIXTURE_HTML,
      pipeline: updatedPipeline,
    });
    expect(result.status).toBe("active");
    if (result.status !== "active") throw new Error("unreachable");
    expect((result.handler_version.manifest_json as { pipeline: { steps: unknown[] } }).pipeline.steps).toHaveLength(3);
  });
});

describe("CustomSourceRepairService.repairHandler commit barrier", () => {
  // Admission passed and the repair's external test is running; the person then
  // pauses the Source (the canonical channel writer commits) or it is deleted.
  // The tested candidate may settle the Source only under what it was admitted
  // against: it must not activate, revive the paused channel, or schedule a scan.
  async function repairWhile(change: (connectionId: string) => Promise<void>, statusCode=409) {
    const { connectionId, activeVersionId } = await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });
    const testHandler = CustomSourceCreateFlowService.prototype.testHandler;
    vi.spyOn(CustomSourceCreateFlowService.prototype, "testHandler").mockImplementation(async function (this: CustomSourceCreateFlowService, ...args) {
      const outcome = await testHandler.apply(this, args);
      await change(connectionId);
      return outcome;
    });
    await expect(repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML }))
      .rejects.toMatchObject({ statusCode });
    const after = (await db.pool.query<{ active_handler_version_id: string; repair_status: string }>(
      `SELECT active_handler_version_id, repair_status FROM source_connections WHERE id = $1`, [connectionId])).rows[0]!;
    expect(after).toMatchObject({ active_handler_version_id: activeVersionId, repair_status: "repair_required" });
    expect((await db.pool.query(`SELECT id FROM source_handler_versions WHERE source_connection_id = $1 AND status = 'active'`, [connectionId])).rows)
      .toEqual([{ id: activeVersionId }]);
    return connectionId;
  }

  it("a Source paused while its repair was tested stays paused, with the tested version not activated", async () => {
    if (!db.available) return;
    const { SourceChannelService } = await import("../src/modules/sources/channels/sourceChannelService.js");
    const connectionId = await repairWhile(async (id) => {
      const channel = (await db.pool.query<{ id: string }>(`SELECT id FROM source_channels WHERE source_connection_id = $1`, [id])).rows[0]!.id;
      await new SourceChannelService(db.pool, config!).update(IDENTITY, channel, { status: "paused" });
    });
    expect((await db.pool.query(`SELECT status FROM source_channels WHERE source_connection_id = $1`, [connectionId])).rows)
      .toEqual([{ status: "paused" }]);
  });

  it("a Source deleted while its repair was tested is not revived", async () => {
    if (!db.available) return;
    const connectionId = await repairWhile(async (id) => {
      await db.pool.query(`UPDATE source_connections SET deleted_at = now() WHERE id = $1`, [id]);
    });
    expect((await db.pool.query(`SELECT deleted_at IS NOT NULL AS deleted FROM source_connections WHERE id = $1`, [connectionId])).rows[0]).toEqual({ deleted: true });
  });
  it('a user disabled through the real auth endpoint while its repair was tested cannot activate it',async()=>{
    const admin=await adminSession(db.pool,config!,SPACE_A);
    try{await repairWhile(async()=>{expect((await admin.disable(IDENTITY.userId)).statusCode).toBe(200);},403);}
    finally{await admin.app.close();}
  });

  it('final repair authority locks users until commit, so auth disable waits for activation',async()=>{
    const {connectionId}=await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool,SPACE_A,{same_envelope_repair_auto_apply:true});
    const admin=await adminSession(db.pool,config!,SPACE_A),holder=await db.pool.connect();let done=false,disabled=false;
    let repairing:ReturnType<CustomSourceRepairService['repairHandler']>|undefined,disabling:ReturnType<typeof admin.disable>|undefined;
    try{
      await holder.query('BEGIN');// Barrier late in the repair transaction (the activated Channel's row write), after the users lock.
      await holder.query('LOCK TABLE source_channels IN SHARE MODE');
      const pid=Number((await holder.query('SELECT pg_backend_pid() pid')).rows[0].pid);
      repairing=repairService!.repairHandler(IDENTITY,connectionId,{fixture_html:FIXTURE_HTML}).finally(()=>{done=true;});
      await waitForBlockedBy(db.pool,pid,{settled:()=>done});expect(done).toBe(false);
      const repairPid=Number((await db.pool.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))',[pid])).rows[0].pid);
      disabling=admin.disable(IDENTITY.userId).finally(()=>{disabled=true;});
      await waitForBlockedBy(db.pool,repairPid,{settled:()=>disabled});expect(disabled).toBe(false);
      await holder.query('COMMIT');expect((await repairing).status).toBe('active');expect((await disabling).statusCode).toBe(200);
    }finally{await holder.query('ROLLBACK').catch(()=>undefined);holder.release();await Promise.allSettled([repairing,disabling]);await admin.app.close();}
  });

});

describe("CustomSourceRepairService.repairHandler", () => {
  it("rejects repair of a removed handler language before creating candidates or changing repair state", async ctx => {
    if (!db.available) return ctx.skip();
    const connection = await createFlow!.createDraft(IDENTITY, {
      name: "Retained legacy source", endpoint_url: "https://example.com/list", config: { list_selector: "article" },
    });
    const version = await seedLegacyCustomSourceVersion(db.pool, IDENTITY, connection.id, { status: "active" });
    // Model a version that was activated before legacy execution was frozen.
    await db.pool.query("UPDATE source_handler_versions SET status='active', activated_at=now(), test_result_json='{\"status\":\"succeeded\"}' WHERE id=$1", [version.id]);
    await db.pool.query("UPDATE source_connections SET active_handler_version_id=$2, status='active' WHERE id=$1", [connection.id, version.id]);
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });
    const fetch = vi.spyOn(globalThis, "fetch");

    await expect(repairService!.repairHandler(IDENTITY, connection.id, {}))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("language has been removed") });
    expect(fetch).not.toHaveBeenCalled();
    expect((await db.pool.query("SELECT active_handler_version_id, repair_status FROM source_connections WHERE id=$1", [connection.id])).rows[0])
      .toMatchObject({ active_handler_version_id: version.id, repair_status: "ok" });
    expect((await db.pool.query("SELECT id FROM source_handler_versions WHERE source_connection_id=$1", [connection.id])).rows)
      .toEqual([{ id: version.id }]);
    expect((await db.pool.query("SELECT id FROM source_items WHERE connection_id=$1", [connection.id])).rows).toEqual([]);
    expect((await db.pool.query("SELECT id FROM proposals")).rows).toEqual([]);
    expect((await db.pool.query("SELECT id FROM artifacts")).rows).toEqual([]);
    expect((await db.pool.query("SELECT id FROM source_handler_runs WHERE source_connection_id=$1", [connection.id])).rows).toEqual([]);
  });

  it("rejects repair for a connection with no active handler version", async () => {
    if (!db.available) return;
    const connection = await createFlow!.createDraft(IDENTITY, {
      name: "Draft Only",
      endpoint_url: "https://example.com/list",
      config: { list_selector: "article" },
    });
    await expect(repairService!.repairHandler(IDENTITY, connection.id, { fixture_html: FIXTURE_HTML })).rejects.toThrow(
      HttpError,
    );
  });

  it("rejects a repair call while one is already in progress for the same connection", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();
    await db.pool.query(`UPDATE source_connections SET repair_status = 'repair_pending' WHERE id = $1`, [connectionId]);

    await expect(
      repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML }),
    ).rejects.toThrow(HttpError);
  });


  it("auto-activates an unchanged-envelope repair when Space policy allows it", async () => {
    if (!db.available) return;
    const { connectionId, activeVersionId } = await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });

    const result = await repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML });
    expect(result.status).toBe("active");
    if (result.status !== "active") throw new Error("unreachable");
    expect(result.handler_version.id).not.toBe(activeVersionId);
    expect(result.previous_handler_version_id).toBe(activeVersionId);

    const connectionRow = await db.pool.query<{ active_handler_version_id: string; repair_status: string }>(
      `SELECT active_handler_version_id, repair_status FROM source_connections WHERE id = $1`,
      [connectionId],
    );
    expect(connectionRow.rows[0]).toMatchObject({
      active_handler_version_id: result.handler_version.id,
      repair_status: "ok",
    });
    const previousVersionRow = await db.pool.query<{ status: string }>(
      `SELECT status FROM source_handler_versions WHERE id = $1`,
      [activeVersionId],
    );
    expect(previousVersionRow.rows[0]?.status).toBe("superseded");
  });

  it("creates a custom_source_repair_activation proposal when the envelope is unchanged but Space policy disallows auto-apply", async () => {
    if (!db.available) return;
    const { connectionId, activeVersionId } = await createActivePipelineConnection();
    // same_envelope_repair_auto_apply defaults to false.

    const result = await repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML });
    expect(result.status).toBe("pending_approval");
    if (result.status !== "pending_approval") throw new Error("unreachable");
    expect(result.deltas).toEqual([]);

    const proposalColumns = `id, space_id, proposal_type, title, payload_json, project_folder_id, visibility,
              created_by_user_id, owner_user_id, created_by_run_id, project_id`;
    const proposalRow = await db.pool.query<{
      id: string;
      space_id: string;
      proposal_type: string;
      title: string | null;
      payload_json: Record<string, unknown>;
      project_folder_id: string | null;
      visibility: string;
      created_by_user_id: string | null;
      owner_user_id: string | null;
      created_by_run_id: string | null;
      project_id: string | null;
    }>(`SELECT ${proposalColumns} FROM proposals WHERE id = $1`, [result.proposal_id]);
    expect(proposalRow.rows[0]?.proposal_type).toBe("custom_source_repair_activation");
    expect(proposalRow.rows[0]?.payload_json).toMatchObject({
      source_connection_id: connectionId,
      previous_handler_version_id: activeVersionId,
      new_handler_version_id: result.handler_version.id,
      envelope_unchanged: true,
    });

    const connectionRow = await db.pool.query<{ active_handler_version_id: string; repair_status: string }>(
      `SELECT active_handler_version_id, repair_status FROM source_connections WHERE id = $1`,
      [connectionId],
    );
    expect(connectionRow.rows[0]).toMatchObject({ active_handler_version_id: activeVersionId, repair_status: "repair_pending" });

    // Accepting through the real proposal applier registry activates the repaired version.
    const applied = await createDefaultProposalApplierRegistry().apply({
      config: config!,
      db: db.pool,
      proposal: proposalRow.rows[0]!,
      userId: IDENTITY.userId,
    });
    expect(applied.result).toMatchObject({ status: "active", handler_version_id: result.handler_version.id });
  });

  it("ends the repair when its proposal is rejected, so the connection can be repaired again", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();
    const result = await repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML });
    if (result.status !== "pending_approval") throw new Error("expected a repair proposal");

    const rejected = await PgProposalApplyService.fromConfig(config!).reject(result.proposal_id, IDENTITY);
    expect(rejected?.status).toBe("rejected");

    const connectionRow = await db.pool.query<{ repair_status: string }>(
      `SELECT repair_status FROM source_connections WHERE id = $1`,
      [connectionId],
    );
    expect(connectionRow.rows[0]?.repair_status).toBe("repair_required");
    await expect(repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML }))
      .resolves.toMatchObject({ status: "pending_approval" });
  });

  it("routes a permission-broadening repair through custom_source_policy_delta, not custom_source_repair_activation", async () => {
    if (!db.available) return;
    const { connectionId, activeVersionId } = await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });

    // capture_policy broadens extract_text -> archive_original
    // relative to the active version's envelope, independent of any fixture
    // content — this is what should make evaluateCustomSourceActivation
    // report a delta and route through the non-repair proposal types.
    const result = await repairService!.repairHandler(IDENTITY, connectionId, {
      fixture_html: FIXTURE_HTML,
      capture_policy: "archive_original",
    });
    expect(result.status).toBe("pending_approval");
    if (result.status !== "pending_approval") throw new Error("unreachable");
    expect(result.deltas.length).toBeGreaterThan(0);

    const proposalRow = await db.pool.query<{ proposal_type: string }>(`SELECT proposal_type FROM proposals WHERE id = $1`, [
      result.proposal_id,
    ]);
    expect(proposalRow.rows[0]?.proposal_type).toBe("custom_source_policy_delta");

    const versionRow = await db.pool.query<{ status: string }>(`SELECT status FROM source_handler_versions WHERE id = $1`, [
      activeVersionId,
    ]);
    expect(versionRow.rows[0]?.status).toBe("active");
  });

  it("marks repair_status back to repair_required when the regenerated version fails its fixture test", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();

    const result = await repairService!.repairHandler(IDENTITY, connectionId, {
      fixture_html: `<div class="article"><a href="https://evil.example/x">Bad</a><p>x</p></div>`,
    });
    expect(result.status).toBe("test_failed");

    const connectionRow = await db.pool.query<{ repair_status: string }>(
      `SELECT repair_status FROM source_connections WHERE id = $1`,
      [connectionId],
    );
    expect(connectionRow.rows[0]?.repair_status).toBe("repair_required");
  });
});

describe("CustomSourceRepairService.rollbackHandler", () => {
  it("404s when there is no superseded version to roll back to", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();
    await expect(repairService!.rollbackHandler(IDENTITY, connectionId, {})).rejects.toThrow(HttpError);
  });

  it("rolls back to the most recently superseded version", async () => {
    if (!db.available) return;
    const { connectionId, activeVersionId } = await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });
    const repaired = await repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML });
    expect(repaired.status).toBe("active");
    if (repaired.status !== "active") throw new Error("unreachable");

    const rollback = await repairService!.rollbackHandler(IDENTITY, connectionId, {});
    expect(rollback.status).toBe("active");
    expect(rollback.handler_version.id).toBe(activeVersionId);
    expect(rollback.previous_handler_version_id).toBe(repaired.handler_version.id);

    const connectionRow = await db.pool.query<{ active_handler_version_id: string }>(
      `SELECT active_handler_version_id FROM source_connections WHERE id = $1`,
      [connectionId],
    );
    expect(connectionRow.rows[0]?.active_handler_version_id).toBe(activeVersionId);

    const repairedVersionRow = await db.pool.query<{ status: string }>(
      `SELECT status FROM source_handler_versions WHERE id = $1`,
      [repaired.handler_version.id],
    );
    expect(repairedVersionRow.rows[0]?.status).toBe("superseded");
  });

  it("rejects rolling back to a draft/never-active version", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();
    const draftVersion = await createFlow!.generateHandler(IDENTITY, connectionId, { generation_mode: "pipeline", pipeline: CUSTOM_SOURCE_LIST_PIPELINE });
    await expect(
      repairService!.rollbackHandler(IDENTITY, connectionId, { target_version_id: draftVersion.id }),
    ).rejects.toThrow(HttpError);
  });

  it("cross-space connection access 404s", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();
    await expect(
      repairService!.repairHandler({ spaceId: "space-b", userId: "user-2" }, connectionId, {}),
    ).rejects.toThrow(HttpError);
    await expect(
      repairService!.rollbackHandler({ spaceId: "space-b", userId: "user-2" }, connectionId, {}),
    ).rejects.toThrow(HttpError);
  });
});

describe("Custom Source connection authority", () => {
  const MEMBER = { spaceId: SPACE_A, userId: "user-member" };

  it("lets readers read a connection's handlers and only its owner or a Space admin change them", async () => {
    if (!db.available) return;
    const { connectionId } = await createActivePipelineConnection();
    await upsertCustomSourceSpacePolicy(db.pool, SPACE_A, { same_envelope_repair_auto_apply: true });
    const repaired = await repairService!.repairHandler(IDENTITY, connectionId, { fixture_html: FIXTURE_HTML });
    expect(repaired.status).toBe("active");
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1, 'Member', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [MEMBER.userId],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', 'active', now(), now())`,
      [SPACE_A, MEMBER.userId],
    );
    const handlers = new PgCustomSourceHandlerRepository(db.pool, config!);
    const page = { limit: 10, offset: 0 };

    // Shared with the Space: readable, but not the member's to change.
    await db.pool.query(`UPDATE source_connections SET visibility = 'space_shared' WHERE id = $1`, [connectionId]);
    await expect(handlers.listHandlerVersions(MEMBER, connectionId, page)).resolves.toBeDefined();
    await expect(repairService!.rollbackHandler(MEMBER, connectionId, {})).rejects.toMatchObject({ statusCode: 403 });
    await expect(createFlow!.generateHandler(MEMBER, connectionId, {})).rejects.toMatchObject({ statusCode: 403 });

    // Private to its owner: not even readable.
    await db.pool.query(`UPDATE source_connections SET visibility = 'private' WHERE id = $1`, [connectionId]);
    await expect(handlers.listHandlerVersions(MEMBER, connectionId, page)).rejects.toMatchObject({ statusCode: 404 });
    await expect(handlers.getHandlerSummary(MEMBER, connectionId)).rejects.toMatchObject({ statusCode: 404 });

    const active = await db.pool.query<{ active_handler_version_id: string }>(
      `SELECT active_handler_version_id FROM source_connections WHERE id = $1`, [connectionId],
    );
    if (repaired.status !== "active") throw new Error("unreachable");
    expect(active.rows[0]?.active_handler_version_id).toBe(repaired.handler_version.id);
  });
});
