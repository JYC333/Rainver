import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SystemActionDefinition,
  SystemActionId,
} from "@rainver/protocol";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";

const registryState = vi.hoisted(() => ({
  registry: new Map<SystemActionId, SystemActionDefinition>(),
}));

vi.mock("../src/modules/systemActions/registry.js", () => ({
  loadSystemActionRegistry: async () => registryState.registry,
}));

import * as protocol from "@rainver/protocol";
import type { CanonicalToolCall } from "@rainver/protocol";
import { SystemActionDispatcher } from "../src/modules/systemActions/systemActionDispatcher.js";

describe("SystemActionDispatcher ACP tool projection", () => {
  beforeEach(async () => {
    const research = protocol.SYSTEM_ACTION_REGISTRY.find(
      (definition) => definition.id === "research.start_acquisition",
    )!;
    registryState.registry = new Map([[research.id as SystemActionId, {
      ...research,
      side_effects: "proposal",
      proposal_type: "test_research_proposal",
      grantable: true,
    }]]);
  });

  function testRun(): AgentRunRecord {
    return {
      id: "run-research-1",
      space_id: "space-1",
      agent_id: "agent-1",
      agent_version_id: "version-1",
      execution_kind: "agent",
      runtime_key: "opencode",
      run_type: "agent",
      status: "running",
      mode: "live",
      prompt: "Start research.",
      instruction: "Start research.",
      project_folder_id: null,
      session_id: null,
      parent_run_id: null,
      root_run_id: null,
      run_group_id: null,
      delegation_id: null,
      project_id: "project-1",
      scheduled_at: null,
      capability_id: null,
      capabilities_json: ["research.start_acquisition"],
      model_provider_id: "provider-1",
      model_override_json: null,
      runtime_profile_snapshot_json: {},
      required_sandbox_level: "none",
      trigger_origin: "manual",
      instructed_by_user_id: "user-1",
      instructed_by_agent_id: null,
      error_message: null,
      error_json: null,
      output_json: null,
      started_at: null,
      ended_at: null,
      created_at: "2026-08-24T00:00:00.000Z",
      updated_at: "2026-08-24T00:00:00.000Z",
      visibility: "space_shared",
      permission_snapshot_json: {
        tool_grants: [{ action_id: "research.start_acquisition" }],
      },
    } as AgentRunRecord;
  }

  it("exposes only granted research actions as ACP tool definitions", async () => {
    const run = testRun();

    const dispatcher = await SystemActionDispatcher.create(
      loadConfig({}),
      run
    );

    expect(dispatcher.researchDefinitions.map((tool) => tool.name)).toEqual(["research.start_acquisition"]);
  });

  it("keys each agent.delegate call by its own call id, in the policy check and the delegation alike", async () => {
    const delegate = protocol.SYSTEM_ACTION_REGISTRY.find((definition) => definition.id === "agent.delegate")!;
    registryState.registry = new Map([[delegate.id as SystemActionId, delegate]]);
    const run = {
      ...testRun(),
      run_group_id: "group-1",
      root_run_id: "run-root",
      capabilities_json: [],
      permission_snapshot_json: { tool_grants: [{ action_id: "agent.delegate" }] },
    } as AgentRunRecord;
    const preflighted: Array<string | null | undefined> = [];
    const spawned: Array<string | null | undefined> = [];
    const dispatcher = await SystemActionDispatcher.create(loadConfig({}), run, {
      actionEventSink: async () => {},
      agentDelegationTools: {
        targets: [{ agent_id: "agent-2", name: "Reviewer", role: "worker", capabilities_json: {} }],
        service: {
          async spawnChildRun() {
            throw new Error("the gateway path spawns with its preflighted decision");
          },
          async preflightSpawnChildRunPolicy(_identity, input) {
            preflighted.push(input.tool_call_id);
            return { status: "allow", policy_decision_record_id: "decision-1" };
          },
          async spawnChildRunAuthorized(_identity, input) {
            spawned.push(input.tool_call_id);
            return {
              delegation: { id: `delegation-${input.tool_call_id}`, status: "queued" },
              child_run_id: `child-${input.tool_call_id}`,
              policy_decision_record_id: "decision-1",
            } as never;
          },
        },
      },
    });

    for (const id of ["call-1", "call-2"]) {
      await dispatcher.dispatch({
        id,
        name: "agent.delegate",
        arguments_json: JSON.stringify({ workspace_access: "write" as const, target_agent_id: "agent-2", instruction: `Task for ${id}` }),
      });
    }

    expect(preflighted).toEqual(["call-1", "call-2"]);
    expect(spawned).toEqual(["call-1", "call-2"]);
  });

  it("does not add Room cancellation to old Run tool snapshots", async () => {
    const definitions = protocol.SYSTEM_ACTION_REGISTRY.filter(action => ["agent.list_runs", "agent.cancel_run"].includes(action.id));
    registryState.registry = new Map(definitions.map(action => [action.id as SystemActionId, action]));
    const base = { ...testRun(), run_group_id: "group-1", root_run_id: "root-1" };
    for (const granted of [false, true]) {
      const dispatcher = await SystemActionDispatcher.create(loadConfig({}), {
        ...base, permission_snapshot_json: { tool_grants: granted ? definitions.map(action => ({ action_id: action.id })) : [] },
      }, { actionEventSink: async () => {}, agentDelegationTools: {
        targets: [], service: { async spawnChildRun() { throw new Error("No spawn in projection test"); } },
      } });
      expect(dispatcher.listGrantedDefinitions().map(action => action.name)).toEqual(granted ? ["agent.list_runs", "agent.cancel_run"] : []);
      if (!granted) expect((await dispatcher.dispatch({ id: "denied", name: "agent.cancel_run", arguments_json: JSON.stringify({ run_id: "old-run", reason: "Stop" }) })).modelResult).toMatchObject({ ok: false, error_code: "system_action_not_granted" });
    }
  });

  it("records a failed action_completed event when a Run calls a tool it was never granted", async () => {
    // Do not omit the event. `governedToolDegradation` sees nothing and a Run that
    // asked for a tool it never held finishes clean.
    const events: Array<{
      eventType: string;
      call: CanonicalToolCall;
      metadata?: Record<string, unknown>;
    }> = [];

    const dispatcher = await SystemActionDispatcher.create(loadConfig({}), testRun(), {
      actionEventSink: async (eventType, call, metadata) => {
        events.push({ eventType, call, metadata });
      },
    });

    const result = await dispatcher.dispatch({
      id: "call-ungranted-1",
      name: "memory.propose",
      arguments_json: "{}",
    });

    expect(result.modelResult).toMatchObject({
      ok: false,
      tool: "memory.propose",
      error_code: "system_action_not_granted",
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "action_completed",
      // `defaultActionEventSink` derives `status: "failed"` from `ok === false`
      // and `metadata_json.action_id` from the call name, which is exactly what
      // `governedToolDegradation` reads back.
      call: { id: "call-ungranted-1", name: "memory.propose" },
      metadata: { ok: false, error_code: "system_action_not_granted" },
    });
  });
});
