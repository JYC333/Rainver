import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pdfExtract from "../src/modules/sources/pdfExtract.js";
import { savePdfVersion } from "./support/savedPdf.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { simplePdfBytes } from "./fixtures/simplePdf.js";
import { startMockUpstream } from "./support/mockUpstream.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { retainReaderBody } from "./support/readingMaterial.js";
import { resetTables } from "./support/resetTables.js";
import {
  PgSourcePostProcessingRepository,
  SOURCE_POST_PROCESSING_TASK_TYPE,
  SOURCE_POST_PROCESSING_EVENT_JOB_TYPE,
  normalizeActions,
  normalizeInputConfig,
  normalizeTriggerConfig,
  sourceRuleExecutionFingerprint,
  type SourcePostProcessingRunOut,
} from "../src/modules/sources/postProcessing/repository.js";
import type { CredentialSpendBasis } from "../src/modules/policy/credentialSpend.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { PgArtifactFileReader } from "../src/modules/artifacts/fileReader.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { registerSourcePostProcessingHandler } from "../src/modules/sources/postProcessing/job.js";
import type { SourceConnectionRow } from "../src/modules/sources/sourceRepositoryRows.js";
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { SourcePostProcessingService } from "../src/modules/sources/postProcessing/service.js";
import { SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { enqueueDueSourcePostProcessingRules } from "../src/modules/sources/postProcessing/scheduler.js";
import { ProjectResearchInitialIntakeCoordinator } from "../src/modules/projectResearch/pipeline/initialIntakeCoordinator.js";
import { seedMainlineRoomsForAllProjects, seedRun, seedSpaceMember } from "./support/domainSeeds.js";
import { claimJobForHandler } from "./support/jobClaim.js";

const SPACE = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT = "55555555-5555-4555-8555-555555555555";
const AGENT = "77777777-7777-4777-8777-777777777777";
const AGENT_VERSION = "88888888-8888-4888-8888-888888888888";
const CONNECTOR = "33333333-3333-4333-8333-333333333333";
const CONNECTION = "44444444-4444-4444-8444-444444444444";


const db = useTestDatabase(import.meta.filename);

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["activity_records", "artifacts", "source_post_processing_item_decisions", "source_post_processing_runs", "source_post_processing_rules", "jobs", "retrieval_edges", "retrieval_chunks", "retrieval_aliases", "retrieval_objects", "extracted_evidence", "source_channel_item_links", "source_channel_user_subscriptions", "source_channels", "source_items", "scheduler_tasks", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "agent_runtime_profiles", "agent_versions", "agents", "projects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1,'Main','personal',$2,$2)`,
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
  await db.pool.query(
    `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
     VALUES ($1,$2,$3,'Research','active',$4,$4)`,
    [PROJECT, SPACE, OWNER, now],
  );
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query(
    `INSERT INTO agents (id, space_id, owner_user_id, name, status, current_version_id, created_at, updated_at, visibility)
     VALUES ($1,$2,$3,'Reusable Source Agent','active',NULL,$4,$4,'space_shared')`,
    [AGENT, SPACE, OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO agent_versions (
       id, agent_id, space_id, version_label, system_prompt,
       context_policy_json, memory_policy_json, capabilities_json,
       tool_permissions_json, created_at
     ) VALUES ($1,$2,$3,'v1','Summarize source','{}'::jsonb,
       '{}'::jsonb,'[]'::jsonb,'{}'::jsonb,$4)`,
    [AGENT_VERSION, AGENT, SPACE, now],
  );
  await db.pool.query(`UPDATE agents SET current_version_id = $2 WHERE id = $1`, [AGENT, AGENT_VERSION]);
  await db.pool.query(
    `INSERT INTO agent_runtime_profiles (
       id, space_id, agent_id, name, runtime_key, backend_mode, model_provider_id, model_name,
       runtime_config_json, runtime_policy_json, enabled, is_default, created_at, updated_at
     ) VALUES ($1,$2,$3,'Default','opencode','runtime_native',NULL,NULL,
       '{}'::jsonb,'{}'::jsonb,true,true,$4,$4)`,
    [randomUUID(), SPACE, AGENT, now],
  );
  await db.pool.query(
    `INSERT INTO source_connectors (
       id, connector_key, display_name, connector_type, ingestion_mode, status,
       capabilities_json, created_at, updated_at
     ) VALUES ($1,'rss','RSS','external_feed','pull','active','{}'::jsonb,$2,$2)`,
    [CONNECTOR, now],
  );
  await db.pool.query(
    `INSERT INTO source_providers (id, provider_key, display_name, provider_kind, category, status, capabilities_json, created_at, updated_at)
     VALUES ($1,'generic_rss','RSS','generic','feed','active','{}'::jsonb,$2,$2)`,
    [randomUUID(), now],
  );
  const provider = await db.pool.query<{ id: string }>(`SELECT id FROM source_providers WHERE provider_key='generic_rss'`);
  await db.pool.query(
    `INSERT INTO source_provider_connectors (id, provider_id, connector_id, status, priority, capabilities_json, created_at, updated_at)
     VALUES ($1,$2,$3,'active',0,'{}'::jsonb,$4,$4)`,
    [randomUUID(), provider.rows[0]!.id, CONNECTOR, now],
  );
  const mapping = await db.pool.query<{ id: string }>(`SELECT id FROM source_provider_connectors WHERE connector_id=$1`, [CONNECTOR]);
  await db.pool.query(
    `INSERT INTO source_connections (
       id, space_id, provider_connector_id, owner_user_id, name, status,
       capture_policy, trust_level, consent_json, policy_json, config_json, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,'arXiv','active','reference_only','normal','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$5)`,
    [CONNECTION, SPACE, mapping.rows[0]!.id, OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO source_channels (
       id, space_id, source_connection_id, created_by_user_id, name, channel_type, endpoint_url,
       query_json, provider_query_json, query_fingerprint, status, fetch_frequency, schedule_rule_json, created_at, updated_at
     ) VALUES ($1,$2,$1,$3,'arXiv Channel','feed','https://example.org/rss','{}'::jsonb,'{}'::jsonb,$1,'active','daily','{"frequency":"daily","hour":0,"minute":0}'::jsonb,$4,$4)`,
    [CONNECTION, SPACE, OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO source_channel_user_subscriptions (
       id, space_id, source_channel_id, user_id, status,
       library_enabled, digest_enabled, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`,
    [randomUUID(), SPACE, CONNECTION, OWNER, now],
  );
});

function repo(): PgSourcePostProcessingRepository {
  return new PgSourcePostProcessingRepository(db.pool);
}

class FakePostProcessingDb {
  calls: Array<{ sql: string; params: unknown[] }> = [];

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
    this.calls.push({ sql, params });
    return { rows: [{ id: "job-1", source_item_id: "item-1" } as T] };
  }
}

function sourceConnection(overrides: Partial<SourceConnectionRow> = {}): SourceConnectionRow {
  const now = new Date().toISOString();
  return {
    id: CONNECTION,
    space_id: SPACE,
    project_id: null,
    owner_user_id: OWNER,
    credential_id: null,
    visibility: "space_shared",
    access_level: "full",
    name: "arXiv",
    status: "active",
    capture_policy: "extract_text",
    trust_level: "normal",
    topic_hints_json: [],
    consent_json: {},
    policy_json: {},
    config_json: {},
    handler_kind: "rss",
    active_handler_version_id: null,
    active_recipe_version_id: null,
    repair_status: "ok",
    last_handler_run_id: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

async function seedItem(title: string, createdAt: string): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items (
       id, space_id, owner_user_id, visibility, connection_id, item_type,
       title, source_uri, excerpt, first_seen_at, last_seen_at,
       content_state, retention_policy, created_at, updated_at
     ) VALUES ($1,$2,$3,'space_shared',$4,'external_url',$5,$7,'Paper abstract',
       $6,$6,'excerpt_saved','summary_only',$6,$6)`,
    [id, SPACE, OWNER, CONNECTION, title, createdAt, `https://example.org/paper/${id}`],
  );
  await db.pool.query(
    `INSERT INTO source_channel_item_links (
       id, space_id, source_channel_id, source_item_id, status, matched_at, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,'active',$5,$5,$5)`,
    [randomUUID(), SPACE, CONNECTION, id, createdAt],
  );
  return id;
}

async function seedEvidence(itemId: string, title: string): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO extracted_evidence (
       id, space_id, owner_user_id, visibility, source_item_id, source_object_type, source_object_id,
       evidence_type, title, content_excerpt, trust_level, extraction_method,
       confidence, status, metadata_json, created_at, updated_at
     ) VALUES ($1,$2,$3,'space_shared',$4,'source_item',$4,'excerpt',$5,'Important excerpt',
       'normal','manual',0.8,'candidate','{}'::jsonb,$6,$6)`,
    [id, SPACE, OWNER, itemId, title, now],
  );
  return id;
}

describe("source post-processing repository queue helpers", () => {
  it("allows extracted text queueing for items that only have saved snapshots", async () => {
    const db = new FakePostProcessingDb();
    await new PgSourcePostProcessingRepository(db as never).queueFullTextExtractionForItems({
      spaceId: SPACE,
      connection: sourceConnection(),
      itemIds: ["item-1"],
      metadata: { source: "test" },
    });

    const sql = db.calls[0]?.sql ?? "";
    expect(sql).toContain("ii.content_state <> 'content_saved'");
    expect(sql).not.toContain("snapshot_saved");
  });

  it("appends source post-processing follow-ups instead of overwriting extraction metadata", async () => {
    const db = new FakePostProcessingDb();
    await new PgSourcePostProcessingRepository(db as never).queueFullTextExtractionForItems({
      spaceId: SPACE,
      connection: sourceConnection(),
      itemIds: ["item-1"],
      metadata: {
        source: "source_post_processing",
        source_post_processing_followups: [{
          phase: "deep_analysis",
          source_post_processing_rule_id: "rule-1",
          source_post_processing_run_id: "run-1",
        }],
      },
    });

    const sql = db.calls[0]?.sql ?? "";
    expect(sql).toContain("source_post_processing_followups");
    expect(sql).toContain("jsonb_build_object");
    expect(sql).toContain("|| COALESCE");
  });
});

describe("source post-processing repository (real Postgres)", () => {
  it("queues a deep-analysis follow-up appended after extraction was claimed", async () => {
    if (!db.available) return;
    const itemId = await seedItem("Follow-up candidate", "2026-07-01T00:00:00.000Z");
    const jobId = randomUUID();
    async function setupFollowUp(name: string, trigger: "schedule" | "manual", pinConfiguration: boolean) {
      const rule = await repo().createRule({
        spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
        name, triggerType: trigger,
        triggerConfig: normalizeTriggerConfig(trigger === "schedule" ? { cron: "0 9 * * *", timezone: "UTC" } : null, trigger),
        inputConfig: normalizeInputConfig(null), actions: normalizeActions(null), createdByUserId: OWNER,
      });
      const run = await repo().createRun({
        spaceId: SPACE, ruleId: rule.id, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
        triggeredByUserId: OWNER, triggerType: trigger, inputItemIds: [itemId],
        inputEvidenceIds: [], cursorBefore: null, cursorAfter: null,
      });
      const fingerprint = pinConfiguration ? sourceRuleExecutionFingerprint((await repo().getRule(SPACE, rule.id))!) : undefined;
      return {
        phase: "deep_analysis",
        source_post_processing_rule_id: rule.id,
        source_post_processing_run_id: run.id,
        trigger_type: trigger,
        triggered_by_user_id: OWNER,
        expected_rule_fingerprint: fingerprint,
      };
    }
    const original = await setupFollowUp("Original", "schedule", false);
    const appended = await setupFollowUp("Appended", "manual", true);
    const legacy = await setupFollowUp("Legacy follow-up", "manual", true);
    let mergedJobIds: string[] | undefined;
    await db.pool.query(
      `INSERT INTO extraction_jobs (id, space_id, connection_id, source_item_id, job_type, status, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, 'extract_text', 'pending', $5, now())`,
      [jobId, SPACE, CONNECTION, itemId, {
        source_post_processing_followups: [
          { ...original, trigger_type: "manual" },
          original,
          { ...legacy, trigger_type: undefined, triggered_by_user_id: undefined },
        ],
      }],
    );
    const extraction = vi.spyOn(
      SourceExtractionWorker.prototype as unknown as { executeItemFetch: () => Promise<{ pdf: boolean }> },
      "executeItemFetch",
    ).mockImplementationOnce(async () => {
      mergedJobIds = await repo().queueFullTextExtractionForItems({
        spaceId: SPACE,
        connection: sourceConnection(),
        itemIds: [itemId],
        metadata: {
          source_post_processing_followups: [appended],
        },
      });
      return { pdf: false };
    });
    try {
      const worker = new SourceExtractionWorker(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
      const result = await worker.runPendingJob(jobId, SPACE);
      expect(result).toMatchObject({ status: "succeeded" });
      expect(mergedJobIds).toEqual([jobId]);
      const followUps = await db.pool.query(
        "SELECT id, user_id, payload_json FROM jobs WHERE space_id = $1 AND job_type = $2",
        [SPACE, SOURCE_POST_PROCESSING_EVENT_JOB_TYPE],
      );
      expect(followUps.rows).toHaveLength(3);
      for (const followup of [original, appended, legacy]) {
        const job = followUps.rows.find(row => row.payload_json.rule_id === followup.source_post_processing_rule_id);
        expect(job?.user_id).toBe(OWNER);
        expect(job?.payload_json).toMatchObject({
          phase: "deep_analysis", source_channel_id: CONNECTION, source_item_ids: [itemId],
          trigger_type: followup.trigger_type, source_post_processing_run_id: followup.source_post_processing_run_id,
          expected_rule_fingerprint: followup.expected_rule_fingerprint ?? null,
        });
        const parent = await db.pool.query("SELECT output_job_ids_json FROM source_post_processing_runs WHERE id=$1", [followup.source_post_processing_run_id]);
        expect(parent.rows[0]?.output_job_ids_json).toEqual([job?.id]);
      }
    } finally {
      extraction.mockRestore();
    }
  });

  it("admits legacy and pinned deep-analysis jobs only for their parent Run's rule, channel, and Project", async () => {
    if (!db.available) return;
    const item = await seedItem("Deep analysis candidate", "2026-07-01T00:00:00.000Z");
    const inputConfig = normalizeInputConfig({ deep_analysis: { enabled: true } });
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: null,
      name: "Deep analysis", triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig, actions: normalizeActions(null), createdByUserId: OWNER,
    });
    const parent = await repo().createRun({
      spaceId: SPACE, ruleId: rule.id, sourceChannelId: CONNECTION, agentId: AGENT, projectId: null,
      triggeredByUserId: OWNER, triggerType: "manual", inputItemIds: [item],
      inputEvidenceIds: [], cursorBefore: null, cursorAfter: null,
    });
    const fingerprint = sourceRuleExecutionFingerprint((await repo().getRule(SPACE, rule.id))!);
    const registry = new JobHandlerRegistry();
    registerSourcePostProcessingHandler(registry, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
    async function dispatch(overrides: Record<string, unknown> = {}, userId: string | null = OWNER) {
      const job = await new PgJobQueueRepository(db.pool).enqueue({
        job_type: SOURCE_POST_PROCESSING_EVENT_JOB_TYPE, space_id: SPACE, user_id: userId,
        payload: {
          phase: "deep_analysis", trigger_type: "manual", rule_id: rule.id, source_channel_id: CONNECTION,
          source_item_ids: [item], source_post_processing_run_id: parent.id, ...overrides,
        },
      });
      expect(await registry.dispatch(await claimJobForHandler(db.pool, job.id))).toMatchObject({
        status: "skipped", source_post_processing_run_id: null,
      });
    }
    const collectInputBatch = PgSourcePostProcessingRepository.prototype.collectInputBatch;
    const collect = vi.spyOn(PgSourcePostProcessingRepository.prototype, "collectInputBatch")
      .mockResolvedValue({ items: [], evidence: [], cursorBefore: null, cursorAfter: null });
    const create = vi.spyOn(PgRunRepository.prototype, "createQueuedRun").mockRejectedValue(new Error("Unexpected Agent Run creation"));
    try {
      await dispatch({ source_post_processing_run_id: randomUUID() });
      await dispatch({ source_channel_id: randomUUID() });
      await dispatch({ trigger_type: "schedule" });
      await seedSpaceMember(db.pool, {space: SPACE, user: OTHER, role: "member"});
      await dispatch({}, OTHER);
      expect(collect).not.toHaveBeenCalled();
      await dispatch({ trigger_type: null }, null);
      expect(collect).toHaveBeenLastCalledWith(expect.objectContaining({viewerUserId: OWNER}));
      await dispatch({ expected_rule_fingerprint: fingerprint });
      expect(collect).toHaveBeenCalledTimes(2);
      collect.mockImplementationOnce(async function (this: PgSourcePostProcessingRepository, input) {
        const batch = await collectInputBatch.call(this, input);
        expect(batch.items.map(candidate => candidate.id)).toEqual([item]);
        await repo().updateRule(SPACE, rule.id, { projectId: PROJECT });
        return batch;
      });
      await dispatch({ expected_rule_fingerprint: fingerprint });
      await repo().updateRule(SPACE, rule.id, { projectId: null });
      await repo().updateRule(SPACE, rule.id, { inputConfig: normalizeInputConfig({ ...inputConfig, summary_goal: "New criteria" }) });
      await dispatch({ expected_rule_fingerprint: fingerprint });
      await repo().updateRule(SPACE, rule.id, { projectId: PROJECT });
      await dispatch();
      expect(collect).toHaveBeenCalledTimes(3);
      expect(create).not.toHaveBeenCalled();
      expect((await db.pool.query("SELECT id FROM source_post_processing_runs WHERE rule_id=$1", [rule.id])).rows).toEqual([{ id: parent.id }]);
    } finally {
      collect.mockRestore();
      create.mockRestore();
    }
  });

  it("starts no automatic deep analysis of a rule whose Project was archived since its parent run: no batch is collected and nothing runs", async () => {
    if (!db.available) return;
    const item = await seedItem("Deep candidate", new Date().toISOString());
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
      name: "Deep rule", triggerType: "schedule",
      triggerConfig: normalizeTriggerConfig({cron: "0 9 * * *", timezone: "UTC"}, "schedule"),
      inputConfig: normalizeInputConfig({deep_analysis: {enabled: true}}), actions: normalizeActions(null), createdByUserId: OWNER,
    });
    const stored = (await repo().getRule(SPACE, rule.id))!;
    const parent = await repo().createRun({
      spaceId: SPACE, ruleId: rule.id, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
      triggeredByUserId: OWNER, triggerType: "schedule", inputItemIds: [item], inputEvidenceIds: [],
      cursorBefore: null, cursorAfter: null,
    });
    await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1", [PROJECT]);
    const service = new SourcePostProcessingService(db.pool, loadConfig({SERVER_DATABASE_URL: db.connectionUri}));
    const collect = vi.spyOn(PgSourcePostProcessingRepository.prototype, "collectInputBatch");
    const create = vi.spyOn(PgRunRepository.prototype, "createQueuedRun");
    try {
      await expect(service.runDeepAnalysisForItems({
        spaceId: SPACE, ruleId: rule.id, itemIds: [item], actorUserId: null, sourceRunId: parent.id,
        followup: {channelId: CONNECTION, fingerprint: sourceRuleExecutionFingerprint(stored)},
      })).resolves.toBeNull();
      expect(collect).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      collect.mockRestore();
      create.mockRestore();
      await db.pool.query("UPDATE projects SET status='active' WHERE id=$1", [PROJECT]);
    }
  });

  it.each(["scheduled", "bound follow-up"] as const)("revokes %s retrieval spend when the rule changes after Run creation", async kind => {
    if (!db.available) return;
    const item = await seedItem("Retrieval candidate", new Date().toISOString());
    const projectId = kind === "scheduled" ? PROJECT : null;
    const inputConfig = normalizeInputConfig({deep_analysis: {enabled: true}});
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId,
      name: "Retrieval rule", triggerType: "schedule",
      triggerConfig: normalizeTriggerConfig({cron: "0 9 * * *", timezone: "UTC"}, "schedule"),
      inputConfig, actions: normalizeActions(null), createdByUserId: OWNER,
    });
    const stored = (await repo().getRule(SPACE, rule.id))!;
    const service = new SourcePostProcessingService(db.pool, loadConfig({SERVER_DATABASE_URL: db.connectionUri}));
    const granted: boolean[] = [];
    const retrieval = vi.spyOn(service as unknown as {buildRetrievalContext: (input: {spend: CredentialSpendBasis}) => Promise<unknown>}, "buildRetrievalContext")
      .mockImplementation(async ({spend}) => {
        if (spend.kind !== "setup") throw new Error("Expected unattended spend");
        granted.push(await spend.still_authorized());
        await repo().updateRule(SPACE, rule.id, kind === "scheduled"
          ? {inputConfig: normalizeInputConfig({...inputConfig, summary_goal: "Changed after admission"})}
          : {projectId: PROJECT});
        granted.push(await spend.still_authorized());
        return {enabled:false,query:null,domains:[],pinned:[],items:[]};
      });
    const create = vi.spyOn(PgRunRepository.prototype, "createQueuedRun").mockRejectedValue(new Error("Fixture stops before Agent Run creation"));
    try {
      if (kind === "scheduled") {
        await expect(service.fireScheduledRule(stored)).resolves.toMatchObject({status:"skipped",agent_run_id:null});
        expect(create).not.toHaveBeenCalled();
      } else {
        const parent = await repo().createRun({
          spaceId: SPACE, ruleId: rule.id, sourceChannelId: CONNECTION, agentId: AGENT, projectId,
          triggeredByUserId: OWNER, triggerType: "schedule", inputItemIds: [item], inputEvidenceIds: [],
          cursorBefore: null, cursorAfter: null,
        });
        await expect(service.runDeepAnalysisForItems({
          spaceId: SPACE, ruleId: rule.id, itemIds: [item], actorUserId: null, sourceRunId: parent.id,
          followup: {channelId: CONNECTION, fingerprint: sourceRuleExecutionFingerprint(stored)},
        })).resolves.toMatchObject({status:"skipped"});
        expect(create).not.toHaveBeenCalled();
      }
      expect(retrieval).toHaveBeenCalledOnce();
      expect(granted).toEqual([true,false]);
    } finally {
      retrieval.mockRestore();
      create.mockRestore();
    }
  });

  it.each([false, true])("publishes scheduled outputs and advances the cursor only if the rule still matches (changed: %s)", async changed => {
    if (!db.available) return;
    const item = await seedItem("Scheduled output candidate", new Date().toISOString());
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: null,
      name: "Scheduled digest", triggerType: "schedule",
      triggerConfig: normalizeTriggerConfig({cron: "0 9 * * *", timezone: "UTC"}, "schedule"),
      inputConfig: normalizeInputConfig(null), actions: normalizeActions({batch_digest:true}), createdByUserId: OWNER,
    });
    const agentRunId = randomUUID();
    await seedRun(db.pool, {id:agentRunId,space:SPACE,owner:OWNER,agent:randomUUID(),version:randomUUID()});
    const output = {schema:"source_post_processing.result.v1",digest_markdown:"# Scheduled digest",item_decisions:[]};
    const {rows:[agentRun]} = await db.pool.query(
      "UPDATE runs SET status='succeeded',output_json=$2::jsonb WHERE id=$1 RETURNING *",
      [agentRunId, JSON.stringify({schema_version:"run_output.v1",result:{output_text:JSON.stringify(output)}})],
    );
    const service = new SourcePostProcessingService(db.pool, loadConfig({SERVER_DATABASE_URL:db.connectionUri}));
    const execute = vi.spyOn(service as unknown as {createAndExecuteAgentRun: () => Promise<unknown>}, "createAndExecuteAgentRun")
      .mockImplementation(async () => {
        if (changed) await repo().updateRule(SPACE, rule.id, {status:"paused"});
        return agentRun;
      });
    try {
      const admitted = (await repo().getRule(SPACE, rule.id))!;
      const run = await service.fireScheduledRule(admitted);
      expect(execute).toHaveBeenCalledOnce();
      const current = (await repo().getRule(SPACE, rule.id))!;
      if (changed) {
        expect(run).toMatchObject({status:"skipped",output_artifact_ids:[]});
        expect(current.cursor_json).toEqual(admitted.cursor_json);
        expect((await db.pool.query("SELECT id FROM artifacts WHERE space_id=$1",[SPACE])).rows).toEqual([]);
      } else {
        expect(run?.status, JSON.stringify(run?.error_json)).toBe("succeeded");
        expect(run?.output_artifact_ids).toHaveLength(1);
        expect(current.cursor_json).toMatchObject({source_watermark:{id:item}});
      }
    } finally {
      execute.mockRestore();
    }
  });

  it("leaves an active Material extraction and its source item untouched", async () => {
    if (!db.available) return;
    const itemId = await seedItem("Material in progress", "2026-07-01T00:00:00.000Z");
    const projectItemId = await seedItem("Project analysis in progress", "2026-07-01T00:00:00.000Z");
    await db.pool.query("UPDATE source_items SET project_id = $2 WHERE id = $1", [projectItemId, PROJECT]);
    const jobId = randomUUID();
    const metadata = { material_processing: true, user_id: OWNER };
    await db.pool.query(
      `INSERT INTO extraction_jobs (id, space_id, connection_id, source_item_id, job_type, status, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, 'extract_text', 'running', $5, now()),
              ($6, $2, $3, $7, 'extract_text', 'running', $5, now())`,
      [jobId, SPACE, CONNECTION, itemId, metadata, randomUUID(), projectItemId],
    );
    expect(await repo().queueFullTextExtractionWithCoverage({
      spaceId: SPACE, connection: sourceConnection(), itemIds: [itemId], metadata: { source: "source_post_processing" },
    })).toEqual({ jobIds: [], unqueuedItemCount: 1 });
    expect((await db.pool.query(
      "SELECT id, metadata_json FROM extraction_jobs WHERE source_item_id = $1", [itemId],
    )).rows).toEqual([{ id: jobId, metadata_json: metadata }]);
    expect((await db.pool.query(
      "SELECT content_state, retention_policy FROM source_items WHERE id = $1", [itemId],
    )).rows).toEqual([{ content_state: "excerpt_saved", retention_policy: "summary_only" }]);
    expect(await repo().queueFullTextExtractionForItems({
      spaceId: SPACE, connection: sourceConnection(), itemIds: [projectItemId], metadata: { source: "source_post_processing" },
    })).toEqual([]);
    await expect(withQueryableTransaction(db.pool, (tx) =>
      new PgSourcePostProcessingRepository(tx).queueFullTextExtractionForItems({
        spaceId: SPACE, connection: sourceConnection(), itemIds: [itemId, projectItemId],
        metadata: { source: "source_post_processing" }, requireAll: true,
      }),
    )).rejects.toMatchObject({
      statusCode: 409,
      message: `Deep analysis could not queue extracted text for source items: ${itemId}, ${projectItemId}.`,
    });
  });

  it("counts distinct extraction candidates that could not be queued", async () => {
    if (!db.available) return;
    const createdAt = "2026-07-01T00:00:00.000Z";
    const eligibleId = await seedItem("Eligible", createdAt);
    const deletedId = await seedItem("Deleted", createdAt);
    await db.pool.query("UPDATE source_items SET deleted_at = now() WHERE id = $1", [deletedId]);
    const result = await repo().queueFullTextExtractionWithCoverage({
      spaceId: SPACE,
      connection: sourceConnection(),
      itemIds: [eligibleId, deletedId, eligibleId, deletedId],
      metadata: { source: "source_post_processing" },
    });
    expect(result.unqueuedItemCount).toBe(1);
    expect(result.jobIds).toHaveLength(1);
    expect((await db.pool.query(
      "SELECT id, source_item_id FROM extraction_jobs WHERE source_item_id = ANY($1::varchar[])",
      [[eligibleId, deletedId]],
    )).rows).toEqual([{ id: result.jobIds[0], source_item_id: eligibleId }]);
    const states = await db.pool.query(
      "SELECT id, content_state, retention_policy FROM source_items WHERE id = ANY($1::varchar[])",
      [[eligibleId, deletedId]],
    );
    expect(states.rows).toHaveLength(2);
    expect(states.rows).toEqual(expect.arrayContaining([
      { id: eligibleId, content_state: "content_queued", retention_policy: "full_text" },
      { id: deletedId, content_state: "excerpt_saved", retention_policy: "summary_only" },
    ]));
  });

  it("preserves Unicode when loading a bounded extracted-text snippet", async () => {
    if (!db.available) return;
    const itemId = await seedItem("Long document", "2026-07-01T00:00:00.000Z");
    const prefix = "x".repeat(2397) + "\n" + "y";
    await retainReaderBody(db.pool, {
      space: SPACE, owner: OWNER, item: itemId, text: prefix + "😀",
    });
    const repo = new PgSourcePostProcessingRepository(db.pool);
    expect(await repo.loadExtractedTextSnippets(SPACE, [itemId], 2400)).toEqual(new Map([[itemId, prefix]]));
  });

  it("loads legacy plain text and omits blank or malformed Reader documents", async () => {
    if (!db.available) return;
    const createdAt = "2026-07-01T00:00:00.000Z";
    const legacyId = await seedItem("Legacy artifact", createdAt);
    const blankId = await seedItem("Blank Reader document", createdAt);
    const malformedId = await seedItem("Malformed Reader document", createdAt);
    const legacyArtifactId = await retainReaderBody(db.pool, {
      space: SPACE, owner: OWNER, item: legacyId, text: "Legacy fixture",
    });
    await retainReaderBody(db.pool, { space: SPACE, owner: OWNER, item: blankId, text: " \n " });
    const malformedArtifactId = await retainReaderBody(db.pool, {
      space: SPACE, owner: OWNER, item: malformedId, text: "Malformed fixture",
    });
    await db.pool.query(
      "UPDATE artifacts SET canonical_format = 'text', mime_type = 'text/plain', content = $2 WHERE id = $1",
      [legacyArtifactId, "  Legacy text  "],
    );
    await db.pool.query("UPDATE artifacts SET content = '{' WHERE id = $1", [malformedArtifactId]);
    const repo = new PgSourcePostProcessingRepository(db.pool);
    expect(await repo.loadExtractedTextSnippets(SPACE, [legacyId, blankId, malformedId], 2400))
      .toEqual(new Map([[legacyId, "Legacy text"]]));
    expect(await repo.loadExtractedTextSnippets(SPACE, [legacyId, blankId, malformedId], 1))
      .toEqual(new Map([[legacyId, "L"]]));
  });

  it("reuses a Thread-scoped Auto Research rule when a channel name has trailing whitespace", async () => {
    if (!db.available) return;
    const monitorName = `${"memory augmented research ".repeat(12).slice(0, 179)} `;
    const threadScope = [{ thread_id: "12345678-1234-4123-8123-123456789abc", version: 1, kind: "question" as const, statement: "How should agents remember?" }];
    const ruleName = `Auto Research 12345678: ${monitorName}`.trim();
    await db.pool.query(`UPDATE source_channels SET name=$3 WHERE id=$1 AND space_id=$2`, [CONNECTION, SPACE, monitorName]);
    const existing = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      name: ruleName,
      triggerType: "items_materialized",
      triggerConfig: normalizeTriggerConfig({ min_new_items: 1 }, "items_materialized"),
      inputConfig: normalizeInputConfig({ item_limit: 10 }),
      actions: normalizeActions({ batch_digest: true }),
      createdByUserId: OWNER,
    });

    const reused = await withQueryableTransaction(db.pool, (db) =>
      new ProjectResearchInitialIntakeCoordinator(db, {} as ServerConfig).ensurePostProcessingRule(
        { spaceId: SPACE, userId: OWNER },
        PROJECT,
        CONNECTION,
        {
          researchQuestion: "How should agents remember?",
          threadScope,
          agentId: AGENT,
          runtimeProfileId: "runtime-profile",
          researchScope: { sub_questions: [], in: [], out: [], must_have: [], nice_to_have: [] },
        },
        monitorName,
        "arxiv",
      ));

    expect(reused).toMatchObject({ id: existing.id, name: ruleName });
    const count = await db.pool.query<{ count: string }>(
      `SELECT count(*) FROM source_post_processing_rules
        WHERE space_id=$1 AND project_id=$2 AND source_channel_id=$3 AND status <> 'archived'`,
      [SPACE, PROJECT, CONNECTION],
    );
    expect(Number(count.rows[0]!.count)).toBe(1);
  });

  it("brings a reused Auto Research rule up to the restarted intake's execution and question", async () => {
    if (!db.available) return;
    const threadScope = [{ thread_id: "12345678-1234-4123-8123-123456789abc", version: 2, kind: "question" as const, statement: "How should agents forget?" }];
    const existing = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      name: "Auto Research 12345678: Monitor",
      triggerType: "items_materialized",
      triggerConfig: normalizeTriggerConfig({ min_new_items: 1 }, "items_materialized"),
      inputConfig: normalizeInputConfig({
        item_limit: 10,
        runtime_profile_id: "old-runtime-profile",
        summary_goal: "How should agents remember?",
        retrieval_context: { enabled: true, domains: ["project"], query: "How should agents remember?", max_results_per_domain: 10, mode: "hybrid" },
      }),
      actions: normalizeActions({ batch_digest: true }),
      createdByUserId: OWNER,
    });

    const reused = await new ProjectResearchInitialIntakeCoordinator(db.pool, {} as ServerConfig).ensurePostProcessingRule(
      { spaceId: SPACE, userId: OWNER },
      PROJECT,
      CONNECTION,
      {
        researchQuestion: "How should agents forget?",
        threadScope,
        agentId: AGENT,
        runtimeProfileId: "new-runtime-profile",
        researchScope: { sub_questions: [], in: [], out: [], must_have: [], nice_to_have: [] },
      },
      "Monitor",
      "arxiv",
    );

    expect(reused.id).toBe(existing.id);
    expect(reused.input_config_json).toMatchObject({
      runtime_profile_id: "new-runtime-profile",
      summary_goal: "How should agents forget?",
      retrieval_context: { query: "How should agents forget?", max_results_per_domain: 10 },
    });
  });

  it("joins a caller-owned transaction when creating a rule", async () => {
    if (!db.available) return;
    const created = await withQueryableTransaction(db.pool, (db) =>
      new PgSourcePostProcessingRepository(db).createRule({
        spaceId: SPACE,
        sourceChannelId: CONNECTION,
        agentId: AGENT,
        projectId: PROJECT,
        name: "Transactional digest",
        triggerType: "items_materialized",
        triggerConfig: normalizeTriggerConfig({ min_new_items: 1 }, "items_materialized"),
        inputConfig: normalizeInputConfig({ item_limit: 10 }),
        actions: normalizeActions({ batch_digest: true }),
        createdByUserId: OWNER,
      }),
    );

    expect(created).toMatchObject({
      source_channel_id: CONNECTION,
      project_id: PROJECT,
      name: "Transactional digest",
      status: "active",
    });
  });

  it("creates, lists, updates, and archives source-level rules", async () => {
    if (!db.available) return;
    const created = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      name: "Daily digest",
      triggerType: "items_materialized",
      triggerConfig: normalizeTriggerConfig({ min_new_items: 2, cooldown_seconds: 60 }, "items_materialized"),
      inputConfig: normalizeInputConfig({ item_limit: 10, include_evidence: false }),
      actions: normalizeActions({ batch_digest: true }),
      createdByUserId: OWNER,
    });

    expect(created).toMatchObject({
      source_channel_id: CONNECTION,
      agent_id: AGENT,
      project_id: PROJECT,
      status: "active",
      trigger_type: "items_materialized",
      actions_json: { batch_digest: true, create_proposals: false },
    });

    const listed = await repo().listRules(SPACE, CONNECTION, OWNER);
    expect(listed.map((rule) => rule.id)).toEqual([created.id]);

    const updated = await repo().updateRule(SPACE, created.id, {
      status: "paused",
      projectId: null,
      actions: normalizeActions({ batch_digest: true, create_proposals: true }),
    });
    expect(updated.status).toBe("paused");
    expect(updated.project_id).toBeNull();
    expect(updated.actions_json.create_proposals).toBe(true);
  });

  it("collects source input by rule cursor and includes item evidence", async () => {
    if (!db.available) return;
    const first = await seedItem("Paper A", "2026-07-01T00:00:00.000Z");
    const second = await seedItem("Paper B", "2026-07-02T00:00:00.000Z");
    await seedEvidence(first, "Evidence A");

    const inputConfig = normalizeInputConfig({ item_limit: 10, include_evidence: true });
    const initial = await repo().collectInputBatch({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      viewerUserId: OWNER,
      inputConfig,
      cursor: null,
    });
    expect(initial.items.map((item) => item.id)).toEqual([first, second]);
    expect(initial.evidence.map((row) => row.source_item_id)).toEqual([first]);
    expect(initial.cursorAfter).toMatchObject({ id: second, created_at: "2026-07-02T00:00:00.000Z" });

    const next = await repo().collectInputBatch({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      viewerUserId: OWNER,
      inputConfig,
      cursor: { id: first, created_at: "2026-07-01T00:00:00.000Z" },
    });
    expect(next.items.map((item) => item.id)).toEqual([second]);
    expect(next.evidence).toHaveLength(0);
  });

  it.for(["new_since_last_success", "explicit"])("revalidates connection access before collecting %s post-processing input", async (window, ctx) => {
    if (!db.available) return ctx.skip();
    const itemId = await seedItem("Withdrawn paper", "2026-07-01T00:00:00.000Z");
    const now = new Date().toISOString();
    await seedSpaceMember(db.pool, { space: SPACE, user: OTHER, role: "member" });
    await db.pool.query(`UPDATE source_connections SET visibility='space_shared' WHERE id=$1`, [CONNECTION]);
    await db.pool.query(`INSERT INTO source_channel_user_subscriptions
      (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`, [randomUUID(), SPACE, CONNECTION, OTHER, now]);
    const collect = (viewerUserId: string) => repo().collectInputBatch({
      spaceId: SPACE, sourceChannelId: CONNECTION, viewerUserId,
      inputConfig: normalizeInputConfig({ window }), cursor: null, explicitItemIds: [itemId],
    });
    expect((await collect(OTHER)).items.map(item => item.id)).toEqual([itemId]);

    // The item retains its captured visibility and the old subscription still
    // exists, but neither grants access after the connection becomes private.
    await db.pool.query(`UPDATE source_connections SET visibility='private' WHERE id=$1`, [CONNECTION]);
    if (window === "explicit") await expect(collect(OTHER)).rejects.toMatchObject({ statusCode: 404 });
    else expect((await collect(OTHER)).items).toEqual([]);
    expect((await collect(OWNER)).items.map(item => item.id)).toEqual([itemId]);

    // Withdrawing the Source also stops its owner's queued processing inputs.
    await db.pool.query(`UPDATE source_connections SET status='archived' WHERE id=$1`, [CONNECTION]);
    if (window === "explicit") await expect(collect(OWNER)).rejects.toMatchObject({ statusCode: 404 });
    else expect((await collect(OWNER)).items).toEqual([]);
  });

  it("does not use Space oversight to put summary-only source content into a processing prompt", async (ctx) => {
    if (!db.available) return ctx.skip();
    const itemId = await seedItem("Summary-only paper", "2026-07-01T00:00:00.000Z");
    await seedSpaceMember(db.pool, { space: SPACE, user: OTHER, role: "admin" });
    await db.pool.query(`UPDATE source_connections SET visibility='space_shared' WHERE id=$1`, [CONNECTION]);
    await db.pool.query(`INSERT INTO source_channel_user_subscriptions
      (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'subscribed',true,true,now(),now())`, [randomUUID(), SPACE, CONNECTION, OTHER]);
    await db.pool.query(`UPDATE source_items SET access_level='summary' WHERE id=$1`, [itemId]);
    const collect = (viewerUserId: string) => repo().collectInputBatch({
      spaceId: SPACE, sourceChannelId: CONNECTION, viewerUserId,
      inputConfig: normalizeInputConfig({ window: "explicit" }), cursor: null, explicitItemIds: [itemId],
    });
    await expect(collect(OTHER)).rejects.toMatchObject({ statusCode: 404 });
    await db.pool.query(`UPDATE spaces SET oversight_mode='content' WHERE id=$1`, [SPACE]);
    await expect(collect(OTHER)).rejects.toMatchObject({ statusCode: 404 });
    expect((await collect(OWNER)).items.map(item => item.id)).toEqual([itemId]);
  });

  it("applies channel and reader gates to origin-backed explicit Evidence", async () => {
    if (!db.available) return;
    const itemId = await seedItem("Origin paper", "2026-07-01T00:00:00.000Z");
    const evidenceId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO extracted_evidence (
         id,space_id,owner_user_id,visibility,source_item_id,origin_source_item_id,source_object_type,
         evidence_type,title,content_excerpt,trust_level,extraction_method,status,created_at,updated_at
       ) VALUES ($1,$2,$3,'space_shared',NULL,$4,'reader_annotation','excerpt','Origin quote','Secret quote',
                 'normal','manual','candidate',$5,$5)`,
      [evidenceId, SPACE, OWNER, itemId, now],
    );
    const config = normalizeInputConfig({ window: "explicit", include_evidence: true });
    const ownerBatch = await repo().collectInputBatch({
      spaceId: SPACE, sourceChannelId: CONNECTION, viewerUserId: OWNER, inputConfig: config,
      cursor: null, explicitItemIds: [itemId], explicitEvidenceIds: [evidenceId],
    });
    expect(ownerBatch.evidence.map((row) => row.id)).toEqual([evidenceId]);

    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source) VALUES ($1,$1,'active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [OTHER, now]);
    await db.pool.query(
      `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,'member','active',$4,$4)`,
      [randomUUID(), SPACE, OTHER, now],
    );
    await expect(repo().collectInputBatch({
      spaceId: SPACE, sourceChannelId: CONNECTION, viewerUserId: OTHER, inputConfig: config,
      cursor: null, explicitItemIds: [], explicitEvidenceIds: [evidenceId],
    })).rejects.toMatchObject({ statusCode: 404 });

    await db.pool.query(
      `INSERT INTO source_channel_user_subscriptions (
         id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`,
      [randomUUID(), SPACE, CONNECTION, OTHER, now],
    );
    await db.pool.query(`UPDATE source_items SET access_level='summary' WHERE id=$1`, [itemId]);
    await db.pool.query(`UPDATE extracted_evidence SET access_level='summary' WHERE id=$1`, [evidenceId]);
    await expect(repo().collectInputBatch({
      spaceId: SPACE, sourceChannelId: CONNECTION, viewerUserId: OTHER, inputConfig: config,
      cursor: null, explicitItemIds: [itemId], explicitEvidenceIds: [evidenceId],
    })).rejects.toMatchObject({ statusCode: 404 });
  });

  it.for(["list", "run"])("hides private extraction job metadata through the %s surface", async (surface, ctx) => {
    if (!db.available) return ctx.skip();
    const itemId = await seedItem("Private paper", "2026-07-01T00:00:00.000Z");
    await db.pool.query(`UPDATE source_items SET visibility='private' WHERE id=$1`, [itemId]);
    const now = new Date().toISOString();
    await seedSpaceMember(db.pool, { space: SPACE, user: OTHER, role: "member" });
    const jobId = randomUUID();
    await db.pool.query(`INSERT INTO extraction_jobs
      (id,space_id,connection_id,source_item_id,job_type,status,metadata_json,created_at)
      VALUES ($1,$2,$3,$4,'extract_text','succeeded','{"private_note":"do not disclose"}'::jsonb,$5)`,
      [jobId, SPACE, CONNECTION, itemId, now]);
    const sources = new PgSourcesRepository(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
    const filters = { status: null, sourceItemId: null, connectionId: null, jobType: null, limit: 50, offset: 0 };
    if (surface === "list") {
      expect(await sources.listJobs({ spaceId: SPACE, userId: OTHER }, filters)).toMatchObject({ items: [], total: 0 });
      expect((await sources.listJobs({ spaceId: SPACE, userId: OWNER }, filters)).items.map(job => job.id)).toEqual([jobId]);
    } else {
      await expect(sources.runJob({ spaceId: SPACE, userId: OTHER }, jobId)).rejects.toMatchObject({ statusCode: 404 });
      expect(await sources.runJob({ spaceId: SPACE, userId: OWNER }, jobId)).toMatchObject({ id: jobId, status: "succeeded" });
      await db.pool.query(`UPDATE extraction_jobs SET status='pending' WHERE id=$1`, [jobId]);
      await expect(sources.runJob({ spaceId: SPACE, userId: OTHER }, jobId)).rejects.toMatchObject({ statusCode: 404 });
      expect((await db.pool.query(`SELECT status,started_at FROM extraction_jobs WHERE id=$1`, [jobId])).rows)
        .toEqual([{ status: "pending", started_at: null }]);
    }
  });

  it("records runs and advances per-rule cursor explicitly", async () => {
    if (!db.available) return;
    const itemId = await seedItem("Paper A", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Digest",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig(null),
      actions: normalizeActions(null),
      createdByUserId: OWNER,
    });
    const cursorAfter = { id: itemId, created_at: "2026-07-01T00:00:00.000Z" };
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemId],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter,
    });
    await repo().appendRunOutputJobIds(SPACE, run.id, ["follow-up-1"]);
    const finished = await repo().markRunFinished({
      runId: run.id,
      spaceId: SPACE,
      status: "succeeded",
      outputArtifactIds: ["artifact-1"],
      outputJobIds: ["extraction-1", "extraction-1"],
      summary: "Digest complete",
    });
    expect(finished).toMatchObject({
      status: "succeeded",
      input_item_ids: [itemId],
      output_artifact_ids: ["artifact-1"],
      output_job_ids: ["extraction-1", "follow-up-1"],
      summary: "Digest complete",
    });

    await repo().advanceRuleCursor({ spaceId: SPACE, ruleId: rule.id, cursor: cursorAfter });
    const reloaded = await repo().getRule(SPACE, rule.id);
    expect(reloaded?.cursor_json).toMatchObject({ source_watermark: cursorAfter });
  });

  it("persists item decisions without mutating per-user library state", async () => {
    if (!db.available) return;
    const selected = await seedItem("Relevant paper", "2026-07-01T00:00:00.000Z");
    const ignored = await seedItem("Skipped paper", "2026-07-02T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Screening",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig(null),
      actions: normalizeActions({ batch_digest: true, mark_items: true }),
      createdByUserId: OWNER,
    });
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [selected, ignored],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: { id: ignored, created_at: "2026-07-02T00:00:00.000Z" },
    });

    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: run.id,
      projectId: null,
      decisions: [{
        source_item_id: selected,
        relevance: "relevant",
        confidence: 0.9,
        reason: "Strong match.",
        matched_context_refs: [],
      }, {
        source_item_id: ignored,
        relevance: "not_relevant",
        confidence: 0.8,
        reason: "No clear match.",
        matched_context_refs: [],
      }],
    });

    const states = await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM source_item_user_states
        WHERE space_id = $1
          AND source_item_id = ANY($2::varchar[])`,
      [SPACE, [selected, ignored]],
    );
    expect(states.rows[0]?.count).toBe("0");

    const decisions = await db.pool.query<{ source_item_id: string; review_status: string }>(
      `SELECT source_item_id, review_status
         FROM source_post_processing_item_decisions
        WHERE space_id = $1
        ORDER BY source_item_id`,
      [SPACE],
    );
    const [first, second] = [selected, ignored].sort();
    expect(decisions.rows).toEqual([
      { source_item_id: first, review_status: "pending" },
      { source_item_id: second, review_status: "pending" },
    ]);
  });

  it("reports backlog counts from the rule cursor", async () => {
    if (!db.available) return;
    const first = await seedItem("Paper A", "2026-07-01T00:00:00.000Z");
    const second = await seedItem("Paper B", "2026-07-02T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Backlog digest",
      triggerType: "items_materialized",
      triggerConfig: normalizeTriggerConfig(null, "items_materialized"),
      inputConfig: normalizeInputConfig({ item_limit: 1, max_batches_per_event: 3 }),
      actions: normalizeActions(null),
      createdByUserId: OWNER,
    });

    const before = await repo().backlog(SPACE, CONNECTION, OWNER);
    expect(before.rules.find((row) => row.rule_id === rule.id)).toMatchObject({
      pending_item_count: 2,
      batch_size: 1,
      max_batches_per_event: 3,
    });

    await repo().advanceRuleCursor({
      spaceId: SPACE,
      ruleId: rule.id,
      cursor: { id: first, created_at: "2026-07-01T00:00:00.000Z" },
    });
    const after = await repo().backlog(SPACE, CONNECTION, OWNER);
    expect(after.rules.find((row) => row.rule_id === rule.id)?.pending_item_count).toBe(1);
    await repo().advanceRuleCursor({
      spaceId: SPACE,
      ruleId: rule.id,
      cursor: { id: second, created_at: "2026-07-02T00:00:00.000Z" },
    });
    const drained = await repo().backlog(SPACE, CONNECTION, OWNER);
    expect(drained.rules.find((row) => row.rule_id === rule.id)?.pending_item_count).toBe(0);

    // A run over an empty batch has no last item; it keeps the watermark
    // rather than sending the next run back to the oldest item.
    await repo().advanceRuleCursor({ spaceId: SPACE, ruleId: rule.id, cursor: null });
    const afterEmptyRun = await repo().backlog(SPACE, CONNECTION, OWNER);
    expect(afterEmptyRun.rules.find((row) => row.rule_id === rule.id)?.pending_item_count).toBe(0);
  });

  it.each(["retention refuses extraction", "saved document has no usable text"] as const)(
    "rolls back deep-analysis outputs when %s", async (reason) => {
      if (!db.available) return;
      const item = await seedItem("Relevant paper", "2026-07-01T00:00:00.000Z");
      const rule = await repo().createRule({
        spaceId: SPACE,
        sourceChannelId: CONNECTION,
        agentId: AGENT,
        projectId: null,
        name: "Digest with deep analysis",
        triggerType: "manual",
        triggerConfig: normalizeTriggerConfig(null, "manual"),
        inputConfig: normalizeInputConfig({
          deep_analysis: { enabled: true, content_source: "require_extracted_text", trigger_relevance: ["relevant"], min_confidence: 0 },
        }),
        actions: normalizeActions({ batch_digest: true }),
        createdByUserId: OWNER,
      });
      const agentRunId = randomUUID();
      await seedRun(db.pool, { id: agentRunId, space: SPACE, owner: OWNER, agent: randomUUID(), version: randomUUID() });
      await db.pool.query(
        `UPDATE runs SET status = 'succeeded', output_json = $2::jsonb WHERE id = $1`,
        [agentRunId, JSON.stringify({
          schema_version: "run_output.v1",
          result: {
            output_text: JSON.stringify({
              schema: "source_post_processing.result.v1",
              digest_markdown: "# Digest",
              item_decisions: [{ source_item_id: item, relevance: "relevant", confidence: 0.9, reason: "Match.", matched_context_refs: [] }],
            }),
          },
        })],
      );
      const agentRun = (await db.pool.query(`SELECT * FROM runs WHERE id = $1`, [agentRunId])).rows[0];
      const execute = vi.spyOn(
        SourcePostProcessingService.prototype as unknown as { createAndExecuteAgentRun: () => Promise<unknown> },
        "createAndExecuteAgentRun",
      ).mockImplementation(async () => {
        if (reason === "saved document has no usable text") {
          await retainReaderBody(db.pool, { space: SPACE, owner: OWNER, item, text: " " });
          await db.pool.query("UPDATE source_items SET content_state = 'content_saved' WHERE id = $1", [item]);
        }
        return agentRun;
      });
      try {
        const service = new SourcePostProcessingService(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
        const run = await service.runRuleNow({ spaceId: SPACE, userId: OWNER }, CONNECTION, rule.id);
        expect(run.status).toBe("failed");
        if (reason === "saved document has no usable text") {
          expect(run.error_json).toMatchObject({
            error_message: `Deep analysis requires extracted text, but saved documents have no usable text for source items: ${item}.`,
          });
        }
      } finally {
        execute.mockRestore();
      }

      const digests = await db.pool.query(`SELECT id FROM artifacts WHERE run_id = $1`, [agentRunId]);
      expect(digests.rows).toEqual([]);
      expect((await repo().getRule(SPACE, rule.id))?.cursor_json ?? null).toBeNull();
    });

  it.each(["readable", "scan"] as const)("prepares the saved PDF's text only for a run that requires it, and never gives the text it replaced (%s)", async (kind) => {
    if (!db.available) return;
    const home = await mkdtemp(join(tmpdir(), "post-processing-pdf-"));
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home, ARTIFACT_STORAGE_ROOT: join(home, "artifacts") });
    const item = await seedItem("Relevant paper", "2026-07-01T00:00:00.000Z");
    await db.pool.query("UPDATE source_connections SET capture_policy='extract_text',policy_json=policy_json||'{\"retention_policy\":\"full_text\"}'::jsonb WHERE id=$1", [CONNECTION]);
    await retainReaderBody(db.pool, { space: SPACE, owner: OWNER, item, text: "First edition text" });
    await savePdfVersion(db.pool, config.artifactStorageRoot, item, "Second edition text");
    const given: string[] = [];
    const execute = vi.spyOn(SourcePostProcessingService.prototype as unknown as { createAndExecuteAgentRun: (input: { instruction: string }) => Promise<unknown> }, "createAndExecuteAgentRun")
      .mockImplementation(async (input) => { given.push(input.instruction); throw new Error("stopped after the input"); });
    const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent");
    if (kind === "scan") parse.mockRejectedValue(new Error("no text layer"));
    try {
      for (const content_source of ["prefer_extracted_text_for_candidates", "require_extracted_text_for_candidates", "prefer_extracted_text_for_candidates"]) {
        const rule = await repo().createRule({
          spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: null, name: content_source, triggerType: "manual",
          triggerConfig: normalizeTriggerConfig(null, "manual"), inputConfig: normalizeInputConfig({ content_source }),
          actions: normalizeActions({ batch_digest: true }), createdByUserId: OWNER,
        });
        const run = await new SourcePostProcessingService(db.pool, config).runRuleNow({ spaceId: SPACE, userId: OWNER }, CONNECTION, rule.id);
        if (given.length === 1 && content_source.startsWith("prefer")) expect(parse).not.toHaveBeenCalled();
        if (kind === "scan" && content_source.startsWith("require")) expect(run.error_json).toMatchObject({ error_message: expect.stringContaining("no text layer") });
      }
    } finally { execute.mockRestore(); parse.mockRestore(); await rm(home, { recursive: true, force: true }); }
    expect(given).toHaveLength(kind === "scan" ? 2 : 3);
    for (const [at, instruction] of given.entries()) {
      expect(instruction).not.toContain("First edition text");
      // Asked for by nobody yet, or a scan: the item's abstract, said to be that.
      expect(instruction).toContain(kind === "scan" || at === 0 ? "Extracted text: (not available)" : "Extracted text: Second edition text");
    }
  });

  it.each([["prefer_extracted_text", "saved"], ["prefer_extracted_text", "to fetch"], ["prefer_extracted_text", "undeclared"], ["require_extracted_text", "saved"], ["require_extracted_text", "to fetch"]] as const)("sends a PDF without text on to deep analysis by the rule's source (%s, %s)", async (content_source, state) => {
    if (!db.available) return;
    const home = await mkdtemp(join(tmpdir(), "post-processing-deep-"));
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home, ARTIFACT_STORAGE_ROOT: join(home, "artifacts") });
    const item = await seedItem("Relevant paper", "2026-07-01T00:00:00.000Z");
    await db.pool.query("UPDATE source_connections SET capture_policy='extract_text',policy_json=policy_json||'{\"retention_policy\":\"full_text\"}'::jsonb WHERE id=$1", [CONNECTION]);
    const upstream = await startMockUpstream((_request, response) => { response.writeHead(200, { "content-type": "application/pdf" }); response.end(simplePdfBytes("A scan")); });
    if (state === "saved") await savePdfVersion(db.pool, config.artifactStorageRoot, item, "A scan");
    else await db.pool.query("UPDATE source_items SET source_uri=$2,canonical_uri=$2 WHERE id=$1", [item, `${upstream.baseUrl}/${state === "undeclared" ? "paper?file=scan.pdf" : "scan.pdf"}`]);
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: null, name: content_source, triggerType: "manual", triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ deep_analysis: { enabled: true, content_source, trigger_relevance: ["relevant"], min_confidence: 0 } }),
      actions: normalizeActions({ batch_digest: true }), createdByUserId: OWNER,
    });
    const agentRunId = randomUUID();
    await seedRun(db.pool, { id: agentRunId, space: SPACE, owner: OWNER, agent: randomUUID(), version: randomUUID() });
    await db.pool.query("UPDATE runs SET status='succeeded',output_json=$2::jsonb WHERE id=$1", [agentRunId, JSON.stringify({ schema_version: "run_output.v1", result: { output_text: JSON.stringify({
      schema: "source_post_processing.result.v1", digest_markdown: "# Digest",
      item_decisions: [{ source_item_id: item, relevance: "relevant", confidence: 0.9, reason: "Match.", matched_context_refs: [] }] }) } })]);
    const agentRun = (await db.pool.query("SELECT * FROM runs WHERE id=$1", [agentRunId])).rows[0];
    const execute = vi.spyOn(SourcePostProcessingService.prototype as unknown as { createAndExecuteAgentRun: () => Promise<unknown> }, "createAndExecuteAgentRun").mockResolvedValue(agentRun);
    const parse = vi.spyOn(pdfExtract, "extractPdfReaderContent").mockRejectedValue(new Error("no text layer"));
    const deep = async () => (await db.pool.query("SELECT payload_json FROM jobs WHERE payload_json->>'phase'='deep_analysis'")).rows;
    try {
      expect((await new SourcePostProcessingService(db.pool, config).runRuleNow({ spaceId: SPACE, userId: OWNER }, CONNECTION, rule.id)).status).toBe("succeeded");
      const jobs = (await db.pool.query("SELECT id,metadata_json FROM extraction_jobs WHERE source_item_id=$1", [item])).rows;
      if (content_source === "require_extracted_text" && state === "to fetch") {
        // Requiring the text still fetches the PDF and asks for it.
        expect(jobs).toHaveLength(1); expect(jobs[0].metadata_json).toMatchObject({ text_requested: true, text_requesters: [OWNER] }); expect(await deep()).toEqual([]);
        return;
      }
      if (state === "undeclared") {
        // Nothing says this address is a PDF: it is fetched as any page is.
        expect(jobs).toHaveLength(1); expect(jobs[0].metadata_json).not.toHaveProperty("text_requested");
        // Someone else's request for the text joins the fetch and fails: the follow-up goes on all the same, once.
        await new PgSourcesRepository(db.pool, config).itemAction({ spaceId: SPACE, userId: OWNER }, item, { action: "extract_text" });
        const { SourceExtractionWorker } = await import("../src/modules/sources/extractionWorker.js");
        expect((await new SourceExtractionWorker(db.pool, config, fixtureServerGuard).runPendingJob(jobs[0].id, SPACE)).status).toBe("succeeded");
        expect(parse).toHaveBeenCalledTimes(1);
        expect(await deep()).toEqual([{ payload_json: expect.objectContaining({ source_item_ids: [item] }) }]);
        return;
      }
      if (content_source === "prefer_extracted_text") {
        // No text is taken or fetched for a preference, saved PDF or not; the follow-up goes on with the abstract now.
        expect(upstream.requests).toHaveLength(0);
        expect(jobs).toEqual([]); expect(parse).not.toHaveBeenCalled();
        expect(await deep()).toEqual([{ payload_json: expect.objectContaining({ source_item_ids: [item] }) }]);
        return;
      }
      expect(jobs).toHaveLength(1); expect(jobs[0].metadata_json).toMatchObject({ stored_original: true, text_requesters: [OWNER] });
      // A fetch wanted meanwhile is a job of its own and leaves this one local.
      const connection = (await db.pool.query("SELECT * FROM source_connections WHERE id=$1", [CONNECTION])).rows[0];
      await repo().queueFullTextExtractionWithCoverage({ spaceId: SPACE, connection, itemIds: [item], metadata: { source: "test" } });
      const after = (await db.pool.query("SELECT id,metadata_json FROM extraction_jobs WHERE source_item_id=$1", [item])).rows;
      expect(after).toHaveLength(2); expect(after).toContainEqual(jobs[0]);
      const { SourceExtractionWorker } = await import("../src/modules/sources/extractionWorker.js");
      expect((await new SourceExtractionWorker(db.pool, config).runPendingJob(jobs[0].id, SPACE)).status).toBe("failed");
      expect((await db.pool.query("SELECT error_message FROM extraction_jobs WHERE id=$1", [jobs[0].id])).rows[0].error_message).toContain("no text layer");
      expect(await deep()).toEqual([]);
    } finally { await upstream.close(); execute.mockRestore(); parse.mockRestore(); await rm(home, { recursive: true, force: true }); }
  });

  it("runs a time-window rule once per drain, since its batch does not move", async () => {
    if (!db.available) return;
    const item = await seedItem("Today's paper", new Date().toISOString());
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Daily digest",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ window: "local_day", max_batches_per_event: 5 }),
      actions: normalizeActions(null),
      createdByUserId: OWNER,
    });
    const executeRule = vi.spyOn(
      SourcePostProcessingService.prototype as unknown as { executeRule: () => Promise<SourcePostProcessingRunOut> },
      "executeRule",
    ).mockImplementation(async () => ({ status: "succeeded", input_item_ids: [item] }) as unknown as SourcePostProcessingRunOut);
    try {
      const service = new SourcePostProcessingService(db.pool, loadConfig({}));
      const drained = await service.drainRuleNow({ spaceId: SPACE, userId: OWNER }, CONNECTION, rule.id);
      expect(drained.runs).toHaveLength(1);
      expect(executeRule).toHaveBeenCalledTimes(1);
    } finally {
      executeRule.mockRestore();
    }
  });

  it("runs a rule once at a time: a manual run holds the rule's claim against schedule, source events, and a second manual run", async () => {
    if (!db.available) return;
    const item = await seedItem("Contested paper", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Contested rule",
      triggerType: "items_materialized",
      triggerConfig: normalizeTriggerConfig({ min_new_items: 1, cooldown_seconds: 0 }, "items_materialized"),
      inputConfig: normalizeInputConfig({ max_batches_per_event: 1 }),
      actions: normalizeActions(null),
      createdByUserId: OWNER,
    });
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    const executeRule = vi.spyOn(
      SourcePostProcessingService.prototype as unknown as { executeRule: () => Promise<SourcePostProcessingRunOut> },
      "executeRule",
    ).mockImplementation(async () => {
      if (executeRule.mock.calls.length === 1) {
        entered();
        await firstHeld;
      }
      return { id: randomUUID(), status: "succeeded", input_item_ids: [item] } as unknown as SourcePostProcessingRunOut;
    });
    try {
      const service = new SourcePostProcessingService(db.pool, loadConfig({}));
      const manual = service.runRuleNow({ spaceId: SPACE, userId: OWNER }, CONNECTION, rule.id);
      await firstEntered;

      const schedule = normalizeTriggerConfig({ cron: "0 9 * * *", timezone: "UTC" }, "schedule");
      await repo().updateRule(SPACE, rule.id, { triggerType: "schedule", triggerConfig: schedule });
      await expect(service.fireScheduledRule((await repo().getRule(SPACE, rule.id))!)).resolves.toBeNull();
      await repo().updateRule(SPACE, rule.id, {
        triggerType: "items_materialized",
        triggerConfig: normalizeTriggerConfig({ min_new_items: 1, cooldown_seconds: 0 }, "items_materialized"),
      });
      const event = await service.fireSourceEvent({ spaceId: SPACE, sourceChannelId: CONNECTION, newItemCount: 1 });
      expect(event.skipped).toContainEqual({ rule_id: rule.id, reason: "run_in_flight" });
      await expect(service.runRuleNow({ spaceId: SPACE, userId: OWNER }, CONNECTION, rule.id))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(executeRule).toHaveBeenCalledTimes(1);

      releaseFirst();
      await expect(manual).resolves.toMatchObject({ status: "succeeded" });
      // The claim went with the run: a scheduled rule can now fire.
      await repo().updateRule(SPACE, rule.id, {
        triggerType: "schedule",
        triggerConfig: schedule,
      });
      await expect(service.fireScheduledRule((await repo().getRule(SPACE, rule.id))!)).resolves.toMatchObject({ status: "succeeded" });
      expect(executeRule).toHaveBeenCalledTimes(2);
    } finally {
      releaseFirst();
      executeRule.mockRestore();
    }
  });

  it.each([
    { hasItems: false, change: { status: "paused" as const } },
    { hasItems: true, change: { status: "paused" as const } },
    { hasItems: false, change: { name: "Auto Research: Scheduled rule" } },
  ])("skips a scheduled rule changed while finding inputs (%j)", async ({ hasItems, change }) => {
    if (!db.available) return;
    if (hasItems) await seedItem("Scheduled candidate", new Date().toISOString());
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
      name: "Scheduled rule", triggerType: "schedule",
      triggerConfig: normalizeTriggerConfig({ cron: "0 9 * * *", timezone: "UTC" }, "schedule"),
      inputConfig: normalizeInputConfig(null), actions: normalizeActions(null), createdByUserId: OWNER,
    });
    const collect = PgSourcePostProcessingRepository.prototype.collectInputBatch;
    const findingInputs = vi.spyOn(PgSourcePostProcessingRepository.prototype, "collectInputBatch")
      .mockImplementationOnce(async function (this: PgSourcePostProcessingRepository, input) {
        const batch = await collect.call(this, input);
        expect(batch.items.length > 0).toBe(hasItems);
        await repo().updateRule(SPACE, rule.id, change);
        return batch;
      });
    try {
      const service = new SourcePostProcessingService(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
      await expect(service.fireScheduledRule((await repo().getRule(SPACE, rule.id))!)).resolves.toBeNull();
      expect(findingInputs).toHaveBeenCalledOnce();
      const runs = await db.pool.query("SELECT id FROM source_post_processing_runs WHERE rule_id = $1", [rule.id]);
      expect(runs.rows).toEqual([]);
    } finally {
      findingInputs.mockRestore();
    }
  });

  it("keeps research recovery writes bound to the Project and channel they were admitted for", async () => {
    if (!db.available) return;
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
      name: "Research recovery rule", triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig(null), actions: normalizeActions(null), createdByUserId: OWNER,
    });
    const expectedRuleFingerprint = sourceRuleExecutionFingerprint((await repo().getRule(SPACE, rule.id))!);
    const input = {
      spaceId: SPACE, ruleId: rule.id, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
      triggeredByUserId: OWNER, triggerType: "items_materialized" as const, inputItemIds: [],
      inputEvidenceIds: [], cursorBefore: null, cursorAfter: null, expectedBoundProjectId: PROJECT, expectedRuleFingerprint,
    };
    const run = await repo().createRun(input);
    expect(run.project_id).toBe(PROJECT);
    const item = await seedItem("Overlapping item", "2026-07-01T00:00:00.000Z");
    await withQueryableTransaction(db.pool, async ordinary => {
      await new PgSourcePostProcessingRepository(ordinary).lockBatchContentStates(SPACE, [item]);
      await withQueryableTransaction(db.pool, async recovery => {
        await new PgSourcePostProcessingRepository(recovery).lockActiveBoundRule(SPACE, PROJECT, rule.id, CONNECTION, expectedRuleFingerprint);
        // An output that already holds the item may still check its Project FK.
        await expect(ordinary.query("SELECT id FROM projects WHERE id=$1 FOR KEY SHARE NOWAIT", [PROJECT])).resolves.toMatchObject({
          rows: [{ id: PROJECT }],
        });
      });
    });
    await repo().updateRule(SPACE, rule.id, { inputConfig: normalizeInputConfig({ summary_goal: "New criteria" }) });
    await expect(repo().createRun(input)).rejects.toMatchObject({ statusCode: 409 });
    await expect(withQueryableTransaction(db.pool, tx =>
      new PgSourcePostProcessingRepository(tx).lockActiveBoundRule(SPACE, PROJECT, rule.id, CONNECTION, expectedRuleFingerprint),
    )).rejects.toMatchObject({ statusCode: 409 });
    await repo().updateRule(SPACE, rule.id, { projectId: null });
    await expect(repo().createRun(input)).rejects.toMatchObject({ statusCode: 409 });
    await expect(withQueryableTransaction(db.pool, tx =>
      new PgSourcePostProcessingRepository(tx).lockActiveBoundRule(SPACE, PROJECT, rule.id, CONNECTION),
    )).rejects.toMatchObject({ statusCode: 409 });
    expect((await db.pool.query("SELECT id FROM source_post_processing_runs WHERE rule_id = $1", [rule.id])).rows)
      .toEqual([{ id: run.id }]);
  });

  it("does not create an Agent Run when a recovery rule changes after its processing Run was created", async () => {
    if (!db.available) return;
    const item = await seedItem("Research recovery candidate", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
      name: "Research recovery rule", triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ content_source: "prefer_extracted_text_for_candidates" }),
      actions: normalizeActions(null), createdByUserId: OWNER,
    });
    const inputs = vi.spyOn(PgSourcePostProcessingRepository.prototype, "loadExtractedTextInputs").mockImplementationOnce(async () => {
      await repo().updateRule(SPACE, rule.id, { status: "paused" });
      return { snippets: new Map(), sources: [] };
    });
    const create = vi.spyOn(PgRunRepository.prototype, "createQueuedRun").mockRejectedValue(new Error("Unexpected Agent Run creation"));
    try {
      const service = new SourcePostProcessingService(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));
      const result = await service.runRuleForItems({
        spaceId: SPACE, ruleId: rule.id, itemIds: [item],
        recoveryScope: { projectId: PROJECT, channelId: CONNECTION },
      });
      expect(inputs).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ status: "skipped", agent_run_id: null });
      expect(create).not.toHaveBeenCalled();
    } finally {
      inputs.mockRestore();
      create.mockRestore();
    }
  });

  it("updates a retry batch size only after every rule is confirmed in the expected Project", async () => {
    if (!db.available) return;
    const inputs = {
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
      triggerType: "manual" as const, triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ item_limit: 3, summary_goal: "Current criteria" }),
      actions: normalizeActions(null), createdByUserId: OWNER,
    };
    const valid = await repo().createRule({ ...inputs, name: "Bound rule" });
    const moved = await repo().createRule({ ...inputs, name: "Moved rule", projectId: null });
    const coordinator = new ProjectResearchInitialIntakeCoordinator(db.pool, loadConfig({}));
    const user = { spaceId: SPACE, userId: OWNER };
    await expect(coordinator.ensureProcessingBatchSize(user, PROJECT, [valid.id, moved.id])).rejects.toMatchObject({ statusCode: 409 });
    expect((await repo().getRule(SPACE, valid.id))?.input_config_json).toMatchObject({ item_limit: 3, summary_goal: "Current criteria" });
    expect((await repo().getRule(SPACE, moved.id))?.input_config_json).toMatchObject({ item_limit: 3 });
    await coordinator.ensureProcessingBatchSize(user, PROJECT, [valid.id]);
    expect((await repo().getRule(SPACE, valid.id))?.input_config_json).toMatchObject({ item_limit: 10, summary_goal: "Current criteria" });
  });

  it("persists item decisions as a review read model", async () => {
    if (!db.available) return;
    const itemId = await seedItem("Relevant paper", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      name: "Screening",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({
        relevance_profile: { enabled: true, objective: "Find relevant papers" },
      }),
      actions: normalizeActions({ batch_digest: true, mark_items: true }),
      createdByUserId: OWNER,
    });
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemId],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: { id: itemId, created_at: "2026-07-01T00:00:00.000Z" },
    });
    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: run.id,
      projectId: PROJECT,
      decisions: [{
        source_item_id: itemId,
        relevance: "relevant",
        confidence: 0.91,
        reason: "Matches project context.",
        matched_context_refs: [{ ref: "project:project_public_summary:project-1" }],
      }],
    });

    const listed = await repo().listDecisions({
      spaceId: SPACE,
      userId: OWNER,
      connectionId: CONNECTION,
      reviewStatus: "pending",
      limit: 10,
      offset: 0,
    });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      source_channel_id: CONNECTION,
      project_id: PROJECT,
      source_item_id: itemId,
      relevance: "relevant",
      review_status: "pending",
      item: { title: "Relevant paper" },
    });

    const updated = await repo().updateDecisionReview({
      spaceId: SPACE,
      userId: OWNER,
      decisionId: listed.items[0]!.id,
      reviewStatus: "queued",
      action: { queue_content: { job_ids: ["job-1"] } },
    });
    expect(updated.review_status).toBe("queued");
    expect(updated.action_json).toMatchObject({ queue_content: { job_ids: ["job-1"] } });
    const unrelatedId = await seedItem("Unrelated paper", "2026-07-02T00:00:00.000Z");
    await repo().persistItemDecisions({
      spaceId: SPACE, sourceChannelId: CONNECTION, ruleId: rule.id, runId: run.id, projectId: PROJECT,
      decisions: [{ source_item_id: unrelatedId, relevance: "not_relevant", confidence: 0.9, reason: null, matched_context_refs: [] }],
    });
    const filtered = await repo().listDecisions({
      spaceId: SPACE, userId: OWNER, projectId: PROJECT, excludeNotRelevant: true, limit: 1, offset: 0,
    });
    expect(filtered.total).toBe(1);
    expect(filtered.items.map(item => item.source_item_id)).toEqual([itemId]);

  });

  it("hides another member's private item decisions from list and get", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1,'Other','active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [OTHER, now],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1,$2,$3,'member','active',$4,$4)`,
      [randomUUID(), SPACE, OTHER, now],
    );
    await db.pool.query(
      `INSERT INTO source_channel_user_subscriptions (
         id, space_id, source_channel_id, user_id, status,
         library_enabled, digest_enabled, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`,
      [randomUUID(), SPACE, CONNECTION, OTHER, now],
    );
    const itemId = await seedItem("Private paper", "2026-07-01T00:00:00.000Z");
    await db.pool.query(`UPDATE source_items SET visibility='private' WHERE id=$1`, [itemId]);
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      name: "Screening",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({
        relevance_profile: { enabled: true, objective: "Find relevant papers" },
      }),
      actions: normalizeActions({ batch_digest: true, mark_items: true }),
      createdByUserId: OWNER,
    });
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemId],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: { id: itemId, created_at: "2026-07-01T00:00:00.000Z" },
    });
    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: run.id,
      projectId: PROJECT,
      decisions: [{
        source_item_id: itemId,
        relevance: "relevant",
        confidence: 0.9,
        reason: "Contains a private locator.",
        matched_context_refs: [],
      }],
    });

    const asOwner = await repo().listDecisions({
      spaceId: SPACE, userId: OWNER, connectionId: CONNECTION, limit: 10, offset: 0,
    });
    expect(asOwner.items).toHaveLength(1);
    expect(asOwner.items[0]).toMatchObject({
      reason: null,
      relevance: "relevant",
      item: { title: "Private paper" },
    });
    expect(asOwner.items[0]?.item.source_uri).toContain("example.org/paper/");

    const asOther = await repo().listDecisions({
      spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, limit: 10, offset: 0,
    });
    expect(asOther.items).toHaveLength(0);
    expect(asOther.total).toBe(0);
    expect(await repo().getDecision(SPACE, OTHER, asOwner.items[0]!.id)).toBeNull();
    expect(await repo().getDecision(SPACE, OWNER, asOwner.items[0]!.id)).toMatchObject({
      source_item_id: itemId,
      reason: null,
    });
  });

  it("aggregates the briefing stream by the rule's local day, not UTC", async () => {
    if (!db.available) return;
    await db.pool.query(
      `UPDATE source_connections SET
         consent_json = jsonb_build_object('schema_version', 1, 'owner_user_id', $2::text, 'allowed_reader_user_ids', ARRAY[$3::text]),
         policy_json = '{"schema_version":1,"source_egress_class":"internal_only"}'
       WHERE id = $1`,
      [CONNECTION, OWNER, OTHER],
    );
    const itemA = await seedItem("Relevant paper", "2026-07-01T00:00:00.000Z");
    const itemB = await seedItem("Maybe paper", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Briefing digest",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      // UTC+8: a run stamped 23:30 UTC falls on the *next* calendar day locally.
      inputConfig: normalizeInputConfig({ timezone: "Asia/Shanghai" }),
      actions: normalizeActions({ batch_digest: true, per_item_summary: true }),
      createdByUserId: OWNER,
    });
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemA, itemB],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: { id: itemB, created_at: "2026-07-01T00:00:00.000Z" },
    });
    const briefingContext = {
      generated_by: "source_post_processing",
      source_post_processing_run_id: run.id,
      input_item_ids: [itemA],
      input_evidence_ids: [],
      retrieval_context_refs: [],
    };
    const digestArtifactId = await repo().insertArtifact({
      spaceId: SPACE,
      runId: null,
      ownerUserId: OWNER,
      projectId: null,
      artifactType: "summary",
      title: "Briefing digest",
      content: "# Digest\n\n**Relevant paper** is a strong match.\n",
      metadata: { ...briefingContext, action: "batch_digest" },
    });
    const summaryArtifactId = await repo().insertArtifact({
      spaceId: SPACE,
      runId: null,
      ownerUserId: OWNER,
      projectId: null,
      artifactType: "summary",
      title: "Summary: Relevant paper",
      content: "Concise per-item summary.",
      metadata: { ...briefingContext, action: "per_item_summary", source_item_id: itemA },
    });
    await repo().markRunFinished({
      runId: run.id,
      spaceId: SPACE,
      status: "succeeded",
      outputArtifactIds: [digestArtifactId, summaryArtifactId],
      summary: "Digest complete",
      retrievalContext: { diagnostic: "Private retrieval input" },
      itemDecisions: [{ source_item_id: itemA, reason: "Private model reasoning" }],
    });
    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: run.id,
      projectId: null,
      decisions: [
        { source_item_id: itemA, relevance: "relevant", confidence: 0.9, reason: "Strong match.", matched_context_refs: [] },
        { source_item_id: itemB, relevance: "maybe", confidence: 0.5, reason: "Unclear.", matched_context_refs: [] },
      ],
    });
    // createRun/markRunFinished always stamp `now()`; back-date the run directly
    // to a timestamp whose UTC and Asia/Shanghai calendar dates differ, so the
    // assertions below only pass if the bucketing is actually timezone-aware.
    await db.pool.query(
      `UPDATE source_post_processing_runs SET created_at = '2026-07-07T23:30:00.000Z' WHERE id = $1`,
      [run.id],
    );

    const list = await repo().listBriefings({ spaceId: SPACE, userId: OWNER, limit: 10, offset: 0 });
    expect(list.total).toBe(1);
    const summary = list.items[0]!;
    expect(summary).toMatchObject({
      source_channel_id: CONNECTION,
      connection_name: "arXiv",
      date: "2026-07-08",
      run_ids: [run.id],
      run_count: 1,
      item_decision_counts: { relevant: 1, maybe: 1, not_relevant: 0 },
      digest_artifact_id: digestArtifactId,
    });
    expect(summary.digest_preview).toBe("Digest Relevant paper is a strong match.");
    const listOn = (date: string, userId = OWNER) =>
      repo().listBriefings({ spaceId: SPACE, userId, date, limit: 10, offset: 0 });
    expect((await listOn("2026-07-08")).items).toEqual([summary]);
    expect(await listOn("2026-07-07")).toMatchObject({ total: 0, items: [] });

    const detail = await repo().getBriefing({ spaceId: SPACE, userId: OWNER, connectionId: CONNECTION, date: "2026-07-08" });
    expect(detail).toMatchObject({
      source_channel_id: CONNECTION,
      connection_name: "arXiv",
      date: "2026-07-08",
      runs: [{ run_id: run.id, status: "succeeded" }],
      digests: [{ run_id: run.id, artifact_id: digestArtifactId }],
      item_summaries: [{ source_item_id: itemA, artifact_id: summaryArtifactId }],
    });
    expect(detail!.item_decisions.map((d) => d.source_item_id).sort()).toEqual([itemA, itemB].sort());
    expect(detail!.item_decisions.find((d) => d.source_item_id === itemA)?.reason).toBe("Strong match.");

    expect(await repo().getBriefing({ spaceId: SPACE, userId: OWNER, connectionId: CONNECTION, date: "2099-01-01" })).toBeNull();

    // A subscriber who cannot read the private digest sees the day, not its text.
    const now = new Date().toISOString();
    await db.pool.query(`UPDATE source_connections SET visibility = 'space_shared' WHERE space_id = $1 AND id = $2`, [SPACE, CONNECTION]);
    await db.pool.query(`UPDATE artifacts SET visibility = 'private', owner_user_id = $2 WHERE id = $1`, [digestArtifactId, OWNER]);
    await db.pool.query(`UPDATE artifacts SET visibility = 'space_shared' WHERE id = $1`, [summaryArtifactId]);
    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source) VALUES ($1,$1,'active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [OTHER, now]);
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',$4,$4)`, [randomUUID(), SPACE, OTHER, now]);
    expect(await listOn("2026-07-08", OTHER)).toMatchObject({ total: 0, items: [] });
    await db.pool.query(
      `INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`,
      [randomUUID(), SPACE, CONNECTION, OTHER, now],
    );
    const theirList = await repo().listBriefings({ spaceId: SPACE, userId: OTHER, limit: 10, offset: 0 });
    expect(theirList.items).toEqual([expect.objectContaining({ run_ids: [run.id], digest_preview: null })]);
    await db.pool.query(`UPDATE source_items SET visibility = 'private', owner_user_id = $2 WHERE id = $1`, [itemB, OWNER]);
    const theirDetail = await repo().getBriefing({ spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, date: "2026-07-08" });
    expect(theirDetail?.runs).toEqual([expect.objectContaining({ run_id: run.id, summary: null })]);
    expect(theirDetail?.item_summaries.map(item => item.artifact_id)).toContain(summaryArtifactId);
    // A decision names its item, so one on an item the reader cannot read is left out.
    expect(theirDetail!.item_decisions.map((d) => d.source_item_id)).not.toContain(itemB);
    expect((await listOn("2026-07-08", OTHER)).items[0]?.item_decision_counts).toEqual({ relevant: 1, maybe: 0, not_relevant: 0 });

    // Even a shared digest does not release the body of a now-private input.
    await db.pool.query(
      `UPDATE artifacts SET visibility = 'space_shared', metadata_json = metadata_json || jsonb_build_object('input_item_ids', ARRAY[$2::text]) WHERE id = $1`,
      [digestArtifactId, itemB],
    );
    expect((await listOn("2026-07-08", OTHER)).items[0]?.digest_preview).toBeNull();
    const theirSharedDigest = await repo().getBriefing({ spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, date: "2026-07-08" });
    expect(theirSharedDigest?.digests).toEqual([]);
    expect(theirSharedDigest?.runs).toEqual([expect.objectContaining({ summary: null })]);

    // Retrieved context is still part of each generated output, even when
    // that source item was not in the run's direct candidate batch.
    const ref = `source:source_item:${itemB}`;
    await db.pool.query(
      `UPDATE artifacts SET metadata_json = metadata_json || $2::jsonb WHERE id = ANY($1::text[])`,
      [[digestArtifactId, summaryArtifactId], JSON.stringify({ ...briefingContext, retrieval_context_refs: [ref] })],
    );
    await db.pool.query(
      `UPDATE source_post_processing_item_decisions SET matched_context_refs_json = $2::jsonb WHERE run_id = $1 AND source_item_id = $3`,
      [run.id, JSON.stringify([{ ref: `  ${ref}  ` }]), itemA],
    );
    const restricted = await repo().getBriefing({ spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, date: "2026-07-08" });
    expect(restricted).toMatchObject({ digests: [], item_summaries: [], runs: [expect.objectContaining({ summary: null })],
      item_decisions: [expect.objectContaining({ source_item_id: itemA, reason: null, matched_context_refs: [] })] });
    expect((await listOn("2026-07-08", OTHER)).items[0]).toMatchObject({
      digest_preview: null, item_decision_counts: { relevant: 1, maybe: 0, not_relevant: 0 },
    });
    const ownerWithContext = await repo().getBriefing({ spaceId: SPACE, userId: OWNER, connectionId: CONNECTION, date: "2026-07-08" });
    expect(ownerWithContext?.item_decisions.find(decision => decision.source_item_id === itemA))
      .toMatchObject({ reason: "Strong match.", matched_context_refs: [{ ref }] });
    const decisions = (userId: string) => repo().listDecisions({ spaceId: SPACE, userId, connectionId: CONNECTION, limit: 10, offset: 0 });
    expect((await decisions(OTHER)).items).toEqual([expect.objectContaining({
      source_item_id: itemA, relevance: "relevant", reason: null, matched_context_refs: [],
    })]);
    expect((await decisions(OWNER)).items.find(decision => decision.source_item_id === itemA))
      .toMatchObject({ reason: "Strong match.", matched_context_refs: [{ ref }] });

    const evidenceId = await seedEvidence(itemA, "Evidence used to generate the digest");
    const evidenceContext = { ...briefingContext, input_evidence_ids: [evidenceId] };
    await db.pool.query(
      `UPDATE artifacts SET metadata_json = metadata_json || $2::jsonb WHERE id = ANY($1::text[])`,
      [[digestArtifactId, summaryArtifactId], JSON.stringify(evidenceContext)],
    );
    await db.pool.query(`UPDATE source_post_processing_item_decisions SET matched_context_refs_json = '[]' WHERE run_id = $1`, [run.id]);
    expect((await listOn("2026-07-08", OTHER)).items[0]?.digest_preview).toBeTruthy();
    const readableDecision = (await decisions(OTHER)).items[0]!;
    expect(readableDecision.reason).toBe("Strong match.");
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const service = new SourcePostProcessingService(db.pool, config);
    const artifactRepo = new PgArtifactFileReader(db.pool, config);
    const reader = { spaceId: SPACE, userId: OTHER };
    expect((await artifactRepo.getVisible(SPACE, OTHER, digestArtifactId, true, null, false))?.content).toContain("strong match");
    expect((await artifactRepo.exportVisible(SPACE, OTHER, digestArtifactId))?.body).toBeTruthy();
    const extract = await service.decisionAction(reader, readableDecision.id, { action: "extract_evidence" });
    const reviewEvidence = await db.pool.query<{ content_excerpt: string }>(
      `SELECT content_excerpt FROM extracted_evidence WHERE id = $1`,
      [(extract.decision.action_json.extract_evidence as { evidence_id: string }).evidence_id],
    );
    expect(reviewEvidence.rows[0]?.content_excerpt).toBe("Paper abstract");
    const proposal = await service.decisionAction(reader, readableDecision.id, { action: "create_proposal" });
    const reviewProposal = await db.pool.query<{ summary: string }>(`SELECT summary FROM proposals WHERE id = $1`, [proposal.proposal_id]);
    expect(reviewProposal.rows[0]?.summary).toContain("Excerpt: Paper abstract");
    expect(reviewProposal.rows[0]?.summary).not.toContain("Strong match.");
    await db.pool.query(`UPDATE extracted_evidence SET access_level = 'summary' WHERE id = $1`, [evidenceId]);
    expect((await artifactRepo.getVisible(SPACE, OTHER, digestArtifactId, true, null, false))?.content).toBeNull();
    expect(await artifactRepo.exportVisible(SPACE, OTHER, digestArtifactId)).toBeNull();
    expect((await listOn("2026-07-08", OTHER)).items[0]?.digest_preview).toBeNull();
    const restrictedEvidence = await repo().getBriefing({ spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, date: "2026-07-08" });
    expect(restrictedEvidence).toMatchObject({ digests: [], item_summaries: [], runs: [expect.objectContaining({ summary: null })] });
    expect((await decisions(OTHER)).items[0]).toMatchObject({ reason: null, matched_context_refs: [] });
    const status = {
      id: run.id, status: "succeeded", item_decisions_json: [], retrieval_context_json: {}, summary: null,
      input_item_ids: [], output_artifact_ids: [],
    };
    expect(await service.listRuns(reader, CONNECTION, 10, 0)).toMatchObject({ total: 1, items: [status] });
    expect(await service.backlog(reader, CONNECTION)).toMatchObject({ rules: [{ last_run: status }] });

    await db.pool.query(`UPDATE spaces SET type = 'team' WHERE id = $1`, [SPACE]);
    await db.pool.query(`UPDATE source_post_processing_runs SET project_id = $2 WHERE id = $1`, [run.id, PROJECT]);
    expect(await service.listRuns(reader, CONNECTION, 10, 0)).toMatchObject({ total: 0, items: [] });
    expect(await service.backlog(reader, CONNECTION)).toMatchObject({ rules: [{ last_run: null }] });
    expect(await listOn("2026-07-08", OTHER)).toMatchObject({ total: 0, items: [] });
    expect(await repo().getBriefing({ spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, date: "2026-07-08" })).toBeNull();
    expect((await listOn("2026-07-08")).items).toHaveLength(1);
    await db.pool.query(`UPDATE source_post_processing_runs SET project_id = NULL WHERE id = $1`, [run.id]);
    await db.pool.query(`UPDATE spaces SET type = 'personal' WHERE id = $1`, [SPACE]);
    // A proposals-only run has no Artifact to establish summary read access.
    await db.pool.query(`UPDATE source_post_processing_runs SET output_artifact_ids_json='[]'::jsonb,summary='Private model narrative' WHERE id=$1`, [run.id]);
    const withoutOutputs = await repo().getBriefing({ spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, date: "2026-07-08" });
    expect(withoutOutputs?.runs).toEqual([expect.objectContaining({ run_id: run.id, summary: null })]);

    // Fill the unfiltered recency window with later runs. The requested day
    // still has to be found, using the rule's local day before the limit.
    await db.pool.query(
      `INSERT INTO source_post_processing_runs
         (id, space_id, rule_id, source_channel_id, agent_id, trigger_type, status, created_at)
       SELECT 'newer-briefing-' || seq, space_id, rule_id, source_channel_id, agent_id,
              trigger_type, status, created_at + interval '2 days'
         FROM source_post_processing_runs CROSS JOIN generate_series(1, 500) AS seq
        WHERE id = $1`,
      [run.id],
    );
    const recent = await repo().listBriefings({ spaceId: SPACE, userId: OWNER, limit: 10, offset: 0 });
    expect(recent.items.map(item => item.date)).toEqual(["2026-07-10"]);
    expect((await listOn("2026-07-08")).items).toEqual([expect.objectContaining({ run_ids: [run.id] })]);

    // Narrowing the connection does not remove the subscriber's existing row.
    await db.pool.query(`UPDATE source_connections SET visibility = 'private' WHERE space_id = $1 AND id = $2`, [SPACE, CONNECTION]);
    expect(await listOn("2026-07-08", OTHER)).toMatchObject({ total: 0, items: [] });
    expect(await repo().getBriefing({ spaceId: SPACE, userId: OTHER, connectionId: CONNECTION, date: "2026-07-08" })).toBeNull();
    expect((await listOn("2026-07-08")).items).toHaveLength(1);

    await db.pool.query(`UPDATE source_connections SET status = 'archived' WHERE space_id = $1 AND id = $2`, [SPACE, CONNECTION]);
    expect(await listOn("2026-07-08")).toMatchObject({ total: 0, items: [] });
    expect(await repo().getBriefing({ spaceId: SPACE, userId: OWNER, connectionId: CONNECTION, date: "2026-07-08" })).toBeNull();
    await db.pool.query(`UPDATE source_connections SET status = 'active' WHERE space_id = $1 AND id = $2`, [SPACE, CONNECTION]);

    await db.pool.query(`UPDATE source_channels SET status = 'archived' WHERE space_id = $1 AND id = $2`, [SPACE, CONNECTION]);
    expect(await listOn("2026-07-08")).toMatchObject({ total: 0, items: [] });
    expect(await repo().getBriefing({ spaceId: SPACE, userId: OWNER, connectionId: CONNECTION, date: "2026-07-08" })).toBeNull();
    expect(await repo().listDecisions({ spaceId: SPACE, userId: OWNER, limit: 10, offset: 0 })).toMatchObject({ total: 0, items: [] });
    expect(await repo().getDecision(SPACE, OWNER, readableDecision.id)).toBeNull();
  });

  it("tells a shared source's current digest subscribers about its briefing, and nobody else", async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    const BYSTANDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    for (const user of [OTHER, BYSTANDER]) {
      await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source) VALUES ($1,$1,'active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [user, now]);
      await db.pool.query(
        `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',$4,$4)`,
        [randomUUID(), SPACE, user, now],
      );
    }
    await db.pool.query(`UPDATE source_connections SET visibility = 'space_shared' WHERE id = $1`, [CONNECTION]);
    await db.pool.query(
      `INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)`,
      [randomUUID(), SPACE, CONNECTION, OTHER, now],
    );
    const item = await seedItem("Shared paper", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT, name: "Daily briefing",
      triggerType: "manual", triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ timezone: "UTC" }), actions: normalizeActions({ batch_digest: true, mark_items: true }),
      createdByUserId: OWNER,
    });
    const finishRun = async () => {
      const run = await repo().createRun({
        spaceId: SPACE, ruleId: rule.id, sourceChannelId: CONNECTION, agentId: AGENT, projectId: PROJECT,
        triggeredByUserId: OWNER, triggerType: "manual", inputItemIds: [item], inputEvidenceIds: [], cursorBefore: null, cursorAfter: null,
      });
      await db.pool.query(`UPDATE source_post_processing_runs SET created_at = '2026-07-08T09:00:00.000Z' WHERE id = $1`, [run.id]);
      await repo().markRunFinished({ runId: run.id, spaceId: SPACE, status: "succeeded", outputArtifactIds: [], summary: "Digest complete" });
    };
    const grantees = async () => (await db.pool.query<{ grantee_user_id: string }>(
      `SELECT g.grantee_user_id FROM content_access_grants g
         JOIN activity_records a ON a.id = g.resource_id AND g.resource_type = 'activity_record'
        WHERE a.aggregate_key = $1 AND g.revoked_at IS NULL ORDER BY g.grantee_user_id`,
      [`source:briefing:${CONNECTION}:2026-07-08`],
    )).rows.map((row) => row.grantee_user_id);

    await finishRun();
    const pointer = await db.pool.query(`SELECT visibility FROM activity_records WHERE aggregate_key = $1`, [`source:briefing:${CONNECTION}:2026-07-08`]);
    expect(pointer.rows[0]!.visibility).toBe("selected_users");
    expect(await grantees()).toEqual([OWNER, OTHER].sort());

    // Leaving the channel stops the notices: the next briefing of the day revokes it.
    await db.pool.query(`UPDATE source_channel_user_subscriptions SET status = 'muted' WHERE user_id = $1`, [OTHER]);
    await finishRun();
    expect(await grantees()).toEqual([OWNER]);
  });

  it("emits and re-surfaces one daily Activity Inbox briefing pointer per source local day", async () => {
    if (!db.available) return;
    const itemA = await seedItem("Relevant paper", "2026-07-01T00:00:00.000Z");
    const itemB = await seedItem("Maybe paper", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      name: "Daily briefing",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ timezone: "Asia/Shanghai" }),
      actions: normalizeActions({ batch_digest: true, mark_items: true }),
      createdByUserId: OWNER,
    });
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemA, itemB],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: null,
    });
    await db.pool.query(
      `UPDATE source_post_processing_runs SET created_at = '2026-07-07T23:30:00.000Z' WHERE id = $1`,
      [run.id],
    );
    const digestArtifactId = await repo().insertArtifact({
      spaceId: SPACE,
      runId: null,
      ownerUserId: OWNER,
      projectId: PROJECT,
      artifactType: "summary",
      title: "Daily digest",
      content: "# First digest\n\nFull body stays in Brief, not Activity.\n",
      metadata: { action: "batch_digest" },
    });
    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: run.id,
      projectId: PROJECT,
      decisions: [
        { source_item_id: itemA, relevance: "relevant", confidence: 0.9, reason: "Strong match.", matched_context_refs: [] },
        { source_item_id: itemB, relevance: "maybe", confidence: 0.5, reason: "Unclear.", matched_context_refs: [] },
      ],
    });
    await repo().markRunFinished({
      runId: run.id,
      spaceId: SPACE,
      status: "succeeded",
      outputArtifactIds: [digestArtifactId],
      summary: "Digest complete",
    });

    const aggregateKey = `source:briefing:${CONNECTION}:2026-07-08`;
    const first = await db.pool.query<{
      id: string;
      title: string;
      content: string;
      payload_json: {
        briefing_date: string;
        source_channel_id: string;
        post_processing_run_ids: string[];
        artifact_ids: string[];
        decision_counts: { relevant: number; maybe: number; not_relevant: number };
      };
      status: string;
      processed_at: Date | null;
      project_id: string | null;
      aggregate_key: string;
      visibility: string;
      owner_user_id: string | null;
    }>(
      `SELECT id, title, content, payload_json, status, processed_at, project_id, aggregate_key, visibility, owner_user_id
         FROM activity_records
        WHERE space_id = $1 AND aggregate_key = $2`,
      [SPACE, aggregateKey],
    );
    expect(first.rowCount).toBe(1);
    const firstRow = first.rows[0]!;
    expect(firstRow).toMatchObject({
      aggregate_key: aggregateKey,
      project_id: PROJECT,
      status: "raw",
      // The fixture connection is private: its briefing reaches its owner only.
      visibility: "private",
      owner_user_id: OWNER,
    });
    expect(firstRow.title).toContain("arXiv - 2026-07-08 briefing");
    expect(firstRow.content).toContain("2 items screened: 1 relevant, 1 maybe, 0 not relevant.");
    // A pointer, never the digest text (B24A): the body stays in Library.
    expect(firstRow.content).not.toContain("First digest");
    expect(firstRow.content).not.toContain("Full body");
    expect(firstRow.content).toContain("Open the briefing in Library");
    expect(firstRow.payload_json).toMatchObject({
      briefing_date: "2026-07-08",
      source_channel_id: CONNECTION,
      post_processing_run_ids: [run.id],
      artifact_ids: [digestArtifactId],
      decision_counts: { relevant: 1, maybe: 1, not_relevant: 0 },
    });

    await db.pool.query(
      `UPDATE activity_records
          SET status = 'processed', processed_at = '2026-07-08T12:00:00.000Z'
        WHERE id = $1`,
      [firstRow.id],
    );
    const itemC = await seedItem("Skipped paper", "2026-07-02T00:00:00.000Z");
    const secondRun = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemC],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: null,
    });
    await db.pool.query(
      `UPDATE source_post_processing_runs SET created_at = '2026-07-08T10:00:00.000Z' WHERE id = $1`,
      [secondRun.id],
    );
    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: secondRun.id,
      projectId: PROJECT,
      decisions: [
        { source_item_id: itemC, relevance: "not_relevant", confidence: 0.8, reason: "Not useful.", matched_context_refs: [] },
      ],
    });
    await repo().markRunFinished({
      runId: secondRun.id,
      spaceId: SPACE,
      status: "succeeded",
      outputArtifactIds: [],
      summary: "Second digest complete",
    });

    const resurfaced = await db.pool.query<typeof first.rows[number]>(
      `SELECT id, title, content, payload_json, status, processed_at, project_id, aggregate_key
         FROM activity_records
        WHERE space_id = $1 AND aggregate_key = $2`,
      [SPACE, aggregateKey],
    );
    const resurfacedRow = resurfaced.rows[0]!;
    expect(resurfaced.rowCount).toBe(1);
    expect(resurfacedRow.id).toBe(firstRow.id);
    expect(resurfacedRow.status).toBe("raw");
    expect(resurfacedRow.processed_at).toBeNull();
    expect(resurfacedRow.payload_json.post_processing_run_ids).toEqual([secondRun.id, run.id]);
    expect(resurfacedRow.payload_json.decision_counts).toEqual({ relevant: 1, maybe: 1, not_relevant: 1 });

    await db.pool.query(
      `UPDATE activity_records
          SET status = 'processed', processed_at = '2026-07-08T13:00:00.000Z'
        WHERE id = $1`,
      [firstRow.id],
    );
    await repo().upsertDailyBriefingActivity({ spaceId: SPACE, runId: secondRun.id });
    const replay = await db.pool.query<{ status: string; processed_at: Date | null }>(
      `SELECT status, processed_at
         FROM activity_records
        WHERE space_id = $1 AND aggregate_key = $2`,
      [SPACE, aggregateKey],
    );
    expect(replay.rows[0]).toMatchObject({ status: "processed" });
    expect(replay.rows[0]!.processed_at).not.toBeNull();
  });

  it("honors the per-source daily Inbox briefing toggle at emission time", async () => {
    if (!db.available) return;
    await db.pool.query(
      `UPDATE source_connections SET config_json = '{"daily_inbox_briefing": false}'::jsonb WHERE id = $1`,
      [CONNECTION],
    );
    const itemId = await seedItem("Muted paper", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Muted briefing",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({ timezone: "UTC" }),
      actions: normalizeActions({ batch_digest: true, mark_items: true }),
      createdByUserId: OWNER,
    });
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemId],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: null,
    });
    await db.pool.query(
      `UPDATE source_post_processing_runs SET created_at = '2026-07-08T10:00:00.000Z' WHERE id = $1`,
      [run.id],
    );
    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: run.id,
      projectId: null,
      decisions: [
        { source_item_id: itemId, relevance: "relevant", confidence: 0.9, reason: "Relevant.", matched_context_refs: [] },
      ],
    });
    await repo().markRunFinished({
      runId: run.id,
      spaceId: SPACE,
      status: "succeeded",
      outputArtifactIds: [],
      summary: "Muted digest",
    });

    const rows = await db.pool.query(
      `SELECT id FROM activity_records WHERE space_id = $1 AND aggregate_key = $2`,
      [SPACE, `source:briefing:${CONNECTION}:2026-07-08`],
    );
    expect(rows.rowCount).toBe(0);
  });

  it("indexes scheduled active rules through scheduler tasks", async () => {
    if (!db.available) return;
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Scheduled digest",
      triggerType: "schedule",
      triggerConfig: normalizeTriggerConfig({ cron: "0 9 * * *", timezone: "UTC" }, "schedule"),
      inputConfig: normalizeInputConfig(null),
      actions: normalizeActions(null),
      createdByUserId: OWNER,
    });
    await db.pool.query(
      `UPDATE scheduler_tasks
          SET next_run_at = '2026-07-01T09:00:00.000Z'
        WHERE task_type = $1 AND task_key = $2`,
      [SOURCE_POST_PROCESSING_TASK_TYPE, rule.id],
    );

    const due = await repo().listDueRules("2026-07-01T09:00:01.000Z", 10);
    expect(due.map((row) => row.id)).toEqual([rule.id]);
    expect(await repo().listRules(SPACE, CONNECTION, OWNER)).toContainEqual(
      expect.objectContaining({ id: rule.id, next_run_at: "2026-07-01T09:00:00.000Z" }),
    );

    await repo().updateRule(SPACE, rule.id, { status: "paused" });
    const pausedDue = await repo().listDueRules("2026-07-01T09:00:02.000Z", 10);
    expect(pausedDue).toHaveLength(0);
  });

  it("enqueues a scheduled fire and advances its schedule together, so a failed advance is not fired twice", async () => {
    if (!db.available) return;
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Scheduled digest",
      triggerType: "schedule",
      triggerConfig: normalizeTriggerConfig({ cron: "0 9 * * *", timezone: "UTC" }, "schedule"),
      inputConfig: normalizeInputConfig(null),
      actions: normalizeActions(null),
      createdByUserId: OWNER,
    });
    await db.pool.query(
      `UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute' WHERE task_type = $1 AND task_key = $2`,
      [SOURCE_POST_PROCESSING_TASK_TYPE, rule.id],
    );
    const jobs = async () => (await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM jobs WHERE job_type = 'source_post_processing_event' AND payload_json->>'rule_id' = $1`,
      [rule.id],
    )).rows[0]!.n;
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" });

    // The advance fails once (a transient database error): nothing was fired.
    const failing = vi.spyOn(PgSourcePostProcessingRepository.prototype, "recordRuleFire").mockRejectedValueOnce(new Error("connection reset"));
    try {
      expect(await enqueueDueSourcePostProcessingRules(config)).toBe(0);
    } finally {
      failing.mockRestore();
    }
    expect(await jobs()).toBe("0");
    // The next tick fires it exactly once.
    expect(await enqueueDueSourcePostProcessingRules(config)).toBe(1);
    expect(await jobs()).toBe("1");
    expect(await enqueueDueSourcePostProcessingRules(config)).toBe(0);
    expect(await jobs()).toBe("1");
  });

  it("fires a due slot once across concurrent sweeps and a reschedule, and a run never moves the slot", async () => {
    if (!db.available) return;
    const rule = await repo().createRule({
      spaceId: SPACE, sourceChannelId: CONNECTION, agentId: AGENT, projectId: null, name: "Scheduled digest",
      triggerType: "schedule", triggerConfig: normalizeTriggerConfig({ cron: "0 9 * * *", timezone: "UTC" }, "schedule"),
      inputConfig: normalizeInputConfig(null), actions: normalizeActions(null), createdByUserId: OWNER,
    });
    const slot = async () => (await db.pool.query<{ next_run_at: Date | null; last_run_at: Date | null }>(
      `SELECT next_run_at,last_run_at FROM scheduler_tasks WHERE task_type=$1 AND task_key=$2`, [SOURCE_POST_PROCESSING_TASK_TYPE, rule.id])).rows[0]!;
    const jobs = async () => Number((await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM jobs WHERE job_type='source_post_processing_event' AND payload_json->>'rule_id'=$1`, [rule.id])).rows[0]!.n);
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test" });
    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute' WHERE task_type=$1 AND task_key=$2`, [SOURCE_POST_PROCESSING_TASK_TYPE, rule.id]);

    // Two sweeps read the same due slot at once: one fire.
    const counts = await Promise.all([enqueueDueSourcePostProcessingRules(config), enqueueDueSourcePostProcessingRules(config), enqueueDueSourcePostProcessingRules(config)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await jobs()).toBe(1);
    const advanced = await slot();
    expect(advanced.next_run_at!.getTime()).toBeGreaterThan(Date.now());

    // A sweep that read a slot a reschedule then replaced claims nothing.
    const stale = new Date(Date.now() - 60_000);
    expect(await repo().claimDueRule(SPACE, rule.id, stale, new Date().toISOString())).toBeNull();

    // A run (manual, new items, or the fire's own execution) records only when it ran.
    await repo().recordRuleRun(SPACE, rule.id);
    const after = await slot();
    expect(after.next_run_at!.toISOString()).toBe(advanced.next_run_at!.toISOString());
    expect(after.last_run_at).not.toBeNull();

    // A single run at a later time keeps its slot through a manual run, then fires once and leaves nothing due.
    const at = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000).toISOString();
    await repo().updateRule(SPACE, rule.id, { triggerConfig: normalizeTriggerConfig({ schedule: { kind: "once", at } }, "schedule") });
    expect((await slot()).next_run_at!.toISOString()).toBe(at);
    await repo().recordRuleRun(SPACE, rule.id);
    expect((await slot()).next_run_at!.toISOString()).toBe(at);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(Date.parse(at) + 1000) });
    expect(await enqueueDueSourcePostProcessingRules(config)).toBe(1);
    expect((await slot()).next_run_at).toBeNull();
    expect(await enqueueDueSourcePostProcessingRules(config)).toBe(0);
    vi.useRealTimers();
    expect(await jobs()).toBe(2);
  });

  it("settles a due task whose rule was paused behind the scheduler's back", async () => {
    if (!db.available) return;
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: null,
      name: "Scheduled digest",
      triggerType: "schedule",
      triggerConfig: normalizeTriggerConfig({ cron: "0 9 * * *", timezone: "UTC" }, "schedule"),
      inputConfig: normalizeInputConfig(null),
      actions: normalizeActions(null),
      createdByUserId: OWNER,
    });
    // Archiving a Project pauses its rules with a direct UPDATE.
    await db.pool.query(`UPDATE source_post_processing_rules SET status = 'paused' WHERE id = $1`, [rule.id]);
    await db.pool.query(
      `UPDATE scheduler_tasks SET next_run_at = '2026-07-01T09:00:00.000Z' WHERE task_type = $1 AND task_key = $2`,
      [SOURCE_POST_PROCESSING_TASK_TYPE, rule.id],
    );

    expect(await repo().listDueRules("2026-07-01T09:00:01.000Z", 10)).toHaveLength(0);
    const task = await db.pool.query<{ status: string; next_run_at: string | null }>(
      `SELECT status, next_run_at FROM scheduler_tasks WHERE task_type = $1 AND task_key = $2`,
      [SOURCE_POST_PROCESSING_TASK_TYPE, rule.id],
    );
    expect(task.rows[0]).toEqual({ status: "paused", next_run_at: null });
  });
});

describe("post-processing decision responses carry the reader's level", () => {
  it("returns a decision's reason to the owner who reviews it", async () => {
    await db.pool.query(
      `UPDATE source_connections SET
         consent_json = jsonb_build_object('schema_version', 1, 'owner_user_id', $2::text, 'allowed_reader_user_ids', '[]'::jsonb),
         policy_json = '{"schema_version":1,"source_egress_class":"internal_only"}'
       WHERE id = $1`,
      [CONNECTION, OWNER],
    );
    const itemId = await seedItem("Owned paper", "2026-07-01T00:00:00.000Z");
    const rule = await repo().createRule({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      name: "Owner review",
      triggerType: "manual",
      triggerConfig: normalizeTriggerConfig(null, "manual"),
      inputConfig: normalizeInputConfig({
        relevance_profile: { enabled: true, objective: "Find relevant papers" },
      }),
      actions: normalizeActions({ batch_digest: true, mark_items: true }),
      createdByUserId: OWNER,
    });
    const run = await repo().createRun({
      spaceId: SPACE,
      ruleId: rule.id,
      sourceChannelId: CONNECTION,
      agentId: AGENT,
      projectId: PROJECT,
      triggeredByUserId: OWNER,
      triggerType: "manual",
      inputItemIds: [itemId],
      inputEvidenceIds: [],
      cursorBefore: null,
      cursorAfter: { id: itemId, created_at: "2026-07-01T00:00:00.000Z" },
    });
    const artifactId = await repo().insertArtifact({
      spaceId: SPACE, runId: null, ownerUserId: OWNER, projectId: PROJECT, artifactType: "summary",
      title: "Review output", content: "A review summary.",
      metadata: {
        action: "batch_digest", generated_by: "source_post_processing", source_post_processing_run_id: run.id,
        input_item_ids: [itemId], input_evidence_ids: [], retrieval_context_refs: [],
      },
    });
    await repo().markRunFinished({ runId: run.id, spaceId: SPACE, status: "succeeded", outputArtifactIds: [artifactId] });
    await repo().persistItemDecisions({
      spaceId: SPACE,
      sourceChannelId: CONNECTION,
      ruleId: rule.id,
      runId: run.id,
      projectId: PROJECT,
      decisions: [{
        source_item_id: itemId,
        relevance: "relevant",
        confidence: 0.9,
        reason: "OWNER VISIBLE REASON",
        matched_context_refs: [],
      }],
    });
    const listed = await repo().listDecisions({
      spaceId: SPACE,
      userId: OWNER,
      connectionId: CONNECTION,
      reviewStatus: "pending",
      limit: 10,
      offset: 0,
    });
    const reviewed = await repo().updateDecisionReview({
      spaceId: SPACE,
      userId: OWNER,
      decisionId: String(listed.items[0]!.id),
      reviewStatus: "accepted",
      action: {},
    });
    expect(reviewed).toMatchObject({ reason: "OWNER VISIBLE REASON" });
  });
});
