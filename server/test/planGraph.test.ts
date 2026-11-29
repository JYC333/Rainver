import { describe, expect, it } from "vitest";
import {
  PlanGraphError,
  decidePlanApproval,
  evaluatePlanAtomicity,
  materializePlanGraph,
} from "../src/modules/plans/graph.js";
import { verifyIntegrationNode } from "../src/modules/plans/integrationVerification.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";

function definition(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: "workflow_definition.v1",
    workflow_id: "agent-plan-1",
    name: "Agent plan",
    description: "A bounded agent-generated plan",
    input_schema_json: {},
    output_artifact_types: [],
    metadata_json: {
      primary_objective: "Complete the requested work.",
      scope_json: { inputs: ["task context"] },
    },
    nodes: [
      {
        id: "work",
        title: "Do the work",
        depends_on: [],
        capability_id: "work",
        contract_json: { risk_level: "low", max_attempts: 1 },
        metadata_json: { runtime_delegation_allowed: false },
        verification_recipe_refs: ["output-check"],
      },
      {
        id: "integrate",
        title: "Integrate result",
        depends_on: ["work"],
        contract_json: { risk_level: "low" },
        metadata_json: { node_kind: "integration" },
      },
    ],
    ...overrides,
  };
}

describe("agent plan graph", () => {
  it("materializes and validates the execution graph", async () => {
    const graph = await materializePlanGraph(definition());
    expect(graph.roots).toEqual(["work"]);
    expect(graph.leaves).toEqual(["integrate"]);
    expect(graph.depth).toBe(2);
    expect(graph.nodes[1]?.kind).toBe("integration");
  });

  it("uses the deepest dependency when it is not listed first", async () => {
    const [work, integrate] = definition().nodes;
    const graph = await materializePlanGraph(definition({
      nodes: [
        work,
        { ...work, id: "review", depends_on: ["work"] },
        { ...integrate, depends_on: ["work", "review"] },
      ],
    }));
    expect(graph.depth).toBe(3);
  });

  it("rejects unknown dependencies, duplicate ids, cycles, and excessive depth", async () => {
    await expect(materializePlanGraph(definition({
      nodes: [{ ...definition().nodes[0], depends_on: ["missing"] }],
    }))).rejects.toThrow();
    await expect(materializePlanGraph(definition({
      nodes: [definition().nodes[0], { ...definition().nodes[1], id: "work" }],
    }))).rejects.toThrow();
    await expect(materializePlanGraph(definition({
      nodes: [
        { ...definition().nodes[0], depends_on: ["integrate"] },
        definition().nodes[1],
      ],
    }))).rejects.toThrow();
    const nodes = Array.from({ length: 4 }, (_, index) => ({
      id: `layer-${index}`,
      title: `Layer ${index}`,
      depends_on: index === 0 ? [] : [`layer-${index - 1}`],
      capability_id: `capability-${index}`,
      contract_json: { risk_level: "low", max_attempts: 1 },
      metadata_json: { runtime_delegation_allowed: false },
      verification_recipe_refs: ["output-check"],
    }));
    const graph = materializePlanGraph(definition({ nodes }));
    await expect(graph).rejects.toBeInstanceOf(PlanGraphError);
    await expect(graph).rejects.toMatchObject({ code: "plan_depth_exceeded" });
  });

  it("requires review when the plan is not safely auto-approvable", async () => {
    const graph = await materializePlanGraph(definition({
      metadata_json: {},
      nodes: [{
        id: "work",
        title: "Work",
        depends_on: [],
        capability_id: "work",
        contract_json: { risk_level: "high" },
        metadata_json: {},
      }],
    }));
    const decision = decidePlanApproval(graph, { budgetCap: null });
    expect(decision.mode).toBe("proposal_required");
    expect(decision.reasons).toEqual(expect.arrayContaining([
      "budget_cap_not_declared",
      "node_work_risk_is_high",
      "primary_objective_not_declared",
      "execution_scope_not_declared",
    ]));
    expect(evaluatePlanAtomicity(graph).valid).toBe(false);
  });

  it.each([
    { costs: [null, null], global: null, expected: null, exceeds: false },
    { costs: [null, null], global: 5, expected: 5, exceeds: false },
    { costs: [0, null], global: null, expected: 0, exceeds: false },
    { costs: [3, 4], global: 5, expected: 7, exceeds: false },
    { costs: [3, 4], global: 9, expected: 9, exceeds: true },
    { costs: [4, 4], global: 5, expected: 8, exceeds: true },
  ])("aggregates plan costs $costs with global cap $global", async ({ costs, global, expected, exceeds }) => {
    const fixture = definition();
    const nodes = fixture.nodes.map((node, index) => ({
      ...node,
      contract_json: { ...node.contract_json, ...(costs[index] == null ? {} : { max_cost: costs[index] }) },
    }));
    const graph = await materializePlanGraph(definition({ nodes }));
    const decision = decidePlanApproval(graph, {
      budgetCap: 7,
      budgetSources: global === null ? [] : [{ source: { kind: "plan", id: null }, max_cost: global }],
    });
    expect(decision.aggregateMaxCost).toBe(expected);
    expect(decision.reasons.includes("aggregate_budget_exceeds_cap")).toBe(exceeds);
  });

  it("uses the total node count for the auto-approval cap", async () => {
    const nodes = Array.from({ length: 9 }, (_, index) => ({
      id: `node-${index}`,
      title: `Node ${index}`,
      depends_on: [],
      capability_id: `capability-${index}`,
      contract_json: { risk_level: "low", max_attempts: 1 },
      metadata_json: { runtime_delegation_allowed: false },
      verification_recipe_refs: ["output-check"],
    }));
    const graph = await materializePlanGraph(definition({ nodes }));
    expect(decidePlanApproval(graph, { budgetCap: 100 }).reasons).toContain("node_count_exceeds_cap");
  });
});

describe("integration node verification", () => {
  function dependencyRows(rows: Array<Record<string, unknown>>): Queryable {
    return {
      async query() {
        return { rows: rows.map((row) => ({
          run_id: null, outcome_status: null, output_json: null, required_outputs_json: null,
          verification_passed: false, verification_count: 0, ...row,
        })), rowCount: rows.length } as never;
      },
    };
  }

  it("accepts a done approval checkpoint or integration dependency, which never has a Run", async () => {
    // A -> checkpoint -> integration is a valid graph. The root verification
    // already exempts these kinds. Do not fail an integration node on them.
    // That would fail the whole Plan after every piece of work had succeeded.
    const client = dependencyRows([
      { node_id: "checkpoint", node_key: "checkpoint", node_kind: "approval_checkpoint", status: "done" },
      { node_id: "merge", node_key: "merge", node_kind: "integration", status: "done" },
    ]);
    await expect(verifyIntegrationNode(client, "space-1", "final", ["checkpoint", "merge"]))
      .resolves.toMatchObject({ status: "passed" });
  });

  it("still fails a checkpoint dependency that is not done", async () => {
    const client = dependencyRows([
      { node_id: "checkpoint", node_key: "checkpoint", node_kind: "approval_checkpoint", status: "waiting_for_review" },
    ]);
    await expect(verifyIntegrationNode(client, "space-1", "final", ["checkpoint"]))
      .resolves.toMatchObject({ status: "failed" });
  });
});
