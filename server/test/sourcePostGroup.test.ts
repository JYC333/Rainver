import { ProjectResearchOrchestrator } from "../src/modules/projectResearch/orchestrator.js";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { InquiryThreadService } from "../src/modules/inquiry/threadService.js";
import { ProjectResearchPipelineService } from "../src/modules/projectResearch/pipeline/researchPipelineService.js";
import type { Queryable, SpaceUserIdentity } from "../src/modules/routeUtils/common.js";
import { registerProjectResearchExecutionHandlers } from "../src/modules/projectResearch/executionRegistration.js";
import { syncProjectCorpusDecisionForSourceItem } from "../src/modules/projects/corpusRepository.js";
import { reconcileProjectResearch } from "../src/modules/scheduler/backgroundServices.js";
import { isRetryableSourcePostProcessingFailure, sourcePostProcessingFailureCode, SourcePostProcessingRecoveryService } from "../src/modules/sources/postProcessing/recoveryService.js";
import { normalizeActions, normalizeInputConfig, type SourcePostProcessingRunOut } from "../src/modules/sources/postProcessing/repository.js";
import { promptBudgetCharsFor, SourcePostProcessingService, sourcePostProcessingExecutionRequest, validateSourcePostProcessingInputContextBinding } from "../src/modules/sources/postProcessing/service.js";
import { listSourceRuns } from "../src/modules/sources/sourceRunReadModel.js";
import { seedAgentWithVersion, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { insertResearchWorkflowFixture } from "./support/researchWorkflow.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

describe("sourcePostProcessingPromptBudget", () => {
  // A screening batch is trimmed to fit the prompt. The budget scales with the
  // model's context window. Do not use a flat character cap: a sixteen-item
  // intake is then cut short, and the leftovers come back as a fresh recovery
  // batch the reviewer is asked to approve again.
  describe("promptBudgetCharsFor", () => {
    it("scales with the model's real context window", () => {
      // MiniMax-M3: 512k window, 131k output reserve → ~380k tokens for prompt.
      const budget = promptBudgetCharsFor("MiniMax-M3");
      expect(budget).toBeGreaterThan(100_000);
      // Enough for a sixteen-item intake at ~7k characters per item.
      expect(budget).toBeGreaterThan(16 * 7_000);
    });

    it("keeps the conservative floor for unknown models and missing configuration", () => {
      expect(promptBudgetCharsFor("some-local-model")).toBe(48_000);
      expect(promptBudgetCharsFor(null)).toBe(48_000);
    });

    it("never exceeds a third of the window, so a byte-counted token estimate cannot overflow it", () => {
      for (const model of ["MiniMax-M3", "MiniMax-M2.7", "claude-opus-5", "gpt-4o"]) {
        expect(promptBudgetCharsFor(model) * 3).toBeLessThanOrEqual(1_000_000);
      }
    });
  });
});

describe("sourcePostProcessingRecovery", () => {
  function failedRun(errorJson: Record<string, unknown>): SourcePostProcessingRunOut {
    return {
      status: "failed",
      error_json: errorJson,
    } as SourcePostProcessingRunOut;
  }

  describe("source post-processing recovery failures", () => {
    it("retries transient provider network failures", () => {
      const run = failedRun({ agent_run_error_code: "provider_network_error" });

      expect(sourcePostProcessingFailureCode(run)).toBe("provider_network_error");
      expect(isRetryableSourcePostProcessingFailure(run)).toBe(true);
    });

    it("honors an explicitly retryable transport failure", () => {
      expect(isRetryableSourcePostProcessingFailure(failedRun({ retryable: true }))).toBe(true);
    });

    it("does not retry permanent structured-output failures", () => {
      const run = failedRun({ error_code: "structured_output_invalid" });

      expect(isRetryableSourcePostProcessingFailure(run)).toBe(false);
    });

    it("scopes classification coverage to the operation's research-question version", async () => {
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const db = {
        async query<T>(sql: string, params: unknown[] = []) {
          calls.push({ sql, params });
          return { rows: [{ classified: "1", failed_runs: "0", failed_run_summary: null, failed_run_error: null, pending_recovery_jobs: "0", failed_recovery_jobs: "0", failed_recovery_job_error: null }] as T[], rowCount: 1 };
        },
      } as Queryable;

      const result = await new SourcePostProcessingRecoveryService(db).ensureItemsProcessed({
        spaceId: "space-1", projectId: "project-1", channelIds: ["channel-1"], ruleIds: ["rule-1"],
        sourceItemIds: ["item-1"], operationId: "operation-1", researchQuestionVersion: 2,
      });

      expect(result).toEqual({ status: "ready" });
      expect(calls[0]?.sql).toContain("research_question_version=$8");
      expect(calls[0]?.params[7]).toBe(2);
    });
  });
});

describe("sourcePostProcessingRecoveryDb", () => {
  // As a running server has them; otherwise a pass does its work only if an earlier file in this worker started one.
  registerProjectResearchExecutionHandlers();

  // Real-Postgres coverage for ensureItemsProcessed dispatching only the items
  // that still lack a decision. A recovery pass sends only those items.
  // Do not resend already-classified items: evidence extraction has no
  // per-item idempotency guard, so a second pass mints a duplicate
  // extracted_evidence row.

  const CONFIG = loadConfig({});
  const SPACE = "11111111-1111-4111-8111-111111111111";
  const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const PROJECT = "55555555-5555-4555-8555-555555555555";
  const CONNECTOR = "33333333-3333-4333-8333-333333333333";
  const CONNECTION = "44444444-4444-4444-8444-444444444444";
  const CHANNEL = "88888888-8888-4888-8888-888888888888";
  const AGENT = "99999999-9999-4999-8999-999999999999";
  const AGENT_VERSION = "99999999-9999-4999-8999-999999999998";
  const RULE = "cccccccc-1111-4111-8111-111111111111";
  const OPERATION = "77777777-7777-4777-8777-777777777777";
  const WORKFLOW = "88888888-1111-4111-8111-111111111111";
  const ITEM_1 = "item-already-classified-1";
  const ITEM_2 = "item-already-classified-2";
  const ITEM_3 = "item-newly-added-unclassified";


  const db = useTestDatabase(`${import.meta.filename}#sourcePostProcessingRecoveryDb`);

  beforeEach(async () => {
    if (!db.available) return;
    await resetTables(
      db.pool,
      ["jobs", "project_operation_steps", "project_operations", "project_research_workflows", "source_post_processing_item_decisions", "source_post_processing_runs", "source_post_processing_rules", "source_channel_item_links", "source_items", "agents", "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "project_members", "projects", "space_memberships", "users", "spaces"],
      { cascade: true },
    );
    const now = new Date().toISOString();
    await db.pool.query(`INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1,'Main','personal',$2,$2)`, [SPACE, now]);
    await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1,$1,'active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [OWNER, now]);
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,'owner','active',$4,$4)`,
      [randomUUID(), SPACE, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, current_focus, created_at, updated_at) VALUES ($1,$2,$3,'Research','active','Research',$4,$4)`,
      [PROJECT, SPACE, OWNER, now],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    await seedArxivSourceChain(db.pool, { connector: CONNECTOR, connection: CONNECTION, channel: CHANNEL, space: SPACE, owner: OWNER, now });
    await seedAgentWithVersion(db.pool, { agent: AGENT, version: AGENT_VERSION, space: SPACE, owner: OWNER, name: "Screening Agent", now });
    await db.pool.query(
      `INSERT INTO source_post_processing_rules (
         id, space_id, source_channel_id, agent_id, project_id, name, status, trigger_type,
         trigger_config_json, input_config_json, actions_json, created_by_user_id, responsible_user_id, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'Screening rule','active','items_materialized','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$6,$6,$7,$7)`,
      [RULE, SPACE, CHANNEL, AGENT, PROJECT, OWNER, now],
    );
    for (const itemId of [ITEM_1, ITEM_2, ITEM_3]) {
      await db.pool.query(
        `INSERT INTO source_items (
           id, space_id, owner_user_id, visibility, connection_id, item_type, title, first_seen_at, last_seen_at,
           content_state, retention_policy, created_at, updated_at
         ) VALUES ($1,$2,$3,'space_shared',$4,'external_url',$1,$5,$5,'excerpt_saved','summary_only',$5,$5)`,
        [itemId, SPACE, OWNER, CONNECTION, now],
      );
      await db.pool.query(
        `INSERT INTO source_channel_item_links (id, space_id, source_channel_id, source_item_id, status, matched_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'active',$5,$5,$5)`,
        [randomUUID(), SPACE, CHANNEL, itemId, now],
      );
    }
    for (const itemId of [ITEM_1, ITEM_2]) {
      const runId = randomUUID();
      await db.pool.query(
        `INSERT INTO source_post_processing_runs (id, space_id, source_channel_id, agent_id, project_id, rule_id, trigger_type, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7)`,
        [runId, SPACE, CHANNEL, AGENT, PROJECT, RULE, now],
      );
      await db.pool.query(
        `INSERT INTO source_post_processing_item_decisions (
           id, space_id, source_channel_id, run_id, project_id, source_item_id, relevance, review_status, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'relevant','accepted',$7,$7)`,
        [randomUUID(), SPACE, CHANNEL, runId, PROJECT, itemId, now],
      );
    }
  });

  describe("SourcePostProcessingRecoveryService.ensureItemsProcessed (real Postgres)", () => {
    it("only dispatches the unclassified item, not the ones already classified in a prior pass", async () => {
      if (!db.available) return;

      const result = await new SourcePostProcessingRecoveryService(db.pool).ensureItemsProcessed({
        spaceId: SPACE,
        projectId: PROJECT,
        channelIds: [CHANNEL],
        ruleIds: [RULE],
        sourceItemIds: [ITEM_1, ITEM_2, ITEM_3],
        operationId: OPERATION,
        researchQuestionVersion: 1,
      });

      expect(result.status).toBe("waiting");
      const jobs = await db.pool.query<{ priority: number; max_attempts: number; payload_json: { source_item_ids?: string[] } }>(
        `SELECT priority, max_attempts, payload_json FROM jobs
          WHERE space_id=$1 AND job_type='source_post_processing_event'
            AND payload_json->>'recovery_for_operation_id'=$2`,
        [SPACE, OPERATION],
      );
      expect(jobs.rows).toHaveLength(1);
      expect(jobs.rows[0]).toMatchObject({ priority: 50, max_attempts: 2 });
      expect(jobs.rows[0]!.payload_json.source_item_ids).toEqual([ITEM_3]);
    });

    it("reports ready without dispatching anything when every item is already classified", async () => {
      if (!db.available) return;
      const runId = randomUUID();
      await db.pool.query(
        `INSERT INTO source_post_processing_runs (id, space_id, source_channel_id, agent_id, project_id, rule_id, trigger_type, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7)`,
        [runId, SPACE, CHANNEL, AGENT, PROJECT, RULE, new Date().toISOString()],
      );
      await db.pool.query(
        `INSERT INTO source_post_processing_item_decisions (
           id, space_id, source_channel_id, run_id, project_id, source_item_id, relevance, review_status, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'maybe','accepted',$7,$7)`,
        [randomUUID(), SPACE, CHANNEL, runId, PROJECT, ITEM_3, new Date().toISOString()],
      );

      const result = await new SourcePostProcessingRecoveryService(db.pool).ensureItemsProcessed({
        spaceId: SPACE,
        projectId: PROJECT,
        channelIds: [CHANNEL],
        ruleIds: [RULE],
        sourceItemIds: [ITEM_1, ITEM_2, ITEM_3],
        operationId: OPERATION,
        researchQuestionVersion: 1,
      });

      expect(result.status).toBe("ready");
      const jobs = await db.pool.query<{ id: string }>(
        `SELECT id FROM jobs WHERE space_id=$1 AND job_type='source_post_processing_event'`,
        [SPACE],
      );
      expect(jobs.rows).toHaveLength(0);
    });

    it("reconciles a succeeded project run from the durable scheduler scan when its hook was lost", async () => {
      if (!db.available) return;
      const now = new Date().toISOString();
      const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };
      const thread = await new InquiryThreadService(db.pool).createThread(
        identity,
        PROJECT,
        { kind: "question", statement: "Research" },
      );
      await insertResearchWorkflowFixture(db.pool, {
        id: WORKFLOW, spaceId: SPACE, projectId: PROJECT, startedByUserId: OWNER,
        currentStage: "monitoring", primaryThreadId: String(thread.id), state: {
            channel_ids: [CHANNEL],
            source_post_processing_rule_ids: [RULE],
            monitoring: { active: true, field: "submittedDate" },
            research_question: "Research",
            research_question_version: thread.version,
            thread_scope: [{ thread_id: thread.id, version: thread.version, kind: "question", statement: thread.statement }],
            report_depth: "full",
            question_refine_skipped: false,
            agent_id: AGENT,
            runtime_profile_id: "profile-1",
          }, now,
      });
      const runId = randomUUID();
      await db.pool.query(
        `INSERT INTO source_post_processing_runs (
           id, space_id, source_channel_id, agent_id, project_id, rule_id, trigger_type,
           status, input_item_ids_json, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7::jsonb,$8)`,
        [runId, SPACE, CHANNEL, AGENT, PROJECT, RULE, JSON.stringify([ITEM_3]), now],
      );

      await reconcileProjectResearch(db.pool, CONFIG);

      const run = await db.pool.query<{ research_reconciled_at: string | null }>(
        `SELECT research_reconciled_at FROM source_post_processing_runs WHERE id=$1`,
        [runId],
      );
      expect(run.rows[0]!.research_reconciled_at).not.toBeNull();
      const operations = await db.pool.query<{ progress_json: { run_kind?: string; source_item_ids?: string[] } }>(
        `SELECT progress_json FROM project_operations WHERE project_id=$1 AND kind='research'`,
        [PROJECT],
      );
      expect(operations.rows).toHaveLength(1);
      expect(operations.rows[0]!.progress_json).toMatchObject({
        run_kind: "incremental",
        source_item_ids: [ITEM_3],
      });
    });

    it.each(["failed", "succeeded"] as const)("retries deferred research reconciliation after the remaining scan is %s", async (scanStatus) => {
      if (!db.available) return;
      const now = new Date().toISOString();
      const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };
      const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, { kind: "question", statement: "Research" });
      await insertResearchWorkflowFixture(db.pool, {
        id: WORKFLOW, spaceId: SPACE, projectId: PROJECT, startedByUserId: OWNER,
        currentStage: "monitoring", primaryThreadId: String(thread.id), state: {
          channel_ids: [CHANNEL],
          source_post_processing_rule_ids: [RULE],
          monitoring: { active: true, field: "submittedDate", watermark_after: now },
          research_question: "Research",
          research_question_version: thread.version,
          thread_scope: [{ thread_id: thread.id, version: thread.version, kind: "question", statement: thread.statement }],
          report_depth: "full",
          question_refine_skipped: false,
          agent_id: AGENT,
          runtime_profile_id: "profile-1",
        }, now,
      });
      const otherWorkflow = randomUUID();
      const otherWatermark = new Date(Date.parse(now) - 12 * 86_400_000).toISOString();
      const otherThread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, { kind: "question", statement: "Another question" });
      await insertResearchWorkflowFixture(db.pool, {
        id: otherWorkflow, spaceId: SPACE, projectId: PROJECT, startedByUserId: OWNER,
        currentStage: "monitoring", primaryThreadId: String(otherThread.id), state: {
          channel_ids: [CHANNEL],
          project_source_binding_ids: [randomUUID()],
          source_post_processing_rule_ids: [RULE],
          monitoring: { active: true, watermark_after: otherWatermark },
          research_question: "Another question",
          research_question_version: otherThread.version,
          thread_scope: [{ thread_id: otherThread.id, version: otherThread.version, kind: "question", statement: otherThread.statement }],
          report_depth: "full", question_refine_skipped: false, agent_id: AGENT,
        }, now,
      });
      // "Run the update now" opened the Operation ahead of its scan.
      await db.pool.query(
        `INSERT INTO project_operations (
           id,space_id,project_id,kind,title,status,created_by_user_id,progress_json,created_at,updated_at
         ) VALUES ($1,$2,$3,'research','Incremental update','active',$4,$5::jsonb,$6,$6)`,
        [OPERATION, SPACE, PROJECT, OWNER, JSON.stringify({
          schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: WORKFLOW,
          agent_id: AGENT, research_question: "Research", research_question_version: thread.version,
          channel_ids: [CHANNEL], source_item_ids: [], current_stage: "screening", stage_state: "running",
          awaiting_source_scan: true, watermark: { before: null, after: now, overlap_hours: 48 },
        }), now],
      );
      // The failed-scan case exercises the closeout when no item is eligible.
      const publicationTime = scanStatus === "failed"
        ? new Date(Date.parse(now) - 10 * 86_400_000).toISOString()
        : now;
      await db.pool.query("UPDATE source_items SET occurred_at=$2 WHERE id=$1", [ITEM_3, publicationTime]);
      await db.pool.query(
        `INSERT INTO source_post_processing_runs (
           id, space_id, source_channel_id, agent_id, project_id, rule_id, trigger_type, status, input_item_ids_json, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7::jsonb,$8)`,
        [randomUUID(), SPACE, CHANNEL, AGENT, PROJECT, RULE, JSON.stringify([ITEM_3]), now],
      );

      const pendingScan = randomUUID();
      await db.pool.query(
        `INSERT INTO extraction_jobs (id,space_id,job_type,status,metadata_json,created_at)
         VALUES ($1,$2,'connection_scan','pending',$3::jsonb,now())`,
        [pendingScan, SPACE, JSON.stringify({ source_channel_id: CHANNEL })],
      );
      await reconcileProjectResearch(db.pool, CONFIG);
      expect((await db.pool.query("SELECT status FROM project_operations WHERE id=$1", [OPERATION])).rows[0]?.status)
        .toBe("active");
      expect((await db.pool.query("SELECT research_reconciled_at FROM source_post_processing_runs WHERE project_id=$1", [PROJECT])).rows[0]?.research_reconciled_at)
        .toBeNull();

      const otherOperations = async () => (await db.pool.query(
        "SELECT id FROM project_operations WHERE project_id=$1 AND progress_json->>'workflow_id'=$2",
        [PROJECT, otherWorkflow],
      )).rows;
      expect(await otherOperations()).toHaveLength(0);

      await db.pool.query("UPDATE extraction_jobs SET status=$2,completed_at=now() WHERE id=$1", [pendingScan, scanStatus]);
      const comparisonId = randomUUID();
      if (scanStatus === "succeeded") {
        // The other Workflow is busy: its comparison waits for a note to compare with. One with nothing queued ends in this pass.
        await syncProjectCorpusDecisionForSourceItem(db.pool, { spaceId: SPACE, sourceItemId: ITEM_1, projectId: PROJECT });
        await db.pool.query(
          `INSERT INTO project_operations (
             id,space_id,project_id,kind,title,status,created_by_user_id,progress_json,created_at,updated_at
           ) VALUES ($1,$2,$3,'research','Compare findings','active',$4,$5::jsonb,$6,$6)`,
          [comparisonId, SPACE, PROJECT, OWNER, JSON.stringify({
            schema_version: "project_research_operation.v1", run_kind: "incremental", workflow_id: otherWorkflow,
            agent_id: AGENT, current_stage: "comparison", stage_state: "running",
            comparison_pending_source_item_ids: [ITEM_1],
          }), now],
        );
        await new ProjectResearchOrchestrator(db.pool, CONFIG).onSourceScanCompleted({
          spaceId: SPACE, sourceChannelId: CHANNEL, scanJobId: pendingScan,
          scannedAt: now, scanWindowStart: null, scanWindowEnd: null, newItemCount: 0,
        });
        expect((await db.pool.query("SELECT status FROM project_operations WHERE id=$1", [OPERATION])).rows[0]?.status)
          .toBe("active");
      }
      await reconcileProjectResearch(db.pool, CONFIG);

      const operation = (await db.pool.query<{ status: string; progress_json: Record<string, unknown> }>(
        `SELECT status, progress_json FROM project_operations WHERE id=$1`, [OPERATION],
      )).rows[0];
      if (scanStatus === "failed") {
        expect(operation?.status).toBe("completed");
        expect(operation?.progress_json).toMatchObject({ awaiting_source_scan: false, current_stage: "complete", stage_state: "skipped" });
      } else {
        expect(operation?.progress_json).toMatchObject({ awaiting_source_scan: false, source_item_ids: [ITEM_3] });
        expect(await otherOperations()).toEqual([{ id: comparisonId }]);
        const busyWorkflow = (await db.pool.query(
          "SELECT state_json FROM project_research_workflows WHERE object_id=$1", [otherWorkflow],
        )).rows[0];
        expect(busyWorkflow?.state_json).toMatchObject({ pending_incremental_source_item_ids: [ITEM_3] });
        await db.pool.query("UPDATE project_operations SET status='completed' WHERE id=$1", [comparisonId]);
        await reconcileProjectResearch(db.pool, CONFIG);
        const resumed = await db.pool.query(
          `SELECT progress_json FROM project_operations
            WHERE project_id=$1 AND progress_json->>'workflow_id'=$2 AND id<>$3`,
          [PROJECT, otherWorkflow, comparisonId],
        );
        expect(resumed.rows).toHaveLength(1);
        expect(resumed.rows[0]?.progress_json).toMatchObject({
          source_item_ids: [ITEM_3],
          awaiting_source_scan: false,
          watermark: { before: otherWatermark, after: otherWatermark },
        });
      }
    });

    it("reconciles a run into the workflow watching its channel, not only the newest one", async () => {
      if (!db.available) return;
      const now = new Date().toISOString();
      const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };
      const workflowFor = async (id: string, statement: string, channelIds: string[]) => {
        const thread = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, { kind: "question", statement });
        await insertResearchWorkflowFixture(db.pool, {
          id, spaceId: SPACE, projectId: PROJECT, startedByUserId: OWNER,
          currentStage: "monitoring", primaryThreadId: String(thread.id), state: {
            channel_ids: channelIds,
            source_post_processing_rule_ids: [RULE],
            monitoring: { active: true, field: "submittedDate" },
            research_question: statement,
            research_question_version: thread.version,
            thread_scope: [{ thread_id: thread.id, version: thread.version, kind: "question", statement: thread.statement }],
            report_depth: "full",
            question_refine_skipped: false,
            agent_id: AGENT,
            runtime_profile_id: "profile-1",
          }, now,
        });
      };
      await workflowFor(WORKFLOW, "Research", [CHANNEL]);
      const newer = randomUUID();
      await workflowFor(newer, "Another question", ["another-channel"]);
      await db.pool.query(`UPDATE space_objects SET updated_at = now() + interval '1 hour' WHERE id = $1`, [newer]);
      const runId = randomUUID();
      await db.pool.query(
        `INSERT INTO source_post_processing_runs (
           id, space_id, source_channel_id, agent_id, project_id, rule_id, trigger_type,
           status, input_item_ids_json, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7::jsonb,$8)`,
        [runId, SPACE, CHANNEL, AGENT, PROJECT, RULE, JSON.stringify([ITEM_3]), now],
      );

      await reconcileProjectResearch(db.pool, CONFIG);

      const operations = await db.pool.query<{ progress_json: { workflow_id?: string; source_item_ids?: string[] } }>(
        `SELECT progress_json FROM project_operations WHERE project_id=$1 AND kind='research'`,
        [PROJECT],
      );
      expect(operations.rows.map((row) => row.progress_json)).toEqual([
        expect.objectContaining({ workflow_id: WORKFLOW, source_item_ids: [ITEM_3] }),
      ]);
    });

    it("marks recovery reconciled without mutating an archived Project", async () => {
      if (!db.available) return;
      const now = new Date().toISOString();
      const runId = randomUUID();
      await db.pool.query(
        `INSERT INTO source_post_processing_runs (
           id,space_id,source_channel_id,agent_id,project_id,rule_id,trigger_type,status,input_item_ids_json,created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7::jsonb,$8)`,
        [runId, SPACE, CHANNEL, AGENT, PROJECT, RULE, JSON.stringify([ITEM_3]), now],
      );
      await db.pool.query(`UPDATE projects SET status='archived',archived_at=$3 WHERE id=$1 AND space_id=$2`, [PROJECT, SPACE, now]);

      await reconcileProjectResearch(db.pool, CONFIG);

      expect((await db.pool.query<{ research_reconciled_at: string | null }>(
        `SELECT research_reconciled_at FROM source_post_processing_runs WHERE id=$1`, [runId],
      )).rows[0]?.research_reconciled_at).not.toBeNull();
      expect((await db.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM project_operations WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT],
      )).rows[0]?.count).toBe("0");
      expect((await db.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM project_corpus_items WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT],
      )).rows[0]?.count).toBe("0");
    });

    it("reconciles the rest of the backlog past a run that keeps failing", async () => {
      if (!db.available) return;
      const insertRun = async (createdAt: string) => {
        const runId = randomUUID();
        await db.pool.query(
          `INSERT INTO source_post_processing_runs (
             id,space_id,source_channel_id,agent_id,project_id,rule_id,trigger_type,status,input_item_ids_json,created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7::jsonb,$8)`,
          [runId, SPACE, CHANNEL, AGENT, PROJECT, RULE, JSON.stringify([ITEM_3]), createdAt],
        );
        return runId;
      };
      // The oldest run fails on every pass and rolls back its own mark, so it
      // stays first in line; the scan must not stop there.
      const stuck = await insertRun("2026-01-01T00:00:00.000Z");
      const next = await insertRun("2026-01-02T00:00:00.000Z");
      const original = ProjectResearchPipelineService.prototype.reconcilePostProcessingRun;
      const spy = vi.spyOn(ProjectResearchPipelineService.prototype, "reconcilePostProcessingRun")
        .mockImplementation(async function (this: ProjectResearchPipelineService, spaceId, runId) {
          if (runId === stuck) throw new Error("stuck run");
          return original.call(this, spaceId, runId);
        });
      try {
        await expect(reconcileProjectResearch(db.pool, CONFIG)).rejects.toThrow(/stuck run/);
      } finally {
        spy.mockRestore();
      }
      const reconciled = await db.pool.query<{ id: string; research_reconciled_at: string | null }>(
        `SELECT id, research_reconciled_at FROM source_post_processing_runs WHERE id = ANY($1::text[])`,
        [[stuck, next]],
      );
      const byId = new Map(reconciled.rows.map((row) => [row.id, row.research_reconciled_at]));
      expect(byId.get(stuck)).toBeNull();
      expect(byId.get(next)).not.toBeNull();
    });

    it("moves the next bounded pass past a full batch of runs that keep failing", async () => {
      if (!db.available) return;
      const insertRun = async (createdAt: string) => {
        const runId = randomUUID();
        await db.pool.query(
          `INSERT INTO source_post_processing_runs (
             id,space_id,source_channel_id,agent_id,project_id,rule_id,trigger_type,status,input_item_ids_json,created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,'manual','succeeded',$7::jsonb,$8)`,
          [runId, SPACE, CHANNEL, AGENT, PROJECT, RULE, JSON.stringify([ITEM_3]), createdAt],
        );
        return runId;
      };
      // A batch of one: the failing oldest run fills it on every pass that
      // starts from the oldest, so only resuming after it reaches the newer run.
      const stuck = await insertRun("2025-01-01T00:00:00.000Z");
      const next = await insertRun("2025-01-02T00:00:00.000Z");
      const original = ProjectResearchPipelineService.prototype.reconcilePostProcessingRun;
      const attempted: string[] = [];
      const spy = vi.spyOn(ProjectResearchPipelineService.prototype, "reconcilePostProcessingRun")
        .mockImplementation(async function (this: ProjectResearchPipelineService, spaceId, runId) {
          attempted.push(runId);
          if (runId === stuck) throw new Error("stuck run");
          return original.call(this, spaceId, runId);
        });
      try {
        for (let pass = 0; pass < 3 && !attempted.includes(next); pass++) {
          await reconcileProjectResearch(db.pool, CONFIG, 1).catch(() => undefined);
        }
      } finally {
        spy.mockRestore();
      }
      expect(attempted).toContain(next);
      expect((await db.pool.query<{ research_reconciled_at: string | null }>(
        `SELECT research_reconciled_at FROM source_post_processing_runs WHERE id=$1`, [next],
      )).rows[0]?.research_reconciled_at).not.toBeNull();
    });
  });
});

describe("sourcePostProcessingService", () => {
  describe("Source post-processing service", () => {
    it("rejects project retrieval context when the rule is not project-bound", () => {
      const inputConfig = normalizeInputConfig({
        retrieval_context: {
          enabled: true,
          domains: ["project"],
        },
      });
      expect(() =>
        validateSourcePostProcessingInputContextBinding(null, inputConfig, normalizeActions({ batch_digest: true })),
      ).toThrow(/Project context requires selecting a project/);
    });

    it("allows screening without a project only when the source has a relevance profile", () => {
      const actions = normalizeActions({ batch_digest: true, mark_items: true });
      expect(() =>
        validateSourcePostProcessingInputContextBinding(null, normalizeInputConfig({}), actions),
      ).toThrow(/requires a source-level relevance profile/);

      expect(() =>
        validateSourcePostProcessingInputContextBinding(
          null,
          normalizeInputConfig({
            relevance_profile: { enabled: true, objective: "Find agent-memory papers" },
          }),
          actions,
        ),
      ).not.toThrow();
    });

    it("executes post-processing agent runs without a jobs-table job id", () => {
      expect(sourcePostProcessingExecutionRequest("post-run-1", 120_000)).toEqual({
        worker_id: "source_post_processing:post-run-1",
        job_id: null,
        command_source: "internal",
        timeout_ms: 120_000,
      });
      expect(sourcePostProcessingExecutionRequest("post-run-2")).toEqual({
        worker_id: "source_post_processing:post-run-2",
        job_id: null,
        command_source: "internal",
      });
    });

  });
});

describe("sourcePostProcessingAuthorityDb", () => {
  const SPACE = "e7e7e7e7-0000-4000-8000-000000000001";
  const OWNER = "e7e7e7e7-0000-4000-8000-000000000002";
  const MEMBER = "e7e7e7e7-0000-4000-8000-000000000003";
  const CONNECTION = "e7e7e7e7-0000-4000-8000-000000000004";
  const CHANNEL = "e7e7e7e7-0000-4000-8000-000000000005";
  const MEMBERS_PROJECT = "e7e7e7e7-0000-4000-8000-000000000006";
  const AGENT = "e7e7e7e7-0000-4000-8000-000000000007";
  const MEMBERS_AGENT = "e7e7e7e7-0000-4000-8000-000000000008";
  const db = useTestDatabase(`${import.meta.filename}#sourcePostProcessingAuthorityDb`);
  const owner = { spaceId: SPACE, userId: OWNER };
  const member = { spaceId: SPACE, userId: MEMBER };
  const service = () => new SourcePostProcessingService(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }));

  beforeEach(async () => {
    if (!db.available) return;
    await resetTables(db.pool, ["source_post_processing_rules", "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "agents", "projects", "space_memberships", "users", "spaces"], { cascade: true });
    const now = new Date().toISOString();
    await db.pool.query(`INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Team', 'team', $2, $2)`, [SPACE, now]);
    // Both plain members: OWNER owns the Source connection, and a Space
    // owner/admin would be a writer of every Project by role.
    for (const [userId, role] of [[OWNER, "member"], [MEMBER, "member"]] as const) {
      await db.pool.query(
        `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
         VALUES ($1, $1, 'active', $2, $2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
        [userId, now],
      );
      await db.pool.query(
        `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'active', $5, $5)`,
        [randomUUID(), SPACE, userId, role, now],
      );
    }
    await seedArxivSourceChain(db.pool, { connector: randomUUID(), connection: CONNECTION, channel: CHANNEL, space: SPACE, owner: OWNER, now });
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'Member only', 'active', $4, $4)`,
      [MEMBERS_PROJECT, SPACE, MEMBER, now],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    await seedAgentWithVersion(db.pool, { agent: AGENT, version: randomUUID(), space: SPACE, owner: OWNER, now });
    await seedAgentWithVersion(db.pool, { agent: MEMBERS_AGENT, version: randomUUID(), space: SPACE, owner: MEMBER, now });
    await db.pool.query(`UPDATE agents SET visibility = 'private' WHERE id = $1`, [MEMBERS_AGENT]);
  });

  it("keeps another member's private Source channel's rules and runs out of reach", async () => {
    if (!db.available) return;
    await expect(service().listRules(member, CHANNEL)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service().listRuns(member, CHANNEL, 10, 0)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service().backlog(member, CHANNEL)).rejects.toMatchObject({ statusCode: 404 });
    await expect(listSourceRuns(db.pool, member, CHANNEL, { limit: 10, offset: 0 })).rejects.toMatchObject({ statusCode: 404 });
    await expect(service().createRule(member, CHANNEL, { trigger_type: "manual", agent_id: AGENT }))
      .rejects.toMatchObject({ statusCode: 404 });

    // Shared with the Space: readable, but still not the member's to change.
    await db.pool.query(`UPDATE source_connections SET visibility = 'space_shared' WHERE id = $1`, [CONNECTION]);
    await expect(service().listRules(member, CHANNEL)).resolves.toEqual([]);
    await expect(service().createRule(member, CHANNEL, { trigger_type: "manual", agent_id: AGENT }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  it("binds a rule only to a Project and an Agent its author may use", async () => {
    if (!db.available) return;
    await expect(service().createRule(owner, CHANNEL, { trigger_type: "manual", agent_id: AGENT, project_id: MEMBERS_PROJECT }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service().createRule(owner, CHANNEL, { trigger_type: "manual", agent_id: MEMBERS_AGENT }))
      .rejects.toMatchObject({ statusCode: 404 });
    const rules = await db.pool.query(`SELECT id FROM source_post_processing_rules WHERE space_id = $1`, [SPACE]);
    expect(rules.rows).toEqual([]);
  });

  it("lists readable rule status and reveals settings only to the Source manager with Project write access", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE source_connections SET visibility = 'space_shared' WHERE id = $1`, [CONNECTION]);
    const publicRule = await service().createRule(owner, CHANNEL, {
      name: "Shared rule", trigger_type: "manual", agent_id: AGENT, input_config_json: { summary_goal: "Shared rule settings" },
    });
    const projectRule = await service().createRule(owner, CHANNEL, {
      name: "Project rule", trigger_type: "manual", agent_id: AGENT, input_config_json: { summary_goal: "Project rule settings" },
    });
    if ("state" in publicRule || "state" in projectRule) throw new Error("rule was requested, not created");
    const cursor = { id: "last-item", created_at: "2026-07-07T00:00:00.000Z" };
    await db.pool.query(
      `UPDATE source_post_processing_rules SET project_id = $2, cursor_json = $3::jsonb WHERE id = $1`,
      [projectRule.id, MEMBERS_PROJECT, JSON.stringify(cursor)],
    );
    const restricted = { trigger_config_json: null, input_config_json: null, actions_json: null, cursor_json: null };
    expect(await service().listRules(member, CHANNEL)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: publicRule.id, status: "active", ...restricted }),
      expect.objectContaining({ id: projectRule.id, project_id: MEMBERS_PROJECT, ...restricted }),
    ]));
    expect(await service().listRules(owner, CHANNEL)).toEqual([
      expect.objectContaining({ id: publicRule.id, input_config_json: expect.objectContaining({ summary_goal: "Shared rule settings" }) }),
    ]);
    await db.pool.query(
      `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'viewer', 'active', now(), now())`,
      [randomUUID(), SPACE, MEMBERS_PROJECT, OWNER],
    );
    expect((await service().listRules(owner, CHANNEL)).find(rule => rule.id === projectRule.id))
      .toMatchObject({ status: "active", ...restricted });
    await db.pool.query(`UPDATE project_members SET role = 'member' WHERE project_id = $1 AND user_id = $2`, [MEMBERS_PROJECT, OWNER]);
    expect((await service().listRules(owner, CHANNEL)).find(rule => rule.id === projectRule.id))
      .toMatchObject({ input_config_json: { summary_goal: "Project rule settings" }, cursor_json: cursor });
  });
});
