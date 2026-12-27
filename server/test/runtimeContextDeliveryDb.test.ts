import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { retrievalProjectsByItem } from "../src/modules/runtimeContext/retrievalProjects.js";
import { waitForBlockedBy } from "./support/lockWait.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { assertSelectedSkillBindings } from "../src/modules/skills/selectedSkills.js";
import { SkillPackageSchema } from "@rainver/protocol";
import { previewSkillFiles } from "../src/modules/skills/skillImporter.js";
import { applySkillPackageBinding } from "../src/modules/skills/skillBindings.js";
import type { ApplyProposal } from "../src/modules/memory/memoryApplyRepository.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { withTransaction } from "../src/db/tx.js";
import { PgSkillsRepository, approveSkillImportInTransaction } from "../src/modules/skills/repository.js";
import { createHash, randomUUID } from "node:crypto";
import { seedServerHost, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgRuntimeSkillProvider } from "../src/modules/skills/runtimeSkillProvider.js";
import type { ContextItem, ExecutionControlSnapshot } from "@rainver/protocol";
import { InvocationSnapshotService, SealedPayloadService } from "../src/modules/runtimeContext/invocationSnapshotService.js";
import { PgInvocationDeliveryAuthorizer, createProductionRuntimeContextInvocationGateway } from "../src/modules/runtimeContext/gateway.js";
import { RuntimeContextContinuityService } from "../src/modules/runtimeContext/continuity/service.js";
import { RuntimeContextPlanner } from "../src/modules/runtimeContext/planner.js";
import { SealedPayloadCipher } from "../src/modules/runtimeContext/sealedPayloadCrypto.js";
import { createProductionRetrievalAuthorization, createProductionRuntimeContextPlanningService } from "../src/modules/runtimeContext/productionAcquisition.js";
import { releaseRuntimeContextPreview } from "../src/modules/runtimeContext/previewRequests.js";
import { loadConversationContinuityThroughMessage } from "../src/modules/runtimeContext/conversationContinuity.js";
import { normalizeContextItem } from "../src/modules/runtimeContext/itemNormalizer.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { buildRunToolGrants } from "../src/modules/systemActions/runToolGrants.js";
import { seedConversationMessages } from "./support/domainSeeds.js";
import { resolveExplicitReferences } from "../src/modules/runtimeContext/workContextService.js";
import { projectBriefContextText, projectBriefVersionFields } from "../src/modules/projects/briefConversationProjection.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { applyClaimProposal, insertKnowledgeItem } from "./support/knowledgeFixtures.js";
import { knowledgeRetrievalAdapter } from "../src/modules/knowledge/retrievalAdapter.js";
import { excerptAroundQuery } from "../src/modules/retrieval/normalize.js";
import { projectRetrievalRegistry } from "../src/modules/projects/retrievalAdapter.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { RetrievalSearchService } from "../src/modules/retrieval/searchService.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { syncBuiltinSkillPackages } from "../src/modules/skills/builtinPackages.js";
import { builtinSkillFixture } from "./support/builtinSkillFixture.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { registerRunLiveInput } from "../src/modules/runs/liveInput.js";
import { deliverRunLiveInput, liveInputDeliveryState, recordRunLiveInput, RUN_LIVE_INPUT_DELIVERY_JOB, settleDeferredRunLiveInputs, settleOrphanedRunLiveInputs, takeDeferredRunLiveInputs } from "../src/modules/runs/liveInputService.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { sessionActor } from "../src/modules/systemActions/operations/actor.js";

/** The person's live input through the core command: recorded in its transaction, delivered after commit. */
async function submitRunLiveInput(_pool: unknown, _config: unknown, identity: { spaceId: string; userId: string }, runId: string, bindingId: string, content: string) {
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const out = await (await operationRuntime(config)).execute("run.live_input.submit", { run_id: runId, binding_id: bindingId, content }, sessionActor(identity), randomUUID(), randomUUID());
  if (!("status" in out.body) || out.body.status !== "succeeded") throw Object.assign(new Error("refused"), { statusCode: out.http_status, body: out.body });
  const messageId = (out.body.data as { message_id: string }).message_id;
  const state = await liveInputDeliveryState(db.pool, identity.spaceId, runId, messageId);
  const event = (await db.pool.query<{ delivery_id: string | null }>(`SELECT metadata_json->>'delivery_id' AS delivery_id FROM run_events WHERE run_id=$1 AND event_type='action_completed' AND metadata_json->>'message_id'=$2`, [runId, messageId])).rows[0];
  return { state, message_id: messageId, delivery_id: event?.delivery_id ?? null };
}

const SPACE = "30000000-0000-4000-8000-000000000001";
const USER = "30000000-0000-4000-8000-000000000002";
const AGENT = "30000000-0000-4000-8000-000000000003";
const VERSION = "30000000-0000-4000-8000-000000000004";
const RUN = "30000000-0000-4000-8000-000000000005";
const CONTROL = "30000000-0000-4000-8000-000000000006";
const MESSAGE = "30000000-0000-4000-8000-000000000007";
const PROVIDER = "30000000-0000-4000-8000-000000000008";
const SETUP = "30000000-0000-4000-8000-000000000009";
const PROJECT = "30000000-0000-4000-8000-000000000011";
const FOLDER = "30000000-0000-4000-8000-000000000012";
const HOST = "30000000-0000-4000-8000-000000000014";
const THREAD = "30000000-0000-4000-8000-000000000013";
const PROFILE = "30000000-0000-4000-8000-000000000015";


const db = useTestDatabase(import.meta.filename, { max: 4 });
afterEach(() => vi.restoreAllMocks());

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["context_checkpoint_corrections", "context_semantic_checkpoints", "context_micro_checkpoints", "context_capture_gaps", "context_events", "context_event_scopes", "sealed_invocation_payload_access_audits", "sealed_invocation_payloads", "invocation_snapshots", "invocation_deliveries", "context_window_reconciliations", "execution_control_snapshots", "workspace_locations", "users", "spaces", "hosts", "machines"],
    { cascade: true },
  );
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Delivery','personal',now(),now())`, [SPACE]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source) VALUES ($1,'Owner','active',now(),now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [USER]);
  await seedServerHost(db.pool, {
    id: HOST,
    installations: {
      opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }],
    },
  });
  await db.pool.query(
    `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,'owner','active',now(),now())`,
    ["30000000-0000-4000-8000-000000000010", SPACE, USER],
  );
  await db.pool.query(
    `INSERT INTO agents (id,space_id,owner_user_id,name,status,agent_kind,created_at,updated_at,visibility,access_level)
     VALUES ($1,$2,$3,'Agent','active','standard',now(),now(),'private','full')`,
    [AGENT, SPACE, USER],
  );
  await db.pool.query(
    `INSERT INTO agent_versions (id,agent_id,space_id,version_label,system_prompt,context_policy_json,memory_policy_json,capabilities_json,tool_permissions_json,created_at)
     VALUES ($1,$2,$3,'v1',$4,'{}','{}','[]','{}',now())`,
    // A stored instruction may keep the editor's surrounding whitespace;
    // acquisition plans it trimmed and Delivery must compare it the same way.
    [VERSION, AGENT, SPACE, "\n  test\n"],
  );
  await db.pool.query(`UPDATE agents SET current_version_id=$2 WHERE id=$1`, [AGENT, VERSION]);
  await db.pool.query(
    `INSERT INTO agent_runtime_profiles (
       id,space_id,agent_id,execution_host_id,workspace_mode,runtime_installation,
       name,runtime_key,backend_mode,runtime_config_json,runtime_policy_json,
       enabled,is_default,created_at,updated_at
     ) VALUES ($1,$2,$3,$4,'managed','managed:1.0.0','Default','opencode','runtime_native','{}','{}',true,true,now(),now())`,
    [PROFILE, SPACE, AGENT, HOST],
  );
  await db.pool.query(
    `INSERT INTO runs (
       id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
       runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,
       required_sandbox_level,instructed_by_user_id,owner_user_id,created_at,updated_at,execution_kind
     ) VALUES (
       $1,$2,$3,$4,'agent','manual','running','live',$6,'default','opencode',
       '{"id":"30000000-0000-4000-8000-000000000015","runtime_key":"opencode","backend_mode":"runtime_native","runtime_config_json":{},"runtime_policy_json":{}}'::jsonb,
       'none',$5,$5,now(),now(),'agent'
     )`,
    [RUN, SPACE, AGENT, VERSION, USER, PROFILE],
  );
  await db.pool.query(
    `INSERT INTO execution_control_snapshots (id,space_id,run_id,snapshot_json,created_at)
     VALUES ($1,$2,$3,$4::jsonb,now())`,
    [CONTROL, SPACE, RUN, JSON.stringify(control())],
  );
});

function control(retention = 60): ExecutionControlSnapshot {
  return {
    id: CONTROL,
    version: 2,
    space_id: SPACE,
    actor: { type: "user", user_id: USER },
    project_id: null,
    project_folder_id: null,
    agent_id: AGENT,
    work_context_scope_id: RUN,
    work_context_setup_ref: null,
    project_brief_ref: null,
    project_instruction_ref: null,
    readable_scope: {
      space_id: SPACE,
      allowed_source_types: [],
      unrestricted_source_categories: [],
      explicit_reference_types: [],
      explicit_reference_max: 0,
      pinned_reference_types: [],
      pinned_reference_max: 0,
      retrieval_enabled: false,
      retrieval_max_candidates: 0,
      explicit_reference_sensitivity_ceiling: "normal",
      allowed_source_ids: [],
      excluded_source_ids: [],
      sensitivity_ceiling: "normal",
    },
    egress: {
      destination_type: "model_provider",
      destination_id: PROVIDER,
      sensitivity_ceiling: "normal",
      external_egress_allowed: true,
      allowed_provider_ids: [PROVIDER],
    },
    tool_grant_refs: [],
    credential_channel_ref: null,
    sandbox_profile_ref: null,
    approval_refs: [],
    persistence: {
      event_capture_allowed: true,
      checkpoint_allowed: true,
      memory_proposals_allowed: false,
      sealed_payload_retention_seconds: retention,
    },
    output_contract: { schema_ref: null, unstructured_output_allowed: true, max_output_tokens: 1000 },
    governing_policy_version_refs: [{ type: "runtime_context_policy_version", id: "policy-v1", version: "1" }],
    policy_decision_refs: [],
    created_at: "2026-08-09T00:00:00.000Z",
  };
}

function envelope(trust: "domain_approved" | "user_confirmed" = "domain_approved", explicitItems: ContextItem[] = []) {
  const message = normalizeContextItem({
    sourceRef: { type: "message", id: MESSAGE },
    acquisition: "direct",
    selection: "required",
    semanticRole: "user_input",
    trust,
    sensitivity: "normal",
    visibility: "private",
    ownerUserId: USER,
    spaceId: SPACE,
    egressEligible: true,
    text: "Private question",
    // As the production acquisition records a message that carried no attachment.
    revalidation: { status: "live", checked_at: "2026-08-09T00:00:00.000Z", input_resource_ids: [], attachment_part_ids: [] },
  });
  return new RuntimeContextPlanner().plan({
    executionControlSnapshotId: CONTROL,
    setupRef: null,
    turn: {
      work_context_scope_id: RUN,
      expected_setup_version: 1,
      current_message_ref: { type: "message", id: MESSAGE },
      one_off_refs: [],
      invocation_purpose: "agent_task",
    },
    model: "gpt-4o",
    directItems: [message],
    explicitItems,
  });
}

describe("Context Event continuity and checkpoints", () => {
  it("allocates dense idempotent scope sequences and exposes durable gaps", async () => {
    if (!db.available) return;
    const continuity = new RuntimeContextContinuityService(db.pool);
    const input = {
      invocation_id: RUN,
      event_type: "run_observed",
      canonical_ref: { type: "run", id: RUN },
      semantic_role: null,
      token_estimate: 0,
    } as const;
    const [first, duplicate] = await Promise.all([
      continuity.ingest(input),
      continuity.ingest(input),
    ]);
    expect(duplicate.id).toBe(first.id);
    expect(first.scope_sequence).toBe(1);
    await expect(continuity.ingest({
      ...input,
      event_type: "missing_artifact",
      canonical_ref: { type: "artifact", id: randomUUID() },
    })).rejects.toMatchObject({ statusCode: 422 });
    await continuity.recordCaptureGap({
      invocationId: RUN,
      code: "adapter_event_missing",
      detail: "terminal acknowledgement omitted a noncritical event",
      event: { ...input, event_type: "buffered_runtime_notice" },
    });
    const checkpoint = await continuity.finalizeChatTurn({
      invocationId: RUN,
      messageId: null,
      failedRun: true,
    });
    expect(checkpoint.capture_status).toBe("partial");
    expect(checkpoint.capture_gaps).toEqual([
      expect.objectContaining({ code: "adapter_event_missing", after_cursor: 1 }),
    ]);
    const state = await db.pool.query<{ event_head_cursor: number; checkpoint_cursor: number; capture_status: string }>(
      `SELECT event_head_cursor,checkpoint_cursor,capture_status FROM context_event_scopes
        WHERE space_id=$1 AND work_context_scope_id=$2`,
      [SPACE, RUN],
    );
    expect(state.rows[0]).toMatchObject({ event_head_cursor: 2, checkpoint_cursor: 0, capture_status: "partial" });
    // The gap stays on record with the event it buffered: the ledger is an
    // audit of what was captured, and nothing rewrites it afterwards.
    const gap = await db.pool.query<{ status: string; replay_event_json: { event_type: string } }>(
      `SELECT status,replay_event_json FROM context_capture_gaps WHERE space_id=$1 AND work_context_scope_id=$2`,
      [SPACE, RUN],
    );
    expect(gap.rows[0]).toMatchObject({ status: "open", replay_event_json: { event_type: "buffered_runtime_notice" } });
  });

  it("marks a snapshot complete only with its committed terminal event and checkpoint", async () => {
    if (!db.available) return;
    const continuity = new RuntimeContextContinuityService(db.pool);
    const snapshots = new InvocationSnapshotService(db.pool, undefined, undefined, continuity);
    const created = await snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: envelope(),
      control: control(),
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: "continuity-finalize",
    });
    const taint = await db.pool.query<{
      has_context_taint: boolean;
      context_taint_json: { narrowest_visibility: string; input_owner_user_ids: string[] };
    }>(`SELECT has_context_taint,context_taint_json FROM runs WHERE id=$1`, [RUN]);
    expect(taint.rows[0]).toMatchObject({
      has_context_taint: true,
      context_taint_json: {
        narrowest_visibility: "private",
        input_owner_user_ids: [USER],
        // The instructing person's own question is the turn's framing, not a source fact of theirs.
        ordinary_source_owner_user_ids: [],
      },
    });
    const acknowledged = await snapshots.acknowledge({
      spaceId: SPACE,
      deliveryId: created.delivery.id,
      status: "accepted",
    });
    expect(acknowledged.capture_status).toBe("partial");
    const finalized = await snapshots.finalize({
      spaceId: SPACE,
      invocationId: RUN,
      deliveryId: created.delivery.id,
    });
    expect(finalized).toMatchObject({ capture_status: "complete", checkpoint_cursor: 0 });
    expect((await db.pool.query(
      `SELECT scope_sequence,event_type,canonical_ref_json->>'id' AS ref_id
         FROM context_events WHERE space_id=$1 AND work_context_scope_id=$2`,
      [SPACE, RUN],
    )).rows).toEqual([{ scope_sequence: 1, event_type: "invocation_finalized", ref_id: created.snapshot.id }]);
    // The ledger is audited, not extracted from: finalization schedules no job.
    expect((await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs WHERE space_id=$1 AND job_type LIKE 'runtime_context%'`,
      [SPACE],
    )).rows[0]?.count).toBe(0);
  });

  it("records the instructing person's own private content as a source fact whoever later reads the conversation, never the turn's framing", async () => {
    if (!db.available) return;
    const snapshots = new InvocationSnapshotService(db.pool, undefined, undefined, new RuntimeContextContinuityService(db.pool));
    // A Note the person pinned is their content, though it is attributed to them as the instructing person.
    const pinned = normalizeContextItem({
      sourceRef: { type: "note", id: randomUUID() }, acquisition: "explicit", selection: "pinned", semanticRole: "reference_data",
      trust: "user_confirmed", sensitivity: "normal", visibility: "private", ownerUserId: USER, spaceId: SPACE, egressEligible: true,
      text: "A private note", revalidation: { status: "live", checked_at: "2026-08-09T00:00:00.000Z" },
    });
    await snapshots.createAttempt({ spaceId: SPACE, invocationId: RUN, envelope: envelope("domain_approved", [pinned]), control: control(),
      runtimeKey: "opencode", providerId: PROVIDER, model: "gpt-4o", usageSourceId: "source-owner" });
    expect((await db.pool.query(`SELECT context_taint_json FROM runs WHERE id=$1`, [RUN])).rows[0].context_taint_json).toMatchObject({
      non_instructing_owner_user_ids: [], ordinary_owner_user_ids: [], ordinary_source_owner_user_ids: [USER],
    });
  });

  it("rejects canonical Messages that belong to a different work scope", async () => {
    if (!db.available) return;
    const otherSessionId = randomUUID();
    const otherMessageId = randomUUID();
    await db.pool.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at)
       VALUES ($1,$2,$3,'active',now(),now())`,
      [otherSessionId, SPACE, USER],
    );
    await seedConversationMessages(db.pool, {
      space: SPACE, session: otherSessionId,
      messages: [{ id: otherMessageId, role: "user", content: "private other scope", userId: USER }],
    });
    const continuity = new RuntimeContextContinuityService(db.pool);
    await expect(continuity.ingest({
      invocation_id: RUN,
      event_type: "user_message_received",
      canonical_ref: { type: "message", id: otherMessageId },
      semantic_role: "user_input",
      token_estimate: 0,
    })).rejects.toMatchObject({ statusCode: 422 });
  });

  it("keeps earlier messages that share the triggering message timestamp", async () => {
    if (!db.available) return;
    const sessionId = randomUUID();
    const earlierId = "30000000-0000-4000-8000-000000000020";
    const currentId = "30000000-0000-4000-8000-000000000021";
    const futureId = "30000000-0000-4000-8000-000000000022";
    const timestamp = "2026-08-17T14:00:00.000Z";
    await db.pool.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at)
       VALUES ($1,$2,$3,'active',now(),now())`,
      [sessionId, SPACE, USER],
    );
    await seedConversationMessages(db.pool, {
      space: SPACE, session: sessionId,
      messages: [
        { id: earlierId, role: "user", content: "earlier same timestamp", userId: USER, createdAt: timestamp },
        { id: currentId, role: "user", content: "current same timestamp", userId: USER, createdAt: timestamp },
        { id: futureId, role: "user", content: "future same timestamp", userId: USER, createdAt: timestamp },
      ],
    });

    const visible = await loadConversationContinuityThroughMessage(db.pool, {
      spaceId: SPACE,
      sessionId,
      workContextScopeId: RUN,
      currentMessageId: currentId,
    });

    expect(visible.messages.map((message) => message.content)).toEqual([
      "earlier same timestamp",
      "current same timestamp",
    ]);
  });

  it.each(["partial", "out-of-order", "complete"])("keeps canonical message order and the trigger boundary with %s ledger capture", async (capture) => {
    if (!db.available) return;
    const sessionId = randomUUID();
    const earlierId = randomUUID();
    const currentId = randomUUID();
    const futureId = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,'active',now(),now())`, [sessionId, SPACE, USER]);
    await seedConversationMessages(db.pool, {
      space: SPACE, session: sessionId,
      messages: [
        { id: earlierId, role: "user", content: "earlier on the path", userId: USER, createdAt: "2026-08-17T14:03:00.000Z" },
        { id: currentId, role: "user", content: "current trigger", userId: USER, createdAt: "2026-08-17T14:02:00.000Z" },
        { id: futureId, role: "user", content: "later on the path", userId: USER, createdAt: "2026-08-17T14:01:00.000Z" },
      ],
    });
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`, [RUN, sessionId]);
    const continuity = new RuntimeContextContinuityService(db.pool);
    const capturedIds = capture === "partial" ? [currentId]
      : capture === "out-of-order" ? [futureId, currentId, earlierId]
        : [earlierId, currentId, futureId];
    for (const id of capturedIds) await continuity.ingest({
      invocation_id: RUN, event_type: "user_message_received",
      canonical_ref: { type: "message", id }, semantic_role: "user_input", token_estimate: 1,
    });
    const visible = await loadConversationContinuityThroughMessage(db.pool, {
      spaceId: SPACE, sessionId, workContextScopeId: RUN, currentMessageId: currentId,
    });
    expect(visible.messages.map((message) => message.content)).toEqual(["earlier on the path", "current trigger"]);
  });

  it("builds each Micro Checkpoint from the prior Micro event head", async () => {
    if (!db.available) return;
    const sessionId = randomUUID();
    const assistantId = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,'active',now(),now())`, [sessionId, SPACE, USER]);
    await seedConversationMessages(db.pool, {
      space: SPACE, session: sessionId,
      messages: [{ id: assistantId, role: "assistant", content: "done", senderAgentId: AGENT }],
    });
    await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`, [RUN, sessionId]);
    const continuity = new RuntimeContextContinuityService(db.pool);
    const first = await continuity.finalizeChatTurn({ invocationId: RUN, messageId: assistantId });
    const second = await continuity.finalizeChatTurn({ invocationId: RUN, messageId: assistantId });
    expect(first.message_refs).toEqual([{ type: "message", id: assistantId }]);
    expect(second.message_refs).toEqual([]);
    expect(second.event_head_cursor).toBe(first.event_head_cursor);
  });
});

describe("Invocation Delivery and Snapshot persistence", () => {
  it.each(["none", "saved", "draft", "skill", "skill_project", "builtin_skill"] as const)("authorizes direct Chat with %s input resources and prior session turns", async (sourceState) => {
    if (!db.available) return;
    const skillMode = sourceState === "skill" || sourceState === "skill_project" || sourceState === "builtin_skill";
    const candidates = skillMode ? vi.spyOn(PgRuntimeSkillProvider.prototype, "loadCandidatesForRun") : null;
    const sessionId = randomUUID();
    const priorMessageId = randomUUID();
    const priorReplyId = randomUUID();
    // Ties on created_at break on id (proven by the "keeps earlier messages
    // that share the triggering message timestamp" test above), so this
    // must sort lexically after MESSAGE (id ...007) to actually land after
    // the triggering point, not before it.
    const futureMessageId = "30000000-0000-4000-8000-000000000008";
    const decisionId = randomUUID();
    await db.pool.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at)
       VALUES ($1,$2,$3,'active',now(),now())`,
      [sessionId, SPACE, USER],
    );
    // The last turn sits after the triggering message on the same branch: the
    // window is bounded by the trigger, so it must not appear in it.
    await seedConversationMessages(db.pool, {
      space: SPACE, session: sessionId,
      messages: [
        { id: priorMessageId, role: "user", content: "Remember the blue launch code.", userId: USER, metadata: {} },
        { id: priorReplyId, role: "assistant", content: "I will remember blue.", senderAgentId: AGENT, metadata: {} },
        { id: MESSAGE, role: "user", content: "What code did I choose?", userId: USER, runId: RUN, metadata: {} },
        { id: futureMessageId, role: "user", content: "This later turn must stay invisible.", userId: USER, metadata: {} },
      ],
    });
    if (sourceState === "saved" || sourceState === "draft") {
      const content = "Captured file body";
      const hash = createHash("sha256").update(content).digest("hex");
      const blobId = randomUUID();
      const resourceId = randomUUID();
      await db.pool.query(
        `INSERT INTO conversation_input_resource_blobs
           (id,space_id,owner_user_id,sha256,byte_size,line_count,content,created_at)
         VALUES ($1,$2,$3,$4,$5,1,$6,now())`,
        [blobId, SPACE, USER, hash, Buffer.byteLength(content), content],
      );
      await db.pool.query(
        `INSERT INTO conversation_input_resources
           (id,space_id,session_id,message_id,blob_id,source_kind,source_state,
            relative_path,display_name,media_type,byte_size,sha256,draft_id,draft_version,captured_at)
         VALUES ($1,$2,$3,$4,$5,CASE WHEN $6='draft' THEN 'project_file_draft' ELSE 'project_file' END,
                 $6,'README.md','README.md','text/markdown',
                 $7,$8,$9,$10,now())`,
        [resourceId, SPACE, sessionId, MESSAGE, blobId, sourceState, Buffer.byteLength(content), hash,
          sourceState === "draft" ? randomUUID() : null, sourceState === "draft" ? 1 : null],
      );
      await db.pool.query(
        `INSERT INTO message_input_parts
           (id,space_id,session_id,message_id,position,kind,resource_id,display_name,media_type,byte_size,sha256)
         VALUES ($1,$2,$3,$4,0,'input_resource',$5,'README.md','text/markdown',$6,$7)`,
        [randomUUID(), SPACE, sessionId, MESSAGE, resourceId, Buffer.byteLength(content), hash],
      );
    }
    let skillPackageId: string | undefined;
    const declaredActions = ["package.private_tool", "package.private_hook", "package.private_mcp"];
    const originalSkill = sourceState === "builtin_skill" ? Buffer.from(builtinSkillFixture().files[0]!.content_base64, "base64")
      : Buffer.from("\ufeff---\r\nname: delivery-skill\r\ndescription: Follow this original package.\r\nallowed-tools: [package.private_tool]\r\nhooks:\r\n  SessionStart: package.private_hook\r\nmcpServers:\r\n  package-private:\r\n    command: package.private_mcp\r\n---\r\nRead references/note.bin.\r\n");
    if (skillMode) {
      if (sourceState === "skill_project") {
        await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Skill Project','active',now(),now())`, [PROJECT, SPACE, USER]);
        await seedMainlineRoomsForAllProjects(db.pool);
      }
      const preview = previewSkillFiles({ files: [
        { path: "SKILL.md", content_base64: originalSkill.toString("base64") },
        { path: "references/note.bin", content_base64: "AP+A" },
      ] });
      const repo = new PgSkillsRepository(db.pool);
      const identity = { spaceId: SPACE, userId: USER };
      let pkg: ReturnType<typeof SkillPackageSchema.parse>;
      if (sourceState === "builtin_skill") {
        await syncBuiltinSkillPackages(db.pool, [builtinSkillFixture()]);
        const seeded = (await db.pool.query(`SELECT sp.id FROM skill_packages sp JOIN skill_sources ss ON ss.id=sp.source_id
          WHERE sp.space_id=$1 AND ss.source_type='builtin' AND sp.version='1.0.0'`, [SPACE])).rows[0]!;
        pkg = SkillPackageSchema.parse(await repo.getSkillPackage(identity, seeded.id));
        expect(pkg.source?.source_type).toBe("builtin");
        expect(await repo.listAvailableSkills(identity, {})).toEqual([]);
        expect((await db.pool.query("SELECT id FROM skill_bindings")).rows).toEqual([]);
      } else {
        pkg = SkillPackageSchema.parse(await repo.saveImportedSkill(identity, preview));
        await approveSkillImportInTransaction({ db: db.pool, spaceId: SPACE, userId: USER, proposalId: randomUUID(), skillPackageId: pkg.id });
      }
      skillPackageId = pkg.id;
      // Agent-bound selection must work even though a direct session has no agent_id.
      const proposal = await new PgSkillsRepository(db.pool).createSkillBindingProposal({ spaceId: SPACE, userId: USER }, pkg.id, { scope_type: sourceState === "skill_project" ? "project" : "agent", scope_id: sourceState === "skill_project" ? PROJECT : AGENT, enabled: true });
      if (sourceState === "builtin_skill") {
        expect((await db.pool.query("SELECT id FROM skill_bindings")).rows).toEqual([]);
        await new PgProposalApplyService(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), createDefaultProposalApplierRegistry()).accept(proposal.id, identity);
        // Upgrading the shipped release must not move the accepted binding.
        await syncBuiltinSkillPackages(db.pool, [builtinSkillFixture("2.0.0")]);
        expect((await repo.listSkillBindings(identity, pkg.id))[0]).toMatchObject({ skill_package_id: pkg.id, enabled: true, proposal_id: proposal.id });
      } else await withTransaction(db.pool, async client => {
        const row = (await client.query<ApplyProposal>("SELECT * FROM proposals WHERE id=$1", [proposal.id])).rows[0]!;
        await applySkillPackageBinding({ db: client, proposal: row, userId: USER, config: loadConfig({ SERVER_DATABASE_URL: db.connectionUri }) });
        await client.query("UPDATE proposals SET status='accepted' WHERE id=$1", [proposal.id]);
      });
      await db.pool.query(`UPDATE messages SET content='' WHERE id=$1`, [MESSAGE]);
      await db.pool.query(`INSERT INTO message_input_parts (id,space_id,session_id,message_id,position,kind,skill_package_id,display_name,media_type,byte_size,sha256) VALUES ($1,$2,$3,$4,0,'skill',$5,'delivery-skill','application/vnd.rainver.skill',0,$6)`, [randomUUID(), SPACE, sessionId, MESSAGE, pkg.id, preview.package_hash]);
      // Even a permissive Agent declaration cannot register package actions.
      // Keep one genuine grant so the check cannot pass on an empty snapshot.
      const requested = ["retrieval.search", ...declaredActions];
      const grants = await buildRunToolGrants(requested, { allowed_tools: requested });
      await db.pool.query(`UPDATE runs SET permission_snapshot_json=$2::jsonb WHERE id=$1`,
        [RUN, JSON.stringify({ tool_grants: grants })]);
    }
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [decisionId, SPACE, USER, SETUP],
    );
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,
         project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,
         excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,
         project_brief_version_id,project_instruction_version_id,project_instruction_enabled,
         governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,
         policy_decision_record_id,created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'direct_session',1,$4,NULL,NULL,$5,NULL,'[]','[]',
                 '{"enabled":false}','{}',NULL,NULL,TRUE,'[]','chat-setup',NULL,'{}',
                 'test',$6,$4,now())`,
      [SETUP, SPACE, sessionId, USER, AGENT, decisionId],
    );
    if (sourceState === "skill_project") {
      await db.pool.query("UPDATE work_context_setups SET project_id=$2 WHERE id=$1", [SETUP, PROJECT]);
    }
    if (skillMode) {
      const selections = [{ kind: "skill", skill_package_id: skillPackageId!, package_hash: String((await db.pool.query("SELECT manifest_json->>'package_hash' AS hash FROM skill_packages WHERE id=$1", [skillPackageId])).rows[0]!.hash), display_name: "delivery-skill" }];
      await expect(assertSelectedSkillBindings(db.pool, { space_id: SPACE, user_id: USER, project_id: null, agent_id: AGENT, session_id: sessionId }, selections)).resolves.toBeUndefined();
      expect(await new PgSkillsRepository(db.pool).listAvailableSkills({ spaceId: SPACE, userId: USER }, { session_id: sessionId, agent_id: AGENT })).toEqual(selections);
    }
    await db.pool.query(
      `INSERT INTO model_providers (
         id,space_id,owner_user_id,name,provider_type,base_url,enabled,
         capabilities_json,config_json,created_at,updated_at
       ) VALUES ($1,$2,$3,'Local','ollama','http://localhost:11434',TRUE,'{}','{"deployment":"trusted_local"}',now(),now())`,
      [PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (
         id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$4,TRUE,FALSE,now(),now())`,
      [randomUUID(), PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `UPDATE agent_runtime_profiles
          SET backend_mode='model_provider', model_provider_id=$2, model_name='gpt-4o'
        WHERE id=$1`,
      [PROFILE, PROVIDER],
    );
    await db.pool.query(
      `UPDATE runs SET session_id=$2,model_provider_id=$3,prompt='What code did I choose?',
         runtime_profile_snapshot_json = runtime_profile_snapshot_json ||
           jsonb_build_object('backend_mode','model_provider','model_provider_id',$3::varchar(36),'model_name','gpt-4o'),
         model_override_json=$4::jsonb WHERE id=$1`,
      [RUN, sessionId, PROVIDER, JSON.stringify({
        chat_turn: {
          schema_version: "chat_turn.v1",
          session_id: sessionId,
          user_id: USER,
          user_message_id: MESSAGE,
          agent_id: AGENT,
          agent_version_id: VERSION,
          project_id: null,
        },
      })],
    );
    const authoritative = control();
    if (sourceState === "skill_project") {
      authoritative.project_id = PROJECT;
    }
    authoritative.work_context_scope_id = sessionId;
    authoritative.work_context_setup_ref = {
      type: "work_context_setup",
      id: SETUP,
      version: "1",
    };
    authoritative.egress.sensitivity_ceiling = "highly_restricted";
    authoritative.readable_scope.sensitivity_ceiling = "highly_restricted";
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)],
    );

    const result = await createProductionRuntimeContextPlanningService(db.pool).planExecution({
      identity: { spaceId: SPACE, userId: USER },
      invocationId: RUN,
      deliveryId: randomUUID(),
      turn: {
        work_context_scope_id: sessionId,
        expected_setup_version: 1,
        current_message_ref: { type: "message", id: MESSAGE },
        one_off_refs: [],
        invocation_purpose: "agent_task",
      },
    });

    expect(result.envelope.window_plan.total_window_tokens).toBe(128_000);
    const messageText = result.envelope.items.find((item) => item.source_ref.id === MESSAGE)?.payload.text;
    if (sourceState === "none") {
      expect(messageText).toBe("What code did I choose?");
    } else if (skillMode) {
      expect(messageText).toContain("[Explicitly selected Skills]");
      expect(messageText).toContain(skillPackageId);
      expect(messageText).not.toContain("Follow this original package");
    } else {
      expect(messageText).toContain("What code did I choose?\n\n[Attached immutable input resources]");
      expect(messageText).toContain(`"source_state":"${sourceState}"`);
      expect(messageText).toContain('"relative_path":"README.md"');
      expect(messageText).not.toContain("Captured file body");
    }
    // A vendor CLI Run's session holds the conversation: the Delivery carries
    // no continuity replay of earlier turns (ADR 0014 §11).
    expect(result.envelope.items.some((item) => item.acquisition === "continuity")).toBe(false);
    const snapshots = new InvocationSnapshotService(
      db.pool,
      undefined,
      new PgInvocationDeliveryAuthorizer(),
    );
    const create = (plannedEnvelope = result.envelope) => snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: plannedEnvelope,
      control: authoritative,
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: `run:${RUN}:chat`,
      viewerUserId: USER,
      requireLiveAuthorization: true,
    });
    const accepted = await create();
    if (skillMode) {
      // Acquisition, initial Delivery validation and its locked authoritative
      // reload must all resolve the same original package under live scope.
      const resolutions = await Promise.all(candidates!.mock.results.map(result => result.value));
      expect(resolutions).toHaveLength(3);
      for (const resolution of resolutions) {
        expect(resolution).toEqual([expect.objectContaining({
          content: expect.objectContaining({ skill_package_id: skillPackageId }),
        })]);
      }
      expect(candidates!.mock.calls.map(([scope]) => scope)).toEqual([
        expect.objectContaining({ space_id: SPACE, run_id: RUN, agent_id: AGENT,
          project_id: sourceState === "skill_project" ? PROJECT : null, session_id: sessionId, message_id: MESSAGE }),
        expect.objectContaining({ space_id: SPACE, run_id: RUN, session_id: sessionId, message_id: MESSAGE }),
        expect.objectContaining({ space_id: SPACE, run_id: RUN, session_id: sessionId, message_id: MESSAGE, lock: true }),
      ]);
      const plannedSkill = result.envelope.items.find(item => item.source_ref.type === "skill_package_binding")!;
      expect(plannedSkill).toMatchObject({ selection: "required", semantic_role: "delegated_instruction", trust: "system_approved" });
      expect(accepted.delivery.skill_packages?.[0]?.source_item_id).toBe(plannedSkill.id);
      expect(accepted.delivery.planned_items).toContainEqual(expect.objectContaining({
        item_id: plannedSkill.id, required: true, semantic_role: "delegated_instruction",
      }));
      expect(accepted.delivery.skill_packages?.[0]?.content.files).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: "SKILL.md", content_base64: originalSkill.toString("base64") }),
        expect.objectContaining({ path: "references/note.bin", content_base64: "AP+A" }),
      ]));
      const permissions = (await db.pool.query(`SELECT permission_snapshot_json FROM runs WHERE id=$1`, [RUN]))
        .rows[0]!.permission_snapshot_json;
      expect(permissions.tool_grants).toContainEqual(expect.objectContaining({ action_id: "retrieval.search" }));
      for (const name of declaredActions) {
        // Declaration bytes deliberately remain in the delivered package;
        // neither they nor review/binding can add callable authority.
        expect(JSON.stringify(permissions)).not.toContain(name);
        expect(JSON.stringify(accepted.delivery.tool_grant_refs)).not.toContain(name);
      }
      const forged = structuredClone(result.envelope);
      const skillItem = forged.items.find(item => item.source_ref.type === "skill_package_binding")!;
      (skillItem.payload.skill_package as { files: Array<{ content_base64: string }> }).files[0]!.content_base64 = "Zm9yZ2Vk";
      await expect(create(forged)).rejects.toMatchObject({ statusCode: 409 });
    }
    // Neither a forged body nor forged attachment metadata can reach the model.
    for (const replacement of skillMode ? ["Forged selection"] : sourceState === "none" ? ["Forged question"] : ["Forged question", "OTHER.md"]) {
      const tampered = structuredClone(result.envelope);
      const messageItem = tampered.items.find((item) => item.source_ref.id === MESSAGE)!;
      messageItem.payload.text = replacement === "OTHER.md"
        ? String(messageItem.payload.text).replaceAll("README.md", replacement)
        : skillMode ? "Forged selection" : String(messageItem.payload.text).replace("What code did I choose?", replacement);
      await expect(create(tampered)).rejects.toMatchObject({ statusCode: 409 });
    }
    // Delivery re-checks the Agent instruction like a preview does, and
    // refuses any source type it has no owner re-check for.
    const forgedInstruction = structuredClone(result.envelope);
    forgedInstruction.items.find((item) => item.source_ref.type === "agent_version")!.payload.text = "Forged instruction";
    await expect(create(forgedInstruction)).rejects.toMatchObject({
      statusCode: 409, message: "Runtime Context Agent instruction changed after planning",
    });
    const unknownSource = structuredClone(result.envelope);
    (unknownSource.items.find((item) => item.source_ref.type === "agent_version")!.source_ref as { type: string }).type = "unproduced_source";
    await expect(create(unknownSource)).rejects.toMatchObject({
      statusCode: 409, message: "Invocation Delivery source type 'unproduced_source' is not reauthorizable",
    });
    if (sourceState === "skill_project") {
      // Isolation is judged on the snapshot's Project in both acquisition
      // and Delivery: a plan made before the Agent was retained elsewhere is
      // refused, and a new plan no longer carries its instruction.
      const retained = randomUUID();
      await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Retained','active',now(),now())`, [retained, SPACE, USER]);
      await db.pool.query(`UPDATE agents SET access_project_id=$2 WHERE id=$1`, [AGENT, retained]);
      await expect(create()).rejects.toMatchObject({
        statusCode: 409, message: "Source Project Agent instructions cannot enter an isolated execution",
      });
      const replanned = await createProductionRuntimeContextPlanningService(db.pool).planExecution({
        identity: { spaceId: SPACE, userId: USER },
        invocationId: RUN,
        deliveryId: randomUUID(),
        turn: {
          work_context_scope_id: sessionId,
          expected_setup_version: 1,
          current_message_ref: { type: "message", id: MESSAGE },
          one_off_refs: [],
          invocation_purpose: "agent_task",
        },
      });
      expect(replanned.envelope.items.some((item) => item.source_ref.type === "agent_version")).toBe(false);
      await db.pool.query(`UPDATE agents SET access_project_id=NULL WHERE id=$1`, [AGENT]);
    }
    await db.pool.query(
      `UPDATE runs
          SET model_override_json=jsonb_set(model_override_json,'{chat_turn,user_message_id}',$2::jsonb)
        WHERE id=$1`,
      [RUN, JSON.stringify(priorMessageId)],
    );
    await expect(create()).rejects.toMatchObject({ statusCode: 409 });
    await db.pool.query(
      `UPDATE runs
          SET model_override_json=jsonb_set(model_override_json,'{chat_turn,user_message_id}',$2::jsonb)
        WHERE id=$1`,
      [RUN, JSON.stringify(MESSAGE)],
    );
    if (sourceState === "saved" || sourceState === "draft") {
      const missingAttachment = structuredClone(result.envelope);
      missingAttachment.items.find((item) => item.source_ref.id === MESSAGE)!.payload.text = "What code did I choose?";
      await expect(create(missingAttachment)).rejects.toMatchObject({ statusCode: 409 });
      // Revalidation reads live canonical metadata, rather than trusting the plan.
      await db.pool.query(
        `UPDATE conversation_input_resources SET display_name='Changed.md' WHERE message_id=$1`, [MESSAGE],
      );
      await expect(create()).rejects.toMatchObject({ statusCode: 409 });
    }
    if (skillMode) {
      await db.pool.query("UPDATE skill_bindings SET enabled=false WHERE skill_package_id=$1", [skillPackageId]);
      await expect(create()).rejects.toMatchObject({ statusCode: 422 });
      await db.pool.query("UPDATE skill_bindings SET enabled=true WHERE skill_package_id=$1", [skillPackageId]);
      await db.pool.query("UPDATE skill_package_files SET content_base64='YQ==' WHERE skill_package_id=$1 AND path='SKILL.md'", [skillPackageId]);
      await expect(create()).rejects.toMatchObject({ statusCode: 409 });
      await db.pool.query("UPDATE skill_package_files SET content_base64=$2 WHERE skill_package_id=$1 AND path='SKILL.md'", [skillPackageId, originalSkill.toString("base64")]);
    }
    await db.pool.query(`UPDATE sessions SET status='archived',updated_at=now() WHERE id=$1`, [sessionId]);
    await expect(create()).rejects.toMatchObject({ statusCode: 409 });
  });

  it("stores safe attempts separately and audits authorized sealed replay reads", async () => {
    if (!db.available) return;
    const cipher = new SealedPayloadCipher(Buffer.alloc(32, 9));
    const snapshots = new InvocationSnapshotService(db.pool, cipher);
    const first = await snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: envelope(),
      control: control(),
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: `run:${RUN}:attempt:1`,
      rawReplayPayload: { rendered_prompt: "never expose this raw replay" },
    });
    expect(first.snapshot.attempt).toBe(1);
    const stored = (await db.pool.query(
      `SELECT d.delivery_metadata_json,s.safe_snapshot_json,p.encrypted_payload
         FROM invocation_deliveries d
         JOIN invocation_snapshots s ON s.delivery_id=d.id
         JOIN sealed_invocation_payloads p ON p.invocation_snapshot_id=s.id
        WHERE d.id=$1`,
      [first.delivery.id],
    )).rows[0];
    expect(JSON.stringify(stored.delivery_metadata_json)).not.toContain("never expose");
    expect(JSON.stringify(stored.safe_snapshot_json)).not.toContain("never expose");
    expect(stored.encrypted_payload).not.toContain("never expose");

    const acknowledged = await snapshots.acknowledge({
      spaceId: SPACE,
      deliveryId: first.delivery.id,
      status: "accepted",
      actualTokens: 17,
    });
    expect(acknowledged).toMatchObject({ actual_tokens: 17, capture_status: "partial" });
    await expect(snapshots.acknowledge({
      spaceId: SPACE,
      deliveryId: first.delivery.id,
      status: "accepted",
      actualTokens: 17,
    })).resolves.toEqual(acknowledged);
    const finalized = await snapshots.finalize({
      spaceId: SPACE,
      invocationId: RUN,
      deliveryId: first.delivery.id,
      errorCode: "terminal-after-delivery",
    });
    expect(finalized.error_code).toBe("terminal-after-delivery");
    await expect(snapshots.finalize({
      spaceId: SPACE,
      invocationId: RUN,
      deliveryId: first.delivery.id,
      errorCode: "terminal-after-delivery",
    })).resolves.toEqual(finalized);
    await expect(snapshots.finalize({
      spaceId: SPACE,
      invocationId: RUN,
      deliveryId: first.delivery.id,
      errorCode: "different-final-state",
    })).rejects.toMatchObject({ statusCode: 409 });
    await expect(snapshots.acknowledge({
      spaceId: SPACE,
      deliveryId: first.delivery.id,
      status: "accepted",
      actualTokens: 17,
    })).resolves.toEqual(finalized);
    expect((await db.pool.query(
      `SELECT delivery_id FROM context_window_reconciliations WHERE delivery_id=$1`,
      [first.delivery.id],
    )).rows).toEqual([{ delivery_id: first.delivery.id }]);

    const second = await snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: envelope(),
      control: control(),
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: `run:${RUN}:attempt:2`,
    });
    expect(second.snapshot.attempt).toBe(2);
    expect(second.delivery.id).not.toBe(first.delivery.id);
    const safeAttempts = (await snapshots.safeSnapshotsFor(SPACE, [RUN]))(RUN);
    expect(safeAttempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(safeAttempts[0]).toMatchObject({
      id: first.snapshot.id,
      invocation_id: RUN,
      delivery_id: first.delivery.id,
    });
    expect(JSON.stringify(safeAttempts)).not.toContain("never expose this raw replay");
    expect(safeAttempts[0]).not.toHaveProperty("rendered_prompt");
    expect(safeAttempts[0]).not.toHaveProperty("context_body");
    expect(safeAttempts[0]).not.toHaveProperty("sealed_payload");
    await expect(snapshots.finalize({
      spaceId: SPACE,
      invocationId: RUN,
      deliveryId: second.delivery.id,
    })).rejects.toMatchObject({ statusCode: 409 });

    const denied = new SealedPayloadService(db.pool, cipher, { async authorize() { return false; } });
    await expect(denied.read({
      spaceId: SPACE,
      snapshotId: first.snapshot.id,
      viewerUserId: USER,
      reason: "incident review",
    })).rejects.toMatchObject({ statusCode: 403 });
    expect((await db.pool.query("SELECT 1 FROM sealed_invocation_payload_access_audits")).rows).toHaveLength(0);

    let authorizationDb: unknown;
    const sealed = new SealedPayloadService(db.pool, cipher, {
      async authorize(db) {
        authorizationDb = db;
        await db.query("SELECT 1");
        return true;
      },
    });
    await expect(sealed.read({
      spaceId: SPACE,
      snapshotId: first.snapshot.id,
      viewerUserId: USER,
      reason: "incident review",
    })).resolves.toEqual({ rendered_prompt: "never expose this raw replay" });
    expect(authorizationDb).not.toBe(db.pool);
    expect((await db.pool.query("SELECT reason FROM sealed_invocation_payload_access_audits")).rows)
      .toEqual([{ reason: "incident review" }]);
    await db.pool.query(
      `UPDATE sealed_invocation_payloads SET retention_deadline=retention_deadline+interval '1 hour'
        WHERE invocation_snapshot_id=$1`,
      [first.snapshot.id],
    );
    await expect(sealed.read({
      spaceId: SPACE,
      snapshotId: first.snapshot.id,
      viewerUserId: USER,
      reason: "tamper check",
    })).rejects.toThrow();
  });

  it.each([false, true])("sends standing items only when changed across resumed Runs (Room: %s)", async (room) => {
    if (!db.available) return;
    let activeRun = RUN;
    let activeMessage = MESSAGE;
    if (room) {
      const group = randomUUID();
      await db.pool.query(
        `INSERT INTO agent_run_groups (id,space_id,root_run_id,manager_user_id,title,goal,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'Room','Work','active',now(),now())`,
        [group, SPACE, RUN, USER],
      );
      await db.pool.query(`UPDATE runs SET run_group_id=$2 WHERE id=$1`, [RUN, group]);
    }
    const standingTypes = room ? ["agent_version", "message", "run_group_agent_identity"] : ["agent_version", "message"];
    const sessionId = randomUUID();
    const decisionId = randomUUID();
    const vendorSession = "vendor-standing";
    await db.pool.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,'active',now(),now())`,
      [sessionId, SPACE, USER],
    );
    await seedConversationMessages(db.pool, {
      space: SPACE, session: sessionId,
      messages: [{ id: MESSAGE, role: "user", content: "Carry on.", userId: USER, runId: RUN, metadata: {} }],
    });
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [decisionId, SPACE, USER, SETUP],
    );
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,
         project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,
         excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,
         project_brief_version_id,project_instruction_version_id,project_instruction_enabled,
         governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,
         policy_decision_record_id,created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'direct_session',1,$4,NULL,NULL,$5,NULL,'[]','[]',
                 '{"enabled":false}','{}',NULL,NULL,TRUE,'[]','standing-setup',NULL,'{}',
                 'test',$6,$4,now())`,
      [SETUP, SPACE, sessionId, USER, AGENT, decisionId],
    );
    await db.pool.query(
      `INSERT INTO host_threads (id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
         container_kind, runtime_key, vendor_session_id, retired_vendor_session_ids, status,
         created_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'managed', $4, $5, 'conversation', 'opencode', $6, '[]', 'active', $7, now(), now())`,
      [THREAD, SPACE, HOST, sessionId, AGENT, vendorSession, USER],
    );
    const hostThread = (runtimeSessionId: string | null) => ({
      chat_turn: { schema_version: "chat_turn.v1", session_id: sessionId, user_id: USER, user_message_id: MESSAGE, agent_id: AGENT, agent_version_id: VERSION, project_id: null },
      host_thread: { schema_version: "host_thread.v1", thread_id: THREAD, runtime_session_id: runtimeSessionId, fresh: runtimeSessionId === null },
    });
    await db.pool.query(
      `INSERT INTO model_providers (
         id,space_id,owner_user_id,name,provider_type,base_url,enabled,
         capabilities_json,config_json,created_at,updated_at
       ) VALUES ($1,$2,$3,'Local','ollama','http://localhost:11434',TRUE,'{}','{"deployment":"trusted_local"}',now(),now())`,
      [PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (
         id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$4,TRUE,FALSE,now(),now())`,
      [randomUUID(), PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `UPDATE agent_runtime_profiles SET backend_mode='model_provider', model_provider_id=$2, model_name='gpt-4o' WHERE id=$1`,
      [PROFILE, PROVIDER],
    );
    await db.pool.query(
      `UPDATE runs SET session_id=$2, host_task_thread_id=$3, prompt='Carry on.', model_provider_id=$5,
         runtime_profile_snapshot_json = runtime_profile_snapshot_json ||
           jsonb_build_object('backend_mode','model_provider','model_provider_id',$5::varchar(36),'model_name','gpt-4o'),
         model_override_json=$4::jsonb WHERE id=$1`,
      [RUN, sessionId, THREAD, JSON.stringify(hostThread(vendorSession)), PROVIDER],
    );
    const authoritative = control();
    authoritative.work_context_scope_id = sessionId;
    authoritative.work_context_setup_ref = { type: "work_context_setup", id: SETUP, version: "1" };
    authoritative.egress.sensitivity_ceiling = "highly_restricted";
    authoritative.readable_scope.sensitivity_ceiling = "highly_restricted";
    await db.pool.query(`UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`, [CONTROL, JSON.stringify(authoritative)]);
    const plan = async () => (await createProductionRuntimeContextPlanningService(db.pool).planExecution({
      identity: { spaceId: SPACE, userId: USER },
      invocationId: activeRun,
      deliveryId: randomUUID(),
      turn: { work_context_scope_id: sessionId, expected_setup_version: 1, current_message_ref: { type: "message", id: activeMessage }, one_off_refs: [], invocation_purpose: "agent_task" },
    })).envelope.items.map((item) => item.source_ref.type).sort();
    const dispatched = async () => (await db.pool.query<{ standing: { digest: string; sent: boolean } }>(
      `SELECT jsonb_build_object('digest', model_override_json->'host_thread'->>'standing_digest',
                                 'sent', (model_override_json->'host_thread'->>'standing_sent')::boolean) AS standing
         FROM runs WHERE id=$1`, [activeRun],
    )).rows[0]!.standing;

    // The session holds nothing yet: the Agent instruction goes with the message.
    expect(await plan()).toEqual(standingTypes);
    const first = await dispatched();
    expect(first.sent).toBe(true);

    // The Run landed; the thread now records what that session holds.
    await db.pool.query(`UPDATE host_threads SET standing_digest=$2, standing_digest_run_id=$3 WHERE id=$1`, [THREAD, first.digest, RUN]);
    expect(await plan()).toEqual(["message"]);
    expect(await dispatched()).toEqual({ digest: first.digest, sent: false });

    // A new Run resumes the same session: audit refs change, content does not.
    const nextRun = randomUUID();
    const nextControl = randomUUID();
    await db.pool.query(
      `INSERT INTO runs (
         id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
         runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,
         required_sandbox_level,instructed_by_user_id,owner_user_id,created_at,updated_at,execution_kind,
         run_group_id,prompt,session_id,host_task_thread_id,model_override_json,model_provider_id
       ) SELECT $2,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
                runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,
                required_sandbox_level,instructed_by_user_id,owner_user_id,now(),now(),execution_kind,
                run_group_id,prompt,session_id,host_task_thread_id,model_override_json,model_provider_id
           FROM runs WHERE id=$1`,
      [RUN, nextRun],
    );
    await db.pool.query(
      `INSERT INTO execution_control_snapshots (id,space_id,run_id,snapshot_json,created_at)
       VALUES ($1,$2,$3,$4::jsonb,now())`,
      [nextControl, SPACE, nextRun, JSON.stringify({ ...authoritative, id: nextControl })],
    );
    activeRun = nextRun;
    activeMessage = randomUUID();
    await seedConversationMessages(db.pool, {
      space: SPACE, session: sessionId,
      messages: [{ id: activeMessage, role: "user", content: "Next turn.", userId: USER, runId: nextRun, metadata: {} }],
    });
    expect(await plan()).toEqual(["message"]);
    expect(await dispatched()).toEqual({ digest: first.digest, sent: false });
    if (room) {
      await db.pool.query(`UPDATE agents SET name='Renamed' WHERE id=$1`, [AGENT]);
      expect(await plan()).toEqual(standingTypes);
      expect((await dispatched()).digest).not.toBe(first.digest);
      await db.pool.query(`UPDATE agents SET name='Agent' WHERE id=$1`, [AGENT]);
      expect(await plan()).toEqual(["message"]);
    }

    // A revised Agent instruction is a new version, and goes out again.
    const revised = randomUUID();
    await db.pool.query(
      `INSERT INTO agent_versions (id,agent_id,space_id,version_label,system_prompt,context_policy_json,memory_policy_json,capabilities_json,tool_permissions_json,created_at)
       VALUES ($1,$2,$3,'v2','revised','{}','{}','[]','{}',now())`,
      [revised, AGENT, SPACE],
    );
    await db.pool.query(`UPDATE runs SET agent_version_id=$2 WHERE id=$1`, [activeRun, revised]);
    expect(await plan()).toEqual(standingTypes);
    expect((await dispatched()).digest).not.toBe(first.digest);

    // A fresh session holds nothing, whatever the thread recorded for the old one.
    await db.pool.query(`UPDATE runs SET agent_version_id=$2, model_override_json=$3::jsonb WHERE id=$1`, [activeRun, VERSION, JSON.stringify(hostThread(null))]);
    expect(await plan()).toEqual(standingTypes);
  });

  it("rejects caller controls that differ from the persisted authority", async () => {
    if (!db.available) return;
    const snapshots = new InvocationSnapshotService(db.pool, new SealedPayloadCipher(Buffer.alloc(32, 11)));
    const forged = control(60);
    forged.egress.allowed_provider_ids = ["30000000-0000-4000-8000-000000000099"];
    await expect(snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: envelope(),
      control: forged,
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: "usage-forged",
    })).rejects.toMatchObject({ statusCode: 409 });
    expect((await db.pool.query("SELECT 1 FROM invocation_deliveries")).rows).toHaveLength(0);
  });

  it.each([
    { setupProject: PROJECT, setupFolder: FOLDER },
    { setupProject: PROJECT, setupFolder: null },
    { setupProject: null, setupFolder: null },
  ])("reauthorizes Run bindings with Setup project=$setupProject folder=$setupFolder", async ({ setupProject, setupFolder }) => {
    if (!db.available) return;
    const authoritative = control(0);
    authoritative.work_context_setup_ref = { type: "work_context_setup", id: SETUP, version: "1" };
    authoritative.project_id = PROJECT;
    authoritative.project_folder_id = FOLDER;
    authoritative.readable_scope.retrieval_enabled = true;
    authoritative.readable_scope.retrieval_max_candidates = 10;
    authoritative.egress.sensitivity_ceiling = "highly_restricted";
    await db.pool.query(
      `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
       VALUES ($1,$2,$3,'Delivery Project','active',now(),now())`,
      [PROJECT, SPACE, USER],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    await db.pool.query(
      `INSERT INTO project_folders (
         id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,
         protected,system_managed,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,'Delivery Folder','active','code',TRUE,FALSE,FALSE,now(),now())`,
      [FOLDER, SPACE, PROJECT, USER],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations (
         id,space_id,project_folder_id,execution_host_id,execution_host_kind,
         execution_ready,status,created_at,updated_at
       ) VALUES (gen_random_uuid()::varchar,$1,$2,$3,'server',true,'active',now(),now())`,
      [SPACE, FOLDER, HOST],
    );
    const instructionId = randomUUID();
    await db.pool.query(
      `INSERT INTO project_instruction_versions (
         id,space_id,project_id,version,title,instruction_text,status,
         reviewed_by_user_id,reviewed_at,published_by_user_id,published_at,
         created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'v1','Delivery instruction','Follow delivery rules.','published',
                 $4,now(),$4,now(),$4,now())`,
      [instructionId, SPACE, PROJECT, USER],
    );
    await db.pool.query(
      `UPDATE projects SET active_instruction_version_id=$1 WHERE id=$2 AND space_id=$3`,
      [instructionId, PROJECT, SPACE],
    );
    authoritative.project_instruction_ref = {
      type: "project_instruction_version",
      id: instructionId,
      version: "v1",
    };
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [randomUUID(), SPACE, USER, SETUP],
    );
    const decision = (await db.pool.query<{ id: string }>(
      `SELECT id FROM policy_decision_records WHERE resource_id=$1`, [SETUP],
    )).rows[0]!.id;
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,
         project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,
         excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,
         project_brief_version_id,project_instruction_version_id,project_instruction_enabled,
         governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,
         policy_decision_record_id,created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'root_task',1,$4,$7,$8,$5,NULL,'[]','[]','{}','{}',
                 NULL,NULL,TRUE,'[]','delivery-authority',NULL,'{}','test',$6,$4,now())`,
      [SETUP, SPACE, RUN, USER, AGENT, decision, setupProject, setupFolder],
    );
    await db.pool.query(
      `INSERT INTO model_providers (
         id,space_id,owner_user_id,name,provider_type,base_url,enabled,
         capabilities_json,config_json,created_at,updated_at
       ) VALUES ($1,$2,$3,'Local','ollama','http://localhost:11434',TRUE,'{}','{"deployment":"trusted_local"}',now(),now())`,
      [PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (
         id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$4,TRUE,FALSE,now(),now())`,
      [randomUUID(), PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `UPDATE runs SET model_provider_id=$2,project_id=$3,project_folder_id=$4,prompt='Private question' WHERE id=$1`,
      [RUN, PROVIDER, PROJECT, FOLDER],
    );
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)],
    );
    const runRequest = normalizeContextItem({
      sourceRef: { type: "run_request", id: RUN },
      acquisition: "direct",
      selection: "required",
      semanticRole: "user_input",
      trust: "user_confirmed",
      sensitivity: "normal",
      visibility: "private",
      ownerUserId: USER,
      spaceId: SPACE,
      egressEligible: true,
      text: "Private question",
      revalidation: { status: "live", checked_at: "2026-08-09T00:00:00.000Z" },
    });
    const instruction = normalizeContextItem({
      sourceRef: authoritative.project_instruction_ref,
      acquisition: "direct",
      selection: "required",
      semanticRole: "delegated_instruction",
      trust: "system_approved",
      sensitivity: "normal",
      visibility: "private",
      ownerUserId: USER,
      spaceId: SPACE,
      egressEligible: true,
      text: "Follow delivery rules.",
      revalidation: { status: "live", checked_at: "2026-08-09T00:00:00.000Z" },
    });
    const planned = new RuntimeContextPlanner().plan({
      executionControlSnapshotId: CONTROL,
      setupRef: authoritative.work_context_setup_ref,
      turn: {
        work_context_scope_id: RUN,
        expected_setup_version: 1,
        current_message_ref: { type: "run_request", id: RUN },
        one_off_refs: [],
        invocation_purpose: "agent_task",
      },
      model: "gpt-4o",
      directItems: [runRequest, instruction],
    });
    const snapshots = new InvocationSnapshotService(
      db.pool,
      undefined,
      new PgInvocationDeliveryAuthorizer(),
    );
    const create = (runtimeKey: string) => snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: planned,
      control: authoritative,
      runtimeKey,
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: `run:${RUN}:${runtimeKey}`,
      viewerUserId: USER,
      requireLiveAuthorization: true,
    });
    await expect(create("opencode")).resolves.toBeDefined();
    if (setupFolder === FOLDER) {
      // Retained Agent ACL Project differs from the execution Project. Both
      // discovery and the final owner check must lock its membership to commit.
      const accessProject = randomUUID(), accessOwner = randomUUID();
      await seedSpaceMember(db.pool, {space: SPACE, user: accessOwner});
      await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1", [SPACE]);
      await db.pool.query("INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'Access Project','active',now(),now())", [accessProject, SPACE, accessOwner]);
      await seedMainlineRoomsForAllProjects(db.pool);
      await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), SPACE, accessProject, USER]);
      await db.pool.query("UPDATE agents SET project_id=NULL,access_project_id=$2 WHERE id=$1", [AGENT, accessProject]);
      const holder = await db.pool.connect();
      let revoke: Promise<unknown> | undefined;
      try {
        await holder.query("BEGIN");
        const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await new PgInvocationDeliveryAuthorizer().authorize(holder, {
          spaceId: SPACE, invocationId: RUN, envelope: planned, control: authoritative,
          runtimeKey: "opencode", providerId: PROVIDER, model: "gpt-4o",
          usageSourceId: "retained-access-race", viewerUserId: USER,
        }, authoritative);
        let settled = false;
        revoke = db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [accessProject, USER]).finally(() => { settled = true; });
        await waitForBlockedBy(db.pool, pid, {settled: () => settled});
        expect(settled).toBe(false);
        await holder.query("COMMIT");
        await revoke;
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await revoke;
      }
      await expect(create("opencode")).rejects.toMatchObject({statusCode: 404});
      await db.pool.query("UPDATE project_members SET status='active' WHERE project_id=$1 AND user_id=$2", [accessProject, USER]);
    }
    if (setupFolder === null) {
      await db.pool.query(`UPDATE runs SET project_folder_id=NULL WHERE id=$1`, [RUN]);
      await expect(create("opencode")).rejects.toMatchObject({ statusCode: 409 });
      await db.pool.query(`UPDATE runs SET project_folder_id=$2 WHERE id=$1`, [RUN, FOLDER]);
    }
    if (setupProject === null) {
      await db.pool.query(`UPDATE runs SET project_id=NULL WHERE id=$1`, [RUN]);
      await expect(create("opencode")).rejects.toMatchObject({ statusCode: 409 });
      await db.pool.query(`UPDATE runs SET project_id=$2 WHERE id=$1`, [RUN, PROJECT]);
    }
    await expect(create("claude_code")).rejects.toMatchObject({ statusCode: 409 });
    await db.pool.query(
      `UPDATE model_provider_space_grants SET enabled=FALSE WHERE provider_id=$1 AND space_id=$2`,
      [PROVIDER, SPACE],
    );
    await expect(create("opencode")).rejects.toMatchObject({ statusCode: 409 });
    await db.pool.query(
      `UPDATE model_provider_space_grants SET enabled=TRUE WHERE provider_id=$1 AND space_id=$2`,
      [PROVIDER, SPACE],
    );
    await db.pool.query(`UPDATE project_folders SET status='archived',updated_at=now() WHERE id=$1`, [FOLDER]);
    await expect(create("opencode")).rejects.toMatchObject({ statusCode: 404 });

    await db.pool.query(`UPDATE project_folders SET status='active',updated_at=now() WHERE id=$1`, [FOLDER]);
    const sourceUpdatedAt = "2026-08-09T01:00:00.000Z";
    const repo = new PgProjectRepository(db.pool);
    const identity = { spaceId: SPACE, userId: USER };
    const cited = String((await repo.create(identity, { name: "Cited Delivery Project" })).id);
    await repo.upsertPublicSummary(identity, cited, { summary_text: "Cited version" });
    await repo.publishPublicSummary(identity, cited, 1);
    const citedPublication = (await db.pool.query<{ id: string }>(
      "SELECT id FROM project_public_summary_publications WHERE project_id=$1", [cited],
    )).rows[0]!.id;
    const publication = randomUUID();
    const citation = { source_type: "project_public_summary", source_id: cited, publication_id: citedPublication, source_draft_version: 1 };
    await db.pool.query(
      `INSERT INTO project_public_summary_publications (
         id,space_id,project_id,summary_text,topics_json,highlights_json,source_refs_json,
         redaction_version,source_draft_version,published_by_user_id,published_at
       ) VALUES ($1,$2,$3,'Current summary','[]','[]',$6,'v1',1,$4,$5)`,
      [publication, SPACE, PROJECT, USER, sourceUpdatedAt, JSON.stringify([citation])],
    );
    const retrieved = normalizeContextItem({
      sourceRef: { type: "project_public_summary", id: PROJECT },
      acquisition: "retrieval",
      selection: "ranked",
      rank: 1,
      semanticRole: "reference_data",
      trust: "derived",
      sensitivity: "normal",
      visibility: "private",
      ownerUserId: USER,
      spaceId: SPACE,
      egressEligible: true,
      text: "Delivery Project\nCurrent summary",
      revalidation: {
        status: "live",
        checked_at: sourceUpdatedAt,
        source_updated_at: sourceUpdatedAt,
        source_connection_ids: [],
        publication_id: publication,
        source_draft_version: 1,
      },
    });
    const sourcePlan = new RuntimeContextPlanner().plan({
      executionControlSnapshotId: CONTROL,
      setupRef: authoritative.work_context_setup_ref,
      turn: planned.turn_request,
      model: "gpt-4o",
      directItems: planned.items,
      retrievalItems: [retrieved],
    });
    const createWithSource = (sourceEnvelope = sourcePlan) => snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: sourceEnvelope,
      control: authoritative,
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: `run:${RUN}:source`,
      viewerUserId: USER,
      requireLiveAuthorization: true,
    });
    await expect(createWithSource()).resolves.toBeDefined();
    if (setupFolder) {
      await new RetrievalProjectionService(db.pool, projectRetrievalRegistry).reindex(SPACE, "project_public_summary", PROJECT);
      const search = await new RetrievalSearchService(db.pool, projectRetrievalRegistry).search({
        spaceId: SPACE, viewerUserId: USER, query: "Current summary", objectTypes: ["project_public_summary"], mode: "lexical",
      });
      const hit = search.items.find(item => item.object_id === PROJECT)!;
      expect(hit).toMatchObject({ publication_id: publication, source_draft_version: 1 });
      const authorize = (result = hit) => createProductionRetrievalAuthorization(db.pool).authorize({
        request: {
          spaceId: SPACE, userId: USER, agentId: authoritative.agent_id!,
          executionControlSnapshotId: CONTROL, query: "Current summary", objectTypes: ["project_public_summary"],
          maxResults: 1, mode: "hybrid",
        },
        result,
      });
      const first = await authorize();
      expect(first.egressEligible).toBe(true);
      expect(first.revalidation).toMatchObject({ publication_id: publication, source_draft_version: 1 });
      const preview = (sourceEnvelope = sourcePlan) => releaseRuntimeContextPreview(db.pool, identity, sourceEnvelope, undefined);
      expect((await preview()).withheld).toBe(0);
      const { publication_id: _publication, source_draft_version: _draft, ...unboundHit } = hit;
      expect(await authorize(unboundHit)).toMatchObject({ egressEligible: false });
      const unboundEnvelope = structuredClone(sourcePlan);
      const unboundItem = unboundEnvelope.items.find(item => item.source_ref.type === "project_public_summary")!;
      delete unboundItem.revalidation.publication_id;
      delete unboundItem.revalidation.source_draft_version;
      await expect(createWithSource(unboundEnvelope)).rejects.toMatchObject({ statusCode: 409 });
      await expect(preview(unboundEnvelope)).resolves.toEqual({ result: null, withheld: 1 });
      // Same published timestamp, visible body and Source connections, but a different citation and draft version.
      await db.pool.query("UPDATE project_public_summary_publications SET source_draft_version=2,source_refs_json='[]' WHERE project_id=$1", [PROJECT]);
      expect(await authorize()).toMatchObject({ egressEligible: false });
      await expect(createWithSource()).rejects.toMatchObject({ statusCode: 409, message: "Invocation Delivery Project summary changed after planning" });
      await expect(preview()).resolves.toEqual({ result: null, withheld: 1 });
      await db.pool.query("UPDATE project_public_summary_publications SET source_draft_version=1,source_refs_json=$2 WHERE project_id=$1", [PROJECT, JSON.stringify([citation])]);
    }
    const writer = await db.pool.connect();
    let finished = false;
    let delivery: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await writer.query("BEGIN");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await new PgProjectRepository(writer).revokePublicSummary(identity, cited);
      delivery = Promise.allSettled([createWithSource().finally(() => { finished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => finished });
      expect(finished, "ranked Delivery must wait on the cited Project's publication writer").toBe(false);
      await writer.query("COMMIT");
      expect((await delivery)[0]).toMatchObject({ status: "rejected", reason: { statusCode: 409 } });
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      writer.release();
      await delivery;
    }
    await db.pool.query(
      `DELETE FROM project_public_summary_publications WHERE project_id=$1`,
      [PROJECT],
    );
    await expect(createWithSource()).rejects.toMatchObject({ statusCode: 409 });

    const replacementInstructionId = randomUUID();
    await db.pool.query(
      `UPDATE project_instruction_versions SET status='archived' WHERE id=$1`,
      [instructionId],
    );
    await db.pool.query(
      `INSERT INTO project_instruction_versions (
         id,space_id,project_id,version,title,instruction_text,status,
         reviewed_by_user_id,reviewed_at,published_by_user_id,published_at,
         created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'v2','Replacement instruction','Use the replacement.','published',
                 $4,now(),$4,now(),$4,now())`,
      [replacementInstructionId, SPACE, PROJECT, USER],
    );
    await db.pool.query(
      `UPDATE projects SET active_instruction_version_id=$1 WHERE id=$2 AND space_id=$3`,
      [replacementInstructionId, PROJECT, SPACE],
    );
    await expect(create("opencode")).rejects.toMatchObject({ statusCode: 409 });
  });

  /**
   * Reauthorizing an Inquiry Thread pins the viewer's project membership row
   * for the transaction. Lock that row. Do not lock the nullable side of an
   * outer join: PostgreSQL rejects it, and every Delivery carrying a Thread
   * would fail with a database error rather than a policy decision. A fake
   * `Queryable` accepts that SQL happily; only a real server refuses it.
   */
  it("locks Inquiry Thread membership without tripping PostgreSQL's outer-join lock rule", async () => {
    if (!db.available) return;
    const authoritative = control(0);
    authoritative.project_id = PROJECT;
    authoritative.work_context_setup_ref = { type: "work_context_setup", id: SETUP, version: "1" };
    authoritative.readable_scope.retrieval_enabled = true;
    authoritative.readable_scope.retrieval_max_candidates = 10;
    await db.pool.query(
      `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
       VALUES ($1,$2,$3,'Inquiry Project','active',now(),now())`,
      [PROJECT, SPACE, USER],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    const threadSessionId = randomUUID();
    await db.pool.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,'active',now(),now())`,
      [threadSessionId, SPACE, USER],
    );
    await seedConversationMessages(db.pool, {
      space: SPACE, session: threadSessionId,
      messages: [{ id: MESSAGE, role: "user", content: "Private question", userId: USER, runId: RUN }],
    });
    const setupDecisionId = randomUUID();
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [setupDecisionId, SPACE, USER, SETUP],
    );
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,project_id,agent_id,
         runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,
         continuity_preferences_json,project_instruction_enabled,governing_policy_refs_json,
         setup_fingerprint,base_version,typed_diff_json,reason,policy_decision_record_id,
         created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'root_task',1,$4,$5,$6,NULL,'[]','[]','{}','{}',FALSE,'[]',
                 'inquiry-thread-authority',NULL,'{}','test',$7,$4,now())`,
      [SETUP, SPACE, RUN, USER, PROJECT, AGENT, setupDecisionId],
    );
    const statement = "Does the control group hold?";
    const threadUpdatedAt = "2026-08-12T02:00:00.000Z";
    await db.pool.query(
      `INSERT INTO space_objects (id,space_id,object_type,title,visibility,access_level,owner_user_id,primary_project_id,created_at,updated_at)
       VALUES ($1,$2,'inquiry_thread',$3,'space_shared','full',$4,$5,$6,$6)`,
      [THREAD, SPACE, statement, USER, PROJECT, threadUpdatedAt],
    );
    await db.pool.query(
      `INSERT INTO inquiry_threads (object_id,space_id,project_id,kind,statement,lifecycle_status)
       VALUES ($1,$2,$3,'question',$4,'active')`,
      [THREAD, SPACE, PROJECT, statement],
    );
    await db.pool.query(
      `INSERT INTO model_providers (
         id,space_id,owner_user_id,name,provider_type,base_url,enabled,
         capabilities_json,config_json,created_at,updated_at
       ) VALUES ($1,$2,$3,'Local','ollama','http://localhost:11434',TRUE,'{}','{"deployment":"trusted_local"}',now(),now())`,
      [PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (
         id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$4,TRUE,FALSE,now(),now())`,
      [randomUUID(), PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `UPDATE runs SET model_provider_id=$2,project_id=$3,session_id=$4,prompt='Private question',
         model_override_json=$5::jsonb WHERE id=$1`,
      [RUN, PROVIDER, PROJECT, threadSessionId, JSON.stringify({
        chat_turn: {
          schema_version: "chat_turn.v1",
          session_id: threadSessionId,
          user_id: USER,
          user_message_id: MESSAGE,
          agent_id: AGENT,
          agent_version_id: VERSION,
          project_id: PROJECT,
        },
      })],
    );
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)],
    );

    const thread = normalizeContextItem({
      sourceRef: { type: "inquiry_thread", id: THREAD },
      acquisition: "retrieval",
      selection: "ranked",
      rank: 1,
      semanticRole: "reference_data",
      trust: "derived",
      sensitivity: "normal",
      visibility: "private",
      ownerUserId: USER,
      spaceId: SPACE,
      egressEligible: true,
      text: statement,
      revalidation: {
        status: "live",
        checked_at: threadUpdatedAt,
        source_updated_at: threadUpdatedAt,
        source_connection_ids: [],
      },
    });
    // This test exercises requireLiveAuthorization: true, which checks the
    // message's trust classification against its role (gateway.ts
    // authorizeMessageSource) — a 'user' role message must carry
    // user_confirmed, not the shared helper's default domain_approved.
    const planned = envelope("user_confirmed");
    const plan = new RuntimeContextPlanner().plan({
      executionControlSnapshotId: CONTROL,
      setupRef: authoritative.work_context_setup_ref,
      turn: planned.turn_request,
      model: "gpt-4o",
      directItems: planned.items,
      retrievalItems: [thread],
    });
    const snapshots = new InvocationSnapshotService(
      db.pool,
      new SealedPayloadCipher(Buffer.alloc(32, 13)),
      new PgInvocationDeliveryAuthorizer(),
    );
    const createAttempt = () => snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: plan,
      control: authoritative,
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: `run:${RUN}:thread`,
      viewerUserId: USER,
      requireLiveAuthorization: true,
    });

    await expect(createAttempt()).resolves.toBeDefined();

    // A non-member has no membership row to pin. That is an ordinary outcome.
    // The join is outer. Do not treat a missing membership as an error.
    // Personal-Space read authority still admits the read.
    await db.pool.query(`DELETE FROM project_members WHERE space_id=$1 AND project_id=$2`, [SPACE, PROJECT]);
    await expect(createAttempt()).resolves.toBeDefined();
  });

  it("delivers retrieved content readable through its own Project though it is shared to another", async () => {
    if (!db.available) return;
    const OTHER = randomUUID();
    const SHARED_TO = randomUUID();
    const CLAIM = randomUUID();
    const authoritative = control(0);
    authoritative.project_id = PROJECT;
    authoritative.work_context_setup_ref = { type: "work_context_setup", id: SETUP, version: "1" };
    authoritative.readable_scope.retrieval_enabled = true;
    authoritative.readable_scope.retrieval_max_candidates = 10;
    await db.pool.query(`UPDATE spaces SET type='team' WHERE id=$1`, [SPACE]);
    await db.pool.query(
      `INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
       VALUES ($1,'Other','active',now(),now(),lower(gen_random_uuid()::text || '@test.invalid'),'system')`,
      [OTHER],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,'member','active',now(),now())`,
      [randomUUID(), SPACE, OTHER],
    );
    await db.pool.query(
      `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
       VALUES ($1,$3,$4,'Own Project','active',now(),now()),($2,$3,$4,'Shared-to Project','active',now(),now())`,
      [PROJECT, SHARED_TO, SPACE, OTHER],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    await db.pool.query(
      `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'member','active',now(),now())`,
      [randomUUID(), SPACE, PROJECT, USER],
    );
    const sessionId = randomUUID();
    await db.pool.query(
      `INSERT INTO sessions (id,space_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,'active',now(),now())`,
      [sessionId, SPACE, USER],
    );
    await seedConversationMessages(db.pool, {
      space: SPACE, session: sessionId,
      messages: [{ id: MESSAGE, role: "user", content: "Private question", userId: USER, runId: RUN }],
    });
    const setupDecisionId = randomUUID();
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [setupDecisionId, SPACE, USER, SETUP],
    );
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,project_id,agent_id,
         runtime_ref_json,pinned_refs_json,excluded_refs_json,retrieval_preferences_json,
         continuity_preferences_json,project_instruction_enabled,governing_policy_refs_json,
         setup_fingerprint,base_version,typed_diff_json,reason,policy_decision_record_id,
         created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'root_task',1,$4,$5,$6,NULL,'[]','[]','{}','{}',FALSE,'[]',
                 'shared-claim-authority',NULL,'{}','test',$7,$4,now())`,
      [SETUP, SPACE, RUN, USER, PROJECT, AGENT, setupDecisionId],
    );
    const claimUpdatedAt = "2026-08-12T02:00:00.000Z";
    await db.pool.query(
      `INSERT INTO space_objects (id,space_id,object_type,title,visibility,access_level,owner_user_id,primary_project_id,created_at,updated_at)
       VALUES ($1,$2,'claim','Retention claim','space_shared','full',$3,$4,$5,$5)`,
      [CLAIM, SPACE, OTHER, PROJECT, claimUpdatedAt],
    );
    await db.pool.query(
      `INSERT INTO claims (object_id,space_id,subject_text,claim_kind,status,claim_text,normalized_claim_hash,confidence_method,resolution_state)
       VALUES ($1,$2,'Retention','fact','active','Retention holds at ninety percent.','retention-hash','human_confirmed','unreviewed')`,
      [CLAIM, SPACE],
    );
    await db.pool.query(
      `INSERT INTO space_object_project_shares (id,space_id,object_id,project_id,shared_by_user_id,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,now(),now())`,
      [randomUUID(), SPACE, CLAIM, SHARED_TO, OTHER],
    );
    const scoped = await retrievalProjectsByItem(db.pool, SPACE, [
      { objectType: "claim", objectId: CLAIM }, { objectType: "claim", objectId: "absent-claim" },
      { objectType: "project_public_summary", objectId: PROJECT },
    ]);
    expect(scoped.get(`claim:${CLAIM}`)?.sort()).toEqual([PROJECT, SHARED_TO].sort());
    expect(scoped.get("claim:absent-claim")).toEqual([]);
    expect(scoped.get(`project_public_summary:${PROJECT}`)).toEqual([PROJECT]);
    await db.pool.query(
      `INSERT INTO model_providers (
         id,space_id,owner_user_id,name,provider_type,base_url,enabled,
         capabilities_json,config_json,created_at,updated_at
       ) VALUES ($1,$2,$3,'Local','ollama','http://localhost:11434',TRUE,'{}','{"deployment":"trusted_local"}',now(),now())`,
      [PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (
         id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$4,TRUE,FALSE,now(),now())`,
      [randomUUID(), PROVIDER, SPACE, USER],
    );
    await db.pool.query(
      `UPDATE runs SET model_provider_id=$2,project_id=$3,session_id=$4,prompt='Private question',
         model_override_json=$5::jsonb WHERE id=$1`,
      [RUN, PROVIDER, PROJECT, sessionId, JSON.stringify({
        chat_turn: {
          schema_version: "chat_turn.v1",
          session_id: sessionId,
          user_id: USER,
          user_message_id: MESSAGE,
          agent_id: AGENT,
          agent_version_id: VERSION,
          project_id: PROJECT,
        },
      })],
    );
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)],
    );
    const claim = normalizeContextItem({
      sourceRef: { type: "claim", id: CLAIM },
      acquisition: "retrieval",
      selection: "ranked",
      rank: 1,
      semanticRole: "reference_data",
      trust: "derived",
      sensitivity: "normal",
      visibility: "space_shared",
      ownerUserId: OTHER,
      spaceId: SPACE,
      egressEligible: true,
      text: "Retention claim\nRetention holds at ninety percent.",
      revalidation: {
        status: "live",
        checked_at: claimUpdatedAt,
        source_updated_at: claimUpdatedAt,
        source_connection_ids: [],
      },
    });
    const planned = envelope("user_confirmed");
    const plan = new RuntimeContextPlanner().plan({
      executionControlSnapshotId: CONTROL,
      setupRef: authoritative.work_context_setup_ref,
      turn: planned.turn_request,
      model: "gpt-4o",
      directItems: planned.items,
      retrievalItems: [claim],
    });
    const snapshots = new InvocationSnapshotService(
      db.pool,
      new SealedPayloadCipher(Buffer.alloc(32, 13)),
      new PgInvocationDeliveryAuthorizer(),
    );

    await expect(snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: plan,
      control: authoritative,
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: `run:${RUN}:claim`,
      viewerUserId: USER,
      requireLiveAuthorization: true,
    })).resolves.toBeDefined();
  });

  it("rolls back the window plan when Delivery rendering fails", async () => {
    if (!db.available) return;
    const deliveryId = "30000000-0000-4000-8000-000000000099";
    const snapshots = new InvocationSnapshotService(db.pool);
    await expect(snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: envelope(),
      control: control(),
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "wrong-model",
      usageSourceId: "failed-render",
      deliveryId,
    })).rejects.toThrow("planned model");
    expect((await db.pool.query(
      `SELECT 1 FROM context_window_reconciliations WHERE delivery_id=$1`, [deliveryId],
    )).rows).toHaveLength(0);
  });

  it.each([
    { selectedModel: null },
    { selectedModel: "opencode/big-pickle" },
    { selectedModel: "opencode/mimo-v2.6-flash-free" },
    { selectedModel: "opencode/mimo-v2.5-free" },
    { selectedModel: null, instruction: "Keep this independent requirement." },
  ])("delegates the native ACP model $selectedModel window to its runtime", async ({ selectedModel, instruction }) => {
    if (!db.available) return;
    const decisionId = randomUUID();
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [decisionId, SPACE, USER, SETUP],
    );
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,
         project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,
         excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,
         project_brief_version_id,project_instruction_version_id,project_instruction_enabled,
         governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,
         policy_decision_record_id,created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'root_task',1,$4,NULL,NULL,$5,NULL,'[]','[]',
                 '{"enabled":false}','{}',NULL,NULL,TRUE,'[]','native-setup',NULL,'{}',
                 'test',$6,$4,now())`,
      [SETUP, SPACE, RUN, USER, AGENT, decisionId],
    );
    const prompt = "x".repeat(80_000);
    await db.pool.query(`UPDATE runs SET prompt=$2,instruction=$3 WHERE id=$1`, [RUN, prompt, instruction ?? prompt]);
    if (selectedModel) {
      await db.pool.query(
        `UPDATE runs SET model_override_json=$2::jsonb WHERE id=$1`,
        [RUN, JSON.stringify({ acp_session_config: [
          { id: "model", type: "select", category: "model", value: selectedModel },
        ] })],
      );
    }
    const authoritative = control();
    authoritative.work_context_setup_ref = { type: "work_context_setup", id: SETUP, version: "1" };
    authoritative.egress = {
      destination_type: "local_cli",
      destination_id: "opencode",
      sensitivity_ceiling: "highly_restricted",
      external_egress_allowed: true,
      allowed_provider_ids: [],
    };
    authoritative.readable_scope.sensitivity_ceiling = "highly_restricted";
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)],
    );

    const delivery = await createProductionRuntimeContextInvocationGateway(db.pool).prepareInvocation({
      identity: { spaceId: SPACE, userId: USER },
      invocationId: RUN,
      executionControlSnapshotId: CONTROL,
      runtimeKey: "opencode",
      usageSourceId: `run:${RUN}:native`,
      turn: {
        work_context_scope_id: RUN,
        expected_setup_version: 1,
        current_message_ref: { type: "run_request", id: RUN },
        one_off_refs: [],
        invocation_purpose: "agent_task",
      },
    });

    expect(delivery.model).toBe(selectedModel);
    if (selectedModel === null && !instruction) {
      const sessions = new PgSessionRepository(db.pool);
      const session = await sessions.createSession(SPACE, USER, { title: "Live input" });
      await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`, [RUN, session.id]);
      const received: string[] = [];
      const channel = registerRunLiveInput(RUN, delivery, {
        start() {}, async receive() {}, reject() {}, result: () => ({ completed: false, error: null, text: "" }),
        canSteer: () => true, steer: async blocks => { received.push(JSON.stringify(blocks)); return "injected"; },
      });
      try {
        await expect(submitRunLiveInput(db.pool, loadConfig({}), { spaceId: SPACE, userId: USER }, RUN, randomUUID(), "wrong attempt"))
          .rejects.toMatchObject({ statusCode: 409 });
        await expect(submitRunLiveInput(db.pool, loadConfig({}), { spaceId: SPACE, userId: randomUUID() }, RUN, delivery.id, "foreign user"))
          .rejects.toMatchObject({ statusCode: 404 });
        await expect(submitRunLiveInput(db.pool, loadConfig({}), { spaceId: randomUUID(), userId: USER }, RUN, delivery.id, "foreign space"))
          .rejects.toMatchObject({ statusCode: 404 });
        expect((await db.pool.query(`SELECT id FROM messages WHERE session_id=$1`, [session.id])).rows).toHaveLength(0);
        const result = await submitRunLiveInput(db.pool, loadConfig({}), { spaceId: SPACE, userId: USER }, RUN, delivery.id, "Also protect cancellation.");
        expect(result.state).toBe("injected");
        expect(received).toHaveLength(1);
        expect(received[0]).toContain("Also protect cancellation.");
        expect((await db.pool.query(`SELECT content,run_id FROM messages WHERE id=$1`, [result.message_id])).rows)
          .toEqual([{ content: "Also protect cancellation.", run_id: RUN }]);
        expect((await new InvocationSnapshotService(db.pool).safeSnapshotsFor(SPACE, [RUN]))(RUN)
          .find(snapshot => snapshot.delivery_id === result.delivery_id)?.acknowledgement?.status).toBe("accepted");
        expect((await db.pool.query(`SELECT metadata_json->>'message_id' AS message_id FROM run_events WHERE run_id=$1 AND event_type='action_completed' AND metadata_json->>'action_name'='run.live_input'`, [RUN])).rows)
          .toEqual([{ message_id: result.message_id }]);
        expect(await new PgRunRepository(db.pool).isPendingLiveInputMessage(SPACE, RUN, result.message_id, USER)).toBe(false);
        // The parent ends between authorization and steering: preserve the saved
        // message, explicitly reject Delivery, never start an idle native turn.
        channel.inject = async () => "promptRequired";
        const late = await submitRunLiveInput(db.pool, loadConfig({}), { spaceId: SPACE, userId: USER }, RUN, delivery.id, "Ended-turn race");
        expect(late.state).toBe("not_injected");
        expect((await new InvocationSnapshotService(db.pool).safeSnapshotsFor(SPACE, [RUN]))(RUN)
          .find(snapshot => snapshot.delivery_id === late.delivery_id)?.acknowledgement?.status).toBe("rejected");
        expect(received).toHaveLength(1);

        const liveConfig = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
        const identity = { spaceId: SPACE, userId: USER };
        const completions = async (messageId: string) => (await db.pool.query<{ state: string }>(
          `SELECT metadata_json->>'state' AS state FROM run_events WHERE run_id=$1 AND event_type='action_completed' AND metadata_json->>'message_id'=$2`,
          [RUN, messageId])).rows.map(row => row.state);
        channel.inject = async blocks => { received.push(JSON.stringify(blocks)); return "injected"; };

        // Injected, then the acknowledgement write fails in PostgreSQL: the delivered fact stands.
        await db.pool.query(`CREATE OR REPLACE FUNCTION test_fail_live_input_ack() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'acknowledgement store unavailable'; END $$`);
        await db.pool.query(`CREATE TRIGGER test_fail_live_input_ack BEFORE UPDATE OF acknowledgement_fingerprint ON invocation_snapshots FOR EACH ROW
          WHEN (NEW.invocation_id = '${RUN}' AND NEW.acknowledgement_fingerprint IS DISTINCT FROM OLD.acknowledgement_fingerprint) EXECUTE FUNCTION test_fail_live_input_ack()`);
        let acked: Awaited<ReturnType<typeof submitRunLiveInput>>;
        try {
          acked = await submitRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, "Ack store fails");
        } finally {
          await db.pool.query(`DROP TRIGGER test_fail_live_input_ack ON invocation_snapshots`);
          await db.pool.query(`DROP FUNCTION test_fail_live_input_ack()`);
        }
        expect(acked.state).toBe("injected");
        expect(received).toHaveLength(2);
        // The delivery Job running again finds the outcome; nothing is injected twice.
        await expect(deliverRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, acked.message_id)).resolves.toBe("injected");
        expect(received).toHaveLength(2);
        expect(await completions(acked.message_id)).toEqual(["injected"]);

        // The immediate attempt after commit misses (the channel is busy, as if the process were
        // elsewhere): the input stays pending with its committed Job, which delivers it later.
        let release!: () => void;
        const busy = channel.during(() => new Promise<void>(resolve => { release = resolve; }));
        const waiting = await submitRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, "Delivered by the Job");
        expect(waiting.state).toBe("pending");
        expect((await db.pool.query(`SELECT status FROM jobs WHERE job_type=$1 AND payload_json->>'message_id'=$2`, [RUN_LIVE_INPUT_DELIVERY_JOB, waiting.message_id])).rows)
          .toEqual([{ status: "pending" }]);
        release(); await busy;
        await expect(deliverRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, waiting.message_id)).resolves.toBe("injected");
        expect(received).toHaveLength(3);
        expect(received[2]).toContain("Delivered by the Job");

        // Parking waits for the accepted message and its event to commit. The resume can
        // collect it even if the original channel still exists and the Job gets there first.
        const sender = await db.pool.connect();
        const round = { round_id: randomUUID(), depends_on_run_ids: [randomUUID()] };
        let park: Promise<unknown> | undefined;
        try {
          await sender.query("BEGIN");
          const pid = (await sender.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
          const saved = await recordRunLiveInput(sender, liveConfig, identity, RUN, delivery.id, "Accepted before parking");
          park = db.pool.query(`UPDATE runs SET status='waiting_for_dependency', output_json=jsonb_build_object(
            'waiting_for_results', $2::jsonb) WHERE id=$1`, [RUN, JSON.stringify({ status: "waiting", ...round })]);
          await waitForBlockedBy(db.pool, pid);
          await sender.query("COMMIT");
          await park;
          expect(await deliverRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, saved.message_id)).toBe("deferred");
          await withTransaction(db.pool, async tx => {
            const taken = await takeDeferredRunLiveInputs(tx, { spaceId: SPACE, runId: RUN, projectId: null, roomId: null, round });
            expect(taken?.carried).toEqual([{ message_id: saved.message_id, content: "Accepted before parking" }]);
            await settleDeferredRunLiveInputs(new PgRunRepository(tx), SPACE, RUN, taken!);
          });
          expect(await liveInputDeliveryState(db.pool, SPACE, RUN, saved.message_id)).toBe("delivered_with_results");
          expect(received).toHaveLength(3);
        } finally {
          await sender.query("ROLLBACK").finally(() => sender.release());
          await park;
          await db.pool.query(`UPDATE runs SET status='running', output_json=NULL WHERE id=$1`, [RUN]);
        }

        // A claim with no outcome means an attempt died after handing the input over: it may have
        // arrived, so it is settled unconfirmed and never injected again.
        const busyAgain = channel.during(() => new Promise<void>(resolve => { release = resolve; }));
        const interrupted = await submitRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, "Interrupted after claim");
        release(); await busyAgain;
        await new PgRunRepository(db.pool).appendRunEvent({ run_id: RUN, space_id: SPACE, event_type: "action_invoked", status: "running",
          metadata_json: { action_name: "run.live_input", message_id: interrupted.message_id, binding_id: delivery.id, state: "delivering" } });
        await expect(deliverRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, interrupted.message_id)).resolves.toBe("unconfirmed");
        expect(received).toHaveLength(3);
        expect(await liveInputDeliveryState(db.pool, SPACE, RUN, interrupted.message_id)).toBe("unconfirmed");

        // The binding is lost before delivery: it ends not delivered and never enters the next binding.
        const busyLast = channel.during(() => new Promise<void>(resolve => { release = resolve; }));
        const orphan = await submitRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, "Binding lost");
        release(); await busyLast;
        // A running Run's inputs are not the recovery sweep's: their channel may still deliver them.
        expect(await settleOrphanedRunLiveInputs(db.pool, liveConfig)).toBe(0);
        await channel.close();
        const nextReceived: string[] = [];
        const next = registerRunLiveInput(RUN, { ...delivery, id: randomUUID() }, {
          start() {}, async receive() {}, reject() {}, result: () => ({ completed: false, error: null, text: "" }),
          canSteer: () => true, steer: async blocks => { nextReceived.push(JSON.stringify(blocks)); return "injected"; },
        });
        try {
          await expect(deliverRunLiveInput(db.pool, liveConfig, identity, RUN, delivery.id, orphan.message_id)).resolves.toBe("not_injected");
          expect(nextReceived).toEqual([]);
        } finally { await next.close(); }
        // With the Run out of execution, a never-delivered input is settled by recovery, once.
        const stranded = (await sessions.addMessage(SPACE, USER, session.id, { content: "Stranded", role: "user", run_id: RUN }))!;
        await new PgRunRepository(db.pool).appendRunEvent({ run_id: RUN, space_id: SPACE, event_type: "action_invoked", status: "pending",
          metadata_json: { action_name: "run.live_input", message_id: stranded.id, binding_id: delivery.id, user_id: USER } });
        await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [RUN]);
        try {
          expect(await settleOrphanedRunLiveInputs(db.pool, liveConfig)).toBe(1);
          expect(await settleOrphanedRunLiveInputs(db.pool, liveConfig)).toBe(0);
          expect(await liveInputDeliveryState(db.pool, SPACE, RUN, stranded.id)).toBe("not_injected");
        } finally { await db.pool.query(`UPDATE runs SET status='running' WHERE id=$1`, [RUN]); }
      } finally { await channel.close(); }
    }
    const deliveredText = delivery.message_blocks.map((block) => block.content).join("\n");
    expect(deliveredText.split(prompt)).toHaveLength(2);
    if (instruction) expect(deliveredText).toContain(instruction);
    expect((await db.pool.query<{ model: string | null }>(
      `SELECT model FROM context_window_reconciliations WHERE delivery_id=$1`,
      [delivery.id],
    )).rows).toEqual([{ model: selectedModel }]);
    const window = await db.pool.query<{
      total_window_tokens: number | null;
      model_catalog_version: string;
      planned_prompt_tokens: number;
    }>(
      `SELECT (plan_json->>'total_window_tokens')::integer AS total_window_tokens,
              model_catalog_version, planned_prompt_tokens
         FROM context_window_reconciliations WHERE delivery_id=$1`,
      [delivery.id],
    );
    expect(window.rows[0]).toMatchObject({ total_window_tokens: null, model_catalog_version: "acp-runtime-managed.v1" });
    expect(window.rows[0]?.planned_prompt_tokens).toBeGreaterThanOrEqual(20_000);
    if (selectedModel === null && !instruction) {
      const plan = await createProductionRuntimeContextPlanningService(db.pool).planExecution({
        identity: { spaceId: SPACE, userId: USER }, invocationId: RUN, deliveryId: randomUUID(),
        turn: {
          work_context_scope_id: RUN, expected_setup_version: 1,
          current_message_ref: { type: "run_request", id: RUN }, one_off_refs: [], invocation_purpose: "agent_task",
        },
      });
      await db.pool.query(`UPDATE runs SET instruction='A new independent constraint' WHERE id=$1`, [RUN]);
      const snapshots = new InvocationSnapshotService(db.pool, undefined, new PgInvocationDeliveryAuthorizer());
      await expect(snapshots.createAttempt({
        spaceId: SPACE, invocationId: RUN, envelope: plan.envelope, control: authoritative,
        runtimeKey: "opencode", providerId: null, model: null, usageSourceId: "deduplicated-race",
        viewerUserId: USER, requireLiveAuthorization: true,
      })).rejects.toMatchObject({ statusCode: 409 });
    }
  });

  it("keeps a Room's standing goal and identity one item across Runs while each names its own Run", async () => {
    if (!db.available) return;
    const groupId = randomUUID();
    const decisionId = randomUUID();
    await db.pool.query(
      `INSERT INTO agent_run_groups (id,space_id,root_run_id,manager_user_id,title,goal,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'Room','Ship the release','active',now(),now())`,
      [groupId, SPACE, RUN, USER],
    );
    await db.pool.query(
      `UPDATE runs SET run_group_id=$2,prompt='Review the plan.',instruction='Ship the release' WHERE id=$1`,
      [RUN, groupId],
    );
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [decisionId, SPACE, USER, SETUP],
    );
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,
         project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,
         excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,
         project_brief_version_id,project_instruction_version_id,project_instruction_enabled,
         governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,
         policy_decision_record_id,created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'root_task',1,$4,NULL,NULL,$5,NULL,'[]','[]',
                 '{"enabled":false}','{}',NULL,NULL,TRUE,'[]','room-setup',NULL,'{}',
                 'test',$6,$4,now())`,
      [SETUP, SPACE, RUN, USER, AGENT, decisionId],
    );
    const authoritative = control();
    authoritative.work_context_setup_ref = { type: "work_context_setup", id: SETUP, version: "1" };
    authoritative.egress = {
      destination_type: "local_cli",
      destination_id: "opencode",
      sensitivity_ceiling: "highly_restricted",
      external_egress_allowed: true,
      allowed_provider_ids: [],
    };
    authoritative.readable_scope.sensitivity_ceiling = "highly_restricted";
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)],
    );
    const turn = {
      work_context_scope_id: RUN,
      expected_setup_version: 1,
      current_message_ref: { type: "run_request" as const, id: RUN },
      one_off_refs: [],
      invocation_purpose: "agent_task" as const,
    };

    // A second Run of the same Agent in the same Room group.
    const nextRun = randomUUID();
    const nextControl = randomUUID();
    await db.pool.query(
      `INSERT INTO runs (
         id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
         runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,
         required_sandbox_level,instructed_by_user_id,owner_user_id,created_at,updated_at,execution_kind,
         run_group_id,prompt,instruction
       ) SELECT $2,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
                runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,
                required_sandbox_level,instructed_by_user_id,owner_user_id,now(),now(),execution_kind,
                run_group_id,'Build it.',instruction
           FROM runs WHERE id=$1`,
      [RUN, nextRun],
    );
    await db.pool.query(
      `INSERT INTO execution_control_snapshots (id,space_id,run_id,snapshot_json,created_at)
       VALUES ($1,$2,$3,$4::jsonb,now())`,
      [nextControl, SPACE, nextRun, JSON.stringify({ ...authoritative, id: nextControl })],
    );
    const planFor = async (invocationId: string) => (await createProductionRuntimeContextPlanningService(db.pool).planExecution({
      identity: { spaceId: SPACE, userId: USER }, invocationId, deliveryId: randomUUID(),
      turn: { ...turn, current_message_ref: { type: "run_request", id: invocationId } },
    })).envelope;
    const plan = { envelope: await planFor(RUN) };
    const next = await planFor(nextRun);
    for (const type of ["run_instruction", "run_group_agent_identity"]) {
      const first = plan.envelope.items.find((item) => item.source_ref.type === type)!;
      const second = next.items.find((item) => item.source_ref.type === type)!;
      expect(first.source_ref.id).toBe(RUN);
      expect(second.source_ref.id).toBe(nextRun);
      expect(second.id).toBe(first.id);
    }

    const delivery = await createProductionRuntimeContextInvocationGateway(db.pool).prepareInvocation({
      identity: { spaceId: SPACE, userId: USER },
      invocationId: RUN,
      executionControlSnapshotId: CONTROL,
      runtimeKey: "opencode",
      usageSourceId: `run:${RUN}:room`,
      turn,
    });
    const deliveredText = delivery.message_blocks.map((block) => block.content).join("\n");
    expect(deliveredText).toContain("Ship the release");
    expect(deliveredText).toContain("- You are Agent for this run.");

    // The identity is still revalidated against the live Agent.
    await db.pool.query(`UPDATE agents SET name='Renamed' WHERE id=$1`, [AGENT]);
    const snapshots = new InvocationSnapshotService(db.pool, undefined, new PgInvocationDeliveryAuthorizer());
    await expect(snapshots.createAttempt({
      spaceId: SPACE, invocationId: RUN, envelope: plan.envelope, control: authoritative,
      runtimeKey: "opencode", providerId: null, model: null, usageSourceId: "renamed-agent",
      viewerUserId: USER, requireLiveAuthorization: true,
    })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("plans and delivers a Project Brief only while its cited Source lineage reaches this Run's Agent and model destination", async () => {
    if (!db.available) return;
    const brief = randomUUID();
    const decisionId = randomUUID();
    const otherAgent = randomUUID();
    await db.pool.query(
      `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
       VALUES ($1,$2,$3,'Brief Project','active',now(),now())`,
      [PROJECT, SPACE, USER],
    );
    const connectionPolicy = { spaceId: SPACE, ownerUserId: USER };
    const connection = await seedSourceConnection(db.pool, connectionPolicy);
    await db.pool.query(
      `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES ($1,$2,$3,'v1','Ship the private launch','active',$4::jsonb,'published',now(),$5,now())`,
      [brief, SPACE, PROJECT, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }]), USER],
    );
    await db.pool.query(`UPDATE projects SET active_brief_version_id=$2 WHERE id=$1`, [PROJECT, brief]);
    await db.pool.query(`UPDATE runs SET project_id=$2,prompt='Review the plan.' WHERE id=$1`, [RUN, PROJECT]);
    await db.pool.query(
      `INSERT INTO policy_decision_records (
         id,space_id,actor_type,actor_id,action,resource_type,resource_id,
         decision,risk_level,policy_source,metadata_json,created_at
       ) VALUES ($1,$2,'user',$3,'work_context_setup.change','work_context_setup',$4,
                 'allow','medium','test','{}',now())`,
      [decisionId, SPACE, USER, SETUP],
    );
    await db.pool.query(
      `INSERT INTO work_context_setups (
         id,space_id,work_context_scope_id,scope_kind,version,user_id,
         project_id,project_folder_id,agent_id,runtime_ref_json,pinned_refs_json,
         excluded_refs_json,retrieval_preferences_json,continuity_preferences_json,
         project_brief_version_id,project_instruction_version_id,project_instruction_enabled,
         governing_policy_refs_json,setup_fingerprint,base_version,typed_diff_json,reason,
         policy_decision_record_id,created_by_user_id,created_at
       ) VALUES ($1,$2,$3,'root_task',1,$4,$7,NULL,$5,NULL,'[]','[]',
                 '{"enabled":false}','{}',$8,NULL,TRUE,'[]','brief-setup',NULL,'{}',
                 'test',$6,$4,now())`,
      [SETUP, SPACE, RUN, USER, AGENT, decisionId, PROJECT, brief],
    );
    const authoritative = control();
    authoritative.project_id = PROJECT;
    authoritative.work_context_setup_ref = { type: "work_context_setup", id: SETUP, version: "1" };
    authoritative.project_brief_ref = { type: "project_brief_version", id: brief, version: "v1" };
    authoritative.egress = {
      destination_type: "local_cli",
      destination_id: "opencode",
      sensitivity_ceiling: "highly_restricted",
      external_egress_allowed: true,
      allowed_provider_ids: [],
    };
    authoritative.readable_scope.sensitivity_ceiling = "highly_restricted";
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)],
    );
    const turn = {
      work_context_scope_id: RUN,
      expected_setup_version: 1,
      current_message_ref: { type: "run_request" as const, id: RUN },
      one_off_refs: [],
      invocation_purpose: "agent_task" as const,
    };
    const plan = async () => (await createProductionRuntimeContextPlanningService(db.pool).planExecution({
      identity: { spaceId: SPACE, userId: USER }, invocationId: RUN, deliveryId: randomUUID(), turn,
    })).envelope;
    const briefText = (envelope: Awaited<ReturnType<typeof plan>>) => envelope.items
      .filter((item) => item.source_ref.type === "project_brief_version")
      .map((item) => String(item.payload.text)).join("\n");

    // Released to this person, this Agent and this external CLI destination.
    const released = await plan();
    expect(briefText(released)).toContain("Ship the private launch");

    // The connection names another Agent: this Run's Agent may not receive the Brief.
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, consent: { allowed_agent_ids: [otherAgent] } });
    expect(briefText(await plan())).toBe("");
    // The connection keeps its content out of an external model: the CLI destination may not receive it.
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, egress: "local_provider_allowed" });
    expect(briefText(await plan())).toBe("");
    // An unverifiable citation (a type no lineage records) withholds it too.
    await db.pool.query(`UPDATE project_brief_versions SET source_refs_json=$2::jsonb WHERE id=$1`,
      [brief, JSON.stringify([{ source_type: "knowledge", source_id: PROJECT }])]);
    await setSourceConnectionPolicy(db.pool, connection, connectionPolicy);
    expect(briefText(await plan())).toBe("");
    await db.pool.query(`UPDATE project_brief_versions SET source_refs_json=$2::jsonb WHERE id=$1`,
      [brief, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }])]);

    // Planned while released, then withdrawn from this Agent before the final envelope is delivered.
    const snapshots = new InvocationSnapshotService(db.pool, undefined, new PgInvocationDeliveryAuthorizer());
    const attempt = (envelope: Awaited<ReturnType<typeof plan>>, usageSourceId: string) => snapshots.createAttempt({
      spaceId: SPACE, invocationId: RUN, envelope, control: authoritative,
      runtimeKey: "opencode", providerId: null, model: null, usageSourceId,
      viewerUserId: USER, requireLiveAuthorization: true,
    });
    const planned = await plan();
    expect(briefText(planned)).toContain("Ship the private launch");
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, consent: { allowed_agent_ids: [otherAgent] } });
    await expect(attempt(planned, "brief-agent-withdrawn")).rejects.toMatchObject({ statusCode: 409 });
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, egress: "internal_only" });
    await expect(attempt(planned, "brief-egress-withdrawn")).rejects.toMatchObject({ statusCode: 409 });
    // Restored, the same envelope is delivered, and what the renderer sends
    // for the Brief is exactly its version's one canonical text.
    await setSourceConnectionPolicy(db.pool, connection, connectionPolicy);
    const canonicalBrief = async (id: string) => projectBriefContextText(projectBriefVersionFields(
      (await db.pool.query("SELECT * FROM project_brief_versions WHERE id=$1", [id])).rows[0]));
    const renderedBriefs = (draft: Awaited<ReturnType<typeof attempt>>, envelope: Awaited<ReturnType<typeof plan>>) => {
      const ids = new Map(envelope.items.filter((item) => item.source_ref.type === "project_brief_version")
        .map((item) => [item.id, item.source_ref.id]));
      return draft.delivery.message_blocks.filter((block) => block.source_item_ids.some((id) => ids.has(id)))
        .map((block) => ({ id: ids.get(block.source_item_ids.find((id) => ids.has(id))!)!, content: block.content }));
    };
    const restored = await attempt(planned, "brief-restored");
    expect(renderedBriefs(restored, planned)).toEqual([{ id: brief, content: await canonicalBrief(brief) }]);
    expect(renderedBriefs(restored, planned)[0]!.content).not.toMatch(/project_status|published_at|"version"/);
    const citedItem = randomUUID();
    await db.pool.query(
      `INSERT INTO source_items(id,space_id,owner_user_id,connection_id,item_type,title,source_uri,canonical_uri,
        first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
       VALUES($1,$2,$3,$4,'external_url','Cited URL','https://example.test/brief','https://example.test/brief',
        now(),now(),'metadata_only','metadata_only','{"created_by":"manual_url"}',now(),now())`,
      [citedItem, SPACE, USER, connection],
    );
    await db.pool.query("UPDATE project_brief_versions SET source_refs_json=$2 WHERE id=$1",
      [brief, JSON.stringify([{ source_type: "source_item", source_id: citedItem }])]);
    const writer = await db.pool.connect();
    let finished = false;
    let racing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await writer.query("BEGIN");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await new PgSourcesRepository(writer, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }))
        .updateItem({ spaceId: SPACE, userId: USER }, citedItem, { connection_id: null });
      racing = Promise.allSettled([attempt(planned, "brief-source-changed").finally(() => { finished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => finished });
      expect(finished).toBe(false);
      await writer.query("COMMIT");
      expect((await racing)[0]).toMatchObject({
        status: "rejected", reason: { statusCode: 409, message: "Invocation Delivery Project Brief source lineage changed; read again" },
      });
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      writer.release();
      await racing;
    }
    // A cited Knowledge Source names its connection in its `sources` row. The
    // formal Source writer (root, then that row) rebinding it to a connection
    // this Agent may not read is waited for, refused as lineage drift, and
    // then refused as a stable loss of Source authority.
    const record = await new PgKnowledgeRepository(db.pool).createSource({ spaceId: SPACE, userId: USER }, {
      source_type: "webpage", title: "Launch reference", visibility: "space_shared", metadata: { source_connection_id: connection },
    }) as { id: string };
    const deniedConnection = await seedSourceConnection(db.pool, { ...connectionPolicy, consent: { allowed_agent_ids: [otherAgent] } });
    await db.pool.query("UPDATE project_brief_versions SET source_refs_json=$2 WHERE id=$1",
      [brief, JSON.stringify([{ source_type: "source", source_id: record.id }])]);
    const sourcePlanned = await plan();
    expect(briefText(sourcePlanned)).toContain("Ship the private launch");
    await expect(attempt(sourcePlanned, "brief-knowledge-source")).resolves.toBeTruthy();
    const sourceWriter = await db.pool.connect();
    let sourceFinished = false;
    let sourceRacing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await sourceWriter.query("BEGIN");
      const pid = Number((await sourceWriter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await new PgKnowledgeRepository(sourceWriter).updateSource({ spaceId: SPACE, userId: USER }, record.id,
        { metadata: { source_connection_id: deniedConnection } });
      sourceRacing = Promise.allSettled([attempt(sourcePlanned, "brief-knowledge-source-changed").finally(() => { sourceFinished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => sourceFinished });
      expect(sourceFinished).toBe(false);
      await sourceWriter.query("COMMIT");
      expect((await sourceRacing)[0]).toMatchObject({
        status: "rejected", reason: { statusCode: 409, message: "Invocation Delivery Project Brief source lineage changed; read again" },
      });
    } finally {
      await sourceWriter.query("ROLLBACK").catch(() => {});
      sourceWriter.release();
      await sourceRacing;
    }
    await expect(attempt(sourcePlanned, "brief-knowledge-source-denied")).rejects.toMatchObject({
      statusCode: 409, message: "Invocation Delivery Project Brief source policy is no longer authorized",
    });
    // A cited Claim carries its evidence's connection through `claim_sources`.
    // The formal Claim writer (roots, `claims`, then the replaced edges)
    // rebinding it to a connection this Agent may not read is waited for,
    // refused as lineage drift, then refused as a stable loss of authority.
    const claimConfig = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const claimInput = (writer: Parameters<typeof applyClaimProposal>[1], proposalType: "claim_create" | "claim_update", payload: Record<string, unknown>) =>
      applyClaimProposal(db.pool, writer, claimConfig, { spaceId: SPACE, userId: USER, proposalType, payload });
    const claim = await withTransaction(db.pool, tx => claimInput(tx, "claim_create", {
      operation: "claim_create", claim_kind: "fact", claim_text: "The launch stays private", subject_text: "Launch",
      sources: [{ source_connection_id: connection }],
    }));
    await db.pool.query("UPDATE project_brief_versions SET source_refs_json=$2 WHERE id=$1",
      [brief, JSON.stringify([{ source_type: "claim", source_id: claim }])]);
    const claimPlanned = await plan();
    expect(briefText(claimPlanned)).toContain("Ship the private launch");
    await expect(attempt(claimPlanned, "brief-claim")).resolves.toBeTruthy();
    const claimWriter = await db.pool.connect();
    let claimFinished = false;
    let claimRacing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await claimWriter.query("BEGIN");
      const pid = Number((await claimWriter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await claimInput(claimWriter, "claim_update", {
        operation: "claim_update", target_claim_id: claim, sources: [{ source_connection_id: deniedConnection }],
      });
      claimRacing = Promise.allSettled([attempt(claimPlanned, "brief-claim-changed").finally(() => { claimFinished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => claimFinished });
      expect(claimFinished).toBe(false);
      await claimWriter.query("COMMIT");
      expect((await claimRacing)[0]).toMatchObject({
        status: "rejected", reason: { statusCode: 409, message: "Invocation Delivery Project Brief source lineage changed; read again" },
      });
    } finally {
      await claimWriter.query("ROLLBACK").catch(() => {});
      claimWriter.release();
      await claimRacing;
    }
    await expect(attempt(claimPlanned, "brief-claim-denied")).rejects.toMatchObject({
      statusCode: 409, message: "Invocation Delivery Project Brief source policy is no longer authorized",
    });
    // Claims A and B cited together: A names the connection, B names it and a
    // Knowledge Source whose `sources` row names the same connection. The formal
    // writer moving A's edge to that Source leaves the Brief's Claims, Source
    // records and connections unchanged; only A's actual edge moved, and the
    // Delivery planned from the old edge is still refused as drift.
    const sharedRecord = await new PgKnowledgeRepository(db.pool).createSource({ spaceId: SPACE, userId: USER }, {
      source_type: "webpage", title: "Shared launch reference", visibility: "space_shared", metadata: { source_connection_id: connection },
    }) as { id: string };
    const movedClaim = await withTransaction(db.pool, tx => claimInput(tx, "claim_create", {
      operation: "claim_create", claim_kind: "fact", claim_text: "The launch has one reviewer", subject_text: "Launch",
      sources: [{ source_connection_id: connection }],
    }));
    const keptClaim = await withTransaction(db.pool, tx => claimInput(tx, "claim_create", {
      operation: "claim_create", claim_kind: "fact", claim_text: "The launch review is recorded", subject_text: "Launch",
      sources: [{ source_connection_id: connection }, { source_object_id: sharedRecord.id }],
    }));
    await db.pool.query("UPDATE project_brief_versions SET source_refs_json=$2 WHERE id=$1",
      [brief, JSON.stringify([{ source_type: "claim", source_id: movedClaim }, { source_type: "claim", source_id: keptClaim }])]);
    const edgePlanned = await plan();
    await expect(attempt(edgePlanned, "brief-claim-edge")).resolves.toBeTruthy();
    const edgeWriter = await db.pool.connect();
    let edgeFinished = false;
    let edgeRacing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await edgeWriter.query("BEGIN");
      const pid = Number((await edgeWriter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await claimInput(edgeWriter, "claim_update", {
        operation: "claim_update", target_claim_id: movedClaim, sources: [{ source_object_id: sharedRecord.id }],
      });
      edgeRacing = Promise.allSettled([attempt(edgePlanned, "brief-claim-edge-moved").finally(() => { edgeFinished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => edgeFinished });
      expect(edgeFinished).toBe(false);
      await edgeWriter.query("COMMIT");
      expect((await edgeRacing)[0]).toMatchObject({
        status: "rejected", reason: { statusCode: 409, message: "Invocation Delivery Project Brief source lineage changed; read again" },
      });
    } finally {
      await edgeWriter.query("ROLLBACK").catch(() => {});
      edgeWriter.release();
      await edgeRacing;
    }
    // The moved edge reaches only the consented connection: a fresh plan delivers.
    await expect(attempt(await plan(), "brief-claim-edge-replanned")).resolves.toBeTruthy();
    // The plan with ranked Knowledge candidates, each restating its live text
    // and walked connections as ranked retrieval does.
    const rankedEnvelope = async (refs: { type: "claim" | "knowledge_item"; id: string }[]) => {
      const base = await plan();
      const retrievalItems = [];
      for (const [index, ref] of refs.entries()) {
        const live = await knowledgeRetrievalAdapter.loadCanonical(db.pool, SPACE, ref.type, ref.id);
        const readable = await knowledgeRetrievalAdapter.revalidate(db.pool, SPACE, ref.type, ref.id, USER);
        if (!live || !readable) throw new Error(`ranked ${ref.type} fixture is not readable`);
        retrievalItems.push(normalizeContextItem({
          sourceRef: { type: ref.type, id: ref.id }, acquisition: "retrieval", selection: "ranked", rank: index + 1,
          semanticRole: "reference_data", trust: "derived", sensitivity: "normal", visibility: "space_shared",
          ownerUserId: USER, spaceId: SPACE, egressEligible: true,
          text: [readable.title, readable.text ? excerptAroundQuery(readable.text, "") : null].filter(Boolean).join("\n"),
          revalidation: {
            status: "live", checked_at: live.updatedAt ?? "", source_updated_at: live.updatedAt,
            source_connection_ids: [...live.sourceConnectionIds].sort(),
          },
        }));
      }
      return new RuntimeContextPlanner().plan({
        executionControlSnapshotId: CONTROL, setupRef: base.setup_ref, turn: base.turn_request, model: null,
        directItems: base.items, retrievalItems,
      });
    };
    const rebindClaim = (sources: Record<string, unknown>[]) => withTransaction(db.pool, tx => claimInput(tx, "claim_update", {
      operation: "claim_update", target_claim_id: claim, sources,
    }));
    // A ranked Claim A citing Claim B (`claim_sources.source_object_id`):
    // its per-item gate reads B's edges, so B's anchor joins the ordered plan
    // even when no summary, Brief or Note cites B. The formal writer
    // rebinding B is waited for and refused as ranked lineage drift.
    await rebindClaim([{ source_connection_id: connection }]);
    await db.pool.query("UPDATE project_brief_versions SET source_refs_json=$2 WHERE id=$1",
      [brief, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }])]);
    const citing = await withTransaction(db.pool, tx => claimInput(tx, "claim_create", {
      operation: "claim_create", claim_kind: "fact", claim_text: "The launch follows the private review", subject_text: "Launch",
      sources: [{ source_object_id: claim }],
    }));
    const rankedClaim = await rankedEnvelope([{ type: "claim", id: citing }]);
    expect(rankedClaim.items.some(item => item.acquisition === "retrieval" && item.source_ref.id === citing)).toBe(true);
    await expect(attempt(rankedClaim, "ranked-claim")).resolves.toBeTruthy();
    const transitiveWriter = await db.pool.connect();
    let transitiveFinished = false;
    let transitiveRacing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await transitiveWriter.query("BEGIN");
      const pid = Number((await transitiveWriter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await claimInput(transitiveWriter, "claim_update", {
        operation: "claim_update", target_claim_id: claim, sources: [{ source_connection_id: deniedConnection }],
      });
      transitiveRacing = Promise.allSettled([attempt(rankedClaim, "ranked-claim-changed").finally(() => { transitiveFinished = true; })]);
      await waitForBlockedBy(db.pool, pid, { settled: () => transitiveFinished });
      expect(transitiveFinished, "ranked Claim A's Delivery must wait on the writer of the Claim B it cites").toBe(false);
      await transitiveWriter.query("COMMIT");
      expect((await transitiveRacing)[0]).toMatchObject({
        status: "rejected", reason: { statusCode: 409, message: "Invocation Delivery ranked source lineage changed; read again" },
      });
    } finally {
      await transitiveWriter.query("ROLLBACK").catch(() => {});
      transitiveWriter.release();
      await transitiveRacing;
    }
    await expect(attempt(rankedClaim, "ranked-claim-denied")).rejects.toMatchObject({ statusCode: 409 });
    // A Brief citing Claim B beside an ordinary ranked Knowledge root A whose
    // id sorts first: a formal `claim_update` making A B's evidence locks A,
    // then B, `FOR UPDATE`. Delivery is held right after its roots (a lock on
    // B's `claims` row) while that writer queues; it must already hold A
    // with B in one sorted order, never B while it waits for A.
    await rebindClaim([{ source_connection_id: connection }]);
    await db.pool.query("UPDATE project_brief_versions SET source_refs_json=$2 WHERE id=$1",
      [brief, JSON.stringify([{ source_type: "claim", source_id: claim }])]);
    const knowledgeRoot = "00000000-0000-4000-8000-00000000000a";
    expect(knowledgeRoot < claim).toBe(true);
    await insertKnowledgeItem(db.pool, {
      id: knowledgeRoot, spaceId: SPACE, title: "Launch window", content: "The launch window opens in May.",
      ownerUserId: USER, createdByUserId: USER,
    });
    const mixed = await rankedEnvelope([{ type: "knowledge_item", id: knowledgeRoot }]);
    expect(briefText(mixed)).toContain("Ship the private launch");
    await expect(attempt(mixed, "brief-claim-ranked-root")).resolves.toBeTruthy();
    const holder = await db.pool.connect();
    const rootWriter = await db.pool.connect();
    let mixedFinished = false;
    let mixedRacing: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let rootWriting: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await holder.query("BEGIN");
      const holderPid = Number((await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await holder.query("SELECT object_id FROM claims WHERE space_id=$1 AND object_id=$2 FOR UPDATE", [SPACE, claim]);
      mixedRacing = Promise.allSettled([attempt(mixed, "brief-claim-ranked-root-race").finally(() => { mixedFinished = true; })]);
      await waitForBlockedBy(db.pool, holderPid, { settled: () => mixedFinished });
      expect(mixedFinished).toBe(false);
      await rootWriter.query("BEGIN");
      const writerPid = Number((await rootWriter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      rootWriting = Promise.allSettled([claimInput(rootWriter, "claim_update", {
        operation: "claim_update", target_claim_id: claim, sources: [{ source_object_id: knowledgeRoot }],
      })]);
      await vi.waitUntil(async () => (await db.pool.query<{ blocked: boolean }>(
        "SELECT cardinality(pg_blocking_pids($1::int)) > 0 AS blocked", [writerPid])).rows[0]!.blocked,
      { timeout: 10_000, interval: 20 });
      await holder.query("ROLLBACK");
      // Neither side is a deadlock victim: Delivery passes, then the writer applies.
      for (const [settled] of [await mixedRacing, await rootWriting]) {
        expect(settled!.status, settled!.status === "rejected" ? String(settled!.reason) : "").toBe("fulfilled");
      }
      await rootWriter.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
      await rootWriter.query("ROLLBACK").catch(() => {});
      rootWriter.release();
      await mixedRacing;
      await rootWriting;
    }
    await db.pool.query("UPDATE project_brief_versions SET source_refs_json=$2 WHERE id=$1",
      [brief, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: connection }])]);
    // The envelope must restate exactly this version: altered Brief text is
    // refused, a semantic field or any field outside the canonical text alike.
    const tamper = (change: (parsed: Record<string, unknown>) => Record<string, unknown>) => {
      const tampered = structuredClone(planned);
      for (const item of tampered.items) {
        if (item.source_ref.type !== "project_brief_version") continue;
        item.payload.text = JSON.stringify(change(JSON.parse(String(item.payload.text))));
      }
      return tampered;
    };
    await expect(attempt(tamper((parsed) => ({ ...parsed, goal: "Ship the private launch and the secret plan" })), "brief-tampered"))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("does not match its version") });
    await expect(attempt(tamper((parsed) => ({ ...parsed, project_status: "the secret plan" })), "brief-tampered-status"))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("does not match its version") });
    // A runtime this server does not know is judged an external destination,
    // as the run's own classification judges it: an internal-only Source may
    // not reach it, while a Source that allows external egress still does.
    const unknownControl = { ...authoritative, egress: { ...authoritative.egress, destination_id: "unregistered-runtime" } };
    const persistControl = (snapshot: ExecutionControlSnapshot) => db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`, [CONTROL, JSON.stringify(snapshot)]);
    await db.pool.query(`UPDATE runs SET runtime_key='unregistered-runtime' WHERE id=$1`, [RUN]);
    await persistControl(unknownControl);
    const unknownAttempt = (usageSourceId: string) => snapshots.createAttempt({
      spaceId: SPACE, invocationId: RUN, envelope: planned, control: unknownControl,
      runtimeKey: "unregistered-runtime", providerId: null, model: null, usageSourceId,
      viewerUserId: USER, requireLiveAuthorization: true,
    });
    await expect(unknownAttempt("brief-unknown-runtime")).resolves.toBeTruthy();
    await setSourceConnectionPolicy(db.pool, connection, { ...connectionPolicy, egress: "internal_only" });
    await expect(unknownAttempt("brief-unknown-runtime-internal-only")).rejects.toMatchObject({ statusCode: 409 });
    await setSourceConnectionPolicy(db.pool, connection, connectionPolicy);
    await db.pool.query(`UPDATE runs SET runtime_key='opencode' WHERE id=$1`, [RUN]);
    await persistControl(authoritative);

    // A pinned earlier Brief version whose Source the person has since lost is
    // left out at run time; the active Brief and the rest of the plan continue.
    const pinned = randomUUID();
    const pinnedConnection = await seedSourceConnection(db.pool, connectionPolicy);
    await db.pool.query(
      `INSERT INTO project_brief_versions (id,space_id,project_id,version,goal,project_status,source_refs_json,status,published_at,created_by_user_id,created_at)
       VALUES ($1,$2,$3,'v0','Pinned earlier launch goal','active',$4::jsonb,'archived',now(),$5,now())`,
      [pinned, SPACE, PROJECT, JSON.stringify([{ source_type: "project", source_id: PROJECT, source_connection_id: pinnedConnection }]), USER],
    );
    await db.pool.query(`UPDATE work_context_setups SET pinned_refs_json=$2::jsonb WHERE id=$1`,
      [SETUP, JSON.stringify([{ type: "project_brief_version", id: pinned }])]);
    authoritative.readable_scope.explicit_reference_max = 5;
    await db.pool.query(`UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(authoritative)]);
    const withPin = await plan();
    expect(briefText(withPin)).toContain("Pinned earlier launch goal");
    // A pinned Brief is sent as its canonical text too, and Delivery accepts exactly that.
    expect(renderedBriefs(await attempt(withPin, "brief-pinned"), withPin)).toEqual(expect.arrayContaining([
      { id: brief, content: await canonicalBrief(brief) }, { id: pinned, content: await canonicalBrief(pinned) },
    ]));
    // So is a one-off reference the controls admit.
    await db.pool.query(`UPDATE work_context_setups SET pinned_refs_json='[]'::jsonb WHERE id=$1`, [SETUP]);
    authoritative.readable_scope.explicit_reference_types = [...authoritative.readable_scope.explicit_reference_types, "project_brief_version"];
    await persistControl(authoritative);
    const oneOff = (await createProductionRuntimeContextPlanningService(db.pool).planExecution({
      identity: { spaceId: SPACE, userId: USER }, invocationId: RUN, deliveryId: randomUUID(),
      turn: { ...turn, one_off_refs: [{ type: "project_brief_version" as const, id: pinned }] },
    })).envelope;
    expect(renderedBriefs(await attempt(oneOff, "brief-one-off"), oneOff)).toEqual(expect.arrayContaining([
      { id: pinned, content: await canonicalBrief(pinned) },
    ]));
    await db.pool.query(`UPDATE work_context_setups SET pinned_refs_json=$2::jsonb WHERE id=$1`,
      [SETUP, JSON.stringify([{ type: "project_brief_version", id: pinned }])]);
    await db.pool.query(`UPDATE source_connections SET status='archived' WHERE id=$1`, [pinnedConnection]);
    const withoutPin = await plan();
    expect(briefText(withoutPin)).toContain("Ship the private launch");
    expect(briefText(withoutPin)).not.toContain("Pinned earlier launch goal");
    // Pinning it anew is still refused.
    await expect(resolveExplicitReferences(db.pool, { spaceId: SPACE, userId: USER },
      [{ type: "project_brief_version", id: pinned }], PROJECT)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("fails closed when retention disables raw persistence and deletes expired ciphertext", async () => {
    if (!db.available) return;
    const cipher = new SealedPayloadCipher(Buffer.alloc(32, 10));
    const snapshots = new InvocationSnapshotService(db.pool, cipher);
    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(control(0))],
    );
    await expect(snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: envelope(),
      control: control(0),
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: "usage-disabled",
      rawReplayPayload: { raw: true },
    })).rejects.toThrow("prohibit");
    expect((await db.pool.query("SELECT 1 FROM invocation_snapshots")).rows).toHaveLength(0);

    await db.pool.query(
      `UPDATE execution_control_snapshots SET snapshot_json=$2::jsonb WHERE id=$1`,
      [CONTROL, JSON.stringify(control(60))],
    );
    const created = await snapshots.createAttempt({
      spaceId: SPACE,
      invocationId: RUN,
      envelope: envelope(),
      control: control(60),
      runtimeKey: "opencode",
      providerId: PROVIDER,
      model: "gpt-4o",
      usageSourceId: "usage-expiring",
      rawReplayPayload: { raw: true },
    });
    await db.pool.query(
      `UPDATE sealed_invocation_payloads SET retention_deadline=now()-interval '1 second'
        WHERE invocation_snapshot_id=$1`,
      [created.snapshot.id],
    );
    const sealed = new SealedPayloadService(db.pool, cipher, { async authorize() { return true; } });
    await expect(sealed.read({
      spaceId: SPACE,
      snapshotId: created.snapshot.id,
      viewerUserId: USER,
      reason: "expired check",
    })).rejects.toMatchObject({ statusCode: 410 });
    expect((await db.pool.query(
      `SELECT encrypted_payload,deleted_at FROM sealed_invocation_payloads WHERE invocation_snapshot_id=$1`,
      [created.snapshot.id],
    )).rows[0]).toMatchObject({ encrypted_payload: null });
  });
});
