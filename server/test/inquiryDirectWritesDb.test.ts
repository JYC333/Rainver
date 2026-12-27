import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { ensureDefaultRuntimeProfile } from "./support/domainSeeds.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { InquiryThreadService } from "../src/modules/inquiry/threadService.js";
import { InquiryIterationService } from "../src/modules/inquiry/iterationService.js";
import { ProjectDefinitionProposalService } from "../src/modules/projects/projectDefinitionProposalService.js";
import { registerProjectDefinitionProposalAppliers } from "../src/modules/projects/projectDefinitionProposalApplier.js";
import { ProjectOverviewService } from "../src/modules/projects/overviewService.js";
import { ProposalApplierRegistry } from "../src/modules/proposals/applierRegistry.js";
import type { ApplyProposal } from "../src/modules/memory/memoryApplyRepository.js";
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { getProjectUpdates } from "../src/modules/projectWork/updatesReadModel.js";
import { THREAD_FAN_OUT_PER_TURN } from "../src/modules/inquiry/threadFanOut.js";
import { SystemActionDispatcher } from "../src/modules/systemActions/systemActionDispatcher.js";
import { PgProposalRepository, proposalTitleReleased } from "../src/modules/proposals/repository.js";
import { loadProjectChatActionPreviews } from "../src/modules/agents/projectChatActionPreviews.js";
import type { RunRecord } from "../src/modules/runs/repository.js";
import { assertReadingRunEgress } from "../src/modules/sources/readingMethods/context.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { ProjectKernelService } from "../src/modules/projects/kernelService.js";
import { readingProjectContext } from "../src/modules/sources/readingMethods/context.js";
import { projectBriefingScope } from "../src/modules/informationDigest/briefing/projectScope.js";
import { refreshWechatTaskProgress } from "../src/modules/notifications/wechatNavigation.js";
import { resolveExplicitReferences } from "../src/modules/runtimeContext/workContextService.js";

// Real-Postgres coverage for the two Inquiry writes that are not proposals
// (ADR 0017 §2), and the one that is. A person asking in the
// turn is the authorization: opening a question and recording a conclusion
// happen immediately, bounded per turn, deduped, and undoable from the
// Project's updates. `project.propose_definition` is still a proposal — the
// Project's direction is a decision, not an advancement — so its cases stay
// here as the contrast.

const SPACE = "21111111-1111-4111-8111-111111111111";
const OWNER = "2aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_ID = "2bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_VERSION_ID = "2ddddddd-dddd-4ddd-8ddd-dddddddddddd";
const RUN_ID = "2ccccccc-cccc-4ccc-8ccc-cccccccccccc";
// A second turn: the bound is per Run, so this one starts with a fresh budget.
const SECOND_RUN_ID = "2eeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";


const db = useTestDatabase(import.meta.filename);

let PROJECT: string;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["inquiry_thread_work_events", "inquiry_iterations", "inquiry_thread_statement_revisions", "inquiry_thread_personal_focus", "inquiry_question_states", "inquiry_hypothesis_states", "inquiry_threads", "inquiry_project_settings", "proposals", "runs", "agent_versions", "agents", "notes", "space_objects", "projects", "project_members", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(`INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Household', 'household', $2, $2)`, [SPACE, now]);
  await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'Owner', 'active', $2, $2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [OWNER, now]);
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', $4, $4)`,
    [randomUUID(), SPACE, OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO agents (id, space_id, owner_user_id, name, status, current_version_id, created_at, updated_at, visibility)
     VALUES ($1, $2, $3, 'Room Agent', 'active', NULL, $4, $4, 'space_shared')`,
    [AGENT_ID, SPACE, OWNER, now],
  );
  await db.pool.query(
    `INSERT INTO agent_versions
       (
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
     )
     VALUES ($1, $2, $3, 'v1', 'Test', '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, $4)`,
    [AGENT_VERSION_ID, AGENT_ID, SPACE, now],
  );
  await db.pool.query("UPDATE agents SET current_version_id = $2 WHERE id = $1", [AGENT_ID, AGENT_VERSION_ID]);
  await ensureDefaultRuntimeProfile(db.pool, { agent: AGENT_ID, space: SPACE, now });
  const project = await new PgProjectRepository(db.pool).create({ spaceId: SPACE, userId: OWNER }, { name: "Inquiry Conclusion Project" });
  PROJECT = project.id as string;
  await db.pool.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, created_at, updated_at, owner_user_id, visibility, access_level, project_id, instructed_by_user_id, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json)
     VALUES ($1, $2, $3, $4, 'agent', 'manual', 'running', 'live', $5, $5, $6, 'private', 'full', $7, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
    [RUN_ID, SPACE, AGENT_ID, AGENT_VERSION_ID, now, OWNER, PROJECT],
  );
  await db.pool.query(
    `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, created_at, updated_at, owner_user_id, visibility, access_level, project_id, instructed_by_user_id, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json)
     VALUES ($1, $2, $3, $4, 'agent', 'manual', 'running', 'live', $5, $5, $6, 'private', 'full', $7, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
    [SECOND_RUN_ID, SPACE, AGENT_ID, AGENT_VERSION_ID, now, OWNER, PROJECT],
  );
  await db.pool.query(
    `UPDATE runs
        SET permission_snapshot_json = $2::jsonb
      WHERE id = ANY ($1::varchar[]) AND space_id = $3`,
    [[RUN_ID, SECOND_RUN_ID], JSON.stringify({ tool_grants: [
      { action_id: "project.propose_definition" },
      { action_id: "inquiry.create_thread" },
      { action_id: "inquiry.record_conclusion" },
      { action_id: "inquiry.record_work" },
      { action_id: "inquiry.close_round" },
    ] }), SPACE],
  );
});

const ownerIdentity = () => ({ spaceId: SPACE, userId: OWNER });

async function proposalRowToApplyProposal(proposalId: string): Promise<ApplyProposal> {
  const row = await db.pool.query(
    `SELECT id, space_id, proposal_type, status, risk_level, title, payload_json, project_folder_id,
            created_by_user_id, created_by_agent_id, created_by_run_id, project_id, required_approver_role
       FROM proposals WHERE id=$1`,
    [proposalId],
  );
  return row.rows[0] as ApplyProposal;
}

describe("inquiry.create_thread, direct (real Postgres)", () => {
  // ADR 0017 §2. Splitting a question into sub-questions is one judgement a
  // person made when they asked. Do not draft it into N proposals they
  // approve one by one. The limit is the trigger origin, the per-turn bound,
  // and Updates.
  it("opens the Thread in the turn, with no proposal, and records it for the person", async () => {
    if (!db.available) return;
    const run = await new PgRunRepository(db.pool).getAgentRun(SPACE, RUN_ID);
    if (!run) throw new Error("Test Run was not created");
    const dispatcher = await SystemActionDispatcher.create(
      loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      run
    );

    const result = await dispatcher.dispatch({
      id: "create-thread-1",
      name: "inquiry.create_thread",
      arguments_json: JSON.stringify({ kind: "question", statement: "How should agent memory be classified?" }),
    });
    expect(result.modelResult, JSON.stringify(result.modelResult)).toMatchObject({ ok: true });

    const threads = await db.pool.query<{ object_id: string; statement: string; lifecycle_status: string }>(
      `SELECT object_id, statement, lifecycle_status FROM inquiry_threads WHERE space_id=$1 AND project_id=$2`,
      [SPACE, PROJECT],
    );
    expect(threads.rows).toHaveLength(1);
    expect(threads.rows[0]).toMatchObject({ statement: "How should agent memory be classified?", lifecycle_status: "active" });
    // Nothing to approve: the question exists.
    const proposals = await db.pool.query(
      `SELECT id FROM proposals WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT],
    );
    expect(proposals.rows).toHaveLength(0);
    // And the person can see it and take it back.
    const updates = await getProjectUpdates(db.pool, ownerIdentity(), PROJECT, null);
    expect(updates.items.find((item) => item.event_kind === "thread.created")).toMatchObject({
      undo: { action: "archive_thread", target_id: threads.rows[0]!.object_id },
    });
  });

  it("records generic work and unchanged close-out through the governed Agent dispatcher", async()=>{
    const thread=await new InquiryThreadService(db.pool).createThread(ownerIdentity(),PROJECT,{kind:"question",statement:"Why does import fail?"});
    const run=(await new PgRunRepository(db.pool).getAgentRun(SPACE,RUN_ID))!;
    const dispatcher=await SystemActionDispatcher.create(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),run);
    const {InquiryProblemEngineService}=await import("../src/modules/inquiry/problemEngineService.js");
    const engine=new InquiryProblemEngineService(db.pool);
    const p=await engine.projection(ownerIdentity(),PROJECT,String(thread.id));
    const result=await dispatcher.dispatch({id:"problem-work",name:"inquiry.record_work",arguments_json:JSON.stringify({thread_id:thread.id,method_version:"problem_solving.v1",expected_version:p.version,expected_revision:p.revision,idempotency_key:"work",stage:"verify",work_kind:"record_work",reason:"Inspected the logs"})});
    expect(result.modelResult,JSON.stringify(result.modelResult)).toMatchObject({ok:true});
    const next=await engine.projection(ownerIdentity(),PROJECT,String(thread.id));
    const closed=await dispatcher.dispatch({id:"problem-close",name:"inquiry.close_round",arguments_json:JSON.stringify({thread_id:thread.id,method_version:"problem_solving.v1",expected_version:next.version,expected_revision:next.revision,idempotency_key:"close",summary:"No new evidence"})});
    expect(closed.modelResult,JSON.stringify(closed.modelResult)).toMatchObject({ok:true});
    expect((await engine.projection(ownerIdentity(),PROJECT,String(thread.id))).round_number).toBe(2);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM inquiry_iterations WHERE thread_id=$1`,[thread.id])).rows[0].n).toBe(0);
  });

  it("namespaces identical model command keys by Run",async()=>{
    const thread=await new InquiryThreadService(db.pool).createThread(ownerIdentity(),PROJECT,{kind:"question",statement:"Run namespace"});
    const {InquiryProblemEngineService}=await import("../src/modules/inquiry/problemEngineService.js");
    const engine=new InquiryProblemEngineService(db.pool);
    for(const runId of [RUN_ID,SECOND_RUN_ID]){
      const run=(await new PgRunRepository(db.pool).getAgentRun(SPACE,runId))!;
      const dispatcher=await SystemActionDispatcher.create(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),run);
      const p=await engine.projection(ownerIdentity(),PROJECT,String(thread.id));
      const result=await dispatcher.dispatch({id:"same-tool-call",name:"inquiry.record_work",arguments_json:JSON.stringify({thread_id:thread.id,method_version:"problem_solving.v1",expected_version:p.version,expected_revision:p.revision,idempotency_key:"same-model-key",stage:"plan",work_kind:"record_work",reason:runId===RUN_ID?"First run":"Second run"})});
      expect(result.modelResult,JSON.stringify(result.modelResult)).toMatchObject({ok:true});
    }
    const receipts=(await db.pool.query(`SELECT idempotency_key FROM inquiry_problem_commands WHERE thread_id=$1`,[thread.id])).rows;
    expect(receipts).toHaveLength(2);expect(new Set(receipts.map(r=>r.idempotency_key)).size).toBe(2);
  });

  it("stops at the per-turn bound and tells the Agent to continue next turn", async () => {
    if (!db.available) return;
    const run = await new PgRunRepository(db.pool).getAgentRun(SPACE, RUN_ID);
    if (!run) throw new Error("Test Run was not created");
    const dispatcher = await SystemActionDispatcher.create(
      loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      run
    );
    const open = (index: number) => dispatcher.dispatch({
      id: `create-thread-bound-${index}`,
      name: "inquiry.create_thread",
      arguments_json: JSON.stringify({ kind: "question", statement: `Axis ${index}` }),
    });

    for (let index = 0; index < THREAD_FAN_OUT_PER_TURN; index += 1) {
      expect((await open(index)).modelResult).toMatchObject({ ok: true });
    }
    // Refusing costs a turn, not a decision — the message says so.
    const refused = await open(THREAD_FAN_OUT_PER_TURN);
    expect(refused.modelResult).toMatchObject({ ok: false });
    expect(JSON.stringify(refused.modelResult)).toContain("next turn");
    const threads = await db.pool.query(
      `SELECT object_id FROM inquiry_threads WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT],
    );
    expect(threads.rows).toHaveLength(THREAD_FAN_OUT_PER_TURN);

    // And the next turn may. Asserting only the refusal message would pass
    // even if the bound were keyed on the Project or the Agent, making it
    // permanent — the opposite of "costs a turn, not a decision".
    const nextTurn = await SystemActionDispatcher.create(
      loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      { ...run, id: SECOND_RUN_ID }
    );
    const afterTurn = await nextTurn.dispatch({
      id: "create-thread-next-turn",
      name: "inquiry.create_thread",
      arguments_json: JSON.stringify({ kind: "question", statement: "Axis 6" }),
    });
    expect(afterTurn.modelResult, JSON.stringify(afterTurn.modelResult)).toMatchObject({ ok: true });

    // What the person sees: one turn's questions are one row, each undoable.
    const updates = await getProjectUpdates(db.pool, ownerIdentity(), PROJECT, null);
    const fold = updates.items.find((item) => item.members);
    expect(fold).toMatchObject({ summary: `Opened ${THREAD_FAN_OUT_PER_TURN} questions`, undo: null });
    expect(fold!.members).toHaveLength(THREAD_FAN_OUT_PER_TURN);
    expect(fold!.members!.every((member) => member.undo?.action === "archive_thread")).toBe(true);
    // The sixth belongs to the next turn, so it is its own row.
    expect(updates.items.filter((item) => item.event_kind === "thread.created")).toHaveLength(2);
  });

  it("reopens the same question when the statement repeats under a fresh call id", async () => {
    if (!db.available) return;
    // The case a re-planned or re-sampled turn actually produces: the same
    // question worded identically, under a new tool-call id. Do not leave the
    // duplicate durable. The person would have to archive it.
    const dispatcher = await SystemActionDispatcher.create(
      loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      (await new PgRunRepository(db.pool).getAgentRun(SPACE, RUN_ID))!
    );
    const ask = (callId: string) => dispatcher.dispatch({
      id: callId,
      name: "inquiry.create_thread",
      arguments_json: JSON.stringify({ kind: "question", statement: "  Asked twice  " }),
    });
    const first = await ask("call-a");
    const second = await ask("call-b");
    expect((first.modelResult as { ok: boolean }).ok, JSON.stringify(first.modelResult)).toBe(true);
    expect((second.modelResult as { thread_id: string }).thread_id)
      .toBe((first.modelResult as { thread_id: string }).thread_id);
    expect((await db.pool.query(
      `SELECT object_id FROM inquiry_threads WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT],
    )).rows).toHaveLength(1);
    // And it did not spend the turn's budget twice.
    const opened = await db.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM project_work_events
        WHERE space_id=$1 AND project_id=$2 AND event_kind='thread.created'`, [SPACE, PROJECT],
    );
    expect(Number(opened.rows[0]!.total)).toBe(1);
  });

  it("reopens the same question when one tool call is retried", async () => {
    if (!db.available) return;
    // A re-issued tool call must not open a second identical question. Do not
    // rely on a proposal-path idempotency key for that.
    const dispatcher = await SystemActionDispatcher.create(
      loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      (await new PgRunRepository(db.pool).getAgentRun(SPACE, RUN_ID))!
    );
    const call = {
      id: "create-thread-retried",
      name: "inquiry.create_thread",
      arguments_json: JSON.stringify({ kind: "question", statement: "Asked once" }),
    };
    const first = await dispatcher.dispatch(call);
    const second = await dispatcher.dispatch(call);
    expect(first.modelResult).toMatchObject({ ok: true });
    expect((second.modelResult as { thread_id: string }).thread_id)
      .toBe((first.modelResult as { thread_id: string }).thread_id);
    expect((await db.pool.query(
      `SELECT object_id FROM inquiry_threads WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT],
    )).rows).toHaveLength(1);
  });
});

describe("inquiry.record_conclusion, direct (real Postgres)", () => {
  it("writes the Iteration in the turn, with no proposal, and the update can revert it", async () => {
    if (!db.available) return;
    const thread = await new InquiryThreadService(db.pool).createThread(ownerIdentity(), PROJECT, {
      kind: "question", statement: "Does layering help recall?",
    });
    const run = await new PgRunRepository(db.pool).getAgentRun(SPACE, RUN_ID);
    if (!run) throw new Error("Test Run was not created");
    const dispatcher = await SystemActionDispatcher.create(
      loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      run
    );

    const result = await dispatcher.dispatch({
      id: "conclusion-1",
      name: "inquiry.record_conclusion",
      arguments_json: JSON.stringify({
        thread_id: String(thread.id),
        method_version:"problem_solving.v1",round_intent:"close_round",expected_version:1,expected_revision:0,idempotency_key:"conclusion-1",
        change_summary: "Partly answered",
        answer_state: "partial",
        current_answer_summary: "Layering helps recall",
      }),
    });
    expect(result.modelResult).toMatchObject({ ok: true });

    const state = await db.pool.query<{ answer_state: string }>(
      `SELECT answer_state FROM inquiry_question_states WHERE thread_id=$1`, [thread.id],
    );
    expect(state.rows[0]!.answer_state).toBe("partial");
    expect((await db.pool.query(`SELECT id FROM proposals WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT])).rows)
      .toHaveLength(0);
    const updates = await getProjectUpdates(db.pool, ownerIdentity(), PROJECT, null);
    expect(updates.items.flatMap(item=>item.members??[item]).find((item) => item.event_kind === "thread.concluded")?.undo)
      .toMatchObject({ action: "revert_iteration" });
  });
});

describe("project.propose_definition Proposal (real Postgres)", () => {
  it("publishes the formal goal on acceptance and completes initialization", async () => {
    if (!db.available) return;
    const service = new ProjectDefinitionProposalService(db.pool);
    const { proposal } = await service.proposeDefinition(ownerIdentity(), PROJECT, {
      goal: "Build a reliable personal agent memory MVP",
      success_definition: "Beat the vector-only baseline on memory accuracy.",
    }, {
      agentId: AGENT_ID,
      runId: RUN_ID,
      idempotencyKey: "definition-1",
    });
    expect(proposal).toMatchObject({ proposal_type: "project_brief_publish", status: "pending" });
    await expect(new ProjectOverviewService(db.pool).getOverview(ownerIdentity(), PROJECT, "personal"))
      .resolves.toMatchObject({ definition_status: { status: "needs_definition" } });

    const registry = new ProposalApplierRegistry();
    registerProjectDefinitionProposalAppliers(registry);
    const result = await registry.apply({
      config: {} as ServerConfig,
      db: db.pool,
      proposal: await proposalRowToApplyProposal(proposal.id as string),
      userId: OWNER,
    });

    expect(result.result_type).toBe("project_brief_version");
    await expect(new ProjectOverviewService(db.pool).getOverview(ownerIdentity(), PROJECT, "personal"))
      .resolves.toMatchObject({
        definition_status: {
          status: "initialized",
          goal_or_problem: "Build a reliable personal agent memory MVP",
        },
        brief: {
          success_definition: "Beat the vector-only baseline on memory accuracy.",
          status: "published",
        },
      });
  });

  it("never copies the Brief it was drafted on into the proposal, its receipt or its read, and inherits it on acceptance", async () => {
    if (!db.available) return;
    // The active Brief cites a Source connection its writer may not read:
    // their reads withhold its text (`content_withheld`).
    const stranger = randomUUID();
    await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'Stranger', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [stranger]);
    const connection = await seedSourceConnection(db.pool, { spaceId: SPACE, ownerUserId: stranger });
    const base = randomUUID();
    await db.pool.query(
      `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,scope_included,constraints,assumptions,project_status,
         confirmed_decisions_json,workspace_identity_json,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES ($1,$2,$3,'v-base','WITHHELD goal','WITHHELD scope','WITHHELD constraint','WITHHELD assumption','active',
         '["WITHHELD decision"]'::jsonb,'{"name":"WITHHELD identity"}'::jsonb,$4::jsonb,'published',now(),$5,now())`,
      [base, SPACE, PROJECT, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }]), OWNER],
    );
    await db.pool.query("UPDATE projects SET active_brief_version_id=$2 WHERE id=$1", [PROJECT, base]);
    await expect(new ProjectOverviewService(db.pool).getOverview(ownerIdentity(), PROJECT, "personal"))
      .resolves.toMatchObject({ brief: { content_withheld: true } });

    const run = (await new PgRunRepository(db.pool).getAgentRun(SPACE, RUN_ID))!;
    const dispatcher = await SystemActionDispatcher.create(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), run);
    const result = await dispatcher.dispatch({
      id: "define-on-withheld",
      name: "project.propose_definition",
      arguments_json: JSON.stringify({ goal: "A new goal", success_definition: "A new success" }),
    });
    expect(result.modelResult, JSON.stringify(result.modelResult)).toMatchObject({ ok: true, proposal: { status: "pending" } });
    expect(JSON.stringify(result.modelResult)).not.toContain("WITHHELD");
    const proposalId = (result.modelResult as { proposal: { id: string } }).proposal.id;

    // Stored, read and reviewed: only what the proposer supplied and the base it was drafted on.
    const stored = (await db.pool.query<{ payload_json: Record<string, unknown>; title: string }>(
      "SELECT payload_json, title FROM proposals WHERE id=$1", [proposalId])).rows[0]!;
    expect(stored.payload_json).toEqual({
      proposal_type: "project_brief_publish", action_id: "project.propose_definition", project_id: PROJECT,
      goal: "A new goal", success_definition: "A new success", base_brief_version_id: base,
    });
    const read = await new PgProposalRepository(db.pool).getVisible(SPACE, OWNER, proposalId);
    expect(read).toBeTruthy();
    expect(JSON.stringify(read)).not.toContain("WITHHELD");

    // Accepted, the published Brief inherits what the proposal did not restate.
    const registry = new ProposalApplierRegistry();
    registerProjectDefinitionProposalAppliers(registry);
    await registry.apply({ config: {} as ServerConfig, db: db.pool, proposal: await proposalRowToApplyProposal(proposalId), userId: OWNER });
    const published = (await db.pool.query(
      `SELECT b.goal, b.scope_included, b.success_definition, b.constraints, b.assumptions, b.confirmed_decisions_json,
              b.workspace_identity_json, b.source_refs_json
         FROM projects p JOIN project_brief_versions b ON b.id=p.active_brief_version_id WHERE p.id=$1`, [PROJECT])).rows[0];
    expect(published).toEqual({
      goal: "A new goal", scope_included: "WITHHELD scope", success_definition: "A new success",
      constraints: "WITHHELD constraint", assumptions: "WITHHELD assumption", confirmed_decisions_json: ["WITHHELD decision"],
      workspace_identity_json: { name: "WITHHELD identity" },
      source_refs_json: [{ source_type: "project", source_id: PROJECT, source_connection_id: connection }],
    });
    // Its citations still gate it for this reader.
    await expect(new ProjectOverviewService(db.pool).getOverview(ownerIdentity(), PROJECT, "personal"))
      .resolves.toMatchObject({ brief: { content_withheld: true, goal: null } });
  });

  it("carries a Brief's text to no consumer that is not shown its whole Source lineage, and to each one once it is", async () => {
    if (!db.available) return;
    // The active Brief cites a Source connection only a stranger reads.
    const stranger = randomUUID();
    await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'Stranger', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [stranger]);
    const connection = await seedSourceConnection(db.pool, { spaceId: SPACE, ownerUserId: stranger });
    const refs = JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }]);
    const insertBrief = async (version: string, status: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,scope_included,success_definition,constraints,project_status,
           confirmed_decisions_json,workspace_identity_json,workspace_boundary_json,source_refs_json,status,published_at,created_by_user_id,created_at)
         VALUES ($1,$2,$3,$4,'WITHHELD goal','WITHHELD scope','WITHHELD success','WITHHELD constraint','active',
           '["WITHHELD decision"]'::jsonb,'{"name":"WITHHELD identity"}'::jsonb,'{"edge":"WITHHELD boundary"}'::jsonb,$5::jsonb,$6::varchar,
           CASE WHEN $6::varchar='published' THEN now() END,$7,now() - interval '1 minute')`,
        [id, SPACE, PROJECT, version, refs, status, stranger],
      );
      return id;
    };
    const active = await insertBrief("v8", "published");
    await db.pool.query("UPDATE projects SET active_brief_version_id=$2 WHERE id=$1", [PROJECT, active]);
    const kernel = new ProjectKernelService(db.pool);
    const identity = ownerIdentity();

    const consumers = async () => ({
      versions: await kernel.listBriefVersions(identity, PROJECT),
      reading: await readingProjectContext(db.pool, identity, PROJECT),
      briefing: await projectBriefingScope(SPACE, PROJECT).context(db.pool),
      wechat: await refreshWechatTaskProgress(db.pool, OWNER, [{ projectId: PROJECT, counts: [], overview: { goal: null, recent: [], path: "" } }]),
    });
    const withheld = await consumers();
    expect(JSON.stringify(withheld)).not.toContain("WITHHELD");
    expect(withheld.versions.find(row => row.id === active)).toMatchObject({ content_withheld: true, workspace_identity: {}, workspace_boundary: {} });
    expect(withheld.reading).toMatchObject({ brief_id: active, goal: null, brief_withheld: true });
    expect(withheld.wechat?.reply).toContain("暂无已发布的项目目标");
    // Pinning it in a Work Context is refused as if it did not exist.
    await expect(resolveExplicitReferences(db.pool, identity, [{ type: "project_brief_version", id: active }] as never, PROJECT))
      .rejects.toMatchObject({ statusCode: 404 });
    // A writer moving another's draft through review and publication gets it back withheld too.
    const draft = await insertBrief("v9", "draft");
    const submitted = await kernel.submitBriefForReview(identity, PROJECT, draft);
    const published = await kernel.publishBrief(identity, PROJECT, draft);
    expect(submitted).toMatchObject({ id: draft, status: "in_review", content_withheld: true });
    expect(published).toMatchObject({ id: draft, status: "published", content_withheld: true });
    expect(JSON.stringify([submitted, published])).not.toContain("WITHHELD");

    // Once the connection lets this person (the Project's whole audience) read it, every consumer carries it.
    await setSourceConnectionPolicy(db.pool, connection, { spaceId: SPACE, ownerUserId: stranger, readers: [OWNER] });
    const released = await consumers();
    expect(released.versions.find(row => row.id === draft)).toMatchObject({ goal: "WITHHELD goal", workspace_boundary: { edge: "WITHHELD boundary" } });
    expect(released.reading).toMatchObject({ brief_id: draft, goal: "WITHHELD goal" });
    expect(released.reading).not.toHaveProperty("brief_withheld");
    expect(released.briefing.map(entry => entry.kind)).toEqual(expect.arrayContaining(["project_goal", "project_scope", "project_success", "project_constraints"]));
    expect(released.wechat?.reply).toContain("WITHHELD goal");
    await expect(resolveExplicitReferences(db.pool, identity, [{ type: "project_brief_version", id: draft }] as never, PROJECT))
      .resolves.toEqual([expect.objectContaining({ id: draft, goal: "WITHHELD goal" })]);
  });

  it("keeps a briefing's frozen Brief context only while its Sources reach the audience, the briefing Agent and its model", async () => {
    if (!db.available) return;
    const connectionPolicy = { spaceId: SPACE, ownerUserId: OWNER };
    const connection = await seedSourceConnection(db.pool, connectionPolicy);
    const brief = randomUUID();
    await db.pool.query(
      `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES ($1,$2,$3,'v40','Briefed goal','active',$4::jsonb,'published',now(),$5,now())`,
      [brief, SPACE, PROJECT, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }]), OWNER],
    );
    await db.pool.query("UPDATE projects SET active_brief_version_id=$2 WHERE id=$1", [PROJECT, brief]);
    const profile = (await db.pool.query<{ id: string }>(
      "SELECT id FROM agent_runtime_profiles WHERE space_id=$1 AND agent_id=$2 AND is_default", [SPACE, AGENT_ID])).rows[0]!.id;
    const scope = projectBriefingScope(SPACE, PROJECT);
    const source = { type: "brief_version" as const, id: brief, revision: "v40" };
    const allowed = async (options?: Parameters<typeof scope.contextState>[2]) =>
      (await scope.contextState(db.pool, [source], options)).allowed.has(`brief_version:${brief}`);
    const execution = { agent_id: AGENT_ID, runtime_profile_id: profile };

    expect(await allowed()).toBe(true);
    expect(await allowed({ egress: execution })).toBe(true);
    // Locked to another Agent: still the audience's, no longer this briefing Agent's.
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, consent: { allowed_agent_ids: [randomUUID()] } });
    expect(await allowed()).toBe(true);
    expect(await allowed({ egress: execution })).toBe(false);
    // Kept from external models: refused for an external destination.
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, egress: "local_provider_allowed" });
    expect(await allowed({ egress: { destination: "external_provider" } })).toBe(false);
    expect(await allowed({ egress: { destination: "local_provider" } })).toBe(true);
    // Withdrawn from the audience: no longer allowed at all.
    await db.pool.query("UPDATE source_connections SET status='archived' WHERE id=$1", [connection]);
    expect(await allowed()).toBe(false);
  });

  it("lets a reading Run carry the Project Brief only to a model its Sources consent to", async () => {
    if (!db.available) return;
    const connectionPolicy = { spaceId: SPACE, ownerUserId: OWNER };
    const connection = await seedSourceConnection(db.pool, { ...connectionPolicy, egress: "local_provider_allowed" });
    const brief = randomUUID();
    await db.pool.query(
      `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES ($1,$2,$3,'v41','Reading goal','active',$4::jsonb,'published',now(),$5,now())`,
      [brief, SPACE, PROJECT, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }]), OWNER],
    );
    await db.pool.query("UPDATE projects SET active_brief_version_id=$2 WHERE id=$1", [PROJECT, brief]);
    // A vendor CLI reading Run: an external destination.
    const run = { id: randomUUID(), space_id: SPACE, runtime_key: "opencode", model_provider_id: null, agent_id: AGENT_ID,
      instructed_by_user_id: OWNER, execution_kind: "agent", contract_snapshot_json: {}, model_override_json: {} } as unknown as RunRecord;
    await expect(assertReadingRunEgress(db.pool, run, null, PROJECT)).rejects.toMatchObject({ statusCode: 403 });
    // Without the Project's context the Brief is not carried.
    await expect(assertReadingRunEgress(db.pool, run, null)).resolves.toBeUndefined();
    await setSourceConnectionPolicy(db.pool, connection, connectionPolicy);
    await expect(assertReadingRunEgress(db.pool, run, null, PROJECT)).resolves.toBeUndefined();
    // Locked to another Agent: refused again.
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, consent: { allowed_agent_ids: [randomUUID()] } });
    await expect(assertReadingRunEgress(db.pool, run, null, PROJECT)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("refuses to accept a definition whose base Brief is gone, and applies one stored with its whole Brief as it is", async () => {
    if (!db.available) return;
    const registry = new ProposalApplierRegistry();
    registerProjectDefinitionProposalAppliers(registry);
    const insert = async (payload: Record<string, unknown>) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,proposal_type,status,risk_level,urgency,preview,title,payload_json,created_at,updated_at,visibility,access_level,project_id,created_by_user_id)
         VALUES ($1,$2,'project_brief_publish','pending','medium','normal',false,'Define',$3::jsonb,now(),now(),'space_shared','full',$4,$5)`,
        [id, SPACE, JSON.stringify({ proposal_type: "project_brief_publish", action_id: "project.propose_definition", project_id: PROJECT, ...payload }), PROJECT, OWNER],
      );
      return proposalRowToApplyProposal(id);
    };
    await expect(registry.apply({ config: {} as ServerConfig, db: db.pool, userId: OWNER,
      proposal: await insert({ goal: "Kept", base_brief_version_id: randomUUID() }) })).rejects.toMatchObject({ statusCode: 409 });
    await expect(registry.apply({ config: {} as ServerConfig, db: db.pool, userId: OWNER,
      proposal: await insert({ goal: "Kept", base_brief_version_id: null, added_confirmed_decisions: "not a list" }) })).rejects.toMatchObject({ statusCode: 422 });
    await registry.apply({ config: {} as ServerConfig, db: db.pool, userId: OWNER,
      proposal: await insert({ goal: "Legacy goal", constraints: "Legacy constraint", confirmed_decisions: ["Legacy decision"] }) });
    expect((await db.pool.query(
      "SELECT b.goal, b.constraints, b.confirmed_decisions_json FROM projects p JOIN project_brief_versions b ON b.id=p.active_brief_version_id WHERE p.id=$1",
      [PROJECT])).rows[0]).toEqual({ goal: "Legacy goal", constraints: "Legacy constraint", confirmed_decisions_json: ["Legacy decision"] });
  });

  it("shows a legacy definition proposal's inherited title only to a reader of the Sources its Brief cites, and still applies it as stored", async () => {
    if (!db.available) return;
    const stranger = randomUUID();
    await db.pool.query(`INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'Stranger', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [stranger]);
    const connection = await seedSourceConnection(db.pool, { spaceId: SPACE, ownerUserId: stranger });
    const insertLegacy = async (title: string, payload: Record<string, unknown>) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO proposals (id,space_id,proposal_type,status,risk_level,urgency,preview,title,payload_json,created_at,updated_at,visibility,access_level,project_id,created_by_user_id,created_by_run_id)
         VALUES ($1,$2,'project_brief_publish','pending','medium','normal',false,$3,$4::jsonb,now(),now(),'space_shared','full',$5,$6,$7)`,
        [id, SPACE, title, JSON.stringify({ proposal_type: "project_brief_publish", action_id: "project.propose_definition", project_id: PROJECT, ...payload }), PROJECT, OWNER, RUN_ID],
      );
      return id;
    };
    // Stored by the earlier importer: the whole Brief, its goal inherited from a Brief citing the stranger's Source.
    const cited = await insertLegacy("Define Project: WITHHELD goal", {
      goal: "WITHHELD goal", confirmed_decisions: ["Imported decision"],
      source_refs: [{ source_type: "project", source_id: PROJECT, source_connection_id: connection }],
    });
    const uncited = await insertLegacy("Define Project: Plain goal", { goal: "Plain goal", source_refs: [] });
    const proposals = new PgProposalRepository(db.pool);
    const reads = async () => ({
      list: await proposals.listVisible(SPACE, OWNER, { status: null, projectId: PROJECT, limit: 50, offset: 0 }),
      detail: await proposals.getVisible(SPACE, OWNER, cited),
      released: await proposalTitleReleased(db.pool, { spaceId: SPACE, userId: OWNER }, cited),
      cards: await loadProjectChatActionPreviews(db.pool, SPACE, RUN_ID),
    });
    const withheld = await reads();
    expect(JSON.stringify(withheld)).not.toContain("WITHHELD");
    expect(withheld.detail).toMatchObject({ id: cited, proposed_title: "Project brief publish", status: "pending" });
    expect(withheld.released).toBe(false);
    expect(withheld.list.items.find(item => item.id === uncited)?.proposed_title).toBe("Define Project: Plain goal");
    expect(withheld.cards.find(card => card.proposal_id === uncited)?.title).toBe("Define Project: Plain goal");

    // Once the person reads that Source, the list and detail show the stored title; the card shared by every reader does not.
    await setSourceConnectionPolicy(db.pool, connection, { spaceId: SPACE, ownerUserId: stranger, readers: [OWNER] });
    const released = await reads();
    expect(released.detail?.proposed_title).toBe("Define Project: WITHHELD goal");
    expect(released.list.items.find(item => item.id === cited)?.proposed_title).toBe("Define Project: WITHHELD goal");
    expect(released.released).toBe(true);
    expect(released.cards.find(card => card.proposal_id === cited)?.title).toBe("Project brief publish");

    // Acceptance is unchanged: the stored Brief is applied as it is.
    await setSourceConnectionPolicy(db.pool, connection, { spaceId: SPACE, ownerUserId: stranger });
    const registry = new ProposalApplierRegistry();
    registerProjectDefinitionProposalAppliers(registry);
    await registry.apply({ config: {} as ServerConfig, db: db.pool, proposal: await proposalRowToApplyProposal(cited), userId: OWNER });
    expect((await db.pool.query(
      "SELECT b.goal, b.confirmed_decisions_json FROM projects p JOIN project_brief_versions b ON b.id=p.active_brief_version_id WHERE p.id=$1",
      [PROJECT])).rows[0]).toEqual({ goal: "WITHHELD goal", confirmed_decisions_json: ["Imported decision"] });
  });

  it("reuses a pending definition only on the Brief it was drafted on, and never lets a replaced base overwrite a newer Brief", async () => {
    if (!db.available) return;
    const kernel = new ProjectKernelService(db.pool);
    const insertBrief = async (scope: string) => {
      const draft = await kernel.createBriefVersion(ownerIdentity(), PROJECT, { goal: "Earlier goal", scope_included: scope });
      const id = String((draft as { id: string }).id);
      await kernel.submitBriefForReview(ownerIdentity(), PROJECT, id);
      await kernel.publishBrief(ownerIdentity(), PROJECT, id);
      return id;
    };
    const service = new ProjectDefinitionProposalService(db.pool);
    const registry = new ProposalApplierRegistry();
    registerProjectDefinitionProposalAppliers(registry);
    const accept = async (id: string) => registry.apply({ config: {} as ServerConfig, db: db.pool, proposal: await proposalRowToApplyProposal(id), userId: OWNER });
    const activeBrief = async () => (await db.pool.query(
      "SELECT b.goal, b.scope_included FROM projects p JOIN project_brief_versions b ON b.id=p.active_brief_version_id WHERE p.id=$1", [PROJECT])).rows[0];
    const pendingCount = async () => Number((await db.pool.query(
      "SELECT count(*) AS n FROM proposals WHERE project_id=$1 AND proposal_type='project_brief_publish' AND status='pending'", [PROJECT])).rows[0].n);

    const baseA = await insertBrief("Scope A");
    const drafted = await service.proposeDefinition(ownerIdentity(), PROJECT, { goal: "Shared goal" },
      { agentId: AGENT_ID, runId: RUN_ID, idempotencyKey: "define-on-a" });
    // A repeated request, and the same wording from a later turn, reuse the draft while its base is current.
    expect((await service.proposeDefinition(ownerIdentity(), PROJECT, { goal: "Shared goal" },
      { agentId: AGENT_ID, runId: RUN_ID, idempotencyKey: "define-on-a" })).proposal.id).toBe(drafted.proposal.id);
    expect((await service.proposeDefinition(ownerIdentity(), PROJECT, { goal: "Shared goal" },
      { agentId: AGENT_ID })).proposal.id).toBe(drafted.proposal.id);
    expect(await pendingCount()).toBe(1);

    // A Brief is published meanwhile. The draft on A may no longer be accepted:
    // it would bring back A's scope over B's.
    await insertBrief("Scope B");
    await expect(accept(String(drafted.proposal.id))).rejects.toMatchObject({ statusCode: 409 });
    expect(await activeBrief()).toEqual({ goal: "Earlier goal", scope_included: "Scope B" });
    // The same wording proposed again is drafted anew on B; the draft on A is superseded.
    const redrafted = await service.proposeDefinition(ownerIdentity(), PROJECT, { goal: "Shared goal" }, { agentId: AGENT_ID });
    expect(redrafted.proposal.id).not.toBe(drafted.proposal.id);
    expect((await db.pool.query("SELECT status, payload_json->>'base_brief_version_id' AS base FROM proposals WHERE id=$1",
      [drafted.proposal.id])).rows[0]).toEqual({ status: "superseded", base: baseA });
    expect(await pendingCount()).toBe(1);
    // Accepted as usual, it keeps what B says and changes only the goal.
    await accept(String(redrafted.proposal.id));
    expect(await activeBrief()).toEqual({ goal: "Shared goal", scope_included: "Scope B" });
  });

  it("coalesces a retry that does not reuse an idempotency key", async () => {
    if (!db.available) return;
    const service = new ProjectDefinitionProposalService(db.pool);
    const first = await service.proposeDefinition(ownerIdentity(), PROJECT, {
      goal: "Build a reliable personal agent memory MVP",
    }, { agentId: AGENT_ID, runId: RUN_ID, idempotencyKey: "define-call-1" });
    const second = await service.proposeDefinition(ownerIdentity(), PROJECT, {
      goal: "Build a reliable personal agent memory MVP, revised wording",
    }, { agentId: AGENT_ID, runId: RUN_ID, idempotencyKey: "define-call-2" });

    expect(second.proposal.id).toBe(first.proposal.id);
    const count = await db.pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM proposals WHERE proposal_type='project_brief_publish'",
    );
    expect(count.rows[0]?.total).toBe("1");
  });
});

describe("Undo, once the Thread has moved on elsewhere (real Postgres)", () => {
  // The symmetric half of the memory rule: an Undo the domain command would
  // refuse is a button that can only fail, so the feed stops offering it —
  // but only where it would actually fail.
  it("stops offering to reopen a Thread the person archived and then resolved", async () => {
    if (!db.available) return;
    const run = await new PgRunRepository(db.pool).getAgentRun(SPACE, RUN_ID);
    if (!run) throw new Error("Test Run was not created");
    const dispatcher = await SystemActionDispatcher.create(
      loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      run
    );
    await dispatcher.dispatch({
      id: "create-thread-undo-scope",
      name: "inquiry.create_thread",
      arguments_json: JSON.stringify({ kind: "question", statement: "Does the feed keep offering this?" }),
    });
    const thread = await db.pool.query<{ object_id: string }>(
      `SELECT object_id FROM inquiry_threads WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT],
    );
    const threadId = thread.rows[0]!.object_id;
    const iterations = new InquiryIterationService(db.pool);

    // Resolved elsewhere: archiving it is still legal, and still records the
    // reversal, so the Undo stays.
    await iterations.transitionLifecycle(ownerIdentity(), PROJECT, threadId, {
      lifecycle_status: "resolved", reason: "Answered in the Area",
    });
    const afterResolve = await getProjectUpdates(db.pool, ownerIdentity(), PROJECT, null);
    expect(afterResolve.items.find((item) => item.event_kind === "thread.created")?.undo)
      .toMatchObject({ action: "archive_thread" });

    // Archived elsewhere: archiving again is a 409, so the button goes.
    await iterations.transitionLifecycle(ownerIdentity(), PROJECT, threadId, {
      lifecycle_status: "archived", reason: "Filed away in the Area",
    });
    const afterArchive = await getProjectUpdates(db.pool, ownerIdentity(), PROJECT, null);
    expect(afterArchive.items.find((item) => item.event_kind === "thread.created")?.undo).toBeNull();
    // And the row that archiving wrote offers the reversal that does apply.
    expect(afterArchive.items.find((item) => item.event_kind === "thread.archived")?.undo)
      .toMatchObject({ action: "reopen_thread" });

    // Reopening from `resolved` is the one divergence: the transition
    // succeeds but `transitionLifecycle` records `thread.reopened` only for
    // `archived -> active`, so nothing would ever mark this row undone and it
    // would go on offering to re-activate a Thread the person had concluded.
    await iterations.transitionLifecycle(ownerIdentity(), PROJECT, threadId, {
      lifecycle_status: "resolved", reason: "Concluded after all",
    });
    const afterReResolve = await getProjectUpdates(db.pool, ownerIdentity(), PROJECT, null);
    expect(afterReResolve.items.find((item) => item.event_kind === "thread.archived")?.undo).toBeNull();

    // A superseded Thread transitions to nothing at all, so it offers nothing.
    await db.pool.query(
      `UPDATE inquiry_threads SET lifecycle_status = 'superseded', attention_state = 'archived'
        WHERE object_id = $1 AND space_id = $2`,
      [threadId, SPACE],
    );
    const afterSupersede = await getProjectUpdates(db.pool, ownerIdentity(), PROJECT, null);
    expect(afterSupersede.items.filter((item) => item.undo !== null)).toEqual([]);
  });
});
