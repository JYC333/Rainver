import { runtimeConfig } from "./support/runtimeConfig.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInputEnvelope } from "@rainver/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgAgentGroupRepository } from "../src/modules/agentGroups/repository.js";
import { contractRecord, createRunContractSnapshot } from "../src/modules/runs/contractSnapshot.js";
import type { AgentRunRecord, RunRecord } from "../src/modules/runs/repository.js";
import { isRetryableRunErrorCode } from "../src/modules/runs/retryPolicy.js";
import { runAssignedTask } from "../src/modules/runs/runAssignedTask.js";
import { type RunExchangeHandle, RunExchangeManager } from "../src/modules/runs/runExchange.js";
import { assembleRunInputEnvelope, logicalRunInput } from "../src/modules/runs/runInputEnvelope.js";
import {
  runAttemptToOut,
  runEvaluationToOut,
  runEventToOut,
  runFinalizationToOut,
  runStepToOut,
  runSupervisorDecisionToOut,
  runToOut,
  verificationResultToOut,
} from "../src/modules/runs/runReadModel.js";
import { RunRecoveryLoop } from "../src/modules/jobs/runRecoveryLoop.js";
import { RunRecoveryService } from "../src/modules/runs/recovery.js";
import { runJobWorkerPool } from "../src/modules/jobs/workerPool.js";
import { resetTables } from "./support/resetTables.js";
import { ensureDefaultRuntimeProfile, seedRun, seedServerHost, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { loadConfig } from "../src/config.js";
import { RunOrchestrationService } from "../src/modules/runs/orchestrationService.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { LocalCliProcessRegistry, type CliCommandExecutor } from "../src/modules/runs/localCliExecution.js";
import { NO_PROVIDER_BINDINGS } from "../src/modules/runs/remoteHostCliAdapter.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resolveExecutionHost } from "../src/modules/runs/executionHostResolution.js";
import { finalizedForPostRun } from "../src/modules/runs/finalizationOutcome.js";

describe("runContractSnapshot", () => {
  it("keeps the dispatch-time Git snapshot immutable in the Run contract", () => {
    const snapshot = createRunContractSnapshot({
      source: { kind: "direct", id: "session-1" },
      project_id: "project-1",
      git_snapshot: {
        source: "workspace_location",
        workspace_location_id: "location-1",
        branch: "feature/conversation",
        commit_sha: "a".repeat(40),
        dirty: true,
        execution_ready: true,
        observed_at: "2026-09-13T10:00:00.000Z",
      },
    }, "2026-09-13T10:00:01.000Z");

    expect(contractRecord(snapshot).git_snapshot).toMatchObject({
      workspace_location_id: "location-1",
      branch: "feature/conversation",
      commit_sha: "a".repeat(40),
      dirty: true,
    });
    expect(snapshot.created_at).toBe("2026-09-13T10:00:01.000Z");
  });

  describe("Run contract snapshots", () => {
    it("resolves Space, Automation, Workflow, and Plan caps with a persisted source trace", () => {
      const snapshot = createRunContractSnapshot({
        source: { kind: "plan", id: "plan-1" },
        budget_sources: [
          { source: { kind: "space", id: "space-1" }, precedence: 10, max_cost: 25, max_runs: 20 },
          { source: { kind: "automation", id: "automation-1" }, precedence: 20, max_cost: 15, max_runs: 5 },
          { source: { kind: "workflow", id: "workflow-1" }, precedence: 20, max_cost: 10, max_runs: 8 },
          { source: { kind: "plan", id: "plan-1" }, max_cost: 1 },
        ],
      }, "2026-07-26T12:00:00.000Z");
      expect(snapshot.effective_budget).toMatchObject({ max_cost: 10, max_runs: 5 });
      expect(snapshot.budget_resolution.mode).toBe("explicit_precedence");
      expect(snapshot.budget_resolution.selected_source_by_dimension.max_cost).toEqual({
        kind: "workflow",
        id: "workflow-1",
      });
      expect(snapshot.budget_resolution.selected_source_by_dimension.max_runs).toEqual({
        kind: "automation",
        id: "automation-1",
      });
    });

    it("records explicit budget precedence and uses the strictest value on ties", () => {
      const snapshot = createRunContractSnapshot({
        source: { kind: "task", id: "task-1" },
        max_cost: 10,
        budget_precedence: 1.5,
        budget_sources: [
          { source: { kind: "workflow", id: "workflow-1" }, max_cost: 2, precedence: 1 },
          { source: { kind: "automation", id: "automation-1" }, max_cost: 3, precedence: 1 },
        ],
      }, "2026-07-11T00:00:00.000Z");

      expect(snapshot.budget_sources[0]?.precedence).toBe(1);
      expect(snapshot.max_cost).toBe(2);
      expect(snapshot.effective_budget.max_cost).toBe(2);
      expect(snapshot.budget_resolution.mode).toBe("explicit_precedence");
      expect(snapshot.budget_resolution.selected_source_by_dimension.max_cost).toEqual({
        kind: "workflow",
        id: "workflow-1",
      });
    });

    it("falls back to the strictest cap when no carrier declares precedence", () => {
      const snapshot = createRunContractSnapshot({
        source: { kind: "workflow", id: "workflow-1" },
        budget_sources: [
          { source: { kind: "task", id: "task-1" }, max_runs: 3, max_duration_seconds: 120 },
          { source: { kind: "automation", id: "automation-1" }, max_runs: 1, max_duration_seconds: 60 },
        ],
      }, "2026-07-11T00:00:00.000Z");

      expect(snapshot.max_runs).toBe(1);
      expect(snapshot.max_duration_seconds).toBe(60);
      expect(snapshot.budget_resolution.mode).toBe("strictest_of_all");
    });

    it("preserves AgentVersion risk without turning legacy duration into a Run deadline", () => {
      const snapshot = createRunContractSnapshot({
        source: { kind: "automation", id: "automation-1" },
        risk_level: "low",
        budget_sources: [
          { source: { kind: "space", id: "space-1" }, precedence: 10, max_duration_seconds: 1200 },
          { source: { kind: "automation", id: "automation-1" }, precedence: 20, max_duration_seconds: 900 },
        ],
        agent_constraints: {
          agent_version_id: "agent-version-1",
          risk_level: "high",
          max_run_time_seconds: 240,
        },
      }, "2026-09-21T00:00:00.000Z");

      expect(snapshot.risk_level).toBe("high");
      expect(snapshot.agent_constraints).toEqual({
        agent_version_id: "agent-version-1",
        risk_level: "high",
        max_run_time_seconds: 240,
      });
      expect(snapshot.max_duration_seconds).toBe(900);
      expect(snapshot.budget_resolution.mode).toBe("explicit_precedence");
      expect(snapshot.budget_resolution.selected_source_by_dimension.max_duration_seconds).toEqual({
        kind: "automation",
        id: "automation-1",
      });
    });

    it("deep-copies source criteria so the persisted snapshot is immutable in memory", () => {
      const acceptance = { checks: [{ command: "npm test" }] };
      const snapshot = createRunContractSnapshot(
        {
          source: { kind: "task", id: "task-1" },
          project_id: "project-1",
          project_folder_id: "workspace-1",
          acceptance_criteria_json: acceptance,
          definition_of_done: "Tests pass",
          required_outputs_json: { artifact_types: ["report.v1"] },
          risk_level: "high",
          max_runs: 2,
          max_attempts: 3,
          max_cost: 1.5,
          max_duration_seconds: 90,
          route_hints_json: { preferred_runtime: "codex_cli" },
        },
        "2026-07-11T00:00:00.000Z",
      );

      acceptance.checks[0]!.command = "changed after creation";
      expect(snapshot).toMatchObject({
        contract_version: "run_contract.v1",
        source: { kind: "task", id: "task-1" },
        project_id: "project-1",
        risk_level: "high",
        max_runs: 2,
        max_attempts: 3,
        max_cost: 1.5,
        max_duration_seconds: 90,
      });
      expect(snapshot.acceptance_criteria_json).toEqual({ checks: [{ command: "npm test" }] });
    });

    it("exposes the contract through the run API mapper", () => {
      const run: RunRecord = {
        id: "run-1",
        space_id: "space-1",
        agent_id: "agent-1",
        agent_version_id: "version-1",
        execution_kind: "agent",
        status: "queued",
        mode: "live",
        prompt: "prompt",
        instruction: "private instruction",
        project_folder_id: null,
        session_id: null,
        project_id: "project-1",
        contract_snapshot_json: {
          contract_version: "run_contract.v1",
          source: { kind: "automation", id: "automation-1" },
          project_id: "project-1",
        },
        workflow_version_id: "workflow-version-1",
        runtime_key: "opencode",
        model_provider_id: null,
        required_sandbox_level: "none",
        trigger_origin: "automation",
        started_at: null,
        ended_at: null,
      };

      expect(runToOut({ ...run, effective_access_level: "full" }).contract_snapshot_json).toEqual(run.contract_snapshot_json);
      expect(runToOut({ ...run, effective_access_level: "full" }).workflow_version_id).toBe("workflow-version-1");
      expect(runToOut({ ...run, effective_access_level: "full" })).toMatchObject({ prompt: null, instruction: null });
      expect(contractRecord(run.contract_snapshot_json).source).toEqual({
        kind: "automation",
        id: "automation-1",
      });
    });
  });
});

describe("runDelegationIdempotencyDb", () => {
  // A reconnect or retry of agent.delegate with the same tool_call_id must not
  // duplicate the durable delegation/child-run side effect. This exercises the
  // partial UNIQUE INDEX (uq_run_delegations_parent_tool_call), which a
  // FakeDb unit test cannot verify.


  const SPACE = "space-1";
  const USER = "user-1";
  const MANAGER_AGENT = "agent-manager";
  const TARGET_AGENT = "agent-target";
  const GROUP = "group-1";
  let parentRunId = "";

  const db = useTestDatabase(`${import.meta.filename}#runDelegationIdempotencyDb`, { max: 10 });

  beforeEach(async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await resetTables(
      db.pool,
      ["run_delegations", "agent_run_groups", "runs", "agent_versions", "agents", "policy_decision_records", "space_memberships", "spaces", "users"],
      { cascade: true },
    );
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'User', 'active', $2, $2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [USER, now],
    );
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at) VALUES ($1, 'Space', 'team', $2, $3, $3)`,
      [SPACE, USER, now],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1,$2,$3,'owner','active',$4,$4)`,
      [randomUUID(), SPACE, USER, now],
    );
    let managerVersionId = "";
    for (const agentId of [MANAGER_AGENT, TARGET_AGENT]) {
      await db.pool.query(
        `INSERT INTO agents (id, space_id, owner_user_id, name, status, current_version_id, created_at, updated_at, visibility)
         VALUES ($1,$2,$3,'Agent','active',NULL,$4,$4,'space_shared')`,
        [agentId, SPACE, USER, now],
      );
      const versionId = randomUUID();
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
       'You are a test agent.',
       '{}'::jsonb,
       '{}'::jsonb,
       '[]'::jsonb,
       '{}'::jsonb,
       $4
     )`,
        [versionId, agentId, SPACE, now],
      );
      await db.pool.query(`UPDATE agents SET current_version_id = $2 WHERE id = $1`, [agentId, versionId]);
      await ensureDefaultRuntimeProfile(db.pool, { agent: agentId, space: SPACE, now });
      if (agentId === MANAGER_AGENT) managerVersionId = versionId;
    }
    parentRunId = randomUUID();
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, required_sandbox_level, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json)
       VALUES ($1, $2, $3, $4, 'agent', 'manual', 'running', 'live', 'none', $5, $5, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [parentRunId, SPACE, MANAGER_AGENT, managerVersionId, now],
    );
    await db.pool.query(
      `INSERT INTO agent_run_groups (id, space_id, root_run_id, manager_user_id, title, goal, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'Room','Coordinate',$5,$6,$6)`,
      [GROUP, SPACE, parentRunId, USER, "active", now],
    );
  });

  describe("run_delegations tool_call_id idempotency", () => {
    it("returns the existing delegation for a repeated tool_call_id instead of inserting a duplicate row", async (ctx) => {
      if (!db.available || !db.pool) return ctx.skip();
      const repo = new PgAgentGroupRepository(db.pool);
      const first = await repo.createDelegation({
        space_id: SPACE,
        group_id: GROUP,
        parent_run_id: parentRunId,
        requesting_agent_id: MANAGER_AGENT,
        target_agent_id: TARGET_AGENT,
        instruction: "Summarize the packet.",
        tool_call_id: "call-1",
      });

      const found = await repo.findDelegationByToolCallId(SPACE, parentRunId, "call-1");
      expect(found?.id).toBe(first.id);

      await expect(
        repo.createDelegation({
          space_id: SPACE,
          group_id: GROUP,
          parent_run_id: parentRunId,
          requesting_agent_id: MANAGER_AGENT,
          target_agent_id: TARGET_AGENT,
          instruction: "Summarize the packet.",
          tool_call_id: "call-1",
        }),
      ).rejects.toThrow();

      const rows = await db.pool.query(
        `SELECT id FROM run_delegations WHERE space_id = $1 AND parent_run_id = $2 AND tool_call_id = $3`,
        [SPACE, parentRunId, "call-1"],
      );
      expect(rows.rows).toHaveLength(1);
    });

    it("allows multiple delegations with no tool_call_id (partial index only applies when it is set)", async (ctx) => {
      if (!db.available || !db.pool) return ctx.skip();
      const repo = new PgAgentGroupRepository(db.pool);
      const first = await repo.createDelegation({
        space_id: SPACE,
        group_id: GROUP,
        parent_run_id: parentRunId,
        requesting_agent_id: MANAGER_AGENT,
        target_agent_id: TARGET_AGENT,
        instruction: "First manual delegation.",
        tool_call_id: null,
      });
      const second = await repo.createDelegation({
        space_id: SPACE,
        group_id: GROUP,
        parent_run_id: parentRunId,
        requesting_agent_id: MANAGER_AGENT,
        target_agent_id: TARGET_AGENT,
        instruction: "Second manual delegation.",
        tool_call_id: null,
      });
      expect(first.id).not.toBe(second.id);
    });
  });

  describe("delegation visibility", () => {
    it("hides a private parent Run's policy decision record from another member", async (ctx) => {
      if (!db.available || !db.pool) return ctx.skip();
      const other = "user-2";
      const now = new Date().toISOString();
      await db.pool.query(
        `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'Other', 'active', $2, $2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
        [other, now],
      );
      await db.pool.query(
        `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
         VALUES ($1,$2,$3,'member','active',$4,$4)`,
        [randomUUID(), SPACE, other, now],
      );
      await db.pool.query(
        `UPDATE runs SET visibility = 'private', owner_user_id = $2 WHERE id = $1`,
        [parentRunId, USER],
      );
      const decisionId = randomUUID();
      await db.pool.query(
        `INSERT INTO policy_decision_records (
           id, space_id, actor_type, actor_id, action, resource_type, resource_id,
           decision, risk_level, policy_source, metadata_json, created_at
         ) VALUES ($1,$2,'user',$3,'agent.delegate','run',$4,'allow','low','test','{}',$5)`,
        [decisionId, SPACE, USER, parentRunId, now],
      );
      const repo = new PgAgentGroupRepository(db.pool);
      const delegation = await repo.createDelegation({
        space_id: SPACE,
        group_id: GROUP,
        parent_run_id: parentRunId,
        requesting_agent_id: MANAGER_AGENT,
        target_agent_id: TARGET_AGENT,
        instruction: "Secret handoff",
        tool_call_id: null,
      });
      await repo.updateDelegationAfterPolicy({
        space_id: SPACE,
        delegation_id: delegation.id,
        status: "queued",
        policy_decision_record_id: decisionId,
      });

      expect(await repo.listPolicyDecisionRecordIdsForGroup(SPACE, GROUP, USER)).toEqual([decisionId]);
      expect(await repo.listPolicyDecisionRecordIdsForGroup(SPACE, GROUP, other)).toEqual([]);
      expect((await repo.listDelegations(SPACE, GROUP, USER)).map((row) => row.id)).toEqual([delegation.id]);
      expect(await repo.listDelegations(SPACE, GROUP, other)).toEqual([]);
    });
  });
});

describe("runExecutionHostDb", () => {
  const db = useTestDatabase(`${import.meta.filename}#runExecutionHostDb`);

  it("resolves a Profile-pinned host to that host and no Location", async () => {
    if (!db.available) return;
    const hostId = randomUUID();
    await resetTables(db.pool, ["hosts", "machines"], { cascade: true });
    await seedServerHost(db.pool, { id: hostId });

    await expect(resolveExecutionHost(db.pool, {
      executionHostId: hostId, workspaceLocationId: null, projectFolderId: null, spaceId: randomUUID(),
    })).resolves.toEqual({ hostKind: "server", hostId, workspaceLocationId: null });
  });
});

describe("runExchange", () => {
  const roots: string[] = [];
  const exchanges: Array<{ manager: RunExchangeManager; handle: RunExchangeHandle }> = [];

  afterEach(async () => {
    await Promise.all(exchanges.splice(0).map(({ manager, handle }) => manager.cleanup(handle).catch(() => {})));
    const { rm } = await import("node:fs/promises");
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  function input(): RunInputEnvelope {
    return {
      schema_version: "run_input.v1",
      run_id: "run-1",
      space_id: "space-1",
      instruction: null,
      task_goal: "Produce outputs",
      messages: [],
      inputs: { direct: null, workflow: null, upstream: null },
      attachments: [],
      project_folder_access: null,
      output_contract: {
        schema_version: "run_output_contract.v1",
        structured_output: null,
        required_outputs: [
          {
            name: "report",
            path: "nested/report.json",
            required: true,
            max_bytes: 1024,
            json_schema: {
              type: "object",
              required: ["answer"],
              properties: { answer: { type: "string" } },
              additionalProperties: false,
            },
          },
        ],
      },
      tool_grants: [],
      execution: {
        shape: "agentic_files",
        risk_level: "low",
        required_sandbox_level: "worktree",
        policy_ref: "run_permission_snapshot:run-1",
        budget_ref: "run_contract:run-1",
      },
    };
  }

  async function fixture(): Promise<{ root: string; manager: RunExchangeManager; handle: RunExchangeHandle }> {
    const root = await mkdtemp(join(tmpdir(), "run-exchange-test-"));
    roots.push(root);
    const manager = new RunExchangeManager(root);
    const handle = await manager.prepare("space-1", "run-1", input());
    exchanges.push({ manager, handle });
    return { root, manager, handle };
  }

  describe("Run Exchange lifecycle", () => {
    it("keeps the Exchange outside working trees and collects declared and candidate outputs", async () => {
      const { root, manager, handle } = await fixture();
      expect(handle.root).toBe(join(root, "exchange", "space-1", "run-1"));
      expect(await readFile(handle.input_manifest_path, "utf8")).toContain('"schema_version": "run_input.v1"');

      await mkdir(join(handle.output_dir, "nested"), { recursive: true });
      await writeFile(join(handle.output_dir, "nested", "report.json"), JSON.stringify({ answer: "ok" }));
      await writeFile(join(handle.output_dir, "notes.md"), "# Candidate\n");
      const collection = await manager.collect(handle, input().output_contract.required_outputs);

      expect(collection.errors).toEqual([]);
      expect(collection.manifest).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "report", status: "valid" }),
        expect.objectContaining({ name: "notes.md", status: "undeclared" }),
      ]));
      expect(collection.artifact_paths).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: "nested/report.json", declared: true }),
        expect.objectContaining({ path: "notes.md", declared: false }),
      ]));
    });

    it("fails required missing, invalid, oversized, and modified-input cases", async () => {
      const missing = await fixture();
      expect((await missing.manager.collect(
        missing.handle,
        input().output_contract.required_outputs,
      )).errors[0]).toMatch(/missing/);

      const invalid = await fixture();
      await mkdir(join(invalid.handle.output_dir, "nested"), { recursive: true });
      await writeFile(join(invalid.handle.output_dir, "nested", "report.json"), JSON.stringify({ wrong: true }));
      expect((await invalid.manager.collect(
        invalid.handle,
        input().output_contract.required_outputs,
      )).manifest[0]?.status).toBe("invalid");

      const oversized = await fixture();
      await mkdir(join(oversized.handle.output_dir, "nested"), { recursive: true });
      await writeFile(join(oversized.handle.output_dir, "nested", "report.json"), "x".repeat(1025));
      expect((await oversized.manager.collect(
        oversized.handle,
        input().output_contract.required_outputs,
      )).manifest[0]?.status).toBe("oversized");

      const modified = await fixture();
      await chmod(modified.handle.input_manifest_path, 0o600);
      await writeFile(modified.handle.input_manifest_path, "{}\n");
      expect((await modified.manager.collect(modified.handle, [])).errors[0]).toMatch(/modified/);
    });

    it("does not follow output symlinks and removes raw Exchange state", async () => {
      const { manager, handle } = await fixture();
      await mkdir(join(handle.output_dir, "nested"), { recursive: true });
      await symlink("/etc/passwd", join(handle.output_dir, "nested", "report.json"));
      const collection = await manager.collect(handle, input().output_contract.required_outputs);
      expect(collection.manifest[0]?.status).toBe("invalid");
      expect(collection.artifact_paths).toEqual([]);

      await manager.cleanup(handle);
      await expect(readFile(handle.input_manifest_path, "utf8")).rejects.toThrow();
    });

    it("collects an explicit semantic outcome from a validated Room capture", async () => {
      const { manager, handle } = await fixture();
      const declaration = {
        name: "conversation_capture",
        path: "conversation_capture.json",
        required: true,
        json_schema: {
          type: "object",
          required: ["status", "proposed_changes"],
          properties: {
            status: { type: "string", enum: ["succeeded", "rejected"] },
            proposed_changes: { type: "array", items: { type: "object" } },
            rejection_reason: { type: "string" },
          },
          additionalProperties: false,
        },
      };
      await writeFile(
        join(handle.output_dir, declaration.path),
        JSON.stringify({
          status: "rejected",
          proposed_changes: [],
          rejection_reason: "The requested evidence is unavailable.",
        }),
      );

      const collection = await manager.collect(handle, [declaration]);

      expect(collection.errors).toEqual([]);
      expect(collection.reported_status).toBe("rejected");
      expect(collection.manifest[0]).toMatchObject({
        name: "conversation_capture",
        status: "valid",
      });
    });
  });
});

describe("runInputEnvelope", () => {
  function run(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
    return {
      id: "run-1",
      space_id: "space-1",
      agent_id: "agent-1",
      agent_version_id: "agent-version-1",
      execution_kind: "agent",
      status: "queued",
      mode: "live",
      prompt: "Produce the report",
      instruction: "Use the supplied evidence",
      project_folder_id: "folder-1",
      project_id: "project-1",
      session_id: null,
      runtime_key: "opencode",
      model_provider_id: null,
      required_sandbox_level: "worktree",
      trigger_origin: "workflow",
      started_at: null,
      ended_at: null,
      contract_snapshot_json: {
        contract_version: "run_contract.v1",
        workflow_input_json: { question: "What changed?" },
        upstream_inputs_json: {
          evidence: [{ source_run_id: "run-0", value: { count: 2 } }],
        },
        attachment_manifest_json: [
          {
            kind: "artifact",
            ref_id: "artifact-1",
            purpose: "evidence",
            locator: "artifact:artifact-1",
          },
        ],
        required_outputs_json: [
          {
            name: "report",
            path: "report.json",
            required: true,
            max_bytes: 4096,
            schema: { type: "object" },
          },
        ],
        structured_output_json: {
          type: "json_schema",
          schema_id: "report.v1",
          schema: { type: "object" },
        },
        risk_level: "medium",
        route_hints_json: { execution_shape: "agentic_files" },
      },
      model_override_json: {
        messages: [{ role: "user", content: "Continue from the prior turn" }],
      },
      permission_snapshot_json: {
        tool_grants: [
          {
            action_id: "artifact.create",
            capability_id: "reporting",
            approval_behavior: "none",
            side_effecting: true,
          },
        ],
      },
      ...overrides,
    };
  }

  describe("run_input.v1 assembly", () => {
    it("projects immutable Run authorities without physical Folder paths", () => {
      const input = assembleRunInputEnvelope(run());

      expect(input).toMatchObject({
        schema_version: "run_input.v1",
        run_id: "run-1",
        messages: [{ role: "user", content: "Continue from the prior turn" }],
        project_folder_access: {
          project_folder_id: "folder-1",
          access: "read_write",
          mount_point: "working",
        },
        execution: {
          shape: "agentic_files",
          risk_level: "medium",
        },
      });
      expect(input.attachments).toHaveLength(1);
      expect(input.output_contract.required_outputs[0]?.path).toBe("report.json");
      expect(JSON.stringify(input)).not.toContain("/home/");
    });

    it("fails closed when a contract attempts to carry secret-shaped input", () => {
      expect(() =>
        assembleRunInputEnvelope(run({
          contract_snapshot_json: {
            workflow_input_json: { nested: { access_token: "secret" } },
          },
        })),
      ).toThrow(/forbids secret/i);
    });

    it("coerces null-content messages instead of silently dropping them, matching the Managed API adapter's own message parsing", () => {
      const input = assembleRunInputEnvelope(run({
        model_override_json: {
          messages: [
            { role: "user", content: "Continue from the prior turn" },
            { role: "assistant", content: null, tool_calls: [{ id: "call-1", name: "search" }] },
          ],
        },
      }));
      expect(input.messages).toEqual([
        { role: "user", content: "Continue from the prior turn" },
        { role: "assistant", content: "" },
      ]);
    });

    it("drops the whole message list when any entry has a non-string, non-null content shape", () => {
      const input = assembleRunInputEnvelope(run({
        model_override_json: { messages: [{ role: "user", content: { weird: true } }] },
      }));
      expect(input.messages).toEqual([]);
    });
  });

  describe("logicalRunInput", () => {
    it("strips the raw attachment locator from the Run Detail display projection without changing the rest of the envelope", () => {
      const input = assembleRunInputEnvelope(run());
      const logical = logicalRunInput(input);

      expect(logical.attachments).toHaveLength(1);
      expect(logical.attachments[0]).not.toHaveProperty("locator");
      expect(logical.attachments[0]).toMatchObject({ kind: "artifact", ref_id: "artifact-1", purpose: "evidence" });
      expect(logical.messages).toEqual(input.messages);
      expect(logical.instruction).toBe(input.instruction);
    });
  });
});

describe("runRetryPolicy", () => {
  describe("run retry policy", () => {
    it("keeps transient provider failures retryable without retrying permanent errors", () => {
      expect(isRetryableRunErrorCode("provider_network_error")).toBe(true);
      // A stream torn off after the provider answered 200 is transport, not a
      // verdict: the Supervisor's bounded retry has to be allowed to try again.
      expect(isRetryableRunErrorCode("provider_stream_terminated")).toBe(true);
      expect(isRetryableRunErrorCode("provider_rate_limit")).toBe(true);
      expect(isRetryableRunErrorCode("invalid_request")).toBe(false);
    });

    it("retries a host daemon's timeout and stall, and does not retry cli_adapter_timeout or cli_stall_timeout", () => {
      // `cli_adapter_timeout` and `cli_stall_timeout` are not emitted. Do not
      // treat them as retryable. `runtime_timeout` and `runtime_stall_timeout`
      // are what a host daemon reports for those failures.
      expect(isRetryableRunErrorCode("cli_adapter_timeout")).toBe(false);
      expect(isRetryableRunErrorCode("cli_stall_timeout")).toBe(false);
      expect(isRetryableRunErrorCode("runtime_timeout")).toBe(true);
      expect(isRetryableRunErrorCode("runtime_stall_timeout")).toBe(true);
      // A runtime that ran and exited non-zero reached a verdict; retrying it
      // repeats the same work for the same answer.
      expect(isRetryableRunErrorCode("runtime_nonzero_exit")).toBe(false);
    });
  });
});

/**
 * `run_events.event_type` is CHECK-constrained, and every writer goes through a
 * best-effort append that swallows the rejection. An event type added in code
 * but not in the constraint never exists, and nothing fails. `egress_refused`
 * has to be in the constraint: the host enforces the refusal, and this event
 * is what explains a 403. Do not rely on the append to surface a missing type.
 */
const schema = readFileSync(join(import.meta.dirname, "..", "src", "db", "schema", "runs.ts"), "utf8");
const constraint = schema.slice(schema.indexOf('check("ck_run_events_event_type"'));

/** Every event type the server writes, gathered from the code that writes them. */
function writtenEventTypes(): string[] {
  const source = ["orchestrationService.ts", "finalizationService.ts"]
    .map((name) => readFileSync(join(import.meta.dirname, "..", "src", "modules", "runs", name), "utf8"))
    .join("\n");
  return [...new Set([...source.matchAll(/event_type:\s*"([a-z_]+)"/g)].map((match) => match[1]!))];
}

describe("every Run event the server writes is one the table allows", () => {
  it("names egress_refused, the one this test was written for", () => {
    expect(writtenEventTypes()).toContain("egress_refused");
    expect(constraint).toContain("'egress_refused'");
  });

  it("leaves no written event type outside the constraint", () => {
    const missing = writtenEventTypes().filter((type) => !constraint.includes(`'${type}'`));
    expect(missing).toEqual([]);
  });
});

describe("run detail withholding", () => {
  const step = {
    id: "step-1", space_id: "space-1", run_id: "run-1", attempt_number: 1, parent_step_id: null,
    actor_id: null, step_index: 0, step_type: "model_call", status: "succeeded", title: "Call model",
    project_folder_id: null, session_id: null, task_id: null, artifact_id: null, proposal_id: null,
    started_at: null, ended_at: null, input_summary: "SECRET INPUT", output_summary: "SECRET OUTPUT",
    error_type: null, error_message: "SECRET ERROR", metadata_json: { secret: true },
    created_at: "2026-09-11T00:00:00.000Z", updated_at: "2026-09-11T00:00:00.000Z",
  } as unknown as Parameters<typeof runStepToOut>[0];
  const event = {
    id: "event-1", space_id: "space-1", run_id: "run-1", attempt_number: 1, step_id: null, actor_id: null,
    event_index: 0, event_type: "model_output", status: "succeeded", summary: "SECRET SUMMARY",
    error_code: null, error_message: "SECRET ERROR", project_folder_id: null, artifact_id: null,
    proposal_id: null, data_exposure_level: null, trust_level: null, metadata_json: { secret: true },
    created_at: "2026-09-11T00:00:00.000Z",
  } as unknown as Parameters<typeof runEventToOut>[0];

  it("keeps timelines and outcomes but withholds output-derived text from a summary viewer", () => {
    expect(runStepToOut(step, "summary")).toMatchObject({
      status: "succeeded", title: "Call model", input_summary: null, output_summary: null,
      error_message: null, metadata_json: {},
    });
    expect(runEventToOut(event, "summary")).toMatchObject({
      event_type: "model_output", summary: null, error_message: null, metadata_json: null,
    });
    expect(runAttemptToOut({ error_json: { secret: true } } as never, "summary")).toMatchObject({ error_json: null });
    expect(runSupervisorDecisionToOut({ metadata_json: { secret: true } }, "summary")).toMatchObject({ metadata_json: null });
    expect(runEvaluationToOut({ outcome_status: "ok", notes: "SECRET", evidence_json: {}, rule_trace_json: {} } as never, "summary"))
      .toMatchObject({ outcome_status: "ok", notes: null, evidence_json: null, rule_trace_json: null });
    expect(runFinalizationToOut({ status: "done", error_json: {}, metadata_json: {}, skipped_reasons_json: {} } as never, "summary"))
      .toMatchObject({ status: "done", error_json: null, metadata_json: null, skipped_reasons_json: null });
    expect(verificationResultToOut({ status: "passed", summary: "SECRET", details_json: {}, evidence_refs_json: [] } as never, "summary"))
      .toMatchObject({ status: "passed", summary: null, details_json: null, evidence_refs_json: null });
  });

  it("serves the same records whole at full", () => {
    expect(runStepToOut(step, "full")).toMatchObject({ output_summary: "SECRET OUTPUT", metadata_json: { secret: true } });
    expect(runEventToOut(event, "full")).toMatchObject({ summary: "SECRET SUMMARY" });
  });
});

describe("agent_run post-run steps", () => {
  it("run once settlement is merely owed, and wait on any other finalization failure", () => {
    // Settlement owed: the evaluation is durable and the sweep finishes the
    // reconcilers; the thread outcome, chat turn and domain reconcilers still
    // happen now, once, and the succeeded Run's job does not fail.
    expect(finalizedForPostRun({ status: "failed", error_code: "settlement_pending" })).toBe(true);
    expect(finalizedForPostRun({ status: "succeeded" })).toBe(true);
    // A real failure stops before them; the job's retry runs them.
    expect(finalizedForPostRun({ status: "failed", error_code: "finalization_failed" })).toBe(false);
  });
});

describe("runTimeLimitDb", () => {
  // An explicitly set limit stops the Run end to end: the stop reaches the
  // runtime, and the durable Run row ends failed with `run_timed_out`
  // rather than staying running behind renewed leases.
  const db = useTestDatabase(`${import.meta.filename}#runTimeLimitDb`);

  it("settles a Run that reaches its contract time limit as failed run_timed_out and releases its execution lock", async () => {
    if (!db.available) return;
    const space = randomUUID();
    const owner = randomUUID();
    const runId = randomUUID();
    const agent = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID() });
    await seedRun(db.pool, { id: runId, space, owner, agent, version: randomUUID() });
    // A conversation's managed workspace on the built-in host.
    const workspace = { kind: "managed", agent_id: agent, container: { kind: "conversation", conversation_id: randomUUID() } };
    await db.pool.query(
      `UPDATE runs SET status = 'queued', started_at = NULL, ended_at = NULL, prompt = 'Work for a long time',
              instructed_by_user_id = $2, contract_snapshot_json = $3::jsonb,
              runtime_profile_snapshot_json = runtime_profile_snapshot_json || $4::jsonb
        WHERE id = $1`,
      [runId, owner, JSON.stringify({ max_duration_seconds: 0.05 }), JSON.stringify({ workspace })],
    );
    const processes = new LocalCliProcessRegistry();
    const stops: string[] = [];
    const executor: CliCommandExecutor = {
      runCommand(input) {
        // A runtime that would work forever; only the stop path ends it.
        return new Promise((resolve) => {
          input.process_registry?.registerRemote?.(
            input.run_id,
            () => {
              stops.push("terminate");
              input.process_registry?.deregister(input.run_id);
              resolve({ returncode: 143, stdout: "", stderr: "terminated", timed_out: false });
            },
            () => { stops.push("force"); },
          );
        });
      },
    };
    const service = new RunOrchestrationService(
      loadConfig({ SERVER_INTERNAL_TOKEN: "internal-token", RAINVER_HOME: join(tmpdir(), "rainver-run-time-limit-home") }),
      new PgRunRepository(db.pool),
      {
        policyEnforcer: async () => ({ status: "allow" }),
        processRegistry: processes,
        builtinHostResolver: async () => "host-builtin",
        hostKindResolver: async () => ({ hostKind: "server" as const, hostId: "host-builtin", workspaceLocationId: "location-1" }),
        hostCli: {
          executor,
          bindings: {
            ...NO_PROVIDER_BINDINGS,
            async profileScope(run: { agent_id: string | null }) {
              return { agent_id: run.agent_id!, container_kind: "conversation" as const, container_id: randomUUID() };
            },
          },
        },
        runtimeContextGateway: {
          async prepareInvocation() {
            return {
              id: "delivery-1", invocation_id: runId, delivery_kind: "agent_task", runtime_key: "codex_cli",
              provider_id: null, model: null, renderer_version: "acp.v1",
              planned_items: [{ item_id: "user-item", semantic_role: "user_input", required: true }],
              message_blocks: [{ semantic_role: "user_input", content: "Work for a long time", source_item_ids: ["user-item"] }],
              control_ref: { type: "execution_control_snapshot", id: "control-1" }, sandbox_ref: null, tool_grant_refs: [],
              output_contract_ref: null, expected_prompt_tokens: 4, context_estimate: { current_input: 4 }, max_output_tokens: null,
              snapshot_draft_ref: { type: "invocation_snapshot", id: "snapshot-1" },
              audit_refs: { delivery_id: "delivery-1", invocation_snapshot_id: "snapshot-1", execution_control_snapshot_id: "control-1", usage_source_id: randomUUID() },
            };
          },
          async acknowledgeDelivery() { return {}; },
          async finalizeInvocation() { return {}; },
        } as never,
        workContextResolver: async (run) => ({
          workContextScopeId: run.id,
          workContextSetupRef: { type: "work_context_setup", id: "setup-1", version: "1" },
          projectId: run.project_id, projectFolderId: run.project_folder_id, agentId: run.agent_id,
          runtimeProfileId: run.runtime_profile_id ?? null, projectBriefRef: null, projectInstructionRef: null,
        }),
        executionControlSnapshotWriter: async () => ({ id: "control-1" }) as never,
      },
    );

    const outcome = await service.executeRun({
      run_id: runId, space_id: space, worker_id: "worker-1", command_source: "job",
    });
    expect(outcome).toMatchObject({ status: "failed", error_code: "run_timed_out" });

    expect(stops).toEqual(["terminate"]);
    const stored = await db.pool.query<{ status: string; error_json: Record<string, unknown>; ended_at: string | null }>(
      "SELECT status, error_json, ended_at FROM runs WHERE id = $1",
      [runId],
    );
    expect(stored.rows[0]).toMatchObject({
      status: "failed",
      error_json: { error_code: "run_timed_out", error_text: expect.stringMatching(/time limit/) },
    });
    expect(stored.rows[0]!.ended_at).not.toBeNull();
    const locks = await db.pool.query("SELECT 1 FROM run_execution_locks WHERE run_id = $1", [runId]);
    expect(locks.rows).toHaveLength(0);
  });
});

describe("what a sibling Agent is told this Run was asked", () => {
  // A sibling receives the assigned task, excluding the other Agent's identity and memories.
  const ROOM_TURN = {
    prompt: "[What you have learned about yourself]\nI answer briefly.\n\n[Assigned task]\nCompare the vendors",
    model_override_json: { chat_turn: { schema_version: "chat_turn.v1", assigned_task: "Compare the vendors" } },
  };

  it("gives the task, never the prompt that carries another Agent's identity", () => {
    expect(runAssignedTask(ROOM_TURN)).toBe("Compare the vendors");
    expect(runAssignedTask(ROOM_TURN)).not.toContain("I answer briefly.");
  });

  it("falls back to the prompt for a Run that was asked one thing", () => {
    // An Automation or an evolution run has no assembled prompt to separate
    // from: what it was asked *is* its prompt.
    expect(runAssignedTask({ prompt: "Run the weekly digest", model_override_json: null }))
      .toBe("Run the weekly digest");
    expect(runAssignedTask({ prompt: null, model_override_json: null })).toBeNull();
  });
});

describe("runRecoveryLoop", () => {
  afterEach(() => vi.useRealTimers());

  it("skips a recovery pass that has not started when shutdown begins", async () => {
    vi.useFakeTimers();
    const recover = vi.fn().mockResolvedValue(undefined);
    const reportStall = vi.fn();
    const recovery = new RunRecoveryLoop(recover, 100, vi.fn(), { afterMs: 1_000, report: reportStall });
    recovery.start();
    await recovery.stop();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(recover).not.toHaveBeenCalled();
    expect(reportStall).not.toHaveBeenCalled();
    expect(recovery.lastCompletedAt).toBeNull();
  });

  it("keeps business lanes available while exactly one recovery pass is blocked", async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const recover = vi.fn(() => blocked);
    const errors = vi.fn();
    const recovery = new RunRecoveryLoop(recover, 1, errors);
    recovery.start();
    let completed = 0;
    const worker = { processOne: async () => {
      completed += 1;
      return { status: "completed" as const, job_id: String(completed) };
    } };
    await runJobWorkerPool([worker, worker], {
      stopped: () => completed >= 8,
      pollIntervalMs: 1,
      postWakeRecheckMs: 1,
    });
    expect(completed).toBeGreaterThanOrEqual(8);
    expect(recover).toHaveBeenCalledOnce();
    let stopped = false;
    const stopping = recovery.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    recovery.start();
    expect(recover).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
  });

  it("retries failed recovery after its interval without overlapping passes", async () => {
    vi.useFakeTimers();
    const recover = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValue(undefined);
    const errors = vi.fn();
    const recovery = new RunRecoveryLoop(recover, 100, errors);
    recovery.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveBeenCalledOnce();
    expect(recovery.lastCompletedAt).toBeNull();
    recovery.start();
    expect(recover).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(0);
    expect(recover).toHaveBeenCalledTimes(2);
    expect(recovery.lastCompletedAt).not.toBeNull();
    await recovery.stop();
  });

  it("isolates a failing recovery step and a failing Run so the rest of the pass still runs", async () => {
    const calls: string[] = [];
    const runs = {
      listCancellingRunsWithoutCanceller: async () => { calls.push("cancellation"); throw new Error("cancellation query failed"); },
      recoverStaleRuns: async () => { calls.push("stale"); return 0; },
      listOrphanedRunIds: async () => { calls.push("orphaned"); return [{ id: "bad", space_id: "s" }, { id: "good", space_id: "s" }]; },
      getRun: async (_space: string, id: string) => { calls.push(`get:${id}`); if (id === "bad") throw new Error("row unreadable"); return null; },
      listTerminalChatRunsAwaitingCompletion: async () => { calls.push("chat"); return [{ id: "bad", space_id: "s" }, { id: "good", space_id: "s" }]; },
      listWaitingRoomChatRunsAwaitingReply: async () => { calls.push("waiting"); return [{ id: "bad", space_id: "s" }, { id: "good", space_id: "s" }]; },
      listTaskRunsAwaitingFinalization: async () => { calls.push("task"); return [{ id: "bad", space_id: "s" }, { id: "good", space_id: "s" }]; },
      listUnsettledFinalizations: async () => { calls.push("settlement"); return [{ run_id: "bad", space_id: "s" }, { run_id: "good", space_id: "s" }]; },
    } as unknown as PgRunRepository;
    const warnings: string[] = [];
    await new RunRecoveryService(runtimeConfig(loadConfig({ SERVER_DATABASE_URL: "postgresql://server@localhost:5432/rainver" })), runs, {
      discussions: { recoverUnadvancedWaves: async () => { calls.push("room waves"); } },
      experiments: { listRunsAwaitingFinalization: async () => { calls.push("experiments"); return []; } },
    })
      .recover({ warn: message => warnings.push(message) });
    expect(calls).toEqual(["cancellation", "stale", "orphaned", "get:bad", "get:good",
      "chat", "get:bad", "get:good", "waiting", "get:bad", "get:good",
      "room waves", "task", "get:bad", "get:good", "experiments", "settlement", "get:bad", "get:good"]);
    expect(warnings).toEqual([
      expect.stringContaining("recovery step cancellation_intent failed: cancellation query failed"),
      expect.stringContaining("orphaned Run bad finalization failed: row unreadable"),
      expect.stringContaining("chat Run bad completion deferred: row unreadable"),
      expect.stringContaining("waiting Room Run bad reply deferred: row unreadable"),
      expect.stringContaining("Task Run bad finalization deferred: row unreadable"),
      expect.stringContaining("Run bad recovery failed: row unreadable"),
    ]);
  });

  it("continues Run recovery beyond a full page of unreadable Runs and then wraps", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `old-${index}`, space_id: "s", created_at: "2026-01-01T00:00:00Z",
    }));
    const later = { id: "later", space_id: "s", created_at: "2026-01-02T00:00:00Z" };
    const list = () => vi.fn(async (_limit: number, after: unknown) => after ? [later] : firstPage);
    using enqueue = vi.spyOn(PgJobQueueRepository.prototype, "ensureRunCancellationJob")
      .mockRejectedValue(new Error("Job write unavailable"));
    const cancellations = vi.fn(async (_limit: number, after: unknown) => after ? [later] : firstPage);
    const orphaned = list();
    const tasks = list();
    const waiting = list();
    const settlementPage = firstPage.slice(0, 50).map(row => ({ ...row, run_id: row.id }));
    const settlements = vi.fn(async (_limit: number, after: unknown) =>
      after ? [{ ...later, run_id: later.id }] : settlementPage);
    const getRun = vi.fn(async (_space: string, id: string) => {
      if (id !== later.id) throw new Error("row unreadable");
      return null;
    });
    const runs = {
      listOrphanedRunIds: orphaned, listTaskRunsAwaitingFinalization: tasks, getRun,
      listCancellingRunsWithoutCanceller: cancellations, recoverStaleRuns: async () => 0,
      listTerminalChatRunsAwaitingCompletion: async () => [],
      listWaitingRoomChatRunsAwaitingReply: waiting,
      listUnsettledFinalizations: settlements,
    } as unknown as PgRunRepository;
    const recovery = new RunRecoveryService(runtimeConfig(loadConfig({ SERVER_DATABASE_URL: "postgresql://server@localhost:5432/rainver" })), runs, {
      discussions: { recoverUnadvancedWaves: async () => {} },
      experiments: { listRunsAwaitingFinalization: async () => [] },
    });
    await recovery.recover();
    await recovery.recover();
    expect(getRun.mock.calls.filter(([, id]) => id === later.id)).toHaveLength(4);
    await recovery.recover();
    const expected = [[100, null], [100, firstPage.at(-1)], [100, null]];
    expect(cancellations.mock.calls).toEqual(expected);
    expect(enqueue).toHaveBeenCalledWith("s", later.id);
    expect(orphaned.mock.calls).toEqual(expected);
    expect(tasks.mock.calls).toEqual(expected);
    expect(waiting.mock.calls).toEqual(expected);
    expect(settlements.mock.calls).toEqual([[50, null], [50, settlementPage.at(-1)], [50, null]]);
  });

  it("reports a stalled pass once and starts no second pass beside it", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const recover = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const stalls: number[] = [];
    const recovery = new RunRecoveryLoop(recover, 100, vi.fn(), { afterMs: 1_000, report: ms => stalls.push(ms) });
    recovery.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stalls).toEqual([1_000]);
    expect(recover).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(recover).toHaveBeenCalledTimes(2);
    release();
    await recovery.stop();
    expect(stalls).toEqual([1_000]);
  });
});
