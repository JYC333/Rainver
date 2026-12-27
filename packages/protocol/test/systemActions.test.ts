import { describe, expect, it } from "vitest";
import { PERSONAL_ACCOUNT_READ_ACTION, POLICY_ACTION_REGISTRY, SYSTEM_ACTION_GATE_CLASSES, SYSTEM_ACTION_REGISTRY, SystemActionDefinitionSchema, systemActionInputJsonSchema, TaskInquiryThreadsPageSchema, TaskUpdateAgentInputSchema } from "../src/index.js";
import type { SystemActionDefinition } from "../src/index.js";

describe("SYSTEM_ACTION_REGISTRY", () => {
  const policyById = new Map(POLICY_ACTION_REGISTRY.map((definition) => [definition.action, definition]));

  it("has unique normalized ids and valid policy links", () => {
    const ids = SYSTEM_ACTION_REGISTRY.map((definition) => definition.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const definition of SYSTEM_ACTION_REGISTRY) {
      expect(definition.id).toMatch(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/);
      expect(policyById.has(definition.policy_action)).toBe(true);
      expect(SystemActionDefinitionSchema.safeParse(definition).success).toBe(true);
      // Migrated operations declare concrete required inputs; only legacy placeholder schemas accept an empty object.
      if(!definition.execution && ![PERSONAL_ACCOUNT_READ_ACTION,"project.reading.records","project.reading.read","project.reading.read_public","source.material.submit","source.material.investigate","source.goal.read","source.goal.sources","source.goal.inspect","source.goal.write_version","source.goal.repair_candidate","authorization.request","input_resource.read","input_resource.search","conversation.search","source.channel.propose_activation","project.source.propose_bind","project.monitoring.propose","project.monitoring.propose_details","project.propose_definition","source.backfill.propose_start","task.plan.propose","inquiry.create_thread","inquiry.record_conclusion","inquiry.record_work","inquiry.link_task","inquiry.list_tasks","inquiry.reference_task_result","inquiry.close_round","inquiry.read_problem","inquiry.promote_knowledge","research.read_result","research.adopt_result","research.start_acquisition","research.cancel_acquisition","agent.delegate","agent.message_run","agent.cancel_run","task.create","task.create_batch","task.report","task.handoff","task.set_status","task.delete","board.configure","task.move_to_column","task.complete","task.request_review","proposal.decide","memory.remember","memory.revise","artifact.submit","handoff.write","source.gmail.monitor.propose","source.gmail.digest.propose","source.gmail.application_updates.set_status","source.gmail.application_updates.flag","source.gmail.setup.propose","source.gmail.delegation.propose","source.gmail.delegation.end","conversation.notes.read","project.work_docs.capture","project.work_docs.edit","project.work_docs.settle","project.work_docs.confidential","library.link.status","information.follow.propose","information.topic_relation.manage","information.alert.manage","source.goal.source_adjust"].includes(definition.id))expect(definition.input_schema.safeParse({}).success).toBe(true);
    }
  });

  it("allows explicit application updates only on a Project-wide Gmail delegation card", () => {
    const schema = SYSTEM_ACTION_REGISTRY.find(({ id }) => id === "source.gmail.delegation.propose")!.input_schema;
    expect(schema.parse({ project_wide: true })).not.toHaveProperty("include_application_updates");
    expect(schema.parse({ project_wide: true, include_application_updates: true })).toMatchObject({ include_application_updates: true });
    expect(schema.safeParse({ member: "Jane", query_scope: "label:applications", include_application_updates: true }).success).toBe(false);
  });

  it("accepts both authorization-list outcomes from the Gmail conversation tool", () => {
    const tool = "source.gmail.delegation.list";
    const schema = SYSTEM_ACTION_REGISTRY.find(({ id }) => id === tool)!.output_schema;
    const success = { modelResult: { ok: true, delegations: [] }, summary: { tool_name: tool, ok: true } };
    expect(schema.parse(success)).toEqual(success);
    for (const error of ["gmail_delegation_owner_turn_required", "gmail_delegation_no_owned_mailbox"]) {
      const refusal = { modelResult: { ok: false, error, message: "Refused." }, summary: { tool_name: tool, ok: false, error } };
      expect(schema.parse(refusal)).toEqual(refusal);
    }
    expect(schema.safeParse({ ...success, modelResult: { ok: true, delegations: [{}] } }).success).toBe(false);
  });

  it("requires a selector for personal account reads", () => {
    const action = SYSTEM_ACTION_REGISTRY.find(({ id }) => id === PERSONAL_ACCOUNT_READ_ACTION)!;
    expect(action.input_schema.safeParse({}).success).toBe(false);
    expect(action.input_schema.safeParse({ kind: "projects" }).success).toBe(false);
    expect(action.input_schema.parse({ kind: "projects", status: "active" })).toEqual({
      kind: "projects",
      status: "active",
    });
    expect(action.input_schema.safeParse({ kind: "entry", read: "tasks.get", space_id: "space-1", params: { taskId: "task-1" } }).success).toBe(true);
    // Only catalog reads; no free-form route, method or body.
    expect(action.input_schema.safeParse({ kind: "entry", read: "GET /api/v1/tasks" }).success).toBe(false);
    expect(action.input_schema.safeParse({ kind: "entry", read: "tasks.get", url: "/api/v1/admin" }).success).toBe(false);
    expect(action.input_schema.safeParse({ kind: "entry", read: "tasks.get", params: { taskId: { $ne: 1 } } }).success).toBe(false);
  });

  it.each(["conversation.search", "conversation.read"] as const)("validates the %s time window", (id) => {
    const schema = SYSTEM_ACTION_REGISTRY.find(action => action.id === id)!.input_schema;
    const input = id === "conversation.search" ? { query: "notes" } : {};
    expect(schema.safeParse({ ...input, since: "2026-11-01", until: "2026-11-30T17:00:00+01:00" }).success).toBe(true);
    const at = "2026-10-01T10:06:00.123456Z";
    expect(schema.parse({ ...input, since: at, until: at })).toMatchObject({ since: at, until: at });
    for (const value of ["1", "foo 1", "2026-02-30", "0000-01-01", "2026-11-30T17:00:00+16:00"]) {
      expect(schema.safeParse({ ...input, since: value }).success).toBe(false);
      expect(schema.safeParse({ ...input, until: value }).success).toBe(false);
    }
  });

  it.each(["due_at", "start_after"] as const)("validates task.create scheduling field %s", (field) => {
    const schema = SYSTEM_ACTION_REGISTRY.find(action => action.id === "task.create")!.input_schema;
    for (const value of [null, "2028-02-29", "2026-12-01T10:30:00+01:00", "0001-01-01T00:01:00+00:01", "9999-12-31T23:00:00Z"]) {
      expect(schema.safeParse({ title: "Task", [field]: value }).success).toBe(true);
    }
    for (const value of ["2026-02-30", "2026-02-30T17:00:00Z", "2026-12-01T10:30:00", "1", "0001-01-01T00:00:00+00:01", "9999-12-31T23:00:00-01:00"]) {
      expect(schema.safeParse({ title: "Task", [field]: value }).success).toBe(false);
    }
  });

  it("reserves the parsed observation source for governed reconciliation", () => {
    const ids = {
      project_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      experiment_run_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      definition_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    };
    const input = { ...ids, metric_name: "accuracy", value_number: 0.9 };
    const record = SYSTEM_ACTION_REGISTRY.find(action => action.id === "experiment.observation.record")!.input_schema;
    const complete = SYSTEM_ACTION_REGISTRY.find(action => action.id === "experiment.run.complete")!.input_schema;
    expect(record.safeParse({ ...input, source: "manual" }).success).toBe(true);
    expect(record.safeParse({ ...input, source: "parsed" }).success).toBe(false);
    const observation = { metric_name: input.metric_name, value_number: input.value_number };
    expect(complete.safeParse({ ...ids, status: "completed", observations: [observation] }).success).toBe(true);
    expect(complete.safeParse({ ...ids, status: "completed", observations: [{ ...observation, source: "parsed" }] }).success).toBe(false);
  });

  it("requires a URL and bounds the optional public original offset", () => {
    const definition = SYSTEM_ACTION_REGISTRY.find(action => action.id === "project.reading.read_public")!;
    expect(systemActionInputJsonSchema(definition)).toMatchObject({required: ["url"]});
    expect(definition.input_schema.safeParse({url: "https://example.edu/posting", offset: 120001}).success).toBe(false);
    expect(definition.input_schema.safeParse({url: "https://example.edu/posting", offset: 120000}).success).toBe(true);
  });

  it("defines concrete contracts for Project Chat proposal actions",()=>{
    const byId=new Map(SYSTEM_ACTION_REGISTRY.map(action=>[action.id,action]));
    expect(byId.get("project.source.propose_bind")!.input_schema.safeParse({}).success).toBe(false);
    expect(byId.get("project.source.propose_bind")!.input_schema.safeParse({source_channel_id:"channel-1"}).success).toBe(true);
    expect(byId.get("source.backfill.propose_start")!.input_schema.safeParse({source_channel_id:"channel-1"}).success).toBe(false);
    expect(byId.get("project.propose_definition")!.input_schema.safeParse({goal:"Define reliable personal memory"}).success).toBe(true);
    expect(byId.get("inquiry.create_thread")!.input_schema.safeParse({ statement: "How should memory retrieval work?" }).success).toBe(true);
  });

  it("describes required Task outputs as file Artifacts rather than reply text", () => {
    const definition = SYSTEM_ACTION_REGISTRY.find((action) => action.id === "task.create")!;
    const schema = systemActionInputJsonSchema(definition) as { properties?: Record<string, { description?: string }> };
    expect(schema.properties?.required_outputs?.description).toContain("concrete file Artifact type labels");
    expect(schema.properties?.required_outputs?.description).toContain("omit it");
  });

  it("validates source.channel.propose_activation as Source Channel creation parameters, not a channel reference (D5)", () => {
    // SourceChannelService.proposeActivation begins with
    // `this.create(identity, { ...body, status: "paused" })` — the body is
    // creation parameters. Do not require `source_channel_id`. The model is
    // never told about it and it plays no role in creation, so every real
    // call would fail input validation before the executor ran.
    const byId = new Map(SYSTEM_ACTION_REGISTRY.map((action) => [action.id, action]));
    const schema = byId.get("source.channel.propose_activation")!.input_schema;
    expect(schema.safeParse({ source_channel_id: "channel-1" }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ provider_key: "rss" }).success).toBe(true);
    // SourceChannelService.createLocked reads `query` through `objectValue`,
    // which tolerates `null` (coalesces to `{}`) as well as an absent field —
    // the schema must accept both, not just the omitted case.
    expect(schema.safeParse({ provider_key: "rss", query: null }).success).toBe(true);
    expect(schema.safeParse({
      provider_key: "rss",
      name: "Feed",
      query: {},
      endpoint_url: "https://example.test/feed",
    }).success).toBe(true);
  });

  it("validates agent.delegate against the same strict schema as the runtime delegation output path (D8)", async () => {
    // Path A (this tool call) and Path B (an Agent's own structured
    // `delegations` output, materialized post-terminal) both mean "this
    // Agent decided another Agent should do work" — they must validate
    // identically rather than Path A accepting anything.
    const { RuntimeDelegationOutputItemSchema } = await import("../src/agentGroupRuns.js");
    const byId = new Map(SYSTEM_ACTION_REGISTRY.map((action) => [action.id, action]));
    const schema = byId.get("agent.delegate")!.input_schema;
    expect(schema).toBe(RuntimeDelegationOutputItemSchema);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ target_agent_id: "agent-1" }).success).toBe(false);
    expect(schema.safeParse({ target_agent_id: "agent-1", instruction: "Review this." }).success).toBe(false);
    expect(schema.safeParse({ target_agent_id: "agent-1", instruction: "Review this.", workspace_access: "read" }).success).toBe(true);
    expect(schema.safeParse({
      target_agent_id: "agent-1",
      instruction: "Review this.",
      workspace_access: "read",
      extra_field: "not part of the contract",
    }).success).toBe(false);
  });

  it("keeps agent tools audited and high-risk direct writes hidden", () => {
    for (const definition of SYSTEM_ACTION_REGISTRY) {
      if (!definition.visibility.has("agent_tool")) continue;
      const policy = policyById.get(definition.policy_action)!;
      expect(policy.audit_required).toBe(true);
      if (policy.default_risk_level === "high" || policy.default_risk_level === "critical") {
        expect(["none", "draft", "proposal"]).toContain(definition.side_effects);
      }
    }
  });

  it("declares an explicit tool surface and policy adapter for every Agent action (D4)", () => {
    // `agent.delegate` and retrieval keep an explicit custom policy adapter —
    // they must carry no `policy_resource`, or the generic adapter would try
    // to handle them too. Every other agent-visible action must declare one,
    // or it silently falls through to "No canonical policy adapter".
    const byId = new Map<string, SystemActionDefinition>(SYSTEM_ACTION_REGISTRY.map((action) => [action.id, action]));
    for (const definition of SYSTEM_ACTION_REGISTRY.filter((action) => action.visibility.has("agent_tool"))) {
      expect(definition.agent_tool_surface, definition.id).toBeDefined();
      expect(definition.policy_adapter, definition.id).toBeDefined();
    }
    expect(byId.get("agent.delegate")!.agent_tool_surface).toBe("delegation");
    expect(byId.get("agent.delegate")!.policy_adapter).toBe("agent_delegate");
    expect(byId.get("agent.wait_for_results")!.agent_tool_surface).toBe("delegation");
    expect(byId.get("agent.wait_for_results")!.policy_adapter).toBe("declared_resource");
    for (const retrievalId of [
      "retrieval.search", "retrieval.brief",
      "memory.retrieval.search", "memory.retrieval.brief",
      "project.summary.search", "project.summary.brief",
      "source.retrieval.search", "source.retrieval.brief",
    ]) {
      expect(byId.get(retrievalId)!.agent_tool_surface, retrievalId).toBe("retrieval");
      expect(byId.get(retrievalId)!.policy_adapter, retrievalId).toBe("retrieval");
    }
    expect(byId.get("agent.delegate")!.policy_resource).toBeUndefined();
    for (const retrievalId of [
      "retrieval.search", "retrieval.brief",
      "memory.retrieval.search", "memory.retrieval.brief",
      "project.summary.search", "project.summary.brief",
      "source.retrieval.search", "source.retrieval.brief",
    ]) {
      expect(byId.get(retrievalId)!.policy_resource, retrievalId).toBeUndefined();
    }

    expect(byId.get("authorization.request")!.policy_resource).toEqual({
      resource_type: "authorization_request",
      resource_id_fallback: "run",
      check_action_approval_grant: false,
    });
    expect(byId.get("agent.wait_for_results")!.policy_resource).toEqual({
      resource_type: "run",
      resource_id_fallback: "run",
      check_action_approval_grant: false,
    });
    expect(byId.get("research.start_acquisition")!.policy_resource).toEqual({
      resource_type: "inquiry_thread",
      resource_id_input_field: "thread_id",
      resource_id_fallback: "run",
      check_action_approval_grant: false,
    });
    expect(byId.get("task.plan.propose")!.policy_resource).toEqual({
      resource_type: "plan",
      resource_id_input_field: "task_id",
      resource_id_fallback: "run",
      check_action_approval_grant: true,
    });
    expect(byId.get("source.backfill.propose_start")!.policy_resource).toEqual({
      resource_type: "source_backfill_plan",
      resource_id_input_field: "source_backfill_plan_id",
      resource_id_fallback: "run",
      check_action_approval_grant: true,
    });
    // The other six proposalAction-built actions take the builder's default:
    // no resource_type override (falls back to owning_module), no
    // input-derived resource_id, project-or-run fallback, grant check on.
    for (const id of [
      "source.channel.propose_activation",
      "project.source.propose_bind",
      "project.propose_definition",
      "inquiry.promote_knowledge",
    ]) {
      const definition = byId.get(id)!;
      expect(definition.policy_resource, id).toEqual({
        resource_id_fallback: "project_or_run",
        check_action_approval_grant: true,
      });
      // Undeclared resource_type falls back to owning_module — assert the
      // fallback actually resolves to a real, non-empty module name.
      expect(definition.policy_resource!.resource_type).toBeUndefined();
      expect(definition.owning_module.length).toBeGreaterThan(0);
    }
  });

  it("rejects a custom-adapter action that also declares policy_resource", () => {
    // A custom adapter never reads policy_resource, so carrying one would be
    // a misleading declaration the runtime silently ignores — the definition
    // schema refuses it at server registry load instead.
    const retrievalAction = SYSTEM_ACTION_REGISTRY.find((action) => action.id === "retrieval.search")!;
    const result = SystemActionDefinitionSchema.safeParse({
      ...retrievalAction,
      policy_resource: { resource_id_fallback: "run", check_action_approval_grant: false },
    });
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error.message).toMatch(/must not declare policy_resource/);
  });

  it("requires a specific Room run and reason for cancellation", () => {
    const cancel = SYSTEM_ACTION_REGISTRY.find(action => action.id === "agent.cancel_run")!;
    expect(cancel.agent_tool_surface).toBe("delegation");
    expect(cancel.input_schema?.safeParse({ run_id: "old-run", reason: "Person replaced it" }).success).toBe(true);
    for (const invalid of [{}, { run_id: "old-run" }, { run_id: " ", reason: "Stop" }, { run_id: "old-run", reason: "Stop", space_id: "foreign" }]) {
      expect(cancel.input_schema?.safeParse(invalid).success).toBe(false);
    }
  });

  it("uses a strict shared schema for agent.wait_for_results", () => {
    const definition = SYSTEM_ACTION_REGISTRY.find((action) => action.id === "agent.wait_for_results")!;
    expect(definition.input_schema.safeParse({}).success).toBe(true);
    expect(definition.input_schema.safeParse({ scope: "run_ids", run_ids: ["run-1"] }).success).toBe(true);
    expect(definition.input_schema.safeParse({ unexpected: true }).success).toBe(false);
    expect(definition.input_schema.safeParse({ run_ids: [42] }).success).toBe(false);
    expect(definition.input_schema.parse({
      scope: "run_ids",
      run_ids: [" run-1 ", "run-1", "   "],
      target_agent_ids: [" agent-1 ", "agent-1", ""],
      reason: "  Waiting for review.  ",
      resume_instruction: "  Summarize the result.  ",
    })).toEqual({
      scope: "run_ids",
      run_ids: ["run-1"],
      target_agent_ids: ["agent-1"],
      reason: "Waiting for review.",
      resume_instruction: "Summarize the result.",
    });
    expect(definition.input_schema.parse({
      scope: "run_ids",
      run_ids: ["   ", ""],
    })).toEqual({ scope: "run_ids", run_ids: [] });
  });

  it("keeps proposal metadata and visibility internally coherent", () => {
    for (const definition of SYSTEM_ACTION_REGISTRY) {
      expect(["proposal", "conditional_proposal"].includes(definition.side_effects)).toBe(definition.proposal_type !== null);
      if (definition.visibility.has("internal_only")) {
        expect(definition.visibility.has("public_api")).toBe(false);
      }
      if (definition.id === "source.recipe.activate" || definition.id === "project.source.bind") {
        expect(definition.visibility.has("agent_tool")).toBe(false);
      }
    }
  });

  it("every gated action names why it is gated, and nothing else claims a gate", () => {
    // ADR 0017 §1/§5: the hard-gate list is exhaustive, and a proposal is what
    // you register when you can name which row of it applies. Do not default
    // the gate class.
    for (const definition of SYSTEM_ACTION_REGISTRY) {
      if (definition.side_effects === "proposal" || definition.side_effects === "conditional_proposal") {
        expect(definition.gate_class, `${definition.id} is a proposal with no gate class`).not.toBeNull();
        expect(SYSTEM_ACTION_GATE_CLASSES).toContain(definition.gate_class!);
      } else {
        expect(definition.gate_class, `${definition.id} claims a gate class but is not a proposal`).toBeNull();
      }
    }
  });

  it("refuses at the contract what the store would refuse later", () => {
    const byId = new Map(SYSTEM_ACTION_REGISTRY.map((definition) => [definition.id, definition]));
    const conclusion = byId.get("inquiry.record_conclusion")!.input_schema;
    // confidence is an integer percentage; the method label has 32 characters.
    expect(conclusion.safeParse({ method_version:"problem_solving.v1",round_intent:"position_only",expected_version:1,expected_revision:0,idempotency_key:"contract",thread_id: "t", change_summary: "c", confidence: 72 }).success).toBe(true);
    expect(conclusion.safeParse({ method_version:"problem_solving.v1",round_intent:"position_only",expected_version:1,expected_revision:0,idempotency_key:"contract",thread_id: "t", change_summary: "c", confidence: 0.75 }).success).toBe(false);
    expect(conclusion.safeParse({ method_version:"problem_solving.v1",round_intent:"position_only",expected_version:1,expected_revision:0,idempotency_key:"contract",thread_id: "t", change_summary: "c", confidence_method: "x".repeat(33) }).success).toBe(false);
    // since is a date the acquisition can act on, not free text failed in the background.
    const acquisition = byId.get("research.start_acquisition")!.input_schema;
    expect(acquisition.safeParse({ thread_id: "t", since: "2025-01-01" }).success).toBe(true);
    expect(acquisition.safeParse({ thread_id: "t", since: "last year" }).success).toBe(false);
  });

  it("keeps Inquiry's Project-internal writes direct", () => {
    // Assert these two by id. A proposal-gated write here is the
    // six-cards-for-one-decision failure.
    const byId = new Map(SYSTEM_ACTION_REGISTRY.map((definition) => [definition.id, definition]));
    for (const id of ["inquiry.create_thread", "inquiry.record_conclusion"] as const) {
      expect(byId.get(id)?.side_effects).toBe("durable");
      expect(byId.get(id)?.proposal_type).toBeNull();
    }
    expect(byId.has("inquiry.propose_thread" as never)).toBe(false);
    // What stays gated, and why.
    expect(byId.get("inquiry.promote_knowledge")?.gate_class).toBe("exposure");
    expect(byId.get("project.propose_definition")?.gate_class).toBe("direction");
    expect(byId.get("source.backfill.propose_start")?.gate_class).toBe("money");
    // A Plan inside its bounds is approved as written; past them it waits for
    // a person's `plan_review`, which is a direction gate (ADR 0017 §1).
    expect(byId.get("task.plan.propose")).toMatchObject({
      side_effects: "conditional_proposal", proposal_type: "plan_review", gate_class: "direction",
    });
  });
});


it("requires bound goal action inputs and never accepts credential or network grants",()=>{
 const actions=new Map(SYSTEM_ACTION_REGISTRY.map(a=>[a.id,a]));
 for(const id of ["source.material.submit","source.goal.read","source.goal.sources","source.goal.inspect","source.goal.write_version","source.goal.repair_candidate"] as const){
  expect(actions.get(id)!.input_schema.safeParse({}).success).toBe(false);
 }
 expect(actions.get("source.goal.inspect")!.input_schema.safeParse({goal_id:"g",source_connection_id:"s",source_channel_id:"c",credential:"secret"}).success).toBe(false);
 expect(actions.get("source.goal.read")!.policy_resource?.resource_type).toBe("source_goal");
 expect(actions.get("source.goal.inspect")!.side_effects).toBe("durable");
});

it("bounds explicit Task batches and retains single-Task validation", () => {
  const schema = SYSTEM_ACTION_REGISTRY.find(action => action.id === "task.create_batch")!.input_schema;
  const input = { request_summary: "Create one per supplied item", tasks: Array.from({ length: 100 }, (_, i) => ({ title: `Task ${i}` })) };
  expect(schema.safeParse(input).success).toBe(true);
  expect(schema.safeParse({ ...input, tasks: [...input.tasks, { title: "Extra" }] }).success).toBe(false);
  expect(schema.safeParse({ tasks: input.tasks }).success).toBe(false);
  expect(schema.safeParse({ ...input, tasks: [{ title: "" }] }).success).toBe(false);
});

it("validates task.set_status against Board statuses", () => {
  const action = SYSTEM_ACTION_REGISTRY.find(action => action.id === "task.set_status")!;
  expect(action.input_schema.safeParse({ task_id: "task-1", status: "in_progress", reason: "Working on it" }).success).toBe(true);
  expect(action.input_schema.safeParse({ task_id: "task-1", status: "act", reason: "Old inner stage" }).success).toBe(false);
});

it("requires exactly one Task endpoint for problem association",()=>{
 const schema=SYSTEM_ACTION_REGISTRY.find(x=>x.id==='inquiry.link_task')!.input_schema;
 const base={thread_id:'thread',role:'investigates',reason:'Explain failure'};
 expect(schema.safeParse({...base,task:{title:'Reproduce'}}).success).toBe(true);
 expect(schema.safeParse({...base,task_id:'task'}).success).toBe(true);
 expect(schema.safeParse(base).success).toBe(false);
 expect(schema.safeParse({...base,task:{title:'Reproduce'},task_id:'task'}).success).toBe(false);
});

it("takes Task association receipts from the dispatcher call, not from model input",()=>{
 const input=(id:string)=>SYSTEM_ACTION_REGISTRY.find(x=>x.id===id)!.input_schema;
 const link={thread_id:'thread',role:'investigates',reason:'Explain failure',task_id:'task'};
 const reference={thread_id:'thread',task_id:'task',method_version:'problem_solving.v1',expected_version:1,expected_revision:0,stage:'verify',work_kind:'reference_result',reason:'Collect the result'};
 expect(input('inquiry.link_task').safeParse(link).success).toBe(true);
 expect(input('inquiry.reference_task_result').safeParse(reference).success).toBe(true);
 expect(input('inquiry.link_task').safeParse({...link,idempotency_key:'model'}).success).toBe(false);
});

it("accepts a Thread excerpt of 500 characters outside the Basic Multilingual Plane",()=>{
 const item=(statement:string)=>({items:[{id:'thread',statement,lifecycle_status:'active',roles:['executes']}],next_cursor:null});
 expect(TaskInquiryThreadsPageSchema.safeParse(item('\u{20000}'.repeat(500))).success).toBe(true);
 expect(TaskInquiryThreadsPageSchema.safeParse(item('x'.repeat(501))).success).toBe(false);
});

it('Reading reads require exact retained IDs and bounded pages without accepting a caller Project',()=>{
 const byId=new Map(SYSTEM_ACTION_REGISTRY.map(action=>[action.id,action]));
 const read=byId.get('project.reading.read')!;
 expect(read.input_schema.safeParse({item_id:'item',snapshot_id:'snapshot',limit:12000}).success).toBe(true);
 for(const input of [{item_id:'item'},{item_id:'item',snapshot_id:'snapshot',limit:12001},{item_id:'item',snapshot_id:'snapshot',offset:-1},{item_id:'item',snapshot_id:'snapshot',project_id:'other'}])expect(read.input_schema.safeParse(input).success).toBe(false);
 expect(read.side_effects).toBe('none');expect(read.grantable).toBe(false);
});

it('projects Board Agent tool contracts without narrowing the canonical human operation input',()=>{
 for(const id of ['board.configure','task.move_to_column']){
  const definition=SYSTEM_ACTION_REGISTRY.find(a=>a.id===id)!;
  const schema=systemActionInputJsonSchema(definition) as any;
  expect(schema.required).toContain('reason');
  expect(schema.properties.reason).toMatchObject({type:'string',minLength:1,maxLength:2000});
  expect(schema.additionalProperties).toBe(false);
  expect(schema.properties).not.toHaveProperty('override_completion');
  const input=id==='board.configure'?{revision:'r',columns:[],moves:{}}:{task_id:'task',column_key:'ready',columns_revision:'r'};
  // Human omission/default-null and explicit completion acknowledgement remain available.
  const human=id==='board.configure'?{...input,columns:[{key:'ready',label:'Ready',status_key:'ready',wip_limit:null}]}:{...input,override_completion:{acknowledged:['required_output:report']}};
  expect(definition.input_schema.safeParse(human).success).toBe(true);
 }
});

it('keeps Agent Task controls reason-required without human completion overrides',()=>{
 for(const id of ['task.set_status','task.delete']){
  const d=SYSTEM_ACTION_REGISTRY.find(a=>a.id===id)!;
  const schema=systemActionInputJsonSchema(d) as any;
  expect(schema.required).toContain('reason');expect(schema.properties).not.toHaveProperty('override_completion');
  expect(schema.properties).not.toHaveProperty('blocked_reason');expect(schema.additionalProperties).toBe(false);
 }
 for(const id of ['task.complete','task.report','task.request_review','task.handoff']){
  const d=SYSTEM_ACTION_REGISTRY.find(a=>a.id===id)!;
  expect(d.allowed_actor_types).toEqual(['agent']);expect(d.visibility.has('public_api')).toBe(false);
 }
});


it('exposes a bounded Task text edit contract for parent Tasks and subtasks',()=>{
 const action=SYSTEM_ACTION_REGISTRY.find(action=>action.id==='task.update')!;
 expect(action.execution).toEqual({kind:'command',tx:'core_owned'});
 expect(action.input_schema.safeParse({task_id:'task',title:'  New title  '}).success).toBe(true);
 expect(action.input_schema.safeParse({task_id:'child',description:null}).success).toBe(true);
 for(const patch of [{},{title:''},{title:'  '},{title:null},{description:1},{status:'done'},{board_id:null}])
   expect(action.input_schema.safeParse({task_id:'task',...patch}).success).toBe(false);
 // One canonical action: a person's PATCH keeps the full contract; the Agent tool sees only text.
 expect(SYSTEM_ACTION_REGISTRY.filter(a=>a.id==='task.update')).toHaveLength(1);
 expect(action.allowed_actor_types).toEqual(['user','agent']);
 expect(action.policy_action).toBe('task.content.update');
 expect(action.input_schema.safeParse({task_id:'task',parent_task_id:'parent',assigned_agent_id:null}).success).toBe(true);
 for(const patch of [{},{parent_task_id:'parent'},{assigned_agent_id:'a'},{status:'done'}])
   expect(TaskUpdateAgentInputSchema.safeParse({task_id:'task',...patch}).success).toBe(false);
 expect(TaskUpdateAgentInputSchema.safeParse({task_id:'child',description:null}).success).toBe(true);
 const json=systemActionInputJsonSchema(action);
 expect(Object.keys((json as {properties:object}).properties).sort()).toEqual(['description','task_id','title']);
});
