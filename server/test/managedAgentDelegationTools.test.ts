import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { Pool } from "../src/db/pool.js";
import {
  resolveAgentDelegationToolBinding,
  runAgentRoomToolCall,
} from "../src/modules/runs/managedAgentDelegationTools.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import { CollaborationBudgetSchema } from "../src/modules/agentGroups/collaborationBudgetRepository.js";

function run(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run-manager-turn",
    space_id: "space-1",
    agent_id: "agent-manager",
    agent_version_id: "version-manager",
    runtime_profile_id: "profile-manager",
    execution_kind: "agent",
    run_type: "agent",
    status: "running",
    mode: "live",
    prompt: "Ask two reviewers.",
    instruction: "Coordinate review work.",
    project_folder_id: null,
    session_id: null,
    parent_run_id: "run-root",
    root_run_id: "run-root",
    run_group_id: "group-1",
    delegation_id: null,
    project_id: null,
    scheduled_at: null,
    runtime_key: "codex_cli",
    capability_id: null,
    capabilities_json: [],
    model_provider_id: null,
    model_override_json: null,
    runtime_profile_snapshot_json: { runtime_key: "codex_cli", backend_mode: "runtime_native" },
    required_sandbox_level: "none",
    trigger_origin: "manual",
    instructed_by_user_id: "user-1",
    instructed_by_agent_id: null,
    error_message: null,
    error_json: null,
    output_json: null,
    started_at: "2026-07-05T00:00:00.000Z",
    ended_at: null,
    created_at: "2026-07-05T00:00:00.000Z",
    updated_at: "2026-07-05T00:00:00.000Z",
    visibility: "space_shared",
    ...overrides,
  };
}

const config = loadConfig({ SERVER_DATABASE_URL: "postgresql://server@db:5432/rainver" });

describe("ACP agent delegation tools", () => {
  it("advertises task collaboration for every available specialist without a numeric participant cap", async () => {
    const targets = ["implementer", "reviewer-a", "reviewer-b"].map((name) => ({ agent_id: name, name, role: "worker" }));
    const binding = await resolveAgentDelegationToolBinding(config, run(), {
      targets,
      service: { async spawnChildRun() { throw new Error("Contract inspection must not dispatch a Run"); } },
    });
    expect(binding?.toolDefinitions[0]?.input_schema).toMatchObject({
      properties: {
        budget: { properties: { collaboration: { properties: { participant_agent_ids: { minItems: 1 } } } } },
      },
    });
    const schema = binding!.toolDefinitions[0]!.input_schema as {
      properties: { budget: { properties: { collaboration: { properties: { participant_agent_ids: Record<string, unknown> } } } } };
    };
    expect(schema.properties.budget.properties.collaboration.properties.participant_agent_ids).not.toHaveProperty("maxItems");
    const bounds = { task_id: "implementation-task", participant_agent_ids: targets.map((target) => target.agent_id) };
    expect(CollaborationBudgetSchema.parse(bounds)).toEqual(bounds);
    // A mode, a cap or a reminder request is not a declaration: it is refused, never converted.
    for (const legacy of [{ max_delegations: 20 }, { mode: "reminder" }, { mode: "finite", max_delegations: 5 }, { reminder_requested: true }]) {
      expect(CollaborationBudgetSchema.safeParse({ ...bounds, ...legacy }).success).toBe(false);
    }
    const collaborationSchema = schema.properties.budget.properties.collaboration as { properties: Record<string, unknown>; additionalProperties?: unknown };
    expect(Object.keys(collaborationSchema.properties).sort()).toEqual(["participant_agent_ids", "task_id"]);
    expect(collaborationSchema.additionalProperties).toBe(false);
    expect(CollaborationBudgetSchema.safeParse({ ...bounds, participant_agent_ids: [] }).success).toBe(false);
    expect(CollaborationBudgetSchema.safeParse({ ...bounds, participant_agent_ids: ["implementer", "implementer"] }).success).toBe(false);
  });

  it("dispatches auditable child-run requests as bounded tool calls", async () => {
    const spawnCalls: unknown[] = [];
    const managerRun = run();
    const binding = await resolveAgentDelegationToolBinding(config, managerRun, {
      targets: [
        { agent_id: "agent-reviewer-a", name: "Reviewer A", role: "worker", capabilities_json: { capabilities: ["code_review"] } },
        { agent_id: "agent-reviewer-b", name: "Reviewer B", role: "worker", capabilities_json: { capabilities: ["test_review"] } },
      ],
      service: {
        async spawnChildRun(identity, input) {
          spawnCalls.push({ identity, input });
          const suffix = input.target_agent_id.endsWith("a") ? "a" : "b";
          return {
            delegation: {
              id: `delegation-${suffix}`,
              space_id: input.space_id,
              group_id: input.group_id,
              parent_run_id: input.parent_run_id,
              child_run_id: `run-child-${suffix}`,
              request_message_id: null,
              requesting_agent_id: input.requesting_agent_id,
              target_agent_id: input.target_agent_id,
              requested_by_user_id: identity.userId,
              policy_decision_record_id: `policy-${suffix}`,
              status: "queued",
              instruction: input.instruction,
              reason: input.reason ?? null,
              budget_json: input.budget_json ?? null,
              context_policy_json: input.context_policy_json ?? null,
              result_summary: null,
              tool_call_id: null,
              created_at: "2026-07-05T00:00:00.000Z",
              updated_at: "2026-07-05T00:00:00.000Z",
              completed_at: null,
            },
            child_run_id: `run-child-${suffix}`,
            policy_decision_record_id: `policy-${suffix}`,
          };
        },
      },
    });

    expect(binding?.toolDefinitions[0]?.input_schema).toMatchObject({
      properties: {
        target_agent_id: { enum: ["agent-reviewer-a", "agent-reviewer-b"] },
        review: { properties: { previous_run_id: { type: "string" } } },
        continuation: { properties: { previous_run_id: { type: "string" } } },
      },
    });
    expect(binding?.toolDefinitions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "agent.delegate",
        description: expect.stringContaining("Do not simulate the target agent's result"),
      }),
      expect.objectContaining({
        name: "agent.wait_for_results",
        description: expect.stringContaining("Use scope=own_delegations"),
      }),
    ]));
    const results = await Promise.all(["a", "b"].map((suffix) => runAgentRoomToolCall({
      id: `tool-call-${suffix}`,
      name: "agent.delegate",
      arguments_json: JSON.stringify({ workspace_access: "read",
        target_agent_id: `agent-reviewer-${suffix}`,
        instruction: suffix === "a" ? "Recheck the previous review's findings." : "Review independently.",
        review: suffix === "a" ? { previous_run_id: "previous-review" } : {},
      }),
    }, binding!, managerRun)));

    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]).toMatchObject({
      identity: { spaceId: "space-1", userId: "user-1" },
      input: { parent_run_id: "run-manager-turn", root_run_id: "run-root", target_agent_id: "agent-reviewer-a", workspace_access: "read", review: { previous_run_id: "previous-review" } },
    });
    expect(spawnCalls[1]).toMatchObject({ input: { target_agent_id: "agent-reviewer-b", review: {} } });
    expect(results.map((result) => result.modelResult)).toEqual(expect.arrayContaining([
      expect.objectContaining({ ok: true, target_agent_id: "agent-reviewer-a", child_run_id: "run-child-a", workspace_access: "read", workspace_concurrency: "shared_read" }),
      expect.objectContaining({ ok: true, target_agent_id: "agent-reviewer-b", child_run_id: "run-child-b" }),
    ]));
  });

  it("requires an explicit workspace contract before dispatch, even when the instruction says read only", async () => {
    let calls = 0;
    const binding = (await resolveAgentDelegationToolBinding(config, run(), {
      targets: [{ agent_id: "reviewer", name: "Reviewer", role: "worker" }],
      service: { async spawnChildRun() { calls++; throw new Error("Must not dispatch invalid contracts"); } },
    }))!;
    expect(binding.toolDefinitions[0]!.input_schema).toMatchObject({ required: expect.arrayContaining(["workspace_access"]) });
    for (const workspace_access of [undefined, null, "admin"]) {
      const result = await runAgentRoomToolCall({ id: "invalid-contract", name: "agent.delegate",
        arguments_json: JSON.stringify({ target_agent_id: "reviewer", instruction: "Read only; do not edit.", workspace_access }),
      }, binding, run());
      expect(result.modelResult).toMatchObject({ ok: false, error: expect.stringContaining("workspace_access") });
    }
    expect(calls).toBe(0);
  });

  it("returns pending dependency information in one bounded tool result", async () => {
    const managerRun = run();
    const dependencyRun = run({
      id: "run-reviewer",
      agent_id: "agent-reviewer-a",
      agent_name: "Reviewer A",
      status: "running",
      prompt: "Answer 1+1.",
    });
    const queriedRunIds: unknown[] = [];
    let parkedSqlSeen = false;
    const pool = {
      async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
        if (sql.includes("SELECT output_json FROM runs")) return { rows: [{ output_json: null }] as Row[], rowCount: 1 };
        if (sql.includes("SELECT id, status") && sql.includes("FOR UPDATE")) {
          return { rows: [{ id: "run-reviewer", status: "running" }] as Row[], rowCount: 1 };
        }
        if (sql.includes("SELECT status, run_group_id")) {
          return { rows: [{ status: "running", run_group_id: "group-1" }] as Row[], rowCount: 1 };
        }
        if (sql.includes("FROM run_attempts") && sql.includes("FOR UPDATE")) {
          return { rows: [{ id: "attempt-manager" }] as Row[], rowCount: 1 };
        }
        if (sql.includes("WITH RECURSIVE waits")) {
          return { rows: [{ waits_on_waiter: false }] as Row[], rowCount: 1 };
        }
        if (sql.includes("WITH parked AS")) {
          parkedSqlSeen = true;
          return { rows: [{ id: managerRun.id }] as Row[], rowCount: 1 };
        }
        if (sql.includes("FROM runs r") && sql.includes("WHERE r.space_id = $1 AND r.id = $2")) {
          queriedRunIds.push(params[1]);
          const row = params[1] === "run-reviewer" ? dependencyRun : null;
          return { rows: row ? [row as Row] : [], rowCount: row ? 1 : 0 };
        }
        if (sql.includes("WITH scoped_runs AS")) {
          return {
            rows: [{
              agent_run_count: 1,
              completed_agent_run_count: 0,
              input_tokens: null,
              output_tokens: null,
              total_tokens: null,
              estimated_cost_usd: null,
              model_names: [],
            }] as Row[],
            rowCount: 1,
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    } as unknown as Pool;
    const binding = await resolveAgentDelegationToolBinding(config, managerRun, {
      pool,
      targets: [],
      service: { async spawnChildRun() { throw new Error("delegate should not be called"); } },
    });

    expect(binding?.toolDefinitions.map((tool) => tool.name)).toEqual(["agent.wait_for_results", "agent.list_runs", "agent.message_run", "agent.cancel_run"]);
    const invalid = await runAgentRoomToolCall({
      id: "wait-call-invalid",
      name: "agent.wait_for_results",
      arguments_json: JSON.stringify({ scope: "run_ids", run_ids: ["   ", ""] }),
    }, binding!, managerRun);
    expect(invalid.summary).toMatchObject({ ok: false, error_code: "agent_wait_for_results_tool_call_failed" });
    expect(queriedRunIds).toEqual([]);

    const result = await runAgentRoomToolCall({
      id: "wait-call-1",
      name: "agent.wait_for_results",
      arguments_json: JSON.stringify({
        scope: "run_ids",
        run_ids: [" run-reviewer ", "run-reviewer", "   "],
        reason: "  Need reviewer result before summarizing.  ",
        resume_instruction: "  Summarize the reviewer result.  ",
      }),
    }, binding!, managerRun);
    expect(result.modelResult).toMatchObject({
      status: "waiting",
      scope: "run_ids",
      depends_on_run_ids: ["run-reviewer"],
      pending_run_ids: ["run-reviewer"],
      reason: "Need reviewer result before summarizing.",
      resume_instruction: "Summarize the reviewer result.",
    });
    expect(result.summary).toMatchObject({ tool_name: "agent.wait_for_results", ok: true, status: "waiting" });
    expect(queriedRunIds).toEqual(["run-reviewer"]);
    // `waiting` is a claim about a durable transition, not about this reply:
    // the park write is what the Run resumes from.
    expect(parkedSqlSeen).toBe(true);
  });

  it("reports a failed park as governed-tool degradation rather than an ordinary tool failure", async () => {
    const managerRun = run();
    const dependencyRun = run({
      id: "run-reviewer",
      agent_id: "agent-reviewer-a",
      agent_name: "Reviewer A",
      status: "running",
      prompt: "Answer 1+1.",
    });
    let parkedSqlSeen = false;
    const pool = {
      async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
        if (sql.includes("SELECT output_json FROM runs")) return { rows: [{ output_json: null }] as Row[], rowCount: 1 };
        if (sql.includes("SELECT id, status") && sql.includes("FOR UPDATE")) {
          return { rows: [{ id: "run-reviewer", status: "running" }] as Row[], rowCount: 1 };
        }
        if (sql.includes("SELECT status, run_group_id")) {
          return { rows: [{ status: "running", run_group_id: "group-1" }] as Row[], rowCount: 1 };
        }
        if (sql.includes("FROM run_attempts") && sql.includes("FOR UPDATE")) {
          return { rows: [{ id: "attempt-manager" }] as Row[], rowCount: 1 };
        }
        if (sql.includes("WITH RECURSIVE waits")) {
          return { rows: [{ waits_on_waiter: false }] as Row[], rowCount: 1 };
        }
        if (sql.includes("WITH parked AS")) {
          parkedSqlSeen = true;
          throw new Error("deadlock detected");
        }
        if (sql.includes("FROM runs r") && sql.includes("WHERE r.space_id = $1 AND r.id = $2")) {
          const row = params[1] === "run-reviewer" ? dependencyRun : null;
          return { rows: row ? [row as Row] : [], rowCount: row ? 1 : 0 };
        }
        if (sql.includes("WITH scoped_runs AS")) {
          return {
            rows: [{
              agent_run_count: 1,
              completed_agent_run_count: 0,
              input_tokens: null,
              output_tokens: null,
              total_tokens: null,
              estimated_cost_usd: null,
              model_names: [],
            }] as Row[],
            rowCount: 1,
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    } as unknown as Pool;
    const binding = await resolveAgentDelegationToolBinding(config, managerRun, {
      pool,
      targets: [],
      service: { async spawnChildRun() { throw new Error("delegate should not be called"); } },
    });

    const result = await runAgentRoomToolCall({
      id: "wait-call-park-failed",
      name: "agent.wait_for_results",
      arguments_json: JSON.stringify({ scope: "run_ids", run_ids: ["run-reviewer"] }),
    }, binding!, managerRun);

    expect(parkedSqlSeen).toBe(true);
    // The Run was never paused, so its dependencies are still unresolved. The
    // `ok: false` summary is what the dispatcher records as a failed
    // `action_completed` Run event, which settles the Run `degraded` instead of
    // letting it answer as though it had waited.
    expect(result.summary).toMatchObject({
      tool_name: "agent.wait_for_results",
      ok: false,
      error_code: "agent_wait_for_results_park_failed",
      depends_on_run_ids: ["run-reviewer"],
    });
    expect(result.modelResult).toMatchObject({ ok: false, status: "park_failed" });
  });
});
