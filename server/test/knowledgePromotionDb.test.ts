import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { waitForLockWaiter } from "./support/lockWait.js";
import { seedServerRuntimeProfile, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { writeNote } from "../src/modules/knowledge/noteRevisionService.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { KnowledgePromotionCandidateService } from "../src/modules/knowledgePromotion/candidateService.js";
import { canonicalRunOutput } from "../src/modules/runs/orchestrationResults.js";
import { KnowledgeExtractionService } from "../src/modules/knowledgePromotion/extractionService.js";
import { ProjectReviewSessionService } from "../src/modules/projectReview/service.js";
import { processUnclaimedDomainChangeEvents } from "../src/modules/knowledgePromotion/revalidationService.js";
import { InquiryThreadService } from "../src/modules/inquiry/threadService.js";
import {ModernIterationService as InquiryIterationService} from "./support/modernIteration.js";
import { ExperimentDefinitionService } from "../src/modules/experiments/definitionService.js";
import { ExperimentRunService } from "../src/modules/experiments/runService.js";
import { ExperimentInterpretationService } from "../src/modules/experiments/interpretationService.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import type { SpaceUserIdentity } from "../src/modules/routeUtils/common.js";

// Real-Postgres coverage for Knowledge promotion and revalidation:
// discriminated pinned source references, the domain_change_outbox
// transport table, idempotent revalidation outcomes, and proposal-gated
// promotion. Completion-gate invariants under direct test:
//   - accepted Knowledge resolves to its exact source revision;
//   - later Note edits never overwrite Knowledge;
//   - material changes create reviewable revalidation;
//   - irrelevant edits produce a no-impact record without review noise.

const SPACE = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "55555555-5555-4555-8555-555555555555";
const AGENT = "99999999-9999-4999-8999-999999999999";
const AGENT_VERSION = "99999999-9999-4999-8999-999999999998";
const SERVER_HOST = "99999999-9999-4999-8999-999999999996";
const identity: SpaceUserIdentity = { spaceId: SPACE, userId: OWNER };


const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["knowledge_revalidation_outcomes", "knowledge_promotion_candidates", "knowledge_promotion_review_packets", "domain_change_outbox", "inquiry_thread_revisions", "note_revisions", "notes", "note_collections", "knowledge_items", "space_objects", "proposals", "experiment_interpretations", "experiment_observations", "experiment_runs", "experiment_versions", "experiment_definitions", "inquiry_threads", "projects", "agent_runtime_profiles", "space_memberships", "hosts", "machines", "users", "spaces"],
    { cascade: true },
  );
  const { now } = await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT });
  await db.pool.query(
    `INSERT INTO agents (id,space_id,owner_user_id,name,status,current_version_id,visibility,created_at,updated_at)
     VALUES ($1,$2,$3,'Extraction Agent','active',NULL,'private',$4,$4)`,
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
     ) VALUES ($1, $2, $3, 'v1', 'Extract governed candidates.', '{}', '{}', '[]', '{}', $4)`,
    [AGENT_VERSION, AGENT, SPACE, now],
  );
  await db.pool.query(`UPDATE agents SET current_version_id=$2 WHERE id=$1`, [AGENT, AGENT_VERSION]);
  await seedServerRuntimeProfile(db.pool, {
    agent: AGENT,
    space: SPACE,
    hostId: SERVER_HOST,
    now,
  });
});

function doc(paragraphs: string[]): Record<string, unknown> {
  return { type: "doc", content: paragraphs.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) };
}

async function seedNote(initialParagraphs: string[]): Promise<string> {
  const objectId = randomUUID();
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO space_objects (id, space_id, object_type, title, visibility, owner_user_id, primary_project_id, created_by_user_id, created_at, updated_at)
     VALUES ($1,$2,'note','Test note','space_shared',$3,$4,$3,$5,$5)`,
    [objectId, SPACE, OWNER, PROJECT, now],
  );
  await db.pool.query(
    `INSERT INTO notes (object_id,space_id,content_json,content_format,content_schema_version,plain_text,version,content_hash)
     VALUES ($1,$2,$3::jsonb,'prosemirror_json',1,$4,1,'seed')`,
    [objectId, SPACE, JSON.stringify(doc(initialParagraphs)), initialParagraphs.join("\n\n")],
  );
  const { insertInitialNoteRevision } = await import("../src/modules/knowledge/noteRevisionService.js");
  await insertInitialNoteRevision(db.pool, { spaceId: SPACE, noteId: objectId, doc: doc(initialParagraphs), at: now });
  return objectId;
}

function proposalApplyService() {
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, SERVER_INTERNAL_TOKEN: "test-internal-token" });
  return PgProposalApplyService.fromConfig(config);
}

describe("Knowledge promotion and revalidation (real Postgres)", () => {
  it("revokes unprocessed candidates and stops revalidation when a Note becomes private", async () => {
    const { changeNoteMetadata } = await import("../src/modules/knowledge/noteMetadata.js");
    const { saveNoteType } = await import("../src/modules/knowledge/noteTypes.js");
    const noteId = await seedNote(["Source text"]);
    const service = new KnowledgePromotionCandidateService(db.pool);
    const input = { note_id: noteId, candidate_kind: "concept", proposed_title: "Source title", proposed_content: "Source text" };
    const original = await service.createFromNote(identity, PROJECT, input);
    const promoted = await service.decideCandidate(identity, PROJECT, String(original.id), { decision: "promote" });
    await proposalApplyService().accept(String(promoted.created_proposal_id), identity);
    const pending = await service.createFromNote(identity, PROJECT, input);
    const staged = await service.createFromNote(identity, PROJECT, input);
    const proposed = await service.decideCandidate(identity, PROJECT, String(staged.id), { decision: "promote" });
    const privateType = await saveNoteType(db.pool, identity, null, { name: "Private", active: true,
      agent_private: true, display_mode: "document", properties: [], templates: [] });
    await changeNoteMetadata(db.pool, identity, noteId, { action: "type", type_id: privateType.id, confirm_private: true });
    expect((await db.pool.query("SELECT status,proposed_content FROM knowledge_promotion_candidates WHERE id=$1", [pending.id])).rows[0])
      .toEqual({ status: "dismissed", proposed_content: "" });
    await expect(service.createFromNote(identity, PROJECT, input)).rejects.toMatchObject({ statusCode: 404 });
    await expect(proposalApplyService().accept(String(proposed.created_proposal_id), identity)).rejects.toThrow(/source Note is no longer available/);
    await writeNote(db.pool, { spaceId: SPACE, noteId, expectVersion: 1, source: "user_edit",
      content: { kind: "doc", doc: doc(["Private revision"]) } });
    const sweep = await processUnclaimedDomainChangeEvents(db.pool, SPACE);
    expect(sweep.outcomes.candidate_created).toBe(0);
    expect((await db.pool.query("SELECT content FROM knowledge_items")).rows).toEqual([{ content: "Source text" }]);
  });

  it("queues AI extraction against an immutable source and reconciles only reviewable Candidates idempotently", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["A durable finding worth reviewing."]);
    const extraction = new KnowledgeExtractionService(db.pool);
    const queued = await extraction.queue(identity, PROJECT, {
      source_kind: "note",
      source_id: noteId,
      agent_id: AGENT,
    });
    const runId = queued.run_id as string;
    const run = await db.pool.query<{ status: string; workflow_input: Record<string, unknown> }>(
      `SELECT status,contract_snapshot_json->'workflow_input_json' AS workflow_input
         FROM runs WHERE id=$1`,
      [runId],
    );
    expect(run.rows[0]).toMatchObject({
      status: "queued",
      workflow_input: {
        kind: "knowledge_candidate_extraction",
        source_kind: "note",
        source_id: noteId,
      },
    });
    expect((run.rows[0]!.workflow_input.source_ref as Record<string, unknown>)).toMatchObject({
      kind: "note_revision",
      note_id: noteId,
      version: 1,
    });
    expect((await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs WHERE job_type='agent_run' AND payload_json->>'run_id'=$1`,
      [runId],
    )).rows[0]!.count).toBe(1);

    const runs = new PgRunRepository(db.pool);
    const queuedRun = await runs.getAgentRun(SPACE, runId);
    if (!queuedRun) throw new Error("Knowledge extraction Run disappeared before fixture completion");
    await new PgRouteDecisionRepository(db.pool).routeRun(queuedRun);
    const startedAt = new Date().toISOString();
    await runs.markRunRunning({ run_id: runId, space_id: SPACE, started_at: startedAt });
    await db.pool.query(
      `UPDATE runs SET status='succeeded',output_json=$2::jsonb,ended_at=$3,updated_at=$3 WHERE id=$1`,
      [runId, JSON.stringify(canonicalRunOutput({
        success: true,
        outputText: "",
        outputJson: {
          knowledge_candidates: [{
            candidate_kind: "lesson",
            proposed_title: "Durable finding",
            proposed_content: "A durable finding worth reviewing.",
          }],
        },
      })), startedAt],
    );
    expect(await extraction.reconcile(SPACE, runId)).toBe(1);
    expect(await extraction.reconcile(SPACE, runId)).toBe(1);
    const stored = await db.pool.query<{
      status: string; source_ref_json: Record<string, unknown>; proposed_title: string;
    }>(
      `SELECT status,source_ref_json,proposed_title
         FROM knowledge_promotion_candidates WHERE source_ref_json->>'extraction_run_id'=$1`,
      [runId],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({ status: "pending", proposed_title: "Durable finding" });
    expect(stored.rows[0]!.source_ref_json).toMatchObject({
      kind: "note_revision",
      note_id: noteId,
      version: 1,
      extraction_run_id: runId,
    });
    expect((await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM knowledge_items`,
    )).rows[0]!.count).toBe(0);

    const review = await new ProjectReviewSessionService(db.pool).open(identity, PROJECT, 5);
    expect(review.summary).toBe("0 Inquiry changes and 1 Knowledge change need review.");
    const sections = review.sections as {
      inquiry: { packet: { candidates: unknown[] } };
      knowledge: { packet: { candidates: unknown[] } };
    };
    expect(sections.inquiry.packet.candidates).toHaveLength(0);
    expect(sections.knowledge.packet.candidates).toHaveLength(1);
  });

  it("promotes a Note-block Candidate; a same-block edit revalidates, a different-block edit is no_impact, and the original Knowledge version is never overwritten", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["Block zero: unrelated context.", "Block one: the finding that matters."]);

    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const candidate = await candidates.createFromNote(identity, PROJECT, {
      note_id: noteId, block_anchors: [1], candidate_kind: "concept",
      proposed_title: "The finding that matters", proposed_content: "Block one: the finding that matters.",
    });
    expect(candidate).toMatchObject({ trigger: "promotion", status: "pending", source_kind: "note" });
    const pinnedRef = candidate.source_ref as { kind: string; note_id: string; version: number; block_anchors: number[] };
    expect(pinnedRef).toMatchObject({ kind: "note_revision", note_id: noteId, version: 1, block_anchors: [1] });

    const promoted = await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "promote" });
    expect(promoted.status).toBe("promoted");
    expect(promoted.created_proposal_id).toBeTruthy();
    expect((await db.pool.query('SELECT rationale,created_by_user_id,owner_user_id FROM proposals WHERE id=$1',[promoted.created_proposal_id])).rows[0]).toEqual({rationale:null,created_by_user_id:identity.userId,owner_user_id:identity.userId});

    const applied = await proposalApplyService().accept(promoted.created_proposal_id as string, identity);
    expect(applied?.proposal.status).toBe("accepted");
    const knowledgeItemId = (applied!.result as { knowledge_item: { id: string } }).knowledge_item.id;
    const stored = await db.pool.query<{ pinned_source_ref_json: unknown; content: string }>(
      `SELECT pinned_source_ref_json, content FROM knowledge_items WHERE object_id=$1 AND space_id=$2`,
      [knowledgeItemId, SPACE],
    );
    expect(stored.rows[0]!.pinned_source_ref_json).toEqual(pinnedRef);
    expect(stored.rows[0]!.content).toBe("Block one: the finding that matters.");
    // Curated metadata a revalidation payload does not carry.
    await db.pool.query(
      `UPDATE knowledge_items SET aliases_json='["The finding"]'::jsonb, tags_json='["retrieval"]'::jsonb, confidence=0.8
        WHERE object_id=$1 AND space_id=$2`,
      [knowledgeItemId, SPACE],
    );

    // Edit block 0 only (the anchored block 1 is untouched) — irrelevant.
    await writeNote(db.pool, {
      spaceId: SPACE, noteId, expectVersion: 1,
      content: { kind: "doc", doc: doc(["Block zero: revised unrelated context.", "Block one: the finding that matters."]) },
      source: "user_edit",
    });
    let sweep = await processUnclaimedDomainChangeEvents(db.pool, SPACE);
    expect(sweep.outcomes).toMatchObject({ no_impact: 1 });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM knowledge_promotion_candidates WHERE trigger='revalidation'`)).rows[0].n).toBe(0);
    const unchangedContent = await db.pool.query<{ content: string }>(`SELECT content FROM knowledge_items WHERE object_id=$1`, [knowledgeItemId]);
    expect(unchangedContent.rows[0]!.content).toBe("Block one: the finding that matters."); // later Note edits never overwrite Knowledge

    // Edit the anchored block itself — material, must produce a reviewable revalidation Candidate.
    await writeNote(db.pool, {
      spaceId: SPACE, noteId, expectVersion: 2,
      content: { kind: "doc", doc: doc(["Block zero: revised unrelated context.", "Block one: the finding now reads differently."]) },
      source: "user_edit",
    });
    sweep = await processUnclaimedDomainChangeEvents(db.pool, SPACE);
    expect(sweep.outcomes).toMatchObject({ candidate_created: 1 });
    const revalidationCandidateRow = await db.pool.query<{ id: string; trigger: string; supersedes_knowledge_item_id: string; proposed_content: string }>(
      `SELECT id, trigger, supersedes_knowledge_item_id, proposed_content FROM knowledge_promotion_candidates WHERE trigger='revalidation'`,
    );
    expect(revalidationCandidateRow.rows[0]).toMatchObject({
      trigger: "revalidation",
      supersedes_knowledge_item_id: knowledgeItemId,
      proposed_content: "Block one: the finding now reads differently.",
    });

    // Idempotency: re-running the sweep must not double-count or duplicate outcomes for events already processed.
    const secondSweep = await processUnclaimedDomainChangeEvents(db.pool, SPACE);
    expect(secondSweep.processed).toBe(0);
    const outcomeCount = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM knowledge_revalidation_outcomes`);
    expect(outcomeCount.rows[0]!.n).toBe(2); // one no_impact, one candidate_created — never re-recorded

    // Accepting the revalidation Candidate creates a NEW Knowledge version (supersedes), never mutating the original.
    const revalidationPromoted = await candidates.decideCandidate(identity, PROJECT, revalidationCandidateRow.rows[0]!.id, { decision: "promote" });
    const revalidationApplied = await proposalApplyService().accept(revalidationPromoted.created_proposal_id as string, identity);
    expect(revalidationApplied?.proposal.status).toBe("accepted");
    const original = await db.pool.query<{ status: string; content: string }>(
      `SELECT ki.status, ki.content FROM knowledge_items ki JOIN space_objects so ON so.id=ki.object_id WHERE ki.object_id=$1`,
      [knowledgeItemId],
    );
    expect(original.rows[0]).toMatchObject({ status: "superseded", content: "Block one: the finding that matters." });
    const replacement = await db.pool.query<{ content: string; aliases_json: unknown; tags_json: unknown; confidence: number | null }>(
      `SELECT content, aliases_json, tags_json, confidence FROM knowledge_items WHERE supersedes_item_id=$1`, [knowledgeItemId],
    );
    expect(replacement.rows[0]?.content).toBe("Block one: the finding now reads differently.");
    // The new version keeps what the update did not mention.
    expect(replacement.rows[0]).toMatchObject({ aliases_json: ["The finding"], tags_json: ["retrieval"], confidence: 0.8 });

    // ...including the block it is pinned to, so the next edit is still judged
    // against that block instead of failing the event for good.
    const replacementRef = await db.pool.query<{ pinned_source_ref_json: { block_anchors?: number[] } }>(
      `SELECT pinned_source_ref_json FROM knowledge_items WHERE supersedes_item_id=$1`, [knowledgeItemId],
    );
    expect(replacementRef.rows[0]?.pinned_source_ref_json.block_anchors).toEqual([1]);
    await writeNote(db.pool, {
      spaceId: SPACE, noteId, expectVersion: 3,
      content: { kind: "doc", doc: doc(["Block zero: edited once more.", "Block one: the finding now reads differently."]) },
      source: "user_edit",
    });
    sweep = await processUnclaimedDomainChangeEvents(db.pool, SPACE);
    expect(sweep.processed).toBe(1);
    expect(sweep.outcomes.candidate_created).toBe(0);
  });

  it("promotes a Knowledge Candidate from an Inquiry Thread revision, keyed to a material Iteration", async () => {
    if (!db.available) return;
    const threadSvc = new InquiryThreadService(db.pool);
    const iterationSvc = new InquiryIterationService(db.pool);
    const hypothesis = await threadSvc.createThread(identity, PROJECT, { kind: "hypothesis", statement: "Caching reduces latency" });
    const initialRevision = await db.pool.query<{ version: number; state_snapshot_json: Record<string, unknown> }>(
      `SELECT version, state_snapshot_json FROM inquiry_thread_revisions WHERE thread_id=$1 AND version=1`,
      [hypothesis.id],
    );
    expect(initialRevision.rows[0]).toMatchObject({
      version: 1,
      state_snapshot_json: { evaluation_state: "untested", proposed_claim: null },
    });
    await iterationSvc.recordIteration(identity, PROJECT, hypothesis.id as string, {
      change_summary: "Confirmed via benchmark", evaluation_state: "supported", confidence: 80,
    });
    const revisions = await db.pool.query<{ version: number; change_significance: string }>(
      `SELECT version, change_significance FROM inquiry_thread_revisions WHERE thread_id=$1 ORDER BY version DESC`,
      [hypothesis.id],
    );
    expect(revisions.rows[0]).toMatchObject({ change_significance: "material" });

    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const candidate = await candidates.createFromThread(identity, PROJECT, {
      thread_id: hypothesis.id, candidate_kind: "lesson",
      proposed_title: "Caching reduces latency (confirmed)", proposed_content: "Benchmarked and confirmed: caching reduces latency.",
    });
    const promoted = await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "promote" });
    const applied = await proposalApplyService().accept(promoted.created_proposal_id as string, identity);
    expect(applied?.proposal.status).toBe("accepted");
    const knowledgeItemId = (applied!.result as { knowledge_item: { id: string } }).knowledge_item.id;
    const stored = await db.pool.query<{ pinned_source_ref_json: { kind: string; thread_id: string } }>(
      `SELECT pinned_source_ref_json FROM knowledge_items WHERE object_id=$1`, [knowledgeItemId],
    );
    expect(stored.rows[0]!.pinned_source_ref_json).toMatchObject({ kind: "inquiry_thread_revision", thread_id: hypothesis.id });
  });

  it("leaves one Candidate when identical agent promotions race on the idempotency key", async () => {
    if (!db.available) return;
    const threadSvc = new InquiryThreadService(db.pool);
    const question = await threadSvc.createThread(identity, PROJECT, { kind: "question", statement: "Does the cache help?" });
    await new InquiryIterationService(db.pool).recordIteration(identity, PROJECT, question.id as string, {
      change_summary: "Measured", answer_state: "answered",
    });
    const runId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, created_at, updated_at, owner_user_id, visibility, access_level, project_id, instructed_by_user_id, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json)
       VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, $5, $6, 'space_shared', 'full', $7, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [runId, SPACE, AGENT, AGENT_VERSION, now, OWNER, PROJECT],
    );
    const actor = { agentId: AGENT, runId, idempotencyKey: "promote-raced", visibility: "space_shared" as const };
    const body = {
      thread_id: question.id, candidate_kind: "lesson" as const,
      proposed_title: "The cache helps", proposed_content: "Measured: the cache helps.",
    };

    // The first call has created its Candidate and Proposal but not committed;
    // the retry's idempotency check sees nothing yet and goes on to create its
    // own Candidate before losing on the Proposal's unique index.
    const first = await db.pool.connect();
    try {
      await first.query("BEGIN");
      const winner = await new KnowledgePromotionCandidateService(first).proposeFromThreadForAgent(identity, PROJECT, body, actor);
      let settled = false;
      const retry = new KnowledgePromotionCandidateService(db.pool)
        .proposeFromThreadForAgent(identity, PROJECT, body, actor)
        .finally(() => { settled = true; });
      await waitForLockWaiter(db.pool, { settled: () => settled });
      await first.query("COMMIT");
      expect((await retry).proposal_id).toBe(winner.proposal_id);
    } finally {
      await first.query("ROLLBACK").catch(() => undefined);
      first.release();
    }
    const candidates = await db.pool.query<{ status: string; created_proposal_id: string | null }>(
      `SELECT status, created_proposal_id FROM knowledge_promotion_candidates WHERE project_id=$1`, [PROJECT],
    );
    expect(candidates.rows).toHaveLength(1);
    expect(candidates.rows[0]?.created_proposal_id).not.toBeNull();
  });

  it("refuses a review session limit that is not an integer instead of failing in the database", async () => {
    if (!db.available) return;
    await expect(new ProjectReviewSessionService(db.pool).open(identity, PROJECT, 2.5)).rejects.toMatchObject({ statusCode: 422 });
  });

  it("proposeFromThreadForAgent combines create+promote into one reviewable Proposal (inquiry.promote_knowledge)", async () => {
    if (!db.available) return;
    const threadSvc = new InquiryThreadService(db.pool);
    const iterationSvc = new InquiryIterationService(db.pool);
    const question = await threadSvc.createThread(identity, PROJECT, { kind: "question", statement: "Does batching reduce write amplification?" });
    await iterationSvc.recordIteration(identity, PROJECT, question.id as string, {
      change_summary: "Confirmed via benchmark", answer_state: "answered",
    });

    const runId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, created_at, updated_at, owner_user_id, visibility, access_level, project_id, instructed_by_user_id, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json)
       VALUES ($1, $2, $3, $4, 'agent', 'manual', 'succeeded', 'live', $5, $5, $6, 'selected_users', 'full', $7, $6, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = $2::varchar(36) AND p.agent_id = $3::varchar(36) AND p.is_default = TRUE))`,
      [runId, SPACE, AGENT, AGENT_VERSION, now, OWNER, PROJECT],
    );
    await db.pool.query(
      `INSERT INTO content_access_grants (
         id, space_id, resource_type, resource_id, grantee_user_id,
         granted_by_user_id, access_level, created_at, updated_at
       ) VALUES ($1,$2,'run',$3,$4,$4,'full',$5,$5)`,
      [randomUUID(), SPACE, runId, OWNER, now],
    );

    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const actor = {
      agentId: AGENT,
      runId,
      idempotencyKey: "promote-1",
      visibility: "selected_users" as const,
    };
    const result = await candidates.proposeFromThreadForAgent(identity, PROJECT, {
      thread_id: question.id, candidate_kind: "lesson",
      proposed_title: "Batching reduces write amplification (confirmed)",
      proposed_content: "Benchmarked and confirmed: batching reduces write amplification.",
    }, actor);

    expect(result.proposal_id).toBeTruthy();
    const proposalRow = await db.pool.query<{ status: string; created_by_run_id: string; created_by_agent_id: string; created_by_user_id: string | null; owner_user_id: string | null; visibility: string }>(
      `SELECT status, created_by_run_id, created_by_agent_id, created_by_user_id, owner_user_id, visibility FROM proposals WHERE id=$1`,
      [result.proposal_id],
    );
    expect(proposalRow.rows[0]).toMatchObject({
      status: "pending",
      created_by_run_id: runId,
      created_by_agent_id: AGENT,
      created_by_user_id: null,
      owner_user_id: OWNER,
      visibility: "selected_users",
    });
    const inheritedGrant = await db.pool.query(
      `SELECT 1 FROM content_access_grants
        WHERE space_id=$1 AND resource_type='proposal' AND resource_id=$2
          AND grantee_user_id=$3 AND revoked_at IS NULL`,
      [SPACE, result.proposal_id, OWNER],
    );
    expect(inheritedGrant.rowCount).toBe(1);
    const candidateVisibility = await db.pool.query<{ visibility: string; owner_user_id: string | null }>(
      `SELECT visibility, owner_user_id FROM knowledge_promotion_candidates WHERE id=$1`,
      [result.candidate.id],
    );
    expect(candidateVisibility.rows[0]).toEqual({ visibility: "private", owner_user_id: OWNER });

    // Idempotent retry: same actor.idempotencyKey returns the same proposal, no second Candidate.
    const retry = await candidates.proposeFromThreadForAgent(identity, PROJECT, {
      thread_id: question.id, candidate_kind: "lesson",
      proposed_title: "A different draft title on retry",
      proposed_content: "A different draft body on retry.",
    }, actor);
    expect(retry.proposal_id).toBe(result.proposal_id);
    const candidateCount = await db.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM knowledge_promotion_candidates WHERE project_id=$1`, [PROJECT],
    );
    expect(candidateCount.rows[0]?.total).toBe("1");

    const applied = await proposalApplyService().accept(result.proposal_id!, identity);
    expect(applied?.proposal.status).toBe("accepted");
    const knowledgeItemId = (applied!.result as { knowledge_item: { id: string } }).knowledge_item.id;

    // The same Room action also supports revalidation. Its knowledge_update
    // must authorize target access through the trusted Proposal owner while
    // preserving Agent attribution.
    const update = await candidates.proposeFromThreadForAgent(identity, PROJECT, {
      thread_id: question.id,
      candidate_kind: "lesson",
      proposed_title: "Batching reduces write amplification (revalidated)",
      proposed_content: "A second benchmark reproduced the result.",
      supersedes_knowledge_item_id: knowledgeItemId,
    }, { ...actor, idempotencyKey: "promote-2" });
    const updateProposal = await db.pool.query<{ proposal_type: string; created_by_user_id: string | null; owner_user_id: string | null }>(
      "SELECT proposal_type, created_by_user_id, owner_user_id FROM proposals WHERE id=$1",
      [update.proposal_id],
    );
    expect(updateProposal.rows[0]).toEqual({
      proposal_type: "knowledge_update",
      created_by_user_id: null,
      owner_user_id: OWNER,
    });
    const updateApplied = await proposalApplyService().accept(update.proposal_id!, identity);
    expect(updateApplied?.proposal.status).toBe("accepted");
  });

  it("promotes a Knowledge Candidate from a converted Experiment Interpretation only, never a draft one", async () => {
    if (!db.available) return;
    const definitions = new ExperimentDefinitionService(db.pool);
    const runs = new ExperimentRunService(db.pool);
    const interpretations = new ExperimentInterpretationService(db.pool);
    const threadSvc = new InquiryThreadService(db.pool);
    const hypothesis = await threadSvc.createThread(identity, PROJECT, { kind: "hypothesis", statement: "Warm cache improves p95" });
    const definition = await definitions.createDefinition(identity, PROJECT, { name: "Cache experiment", primary_hypothesis_thread_id: hypothesis.id });
    const version = await definitions.createVersion(identity, PROJECT, definition.id as string, { executor_type: "manual" });
    await definitions.approveVersion(identity, PROJECT, definition.id as string, version.id as string);
    const run = await runs.createRun(identity, PROJECT, definition.id as string, version.id as string, { is_baseline: true });
    await runs.completeRun(identity, PROJECT, definition.id as string, run.id as string, { status: "completed" });
    const interpretation = await interpretations.createInterpretation(identity, PROJECT, definition.id as string, {
      run_ids: [run.id], verdict: "supports", conclusion: "Warm cache confirmed to improve p95.",
    });

    const candidates = new KnowledgePromotionCandidateService(db.pool);
    await expect(candidates.createFromInterpretation(identity, PROJECT, {
      interpretation_id: interpretation.id, candidate_kind: "lesson", proposed_title: "x", proposed_content: "y",
    })).rejects.toMatchObject({ statusCode: 409 });

    await interpretations.markReviewed(identity, PROJECT, interpretation.id as string);
    await interpretations.convertToSignal(identity, PROJECT, interpretation.id as string, {});
    const candidate = await candidates.createFromInterpretation(identity, PROJECT, {
      interpretation_id: interpretation.id, candidate_kind: "lesson",
      proposed_title: "Warm cache improves p95", proposed_content: "Warm cache confirmed to improve p95.",
    });
    expect(candidate.source_ref).toMatchObject({ kind: "experiment_interpretation", interpretation_id: interpretation.id, definition_id: definition.id });
    const promoted = await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "promote" });
    const applied = await proposalApplyService().accept(promoted.created_proposal_id as string, identity);
    expect(applied?.proposal.status).toBe("accepted");
  });

  it("records failed revalidation attempts and leaves the event eligible for a later retry", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["Pinned block."]);
    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const candidate = await candidates.createFromNote(identity, PROJECT, {
      note_id: noteId, block_anchors: [0], candidate_kind: "summary",
      proposed_title: "Pinned block", proposed_content: "Pinned block.",
    });
    const promoted = await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "promote" });
    await proposalApplyService().accept(promoted.created_proposal_id as string, identity);

    const eventId = randomUUID();
    const missingRevisionId = randomUUID();
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO domain_change_outbox (
         id, space_id, source_kind, source_id, source_ref_json, change_kind,
         change_significance, occurred_at
       ) VALUES ($1,$2,'note',$3,$4::jsonb,'revision_created',NULL,$5)`,
      [eventId, SPACE, noteId, JSON.stringify({
        kind: "note_revision", note_id: noteId, revision_id: missingRevisionId,
        version: 2, content_hash: "missing", block_anchors: [],
      }), now],
    );

    await expect(processUnclaimedDomainChangeEvents(db.pool, SPACE)).resolves.toMatchObject({ failed: 1 });
    const failed = await db.pool.query<{
      processed_at: string | null;
      attempt_count: number;
      last_error: string | null;
      claim_expires_at: string | null;
    }>(
      `SELECT processed_at, attempt_count, last_error, claim_expires_at
         FROM domain_change_outbox WHERE id=$1`,
      [eventId],
    );
    expect(failed.rows[0]).toMatchObject({ processed_at: null, attempt_count: 1 });
    expect(failed.rows[0]!.last_error).toContain(missingRevisionId);
    expect(failed.rows[0]!.claim_expires_at).toBeTruthy();
  });

  it("keeps persistent failures from holding the batch, and backs each retry off further", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["Pinned block."]);
    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const candidate = await candidates.createFromNote(identity, PROJECT, {
      note_id: noteId, block_anchors: [0], candidate_kind: "summary",
      proposed_title: "Pinned block", proposed_content: "Pinned block.",
    });
    const promoted = await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "promote" });
    await proposalApplyService().accept(promoted.created_proposal_id as string, identity);

    // 60 older events that already failed (their backoff over) and keep failing.
    const insert = (id: string, sourceId: string, occurredAt: string, failedBefore: boolean) => db.pool.query(
      `INSERT INTO domain_change_outbox (
         id, space_id, source_kind, source_id, source_ref_json, change_kind,
         change_significance, occurred_at, attempt_count, last_error, claimed_at
       ) VALUES ($1,$2,'note',$3,$4::jsonb,'revision_created',NULL,$5,$6,$7,$8)`,
      [id, SPACE, sourceId, JSON.stringify({
        kind: "note_revision", note_id: sourceId, revision_id: randomUUID(),
        version: 2, content_hash: "missing", block_anchors: [],
      }), occurredAt, failedBefore ? 3 : 0, failedBefore ? "earlier failure" : null,
        failedBefore ? new Date(Date.now() - 3_600_000).toISOString() : null],
    );
    const failing: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const id = randomUUID();
      failing.push(id);
      await insert(id, noteId, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), true);
    }
    // One newer event with nothing pinned to it: it settles as soon as it is picked.
    const fresh = randomUUID();
    await insert(fresh, randomUUID(), new Date().toISOString(), false);

    const result = await processUnclaimedDomainChangeEvents(db.pool, SPACE, 50);
    // The batch is full: every never-failed event (the promotion's own included) plus retries.
    expect(result.processed + result.failed).toBe(50);
    const rows = (await db.pool.query<{ id: string; processed_at: string | null; attempt_count: number; last_error: string | null; backoff_s: number | null }>(
      `SELECT id, processed_at, attempt_count, last_error,
              EXTRACT(EPOCH FROM claim_expires_at - claimed_at)::int AS backoff_s
         FROM domain_change_outbox WHERE space_id=$1`, [SPACE],
    )).rows;
    expect(rows.find((row) => row.id === fresh)?.processed_at).toBeTruthy();
    const retried = rows.filter((row) => failing.includes(row.id) && row.attempt_count === 4);
    expect(retried).toHaveLength(result.failed);
    expect(result.failed).toBeGreaterThanOrEqual(10);
    // Failures stay visible and unprocessed; the fourth attempt waits 60s × 2³.
    expect(retried.every((row) => row.processed_at === null && row.last_error && row.backoff_s === 480)).toBe(true);
  });

  it("gives fresh events every slot but the retry share while failures wait", async () => {
    if (!db.available) return;
    const insert = (id: string, occurredAt: string, failedBefore: boolean) => db.pool.query(
      `INSERT INTO domain_change_outbox (
         id, space_id, source_kind, source_id, source_ref_json, change_kind,
         change_significance, occurred_at, attempt_count, last_error
       ) VALUES ($1,$2,'note',$3,'{}'::jsonb,'revision_created',NULL,$4,$5,$6)`,
      [id, SPACE, randomUUID(), occurredAt, failedBefore ? 1 : 0, failedBefore ? "earlier failure" : null],
    );
    const old: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const id = randomUUID();
      old.push(id);
      await insert(id, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), true);
    }
    const fresh: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const id = randomUUID();
      fresh.push(id);
      await insert(id, new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString(), false);
    }
    // Nothing is pinned to any of them, so whatever is picked settles.
    await expect(processUnclaimedDomainChangeEvents(db.pool, SPACE, 50)).resolves.toMatchObject({ processed: 50, failed: 0 });
    const done = new Set((await db.pool.query<{ id: string }>(
      `SELECT id FROM domain_change_outbox WHERE space_id=$1 AND processed_at IS NOT NULL`, [SPACE],
    )).rows.map((row) => row.id));
    expect(old.filter((id) => done.has(id))).toHaveLength(10);
    expect(fresh.filter((id) => done.has(id))).toEqual(fresh.slice(0, 40));
  });

  it("keeps a small batch fair: new events are not starved by retries, nor retries by new events", async () => {
    if (!db.available) return;
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    // Nothing is pinned to any event, so whatever is picked settles.
    const insert = async (occurredAt: string, retryEligibleAt?: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO domain_change_outbox (
           id, space_id, source_kind, source_id, source_ref_json, change_kind,
           change_significance, occurred_at, attempt_count, last_error, claimed_at, claim_expires_at
         ) VALUES ($1,$2,'note',$3,'{}'::jsonb,'revision_created',NULL,$4,$5,$6,$7,$8)`,
        [id, SPACE, randomUUID(), occurredAt, retryEligibleAt ? 2 : 0, retryEligibleAt ? "earlier failure" : null,
          retryEligibleAt ? minutesAgo(120) : null, retryEligibleAt ?? null],
      );
      return id;
    };
    const processedIds = async () => new Set((await db.pool.query<{ id: string }>(
      `SELECT id FROM domain_change_outbox WHERE space_id=$1 AND processed_at IS NOT NULL`, [SPACE],
    )).rows.map((row) => row.id));
    const sweep = () => processUnclaimedDomainChangeEvents(db.pool, SPACE, 1);

    // Retries whose backoff just ended do not take the only slot from an
    // event that was already waiting.
    const retriesJustDue = [await insert(minutesAgo(600), minutesAgo(1)), await insert(minutesAgo(600), minutesAgo(1))];
    const waitingEvent = await insert(minutesAgo(10));
    await expect(sweep()).resolves.toMatchObject({ processed: 1, failed: 0 });
    expect(await processedIds()).toEqual(new Set([waitingEvent]));

    // Retries that became due before newer events arrived are not starved by them.
    const newer = [await insert(minutesAgo(0.5)), await insert(minutesAgo(0.4))];
    await sweep();
    await sweep();
    const afterRetries = await processedIds();
    expect(retriesJustDue.every((id) => afterRetries.has(id))).toBe(true);
    expect(newer.some((id) => afterRetries.has(id))).toBe(false);
    await sweep();
    await sweep();
    const all = await processedIds();
    expect(newer.every((id) => all.has(id))).toBe(true);

    // With two slots, each kind keeps one even when the other waited longer.
    const oldRetries = [await insert(minutesAgo(900), minutesAgo(300)), await insert(minutesAgo(900), minutesAgo(300))];
    const lateEvent = await insert(minutesAgo(1));
    await expect(processUnclaimedDomainChangeEvents(db.pool, SPACE, 2)).resolves.toMatchObject({ processed: 2 });
    const pair = await processedIds();
    expect(pair.has(lateEvent)).toBe(true);
    expect(oldRetries.filter((id) => pair.has(id))).toHaveLength(1);
  });

  it("keeps the promotion Proposal of a private Note as private as the Note", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["A private thought."]);
    await db.pool.query(`UPDATE space_objects SET visibility='private', owner_user_id=$2 WHERE id=$1`, [noteId, identity.userId]);
    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const candidate = await candidates.createFromNote(identity, PROJECT, {
      note_id: noteId, block_anchors: [0], candidate_kind: "concept",
      proposed_title: "Private thought", proposed_content: "A private thought.",
    });
    expect(candidate).toMatchObject({ visibility: "private" });

    const promoted = await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "promote" });
    const proposal = await db.pool.query<{ visibility: string }>(`SELECT visibility FROM proposals WHERE id=$1`, [promoted.created_proposal_id]);
    expect(proposal.rows[0]?.visibility).toBe("private");
  });

  it("dismisses a Candidate without creating a proposal", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["Only block."]);
    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const candidate = await candidates.createFromNote(identity, PROJECT, {
      note_id: noteId, block_anchors: [0], candidate_kind: "summary", proposed_title: "t", proposed_content: "c",
    });
    const dismissed = await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "dismiss" });
    expect(dismissed).toMatchObject({ status: "dismissed", created_proposal_id: null });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals`)).rows[0].n).toBe(0);
  });

  it("opens bounded review packets while preserving a view-all list and defer/reopen flow", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["Only block."]);
    const candidates = new KnowledgePromotionCandidateService(db.pool);
    for (let index = 0; index < 12; index += 1) {
      await candidates.createFromNote(identity, PROJECT, {
        note_id: noteId, block_anchors: [0], candidate_kind: "summary",
        proposed_title: `Candidate ${index}`, proposed_content: `Content ${index}`,
      });
    }
    const packet = await candidates.openReviewPacket(identity, PROJECT, 10) as { id: string; candidates: unknown[] };
    expect(packet.candidates).toHaveLength(10);
    expect(await candidates.listCandidates(identity, PROJECT, "pending")).toHaveLength(12);
    const first = packet.candidates[0] as { id: string };
    const deferred = await candidates.decideCandidate(identity, PROJECT, first.id, { decision: "defer" });
    expect(deferred.status).toBe("deferred");
    expect((await candidates.reopenCandidate(identity, PROJECT, first.id)).status).toBe("pending");
    await candidates.closeReviewPacket(identity, PROJECT, packet.id);
  });

  it("offers a Candidate reopened after its packet closed in the next packet", async () => {
    if (!db.available) return;
    const noteId = await seedNote(["Only block."]);
    const candidates = new KnowledgePromotionCandidateService(db.pool);
    const candidate = await candidates.createFromNote(identity, PROJECT, {
      note_id: noteId, block_anchors: [0], candidate_kind: "summary", proposed_title: "t", proposed_content: "c",
    });
    const packet = await candidates.openReviewPacket(identity, PROJECT, 10) as { id: string };
    await candidates.decideCandidate(identity, PROJECT, candidate.id as string, { decision: "defer" });
    await candidates.closeReviewPacket(identity, PROJECT, packet.id);

    await candidates.reopenCandidate(identity, PROJECT, candidate.id as string);
    const next = await candidates.openReviewPacket(identity, PROJECT, 10) as { candidates: Array<{ id: string }> };
    expect(next.candidates.map((entry) => entry.id)).toEqual([candidate.id]);
  });
});
