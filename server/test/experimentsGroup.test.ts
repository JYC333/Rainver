import { runtimeConfig } from "./support/runtimeConfig.js";
import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { randomUUID } from "node:crypto";
import { seedServerHost, seedMainlineRoomsForAllProjects, seedServerRuntimeProfile, seedSpaceMember } from "./support/domainSeeds.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from '../src/config.js';
import { buildModuleServer } from './support/moduleServer.js';
import { experimentsModule } from '../src/modules/experiments/index.js';
import { systemActionsModule } from '../src/modules/systemActions/index.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
import { assertScopesDoNotOverlap, managedScopeViolation, normalizeExecutorConfig, scopePathArray } from "../src/modules/experiments/common.js";
import { ExperimentDefinitionService } from "../src/modules/experiments/definitionService.js";
import { ExperimentInterpretationService } from "../src/modules/experiments/interpretationService.js";
import { ExperimentRunService } from "../src/modules/experiments/runService.js";
import { InquirySignalService } from "../src/modules/inquiry/signalService.js";
import { InquiryThreadService } from "../src/modules/inquiry/threadService.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { RunRecoveryService } from "../src/modules/runs/recovery.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import type { SpaceUserIdentity } from "../src/modules/routeUtils/common.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { waitForLockWaiter } from "./support/lockWait.js";

describe("experimentsCommon", () => {
  describe("Experiment executor configuration", () => {
    const base = {
      project_folder_id: "workspace-1",
      editable_scope: ["src/variants"],
      protected_scope: ["src/core"],
    };

    it.each([
      ["zero time budget", { ...base, time_budget_seconds: 0 }],
      ["negative timeout", { ...base, timeout_seconds: -1 }],
      ["fractional timeout", { ...base, timeout_seconds: 1.5 }],
      ["infinite budget", { ...base, time_budget_seconds: Number.POSITIVE_INFINITY }],
    ])("rejects %s", (_label, config) => {
      expect(() => normalizeExecutorConfig("managed_code_comparison", config))
        .toThrow(/positive integer/);
    });

    it("treats a scope directory written with a trailing slash as that directory", () => {
      const editable = scopePathArray(["src/"], "editable_scope");
      expect(editable).toEqual(["src"]);
      expect(managedScopeViolation(["src/main.py"], editable, [])).toBeNull();
      expect(managedScopeViolation(["src/main.py"], ["src/"], [])).toBeNull();
      expect(managedScopeViolation(["docs/notes.md"], editable, [])).toMatch(/outside editable scope/);
      expect(() => assertScopesDoNotOverlap(editable, scopePathArray(["src/secret"], "protected_scope")))
        .toThrow(/overlaps protected scope/);
    });

    it("keeps positive integer budgets in the immutable normalized config", () => {
      expect(normalizeExecutorConfig("managed_code_comparison", {
        ...base,
        time_budget_seconds: 600,
        timeout_seconds: 120,
      })).toMatchObject({
        time_budget_seconds: 600,
        timeout_seconds: 120,
      });
    });
  });
});

describe("experimentsDb", () => {
  // Real-Postgres coverage for the Experiment Domain: Definition
  // -> Version (manual or managed_code_comparison) -> Run -> Observation ->
  // Interpretation -> convert to Inquiry Evidence Signal.
  // `managed_code_comparison` is one executor_type, not a second Experiment
  // concept. Do not add a parallel campaign model beside it.

  const SPACE = "11111111-1111-4111-8111-111111111111";
  const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const PROJECT = "55555555-5555-4555-8555-555555555555";
  const WORKSPACE = "88888888-8888-4888-8888-888888888888";
  const AGENT = "99999999-9999-4999-8999-999999999999";
  const AGENT_VERSION = "99999999-9999-4999-8999-999999999998";
  const HOST = "77777777-7777-4777-8777-777777777777";

  const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };

  const db = useTestDatabase(`${import.meta.filename}#experimentsDb`);

  beforeEach(async () => {
    if (!db.available) return;
    await resetTables(
      db.pool,
      ["experiment_interpretations", "experiment_observations", "experiment_runs", "experiment_versions", "experiment_definitions", "inquiry_evidence_signals", "inquiry_signal_candidates", "inquiry_threads", "workspace_locations", "project_folders", "projects", "space_memberships", "users", "spaces", "hosts", "machines"],
      { cascade: true },
    );
    const now = new Date().toISOString();
    await db.pool.query(`INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1,'Main','personal',$2,$2)`, [SPACE, now]);
    await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1,$1,'active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [OWNER, now]);
    await seedServerHost(db.pool, { id: HOST, now });
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,'owner','active',$4,$4)`,
      [randomUUID(), SPACE, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1,$2,$3,'Research','active',$4,$4)`,
      [PROJECT, SPACE, OWNER, now],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    await db.pool.query(
      `INSERT INTO project_folders (id, space_id, project_id, created_by_user_id, name, status, kind, is_primary, protected, system_managed, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'Experiment Folder','active','code',true,false,false,$5,$5)`,
      [WORKSPACE, SPACE, PROJECT, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations (
         id, space_id, project_folder_id, execution_host_id, execution_host_kind,
         root_path, execution_ready, status, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'server','/tmp/experiment-folder',true,'active',$5,$5)`,
      [randomUUID(), SPACE, WORKSPACE, HOST, now],
    );
    await db.pool.query(
      `INSERT INTO agents (id,space_id,owner_user_id,name,status,current_version_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,'Experiment Agent','active',NULL,'private',$4,$4)`,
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
     ) VALUES ($1, $2, $3, 'v1', 'Execute governed experiments.', '{}', '{}', '[]', '{}', $4)`,
      [AGENT_VERSION, AGENT, SPACE, now],
    );
    await db.pool.query(`UPDATE agents SET current_version_id=$2 WHERE id=$1`, [AGENT, AGENT_VERSION]);
    await seedServerRuntimeProfile(db.pool, {
      agent: AGENT,
      space: SPACE,
      hostId: HOST,
      runtimeKey: "claude_code",
      runtimeInstallation: "managed:1.0.0",
      now,
    });
  });

  async function createCorpusItem(): Promise<string> {
    const objectId = randomUUID();
    const corpusItemId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO space_objects (id, space_id, object_type, title, visibility, owner_user_id, created_at, updated_at)
       VALUES ($1, $2, 'source', 'A source', 'private', $3, $4, $4)`,
      [objectId, SPACE, OWNER, now],
    );
    await db.pool.query(
      `INSERT INTO project_corpus_items (id, space_id, project_id, object_id, role, status, triage_status, read_status, metadata_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'candidate', 'active', 'new', 'unread', '{}'::jsonb, $5, $5)`,
      [corpusItemId, SPACE, PROJECT, objectId, now],
    );
    return corpusItemId;
  }

  describe("Experiment Domain (real Postgres)", () => {
    it("runs a manual Experiment end to end and converts a reviewed Interpretation into a material Evidence Signal that accepts into an Iteration", async () => {
      if (!db.available) return;
      const threadSvc = new InquiryThreadService(db.pool);
      const hypothesis = await threadSvc.createThread(identity, PROJECT, {
        kind: "hypothesis", statement: "Caching reduces tail latency by 40%",
      });

      const definitions = new ExperimentDefinitionService(db.pool);
      const definition = await definitions.createDefinition(identity, PROJECT, {
        name: "Cache warm-up experiment", objective: "Measure p95 latency with cache warm-up enabled",
        primary_hypothesis_thread_id: hypothesis.id,
      });
      expect(definition).toMatchObject({ status: "draft", primary_hypothesis_thread_id: hypothesis.id });

      const version = await definitions.createVersion(identity, PROJECT, definition.id as string, {
        executor_type: "manual", planned_summary: "Manually run the warm cache path and record p95 latency.",
      });
      expect(version).toMatchObject({ version: 1, executor_type: "manual", status: "draft" });
      await expect(definitions.createVersion(identity, PROJECT, definition.id as string, {
        executor_type: "manual", status: "approved",
      })).rejects.toMatchObject({ statusCode: 422 });
      const runs = new ExperimentRunService(db.pool);
      await expect(runs.createRun(identity, PROJECT, definition.id as string, version.id as string, {}))
        .rejects.toMatchObject({ statusCode: 409 });
      const approvedVersion = await definitions.approveVersion(identity, PROJECT, definition.id as string, version.id as string);
      expect(approvedVersion).toMatchObject({ status: "approved" });

      const baseline = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, {
        is_baseline: true, hypothesis: "Cold cache p95",
      });
      const unrelatedHypothesis = await threadSvc.createThread(identity, PROJECT, {
        kind: "hypothesis", statement: "A different post-hoc target",
      });
      await expect(definitions.updateDefinition(identity, PROJECT, definition.id as string, {
        primary_hypothesis_thread_id: unrelatedHypothesis.id,
      })).rejects.toMatchObject({ statusCode: 409 });
      await expect(runs.createRun(identity, PROJECT, definition.id as string, version.id as string, {
        is_baseline: true, hypothesis: "Conflicting baseline",
      })).rejects.toMatchObject({ statusCode: 409 });
      const jsonObservation = await runs.recordObservation(
        identity,
        PROJECT,
        definition.id as string,
        baseline.id as string,
        { metric_name: "feature_enabled", value_json: false },
      );
      expect(jsonObservation.value_json).toBe(false);
      const completedBaseline = await runs.completeRun(identity, PROJECT, definition.id as string, baseline.id as string, {
        status: "completed",
        observations: [{ metric_name: "p95_latency_ms", value_number: 220, is_primary: true }],
      });
      expect(completedBaseline).toMatchObject({ status: "completed" });
      expect((completedBaseline.observations as unknown[])).toHaveLength(2);

      const candidateRun = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, {
        is_baseline: false, hypothesis: "Warm cache p95",
      });
      await runs.completeRun(identity, PROJECT, definition.id as string, candidateRun.id as string, {
        status: "completed", mark_as_best: true,
        observations: [{ metric_name: "p95_latency_ms", value_number: 128, is_primary: true }],
      });

      const afterRuns = await definitions.getDefinition(identity, PROJECT, definition.id as string);
      expect(afterRuns).toMatchObject({ baseline_run_id: baseline.id, best_run_id: candidateRun.id });

      const interpretations = new ExperimentInterpretationService(db.pool);
      const interpretation = await interpretations.createInterpretation(identity, PROJECT, definition.id as string, {
        run_ids: [baseline.id, candidateRun.id], verdict: "supports",
        conclusion: "Cache warm-up reduced p95 latency by 42%, supporting the Hypothesis.",
      });
      expect(interpretation).toMatchObject({ status: "draft", resulting_signal_id: null });
      const signalSvc = new InquirySignalService(db.pool);
      await expect(signalSvc.createSignal(identity, PROJECT, hypothesis.id as string, {
        classification: "supports",
        experiment_interpretation_id: interpretation.id,
        is_material: true,
      })).rejects.toMatchObject({ statusCode: 422 });

      await expect(interpretations.convertToSignal(identity, PROJECT, interpretation.id as string, {}))
        .rejects.toMatchObject({ statusCode: 409 });

      const reviewed = await interpretations.markReviewed(identity, PROJECT, interpretation.id as string);
      expect(reviewed.status).toBe("reviewed");

      const converted = await interpretations.convertToSignal(identity, PROJECT, interpretation.id as string, {});
      expect(converted.status).toBe("converted");
      expect(converted.resulting_signal_id).toBeTruthy();
      const signal = converted.signal as Record<string, unknown>;
      expect(signal).toMatchObject({
        classification: "supports", is_material: true, status: "consolidated",
        corpus_item_id: null, experiment_interpretation_id: interpretation.id,
      });

      // The Signal enters the same material-consolidation path as a
      // literature-sourced Signal: one open Candidate. Do not add a second
      // review flow for it.
      const candidates = await signalSvc.listCandidates(identity, PROJECT, "pending");
      expect(candidates).toHaveLength(1);
      const accepted = await signalSvc.decideCandidate(identity, PROJECT, (candidates[0] as Record<string, unknown>).id as string, {
        decision: "accept", change_summary: "Confirmed by cache warm-up experiment",
      });
      expect(accepted.status).toBe("accepted");
      expect(accepted.resulting_iteration_id).toBeTruthy();

      // A converted Interpretation is immutable; converting twice is refused.
      await expect(interpretations.convertToSignal(identity, PROJECT, interpretation.id as string, {}))
        .rejects.toMatchObject({ statusCode: 409 });
    });

    it("keeps a Project writer from reviewing an Interpretation of a Definition they cannot read", async () => {
      if (!db.available) return;
      const REVIEWER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      await seedSpaceMember(db.pool, { space: SPACE, user: REVIEWER });
      await db.pool.query(
        `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'member', 'active', now(), now())`,
        [randomUUID(), SPACE, PROJECT, REVIEWER],
      );
      const hypothesis = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "hypothesis", statement: "Private experiment stays its owner's",
      });
      const definitions = new ExperimentDefinitionService(db.pool);
      const definition = await definitions.createDefinition(identity, PROJECT, {
        name: "Owner-only experiment", objective: "Review gate", primary_hypothesis_thread_id: hypothesis.id,
      });
      const version = await definitions.createVersion(identity, PROJECT, definition.id as string, { executor_type: "manual" });
      await definitions.approveVersion(identity, PROJECT, definition.id as string, version.id as string);
      const runs = new ExperimentRunService(db.pool);
      const run = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: true });
      await runs.completeRun(identity, PROJECT, definition.id as string, run.id as string, {
        status: "completed", observations: [{ metric_name: "p95_latency_ms", value_number: 200, is_primary: true }],
      });
      const interpretations = new ExperimentInterpretationService(db.pool);
      const interpretation = await interpretations.createInterpretation(identity, PROJECT, definition.id as string, {
        run_ids: [run.id], verdict: "inconclusive", conclusion: "One run says little.",
      });
      await db.pool.query(`UPDATE space_objects SET visibility = 'private' WHERE id = $1 AND space_id = $2`, [definition.id, SPACE]);

      const reviewer: SpaceUserIdentity = { spaceId: SPACE, userId: REVIEWER };
      await expect(definitions.getDefinition(reviewer, PROJECT, definition.id as string)).rejects.toMatchObject({ statusCode: 404 });
      await expect(interpretations.markReviewed(reviewer, PROJECT, interpretation.id as string)).rejects.toMatchObject({ statusCode: 404 });
      await expect(db.pool.query<{ status: string }>(`SELECT status FROM experiment_interpretations WHERE id = $1`, [interpretation.id]))
        .resolves.toMatchObject({ rows: [{ status: "draft" }] });
    });

    it("enforces managed_code_comparison config validation and baseline-first Run ordering", async () => {
      if (!db.available) return;
      const hypothesis = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "hypothesis",
        statement: "The managed comparison improves the target metric",
      });
      const definitions = new ExperimentDefinitionService(db.pool);
      const definition = await definitions.createDefinition(identity, PROJECT, {
        name: "Prompt A/B",
        primary_hypothesis_thread_id: hypothesis.id,
      });

      await expect(definitions.createVersion(identity, PROJECT, definition.id as string, {
        executor_type: "managed_code_comparison", config: { editable_scope: ["src/prompts"], protected_scope: ["src/prompts/core"] },
      })).rejects.toMatchObject({ statusCode: 422 });

      await expect(definitions.createVersion(identity, PROJECT, definition.id as string, {
        executor_type: "managed_code_comparison",
        config: { project_folder_id: WORKSPACE, editable_scope: ["src/prompts"], protected_scope: ["src/prompts"] },
      })).rejects.toMatchObject({ statusCode: 422 });

      const version = await definitions.createVersion(identity, PROJECT, definition.id as string, {
        executor_type: "managed_code_comparison",
        config: {
          project_folder_id: WORKSPACE, editable_scope: ["src/prompts/variants"], protected_scope: ["src/prompts/core"],
          run_command: "npm test", setup_commands: ["npm install"], metric_parser: { format: "json", metric_name: "accuracy" },
          time_budget_seconds: 600, timeout_seconds: 120, resource_budget: { cpu: 2 },
        },
      });
      expect(version.config).toMatchObject({
        project_folder_id: WORKSPACE, editable_scope: ["src/prompts/variants"], protected_scope: ["src/prompts/core"], run_command: "npm test",
      });
      await definitions.approveVersion(identity, PROJECT, definition.id as string, version.id as string);

      const runs = new ExperimentRunService(db.pool);
      await expect(runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: false }))
        .rejects.toMatchObject({ statusCode: 422 });

      const baseline = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: true });
      expect(baseline.config_snapshot).toMatchObject({ project_folder_id: WORKSPACE });
      await runs.completeRun(identity, PROJECT, definition.id as string, baseline.id as string, { status: "completed" });

      // Now that a baseline exists (and is completed), a non-baseline Run is allowed.
      const candidateRun = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: false });
      expect(candidateRun.is_baseline).toBe(false);

      // A Project writer cannot point the Run at an Agent they cannot read.
      const admin = randomUUID();
      await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1,$1,'active',now(),now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [admin]);
      await db.pool.query(`INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,'admin','active',now(),now())`, [randomUUID(), SPACE, admin]);
      await expect(runs.launchManagedRun(
        { spaceId: SPACE, userId: admin },
        PROJECT,
        definition.id as string,
        version.id as string,
        { agent_id: AGENT, is_baseline: false },
      )).rejects.toMatchObject({ statusCode: 404 });

      const launched = await runs.launchManagedRun(
        identity,
        PROJECT,
        definition.id as string,
        version.id as string,
        { agent_id: AGENT, is_baseline: false, hypothesis: "Managed candidate" },
      );
      expect(launched).toMatchObject({ status: "queued", is_baseline: false });
      expect(launched.run_id).toBeTruthy();
      expect(launched.manual_completion_allowed).toBe(false);
      await expect(runs.completeRun(identity, PROJECT, definition.id as string, launched.id as string, {
        status: "completed",
        observations: [{ metric_name: "score", value_number: 99 }],
      })).rejects.toMatchObject({ statusCode: 409 });
      await expect(runs.recordObservation(identity, PROJECT, definition.id as string, launched.id as string, {
        metric_name: "accuracy", value_number: 99, source: "manual", is_primary: true,
      })).rejects.toMatchObject({ statusCode: 409 });
      const managedRunId = launched.run_id as string;
      const attached = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, {
        run_id: managedRunId, is_baseline: false,
      });
      expect(attached.manual_completion_allowed).toBe(true);
      await expect(runs.recordObservation(identity, PROJECT, definition.id as string, attached.id as string, {
        metric_name: "accuracy", value_number: 99, source: "parsed",
      })).rejects.toMatchObject({ statusCode: 422 });
      await expect(runs.completeRun(identity, PROJECT, definition.id as string, attached.id as string, {
        status: "completed",
      })).resolves.toMatchObject({ status: "completed" });
      expect((await db.pool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM jobs WHERE job_type='agent_run' AND payload_json->>'run_id'=$1`,
        [managedRunId],
      )).rows[0]?.count).toBe(1);
      const runRepository = new PgRunRepository(db.pool);
      const run = await runRepository.getAgentRun(SPACE, managedRunId);
      if (!run) throw new Error("Managed Experiment Run disappeared before dispatch");
      await new PgRouteDecisionRepository(db.pool).routeRun(run);
      const startedAt = new Date().toISOString();
      await runRepository.markRunRunning({ run_id: managedRunId, space_id: SPACE, started_at: startedAt });
      await runRepository.markRunTerminal({
        run_id: managedRunId,
        space_id: SPACE,
        status: "succeeded",
        output_json: { experiment_metrics: { loss: null, blank: "  ", ["x".repeat(129)]: 12, notes: "stable", "accuracy ": 0.91 } },
        completed_at: new Date().toISOString(),
      });
      const recovery = new RunRecoveryService(runtimeConfig(loadConfig({SERVER_DATABASE_URL:db.connectionUri})), runRepository);
      await recovery.recover();
      await expect(runs.reconcileManagedRun(SPACE, managedRunId)).resolves.toBe(false);
      expect((await runs.listRuns(identity, PROJECT, definition.id as string))
        .find(row => row.id === launched.id)).toMatchObject({ status: "completed" });
      const observations = await runs.listObservations(identity, PROJECT, definition.id as string, launched.id as string);
      expect(observations).toHaveLength(2);
      expect(observations).toEqual(expect.arrayContaining([
        expect.objectContaining({ metric_name: "accuracy", value_number: 0.91, source: "parsed", is_primary: true }),
        expect.objectContaining({ metric_name: "notes", is_primary: false }),
      ]));

      const queued = await runs.launchManagedRun(identity, PROJECT, definition.id as string, version.id as string,
        {agent_id:AGENT, is_baseline:false});
      const queuedJob = (await db.pool.query<{id:string}>(`SELECT id FROM jobs WHERE job_type='agent_run' AND payload_json->>'run_id'=$1`, [queued.run_id])).rows[0]!;
      expect(await new PgJobQueueRepository(db.pool, settleRunBehindJob).cancelJob(queuedJob.id, null)).toBe(true);
      await recovery.recover();
      expect((await runs.listRuns(identity, PROJECT, definition.id as string)).find(row => row.id === queued.id)).toMatchObject({status:"cancelled"});
    });

    it("does not let a completion overwrite a terminal state committed under it", async () => {
      if (!db.available) return;
      const definitions = new ExperimentDefinitionService(db.pool);
      const definition = await definitions.createDefinition(identity, PROJECT, { name: "Raced completion" });
      const version = await definitions.createVersion(identity, PROJECT, definition.id as string, { executor_type: "manual" });
      const primary = await new InquiryThreadService(db.pool).createThread(identity, PROJECT, {
        kind: "hypothesis", statement: "A completion arriving beside a reconcile keeps the reconcile's verdict",
      });
      await definitions.updateDefinition(identity, PROJECT, definition.id as string, { primary_hypothesis_thread_id: primary.id });
      await definitions.approveVersion(identity, PROJECT, definition.id as string, version.id as string);
      const runs = new ExperimentRunService(db.pool);
      const run = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: true });

      // A reconcile holds the Run row failed but uncommitted; it locks only
      // the Run, not the Project, so the completion is not serialized by the
      // Project lock and must find the terminal state itself.
      const reconcile = await db.pool.connect();
      try {
        await reconcile.query("BEGIN");
        await reconcile.query(`UPDATE experiment_runs SET status='failed' WHERE id=$1 AND space_id=$2`, [run.id, SPACE]);
        let settled = false;
        const completion = runs.completeRun(identity, PROJECT, definition.id as string, run.id as string, { status: "completed" })
          .finally(() => { settled = true; });
        const outcome = expect(completion).rejects.toMatchObject({ statusCode: 409 });
        await waitForLockWaiter(db.pool, { settled: () => settled });
        await reconcile.query("COMMIT");
        await outcome;
      } finally {
        await reconcile.query("ROLLBACK").catch(() => undefined);
        reconcile.release();
      }
      expect((await db.pool.query<{ status: string }>(`SELECT status FROM experiment_runs WHERE id=$1`, [run.id])).rows)
        .toEqual([{ status: "failed" }]);
      expect((await db.pool.query<{ baseline_run_id: string | null }>(
        `SELECT baseline_run_id FROM experiment_definitions WHERE object_id=$1`, [definition.id],
      )).rows).toEqual([{ baseline_run_id: null }]);
    });

    it("requires a primary Hypothesis Thread before the first Run, and the DB rejects a Signal with both or neither source", async () => {
      if (!db.available) return;
      const definitions = new ExperimentDefinitionService(db.pool);
      const definition = await definitions.createDefinition(identity, PROJECT, { name: "No hypothesis yet" });
      const version = await definitions.createVersion(identity, PROJECT, definition.id as string, { executor_type: "manual" });
      const runs = new ExperimentRunService(db.pool);
      await expect(runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: true }))
        .rejects.toMatchObject({ statusCode: 409 });

      const threadSvc = new InquiryThreadService(db.pool);
      const primary = await threadSvc.createThread(identity, PROJECT, {
        kind: "hypothesis", statement: "The primary target must be fixed before evidence collection",
      });
      await definitions.updateDefinition(identity, PROJECT, definition.id as string, {
        primary_hypothesis_thread_id: primary.id,
      });
      await definitions.approveVersion(identity, PROJECT, definition.id as string, version.id as string);
      const run = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: true });
      await runs.completeRun(identity, PROJECT, definition.id as string, run.id as string, { status: "completed" });

      const interpretations = new ExperimentInterpretationService(db.pool);
      const interpretation = await interpretations.createInterpretation(identity, PROJECT, definition.id as string, {
        run_ids: [run.id], verdict: "inconclusive",
      });
      await interpretations.markReviewed(identity, PROJECT, interpretation.id as string);
      await expect(interpretations.convertToSignal(identity, PROJECT, interpretation.id as string, {}))
        .resolves.toMatchObject({ status: "converted" });

      const thread = await threadSvc.createThread(identity, PROJECT, { kind: "question", statement: "Constraint probe Thread" });
      const now = new Date().toISOString();
      await expect(db.pool.query(
        `INSERT INTO inquiry_evidence_signals (id, space_id, project_id, thread_id, corpus_item_id, experiment_interpretation_id, classification, is_material, dedupe_key, status, created_at)
         VALUES ($1,$2,$3,$4,NULL,NULL,'supports',false,'dk-neither','pending',$5)`,
        [randomUUID(), SPACE, PROJECT, thread.id, now],
      )).rejects.toThrow(/ck_inquiry_evidence_signals_one_source/);
      const corpusItemId = await createCorpusItem();
      await expect(db.pool.query(
        `INSERT INTO inquiry_evidence_signals (id, space_id, project_id, thread_id, corpus_item_id, experiment_interpretation_id, classification, is_material, dedupe_key, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'supports',false,'dk-both','pending',$7)`,
        [randomUUID(), SPACE, PROJECT, thread.id, corpusItemId, interpretation.id, now],
      )).rejects.toThrow(/ck_inquiry_evidence_signals_one_source/);
    });

    it("rejects cross-domain provenance links and non-Hypothesis primary Threads", async () => {
      if (!db.available) return;
      const threads = new InquiryThreadService(db.pool);
      const question = await threads.createThread(identity, PROJECT, {
        kind: "question",
        statement: "This is not a hypothesis",
      });
      const definitions = new ExperimentDefinitionService(db.pool);
      await expect(definitions.createDefinition(identity, PROJECT, {
        name: "Invalid primary Thread",
        primary_hypothesis_thread_id: question.id,
      })).rejects.toMatchObject({ statusCode: 422 });

      const hypothesis = await threads.createThread(identity, PROJECT, {
        kind: "hypothesis",
        statement: "The linked managed Run preserves provenance",
      });
      const definition = await definitions.createDefinition(identity, PROJECT, {
        name: "Provenance guards",
        primary_hypothesis_thread_id: hypothesis.id,
      });
      await expect(definitions.createVersion(identity, PROJECT, definition.id as string, {
        executor_type: "managed_code_comparison",
        config: {
          project_folder_id: randomUUID(),
          editable_scope: ["src/variants"],
          protected_scope: ["src/core"],
        },
      })).rejects.toMatchObject({ statusCode: 404 });

      const manualVersion = await definitions.createVersion(identity, PROJECT, definition.id as string, {
        executor_type: "manual",
      });
      await definitions.approveVersion(identity, PROJECT, definition.id as string, manualVersion.id as string);
      const runs = new ExperimentRunService(db.pool);
      await expect(runs.createRun(identity, PROJECT, definition.id as string, manualVersion.id as string, {
        run_id: randomUUID(),
      })).rejects.toMatchObject({ statusCode: 422 });

      const experimentRun = await runs.createRun(
        identity,
        PROJECT,
        definition.id as string,
        manualVersion.id as string,
        {},
      );
      await runs.completeRun(identity, PROJECT, definition.id as string, experimentRun.id as string, {
        status: "completed",
      });
      await expect(runs.completeRun(identity, PROJECT, definition.id as string, experimentRun.id as string, {
        status: "failed",
      })).rejects.toMatchObject({ statusCode: 409 });
      await expect(runs.recordObservation(identity, PROJECT, definition.id as string, experimentRun.id as string, {
        metric_name: "late_result",
        value_number: 1,
      })).rejects.toMatchObject({ statusCode: 409 });

      const interpretations = new ExperimentInterpretationService(db.pool);
      await expect(interpretations.createInterpretation(identity, PROJECT, definition.id as string, {
        run_ids: [randomUUID()],
        verdict: "supports",
      })).rejects.toMatchObject({ statusCode: 422 });

      const queuedRun = await runs.createRun(
        identity,
        PROJECT,
        definition.id as string,
        manualVersion.id as string,
        {},
      );
      await expect(interpretations.createInterpretation(identity, PROJECT, definition.id as string, {
        run_ids: [queuedRun.id],
        verdict: "supports",
      })).rejects.toMatchObject({ statusCode: 422 });
    });
  });
  describe('Experiment Operation commands', () => {
    let app: ReturnType<typeof buildModuleServer>;
    const call = (id: string, input: object, key = randomUUID()) => app.inject({method:'POST',url:'/api/v1/actions/'+id,payload:input,headers:{'idempotency-key':key}});
    const create = (name = 'Private Experiment', key = randomUUID()) => call('experiment.definition.create',{project_id:PROJECT,name},key);
    beforeEach(() => {
      if (!db.available) return;
      app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[experimentsModule,systemActionsModule]);
      __setAuthIdentityForTests(identity);
    });
    afterEach(async () => { __setAuthIdentityForTests(null); await app?.close(); });

    it('shares normalized keys across formal and generic entries without caching Experiment content', async () => {
      if (!db.available) return;
      const key=randomUUID(), first=await app.inject({method:'POST',url:`/api/v1/projects/${PROJECT}/experiments/definitions`,payload:{name:'  Private Experiment  '},headers:{'idempotency-key':key}});
      expect(first.statusCode,first.body).toBe(201);expect(first.body).not.toContain('Private Experiment');
      expect((await create('Private Experiment',key)).json()).toEqual(first.json());
      expect((await create('Changed Experiment',key)).statusCode).toBe(422);
      const id=first.json().data.id;
      expect((await app.inject({method:'GET',url:`/api/v1/projects/${PROJECT}/experiments/definitions/${id}`})).json().name).toBe('Private Experiment');
      expect((await app.inject({method:'POST',url:`/api/v1/projects/${PROJECT}/experiments/definitions`,payload:{name:'No key'}})).statusCode).toBe(422);
      expect((await call('experiment.definition.create',{project_id:PROJECT,name:'Invalid',extra:true})).statusCode).toBe(422);
      expect((await db.pool.query('SELECT object_id FROM experiment_definitions')).rows).toHaveLength(1);
    });

    it('runs immutable versions, observations and reviewed Signal conversion through one durable authority', async () => {
      if (!db.available) return;
      const hypothesis=await new InquiryThreadService(db.pool).createThread(identity,PROJECT,{kind:'hypothesis',statement:'The measured result is reproducible'});
      const created=await call('experiment.definition.create',{project_id:PROJECT,name:'Experiment',primary_hypothesis_thread_id:hypothesis.id});
      expect(created.statusCode,created.body).toBe(201);
      const definition=created.json().data.id, base={project_id:PROJECT,definition_id:definition};
      const versionResult=await call('experiment.version.create',{...base,executor_type:'manual'});expect(versionResult.statusCode,versionResult.body).toBe(201);
      const version=versionResult.json().data.id;
      expect((await call('experiment.version.approve',{...base,version_id:version})).statusCode).toBe(200);
      const runResult=await call('experiment.run.create',{...base,version_id:version,is_baseline:true});expect(runResult.statusCode,runResult.body).toBe(201);
      const run=runResult.json().data.id, runBase={...base,experiment_run_id:run};
      const observed=await call('experiment.observation.record',{...runBase,metric_name:'accuracy',value_number:0.91});expect(observed.statusCode,observed.body).toBe(201);
      const completeKey=randomUUID(), completeBody={...runBase,status:'completed',observations:[{metric_name:'latency',value_number:4}]};
      const complete=await call('experiment.run.complete',completeBody,completeKey);expect(complete.statusCode,complete.body).toBe(200);
      expect((await call('experiment.run.complete',completeBody,completeKey)).json()).toEqual(complete.json());
      expect((await call('experiment.observation.record',{...runBase,metric_name:'late',value_number:3})).statusCode).toBe(409);
      const interpretation=await call('experiment.interpretation.create',{...base,run_ids:[run],verdict:'supports',conclusion:'Private conclusion'});expect(interpretation.statusCode,interpretation.body).toBe(201);expect(interpretation.body).not.toContain('Private conclusion');
      const target={project_id:PROJECT,interpretation_id:interpretation.json().data.id};
      expect((await call('experiment.interpretation.review',target)).statusCode).toBe(200);
      const key=randomUUID(), converted=await call('experiment.interpretation.convert',target,key);expect(converted.statusCode,converted.body).toBe(201);
      expect((await call('experiment.interpretation.convert',target,key)).json()).toEqual(converted.json());
      expect((await db.pool.query('SELECT id FROM inquiry_evidence_signals')).rows).toHaveLength(1);
      expect((await db.pool.query('SELECT id FROM inquiry_iterations WHERE thread_id=$1',[hypothesis.id])).rows).toEqual([]);
      expect((await db.pool.query('SELECT metric_name FROM experiment_observations ORDER BY metric_name')).rows).toEqual([{metric_name:'accuracy'},{metric_name:'latency'}]);
    });

    it.each(['experiment_definitions','operation_idempotency','policy_decision_records'])('rolls back the complete Definition and request when %s storage fails',async table=>{
      if (!db.available) return;
      await db.pool.query("CREATE FUNCTION refuse_experiment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PRIVATE failure'; END $$");
      await db.pool.query(`CREATE TRIGGER refuse_experiment BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_experiment()`);
      try {
        const result=await create();expect(result.statusCode,result.body).toBe(table==='policy_decision_records'?503:500);expect(result.body).not.toContain('PRIVATE');
        expect((await db.pool.query("SELECT id FROM space_objects WHERE object_type='experiment'")).rows).toEqual([]);
        expect((await db.pool.query('SELECT id FROM operation_idempotency')).rows).toEqual([]);
        if(table!=='policy_decision_records')expect((await db.pool.query("SELECT metadata_json->>'operation_outcome' AS outcome FROM policy_decision_records WHERE metadata_json->>'operation_request_id'=$1",[result.json().error.request_id])).rows).toEqual([{outcome:'failed'}]);
      } finally { await db.pool.query(`DROP TRIGGER refuse_experiment ON ${table}`);await db.pool.query('DROP FUNCTION refuse_experiment()'); }
    });

    it('commits one managed Run and Job on replay, and rolls both back when required Job storage fails',async()=>{
      if (!db.available) return;
      const thread=await new InquiryThreadService(db.pool).createThread(identity,PROJECT,{kind:'hypothesis',statement:'Managed comparison'});
      const definition=(await call('experiment.definition.create',{project_id:PROJECT,name:'Managed',primary_hypothesis_thread_id:thread.id})).json().data.id;
      const base={project_id:PROJECT,definition_id:definition};
      const version=(await call('experiment.version.create',{...base,executor_type:'managed_code_comparison',config:{project_folder_id:WORKSPACE,run_command:'node experiment.mjs'}})).json().data.id;
      expect((await call('experiment.version.approve',{...base,version_id:version})).statusCode).toBe(200);
      const body={...base,version_id:version,agent_id:AGENT,is_baseline:true};
      await db.pool.query("CREATE FUNCTION refuse_experiment_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PRIVATE Job failure'; END $$");
      await db.pool.query('CREATE TRIGGER refuse_experiment_job BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION refuse_experiment_job()');
      try {const failed=await call('experiment.run.launch',body);expect(failed.statusCode,failed.body).toBe(500);expect(failed.body).not.toContain('PRIVATE');expect((await db.pool.query('SELECT id FROM experiment_runs')).rows).toEqual([]);expect((await db.pool.query('SELECT id FROM runs')).rows).toEqual([]);}
      finally{await db.pool.query('DROP TRIGGER refuse_experiment_job ON jobs');await db.pool.query('DROP FUNCTION refuse_experiment_job()');}
      const key=randomUUID(),launched=await call('experiment.run.launch',body,key);expect(launched.statusCode,launched.body).toBe(202);
      const replay=await app.inject({method:'POST',url:`/api/v1/projects/${PROJECT}/experiments/definitions/${definition}/versions/${version}/runs/launch`,payload:{agent_id:AGENT,is_baseline:true},headers:{'idempotency-key':key}});
      expect(replay.json()).toEqual(launched.json());expect((await db.pool.query("SELECT id FROM jobs WHERE job_type='agent_run'")).rows).toHaveLength(1);expect((await db.pool.query('SELECT id FROM run_attempts')).rows).toHaveLength(1);
    });

    it('checks private Definition and Project archive authority again before replay',async()=>{
      if (!db.available) return;
      const key=randomUUID(),first=await create('Private Experiment',key),id=first.json().data.id;
      const peer=randomUUID();await seedSpaceMember(db.pool,{space:SPACE,user:peer});
      await db.pool.query("UPDATE space_objects SET visibility='private',owner_user_id=$2 WHERE id=$1",[id,peer]);
      expect((await create('Private Experiment',key)).statusCode).toBe(404);
      await db.pool.query("UPDATE space_objects SET owner_user_id=$2 WHERE id=$1",[id,OWNER]);
      await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1",[PROJECT]);
      const replay=await create('Private Experiment',key);expect(replay.statusCode,replay.body).toBe(409);expect(replay.json().error.code).toBe('operation_conflict');
      expect((await create('After archive')).statusCode).toBe(409);
    });

    it('takes root locks before extension locks beside an independent root-first writer',async()=>{
      if (!db.available) return;
      const id=(await create()).json().data.id,holder=await db.pool.connect();
      try{await holder.query('BEGIN');await holder.query('SELECT id FROM space_objects WHERE id=$1 FOR UPDATE',[id]);
        let settled=false;const pending=call('experiment.definition.update',{project_id:PROJECT,definition_id:id,objective:'Current objective'}).finally(()=>{settled=true;});
        await waitForLockWaiter(db.pool,{settled:()=>settled});
        await holder.query("UPDATE experiment_definitions SET objective='Other writer' WHERE object_id=$1",[id]);await holder.query('COMMIT');
        const result=await pending;expect(result.statusCode,result.body).toBe(200);
        expect((await db.pool.query('SELECT objective FROM experiment_definitions WHERE object_id=$1',[id])).rows).toEqual([{objective:'Current objective'}]);
      }finally{await holder.query('ROLLBACK');holder.release();}
    });

    it('denies a waiting writer whose membership was revoked and returns 409 for a concurrent key',async()=>{
      if (!db.available) return;
      const peer=randomUUID();await seedSpaceMember(db.pool,{space:SPACE,user:peer});
      await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())",[randomUUID(),SPACE,PROJECT,peer]);
      __setAuthIdentityForTests({spaceId:SPACE,userId:peer});
      const holder=await db.pool.connect(),key=randomUUID();
      try{await holder.query('BEGIN');await holder.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[PROJECT]);
        let settled=false;const pending=create('Must not write',key).finally(()=>{settled=true;});await waitForLockWaiter(db.pool,{settled:()=>settled});
        const busy=await create('Must not write',key);expect(busy.statusCode,busy.body).toBe(409);expect(busy.json().error.code).toBe('idempotency_in_progress');
        await holder.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[PROJECT,peer]);await holder.query('COMMIT');
        const denied=await pending;expect(denied.statusCode,denied.body).toBe(404);expect((await db.pool.query('SELECT object_id FROM experiment_definitions')).rows).toEqual([]);
      }finally{await holder.query('ROLLBACK');holder.release();}
    });
  });

});
