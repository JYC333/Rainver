import { holdPublicAgentNote } from "../access/noteAgentPrivacy.js";
import {CandidateMutationError} from './candidateErrors.js';
import {insertProposalRow} from '../proposals/reviewPackets.js';
import { createHash, randomUUID } from "node:crypto";
import {
  HttpError,
  dateIso,
  objectValue,
  optionalString,
  requiredString,
  withQueryableTransaction,
  type Queryable,
  type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { assertProjectReadable, assertProjectWriter, lockActiveProjectForMutation } from "../projects/access.js";
import { contentFullReadSql, contentReadSql } from "../access/contentAccessSql.js";
import { knowledgeItemReadableSql } from "../knowledge/knowledgeRepositoryRows.js";
import { inheritContentAccessGrants } from "../access/contentAccessInheritance.js";
import { assertThreadReadable } from "../inquiry/threadAccess.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import type { PinnedSourceRef } from "./outbox.js";

/** How many of one Project's Knowledge changes await review (`getReviewSummary`), with its one-line summary. */
export interface ReviewSummary { pending: number; promotion: number; revalidation: number; no_impact: number; summary: string }

/**
 * The revalidation results that needed no review (`no_impact`) of a Project's Knowledge items, each counted only while
 * the reader may see both the item in the Wiki (`knowledgeItemReadableSql`) and the Note or Inquiry Thread whose change
 * event it was checked against, through that object's own read gate (`$1` Space, `$2` Project, `$3` reader). The event's
 * own persisted source (`domain_change_outbox.source_kind`, `source_id`) names that object, never a provenance link. A
 * result is one Knowledge item checked against one change event, so one event can give several and one item several.
 * A Note source also answers to its Source lineage, as its detail does (`getNoteRow`): `$4` names the Note sources the
 * reader reads that way (`readableNoteSources`). A Thread's detail has no lineage gate, so neither has its result here.
 */
const NO_IMPACT_CONTENT = `knowledge_revalidation_outcomes o
  JOIN knowledge_items ki ON ki.object_id=o.knowledge_item_id AND ki.space_id=o.space_id
  JOIN space_objects so ON so.id=ki.object_id AND so.space_id=ki.space_id AND so.object_type='knowledge_item'
  JOIN domain_change_outbox e ON e.id=o.event_id AND e.space_id=o.space_id
  JOIN space_objects src ON src.id=e.source_id AND src.space_id=e.space_id AND src.object_type=e.source_kind
 WHERE o.space_id=$1 AND so.primary_project_id=$2 AND o.outcome='no_impact'
   AND ${knowledgeItemReadableSql("so", "$3")} AND ${contentReadSql("space_object", "src", "$3")}`;
const NO_IMPACT_OUTCOMES = `${NO_IMPACT_CONTENT} AND (e.source_kind<>'note' OR e.source_id=ANY($4::varchar[]))`;

/**
 * The source a result is attributed to: the event's object when the item's formal promotion pinned that same object
 * (`pinned_source_ref_json`: a Note revision's `note_id`, an Inquiry Thread revision's `thread_id`), else null.
 */
const ATTRIBUTED_SOURCE = `CASE WHEN ki.pinned_source_ref_json->>'kind'
    = CASE e.source_kind WHEN 'note' THEN 'note_revision' WHEN 'inquiry_thread' THEN 'inquiry_thread_revision' END
  AND ki.pinned_source_ref_json->>(CASE e.source_kind WHEN 'note' THEN 'note_id' ELSE 'thread_id' END) = e.source_id
  THEN e.source_id END`;

/** The `no_impact` results of one Knowledge item attributed to one source (`source` null: not attributable). */
export interface NoImpactResults { item: string; source: string | null; results: number }

/** The summary of these counts, worded as the route always worded it, `no_impact` as revalidation results. */
export function reviewSummary(counts: Omit<ReviewSummary, "summary">): ReviewSummary {
  const { pending, promotion, revalidation, no_impact } = counts;
  return {
    pending, promotion, revalidation, no_impact,
    summary: pending === 0
      ? `${no_impact} revalidation results needed no review.`
      : `${pending} Knowledge changes need review: ${revalidation} updates and ${promotion} new promotions. ${no_impact} revalidation results needed no review.`,
  };
}

const CANDIDATE_KINDS = new Set(["concept", "lesson", "procedure", "decision", "summary"]);
const DECISIONS = new Set(["promote", "dismiss", "defer"]);

interface CandidateProposalActor {
  agentId?: string | null;
  runId?: string | null;
  idempotencyKey?: string | null;
  visibility?: "private" | "space_shared" | "selected_users";
}

interface CandidateRow {
  id: string; space_id: string; project_id: string | null; trigger: string;
  source_kind: string; source_id: string; source_ref_json: unknown;
  candidate_kind: string; proposed_title: string; proposed_content: string;
  visibility: string; owner_user_id: string | null;
  supersedes_knowledge_item_id: string | null; status: string; created_proposal_id: string | null;
  review_packet_id: string | null;
  created_by_user_id: string | null; decided_by_user_id: string | null; decided_at: unknown;
  created_at: unknown; updated_at: unknown;
}

function candidateToOut(row: CandidateRow): Record<string, unknown> {
  return {
    id: row.id, project_id: row.project_id, trigger: row.trigger,
    source_kind: row.source_kind, source_id: row.source_id, source_ref: row.source_ref_json,
    candidate_kind: row.candidate_kind, proposed_title: row.proposed_title, proposed_content: row.proposed_content,
    visibility: row.visibility, owner_user_id: row.owner_user_id,
    supersedes_knowledge_item_id: row.supersedes_knowledge_item_id, status: row.status,
    review_packet_id: row.review_packet_id,
    created_proposal_id: row.created_proposal_id, created_by_user_id: row.created_by_user_id,
    decided_by_user_id: row.decided_by_user_id, decided_at: dateIso(row.decided_at),
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Knowledge Candidate extraction and promotion. Scoped to the
 * knowledge_items-backed kinds (concept/lesson/procedure/decision/summary);
 * Claim and Relation use their own extraction flows
 * (claim_candidate_packet, relation_discovery_packet in modules/knowledge/).
 * Extraction here is manual and explicit: a human names the exact source
 * revision and proposed content.
 *
 * `decideCandidate("promote")` never writes `knowledge_items` directly — it
 * creates a pending `knowledge_create`/`knowledge_update` proposal carrying
 * `pinned_source_ref`, so canonical promotion stays proposal-gated exactly
 * like every other Knowledge write path.
 */
export class KnowledgePromotionCandidateService {
  constructor(private readonly db: Queryable) {}

  async createFromNote(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const noteId = requiredString(body.note_id, "note_id");
    const blockAnchors = Array.isArray(body.block_anchors)
      ? body.block_anchors.filter((value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0)
      : [];
    return this.create(identity, projectId, body, async (db) => {
      if (!await holdPublicAgentNote(db, identity.spaceId, noteId) ||
          !(await sourceLineageReadableTargets(db, identity.spaceId, "note", [noteId], { viewerUserId: identity.userId })).has(noteId)) {
        throw new HttpError(404, "Note not found or inaccessible");
      }
      const revision = await db.query<{ id: string; version: number; content_hash: string; visibility: string; owner_user_id: string | null }>(
        `SELECT nr.id, nr.version, nr.content_hash, so.visibility, so.owner_user_id
           FROM note_revisions nr
           JOIN space_objects so ON so.id=nr.note_id AND so.space_id=nr.space_id
          WHERE nr.note_id=$1 AND nr.space_id=$2
            AND ${contentFullReadSql("space_object", "so", "$3")}
          ORDER BY nr.version DESC LIMIT 1`,
        [noteId, identity.spaceId, identity.userId],
      );
      if (!revision.rows[0]) throw new HttpError(404, "Note not found or inaccessible");
      const ref: PinnedSourceRef = {
        kind: "note_revision", note_id: noteId, revision_id: revision.rows[0].id,
        version: revision.rows[0].version, content_hash: revision.rows[0].content_hash, block_anchors: blockAnchors,
      };
      return {
        sourceKind: "note", sourceId: noteId, sourceRef: ref,
        visibility: revision.rows[0].visibility === "space_shared" ? "space_shared" : "private",
        ownerUserId: revision.rows[0].owner_user_id ?? identity.userId,
      };
    });
  }

  async createFromThread(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
    accessOverride?: { visibility: "private" | "space_shared"; ownerUserId: string | null },
  ): Promise<Record<string, unknown>> {
    const threadId = requiredString(body.thread_id, "thread_id");
    return this.create(identity, projectId, body, async (db) => {
      // A Candidate pins the Thread and is seen no more widely than the Thread
      // is: only a Thread the person reaches on their own is a source. One
      // from a Thread not shared with the Space stays private to the person
      // who drew it, who can read that Thread.
      await assertThreadReadable(db, identity, projectId, threadId, "change");
      const revision = await db.query<{ id: string; version: number; content_hash: string; visibility: string }>(
        `SELECT r.id, r.version, r.content_hash, so.visibility
           FROM inquiry_thread_revisions r
           JOIN space_objects so ON so.id = r.thread_id AND so.space_id = r.space_id
          WHERE r.thread_id=$1 AND r.space_id=$2 AND r.project_id=$3
          ORDER BY r.version DESC LIMIT 1`,
        [threadId, identity.spaceId, projectId],
      );
      if (!revision.rows[0]) throw new CandidateMutationError(422, "thread_id has no revisions to pin");
      const ref: PinnedSourceRef = {
        kind: "inquiry_thread_revision", thread_id: threadId, revision_id: revision.rows[0].id,
        version: revision.rows[0].version, content_hash: revision.rows[0].content_hash,
      };
      return {
        sourceKind: "inquiry_thread",
        sourceId: threadId,
        sourceRef: ref,
        ...(revision.rows[0].visibility === "space_shared"
          ? { visibility: "space_shared" as const, ownerUserId: null }
          : { visibility: "private" as const, ownerUserId: identity.userId }),
        ...(accessOverride ?? {}),
      };
    });
  }

  /**
   * Combines `createFromThread` and an immediate `decideCandidate({decision:
   * "promote"})` into one call. The two-hop Candidate design stays intact
   * for the manual Knowledge Review path (`createFromThread` alone,
   * `decideCandidate` as a separate later human action); this method exists
   * only so a single conversational instruction produces one reviewable
   * Proposal instead of leaving a Candidate stranded pending a second visit
   * to Knowledge Review. Idempotent on `(created_by_run_id,
   * action_idempotency_key)`: a retry returns the already-created proposal
   * rather than minting a second Candidate.
   */
  async proposeFromThreadForAgent(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
    actor: CandidateProposalActor,
  ): Promise<{ candidate: Record<string, unknown>; proposal_id: string | null }> {
    if (actor.runId && actor.idempotencyKey) {
      const existing = await this.db.query<{ id: string; created_proposal_id: string | null }>(
        `SELECT kpc.id, kpc.created_proposal_id
           FROM knowledge_promotion_candidates kpc
           JOIN proposals p ON p.id = kpc.created_proposal_id AND p.space_id = kpc.space_id
          WHERE kpc.space_id=$1 AND kpc.project_id=$2
            AND p.created_by_run_id=$3 AND p.action_idempotency_key=$4`,
        [identity.spaceId, projectId, actor.runId, actor.idempotencyKey],
      );
      if (existing.rows[0]) {
        const candidate = await this.getCandidate(identity, projectId, existing.rows[0].id);
        return { candidate, proposal_id: existing.rows[0].created_proposal_id };
      }
    }
    // A Thread can be legitimately promoted and later revalidated more than
    // once, so coalescing onto any prior Candidate for the thread is unsafe
    // regardless of its decided/undecided status: `knowledge_promotion_candidates`
    // carries no column distinguishing a Candidate this agent flow created
    // from one a human independently drafted for the same thread through
    // manual Knowledge Review, so a content-based or provenance-based
    // coalesce here cannot be built safely without a schema change. The
    // exact-idempotency-key check above remains this method's retry
    // protection (network-level retries of the same call); a model-initiated
    // re-plan without a reused key is not deduplicated here.
    // A Room-derived draft must not turn its shared conversation content into
    // a Space-visible Candidate. The Proposal below inherits the full Room
    // roster; the intermediate Candidate stays private to the instructor.
    const candidate = await this.createFromThread(
      identity,
      projectId,
      body,
      actor.visibility === "selected_users"
        ? { visibility: "private", ownerUserId: identity.userId }
        : undefined,
    );
    try {
      const decided = await this.decideCandidate(
        identity,
        projectId,
        requiredString(candidate.id, "candidate.id"),
        { decision: "promote", proposed_title: body.proposed_title, proposed_content: body.proposed_content },
        actor,
      );
      return { candidate: decided, proposal_id: (decided.created_proposal_id as string | null) ?? null };
    } catch (error) {
      // A genuinely concurrent identical retry can lose the idempotency-key
      // unique-index race here: the pre-check above ran before either
      // decideCandidate call committed. Recover by returning the row the
      // winner actually created rather than surfacing a raw constraint
      // violation for what the caller believes is a repeat of the same call.
      if (actor.runId && actor.idempotencyKey && (error as { code?: string }).code === "23505") {
        const existing = await this.db.query<{ id: string; created_proposal_id: string | null }>(
          `SELECT kpc.id, kpc.created_proposal_id
             FROM knowledge_promotion_candidates kpc
             JOIN proposals p ON p.id = kpc.created_proposal_id AND p.space_id = kpc.space_id
            WHERE kpc.space_id=$1 AND kpc.project_id=$2
              AND p.created_by_run_id=$3 AND p.action_idempotency_key=$4`,
          [identity.spaceId, projectId, actor.runId, actor.idempotencyKey],
        );
        if (existing.rows[0]) {
          // The Candidate this call committed before losing has no Proposal
          // and nobody drafted it on purpose; left pending it would sit in
          // Knowledge Review as a duplicate of the winner's.
          await this.db.query(
            `DELETE FROM knowledge_promotion_candidates
              WHERE id=$1 AND space_id=$2 AND status='pending' AND created_proposal_id IS NULL`,
            [requiredString(candidate.id, "candidate.id"), identity.spaceId],
          );
          const resolved = await this.getCandidate(identity, projectId, existing.rows[0].id);
          return { candidate: resolved, proposal_id: existing.rows[0].created_proposal_id };
        }
      }
      throw error;
    }
  }

  async createFromInterpretation(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const interpretationId = requiredString(body.interpretation_id, "interpretation_id");
    return this.create(identity, projectId, body, async (db) => {
      const interpretation = await db.query<{
        id: string; definition_id: string; run_ids_json: unknown; verdict: string;
        conclusion: string | null; negative_results: string | null; limitations: string | null;
        repro_lock_json: unknown; status: string;
      }>(
        `SELECT id, definition_id, run_ids_json, verdict, conclusion, negative_results, limitations, repro_lock_json, status
           FROM experiment_interpretations WHERE id=$1 AND space_id=$2 AND project_id=$3`,
        [interpretationId, identity.spaceId, projectId],
      );
      const row = interpretation.rows[0];
      if (!row) throw new HttpError(404, "Experiment Interpretation not found");
      if (row.status !== "converted") throw new CandidateMutationError(409, "Only a converted Interpretation can be pinned as a Knowledge source");
      const runIds = Array.isArray(row.run_ids_json) ? row.run_ids_json.filter((v): v is string => typeof v === "string") : [];
      const contentHash = sha256(JSON.stringify({ verdict: row.verdict, conclusion: row.conclusion, negative_results: row.negative_results, limitations: row.limitations }));
      const reproLockHash = sha256(JSON.stringify(objectValue(row.repro_lock_json)));
      const ref: PinnedSourceRef = {
        kind: "experiment_interpretation", interpretation_id: interpretationId, content_hash: contentHash,
        definition_id: row.definition_id, run_ids: runIds, repro_lock_hash: reproLockHash,
      };
      return { sourceKind: "experiment_interpretation", sourceId: interpretationId, sourceRef: ref };
    });
  }

  private async create(
    identity: SpaceUserIdentity,
    projectId: string,
    body: Record<string, unknown>,
    resolveSource: (db: Queryable) => Promise<{
      sourceKind: string; sourceId: string; sourceRef: PinnedSourceRef;
      visibility?: "private" | "space_shared"; ownerUserId?: string | null;
    }>,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const candidateKind = requiredString(body.candidate_kind, "candidate_kind");
    if (!CANDIDATE_KINDS.has(candidateKind)) throw new CandidateMutationError(422, `candidate_kind must be one of: ${[...CANDIDATE_KINDS].join(", ")}`);
    const proposedTitle = requiredString(body.proposed_title, "proposed_title");
    const proposedContent = requiredString(body.proposed_content, "proposed_content");
    const supersedesKnowledgeItemId = optionalString(body.supersedes_knowledge_item_id);
    const trigger = supersedesKnowledgeItemId ? "revalidation" : "promotion";
    const now = new Date().toISOString();
    return withQueryableTransaction(this.db, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      if (supersedesKnowledgeItemId) {
        const existing = await db.query(
          `SELECT ki.object_id FROM knowledge_items ki
             JOIN space_objects so ON so.id=ki.object_id AND so.space_id=ki.space_id
            WHERE ki.object_id=$1 AND ki.space_id=$2
              AND ${contentReadSql("space_object", "so", "$3")}`,
          [supersedesKnowledgeItemId, identity.spaceId, identity.userId],
        );
        if (!existing.rows[0]) throw new HttpError(404, "Knowledge item not found or inaccessible");
      }
      const { sourceKind, sourceId, sourceRef, visibility = "space_shared", ownerUserId = null } = await resolveSource(db);
      const id = randomUUID();
      await db.query(
        `INSERT INTO knowledge_promotion_candidates (
           id, space_id, project_id, trigger, source_kind, source_id, source_ref_json,
           candidate_kind, proposed_title, proposed_content, visibility, owner_user_id,
           supersedes_knowledge_item_id, status, created_by_user_id, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, 'pending', $14, $15, $15)`,
        [id, identity.spaceId, projectId, trigger, sourceKind, sourceId, JSON.stringify(sourceRef),
          candidateKind, proposedTitle, proposedContent, visibility, ownerUserId,
          supersedesKnowledgeItemId, identity.userId, now],
      );
      const row = await db.query<CandidateRow>(`SELECT * FROM knowledge_promotion_candidates WHERE id=$1 AND space_id=$2`, [id, identity.spaceId]);
      return candidateToOut(row.rows[0]!);
    });
  }

  async listCandidates(identity: SpaceUserIdentity, projectId: string, status?: string): Promise<Record<string, unknown>[]> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const params: unknown[] = [identity.spaceId, projectId];
    let clause = "";
    if (status) {
      params.push(status);
      clause = " AND status = $3";
    }
    const rows = await this.db.query<CandidateRow>(
      `SELECT * FROM knowledge_promotion_candidates
        WHERE space_id=$1 AND project_id=$2
          AND (visibility='space_shared' OR owner_user_id=$${params.length + 1})${clause}
        ORDER BY created_at DESC`,
      [...params, identity.userId],
    );
    return rows.rows.map(candidateToOut);
  }

  async getCandidate(identity: SpaceUserIdentity, projectId: string, candidateId: string): Promise<Record<string, unknown>> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const row = await this.db.query<CandidateRow>(
      `SELECT * FROM knowledge_promotion_candidates
        WHERE id=$1 AND space_id=$2 AND project_id=$3
          AND (visibility='space_shared' OR owner_user_id=$4)`,
      [candidateId, identity.spaceId, projectId, identity.userId],
    );
    if (!row.rows[0]) throw new HttpError(404, "Candidate not found");
    return candidateToOut(row.rows[0]);
  }

  async decideCandidate(
    identity: SpaceUserIdentity,
    projectId: string,
    candidateId: string,
    body: Record<string, unknown>,
    actor: CandidateProposalActor = {},
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const decision = requiredString(body.decision, "decision");
    if (!DECISIONS.has(decision)) throw new CandidateMutationError(422, `decision must be one of: ${[...DECISIONS].join(", ")}`);
    const now = new Date().toISOString();
    return withQueryableTransaction(this.db, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const row = await db.query<CandidateRow>(
        `SELECT * FROM knowledge_promotion_candidates
          WHERE id=$1 AND space_id=$2 AND project_id=$3
            AND (visibility='space_shared' OR owner_user_id=$4)
          FOR UPDATE`,
        [candidateId, identity.spaceId, projectId, identity.userId],
      );
      const candidate = row.rows[0];
      if (!candidate) throw new HttpError(404, "Candidate not found");
      if (candidate.status !== "pending") throw new CandidateMutationError(409, `Candidate already ${candidate.status}`);

      if (decision === "dismiss" || decision === "defer") {
        const status = decision === "dismiss" ? "dismissed" : "deferred";
        await db.query(
          `UPDATE knowledge_promotion_candidates SET status=$3, decided_by_user_id=$4, decided_at=$5, updated_at=$5 WHERE id=$1 AND space_id=$2`,
          [candidateId, identity.spaceId, status, identity.userId, now],
        );
        const updated = await db.query<CandidateRow>(`SELECT * FROM knowledge_promotion_candidates WHERE id=$1 AND space_id=$2`, [candidateId, identity.spaceId]);
        return candidateToOut(updated.rows[0]!);
      }

      const proposalId = randomUUID();
      const promotedTitle = optionalString(body.proposed_title) ?? candidate.proposed_title;
      const promotedContent = optionalString(body.proposed_content) ?? candidate.proposed_content;
      const actionId = actor.agentId ? "inquiry.promote_knowledge" : null;
      const payload = candidate.trigger === "revalidation"
        ? {
          proposal_type: "knowledge_update",
          operation: "update",
          target_item_id: candidate.supersedes_knowledge_item_id,
          title: promotedTitle,
          content: promotedContent,
          project_id: projectId,
          pinned_source_ref: candidate.source_ref_json,
          visibility: candidate.visibility,
          owner_user_id: candidate.owner_user_id,
          ...(actionId ? { action_id: actionId } : {}),
        }
        : {
          proposal_type: "knowledge_create",
          operation: "create",
          knowledge_kind: candidate.candidate_kind,
          title: promotedTitle,
          content: promotedContent,
          project_id: projectId,
          pinned_source_ref: candidate.source_ref_json,
          visibility: candidate.visibility,
          // Canonical Knowledge ownership follows the submitting human, not
          // a different author of the shared source. Source authorship stays pinned.
          owner_user_id: identity.userId,
          ...(actionId ? { action_id: actionId } : {}),
        };
      // Attribute the action to the Agent while retaining the instructing user
      // as owner. The owner is material when a private Run drafts a Proposal.
      const createdByUserId = actor.agentId ? null : identity.userId;
      // Never wider than its source: a private Note or Thread must not reach
      // the Space through its promotion Proposal's title and payload. A Room
      // Run's selected-users audience is the exception by design — its draft
      // Candidate is private only as an intermediate, and the Proposal goes to
      // the Room roster the Run already spoke to.
      const proposalVisibility = actor.visibility === "selected_users"
        ? "selected_users"
        : candidate.visibility === "space_shared" ? actor.visibility ?? "space_shared" : "private";
      await insertProposalRow(db,{id:proposalId,spaceId:identity.spaceId,proposalType:String(payload.proposal_type),status:'pending',riskLevel:'low',urgency:'normal',title:`Promote Knowledge Candidate: ${promotedTitle}`,summary:`Created from a ${candidate.trigger} Candidate over ${candidate.source_kind} ${candidate.source_id}.`,payload,rationale:null,createdAt:now,createdByUserId,ownerUserId:identity.userId,projectId,createdByAgentId:actor.agentId??null,createdByRunId:actor.runId??null,actionIdempotencyKey:actor.idempotencyKey??null,visibility:proposalVisibility});
      if (proposalVisibility === "selected_users" && actor.runId) {
        await inheritContentAccessGrants(db, {
          spaceId: identity.spaceId,
          sourceResourceType: "run",
          sourceResourceId: actor.runId,
          targetResourceType: "proposal",
          targetResourceId: proposalId,
          inheritedAt: now,
        });
      }
      await db.query(
        `UPDATE knowledge_promotion_candidates SET status='promoted', created_proposal_id=$3, decided_by_user_id=$4, decided_at=$5, updated_at=$5 WHERE id=$1 AND space_id=$2`,
        [candidateId, identity.spaceId, proposalId, identity.userId, now],
      );
      const updated = await db.query<CandidateRow>(`SELECT * FROM knowledge_promotion_candidates WHERE id=$1 AND space_id=$2`, [candidateId, identity.spaceId]);
      return candidateToOut(updated.rows[0]!);
    });
  }

  async reopenCandidate(
    identity: SpaceUserIdentity,
    projectId: string,
    candidateId: string,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const now = new Date().toISOString();
    const row = await this.db.query<CandidateRow>(
      `UPDATE knowledge_promotion_candidates
          SET status='pending', review_packet_id=NULL, decided_by_user_id=NULL, decided_at=NULL, updated_at=$4
        WHERE id=$1 AND space_id=$2 AND project_id=$3 AND status='deferred'
          AND (visibility='space_shared' OR owner_user_id=$5)
      RETURNING *`,
      [candidateId, identity.spaceId, projectId, now, identity.userId],
    );
    if (!row.rows[0]) throw new CandidateMutationError(409, "Only a deferred Candidate can be reopened");
    return candidateToOut(row.rows[0]);
  }

  async getReviewSummary(
    identity: SpaceUserIdentity,
    projectId: string,
  ): Promise<ReviewSummary> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const counts = await this.db.query<Omit<ReviewSummary, "summary">>(
      `SELECT
         count(*) FILTER (WHERE status='pending')::int AS pending,
         count(*) FILTER (WHERE status='pending' AND trigger='promotion')::int AS promotion,
         count(*) FILTER (WHERE status='pending' AND trigger='revalidation')::int AS revalidation,
         (SELECT count(*)::int FROM ${NO_IMPACT_OUTCOMES}) AS no_impact
       FROM knowledge_promotion_candidates
        WHERE space_id=$1 AND project_id=$2
          AND (visibility='space_shared' OR owner_user_id=$3)`,
      [identity.spaceId, projectId, identity.userId, await this.readableNoteSources(identity, projectId)],
    );
    return reviewSummary(counts.rows[0] ?? { pending: 0, promotion: 0, revalidation: 0, no_impact: 0 });
  }

  /**
   * The results behind the summary's `no_impact` count, by Knowledge item and the source each is attributed to
   * (`ATTRIBUTED_SOURCE`) — read in the same snapshot as the summary by the caller, under the same gates. Ordered.
   */
  async noImpactResults(identity: SpaceUserIdentity, projectId: string): Promise<NoImpactResults[]> {
    const rows = await this.db.query<NoImpactResults>(
      `SELECT ki.object_id AS item, ${ATTRIBUTED_SOURCE} AS source, count(*)::int AS results FROM ${NO_IMPACT_OUTCOMES}
        GROUP BY 1, 2 ORDER BY 1, 2 NULLS LAST`,
      [identity.spaceId, projectId, identity.userId, await this.readableNoteSources(identity, projectId)],
    );
    return rows.rows;
  }

  /**
   * The Note sources of these results whose detail the reader may open: past their content gate, their whole Source
   * lineage admits the reader (`sourceLineageReadableTargets`, one batch, as `getNoteRow` judges one Note).
   */
  private async readableNoteSources(identity: SpaceUserIdentity, projectId: string): Promise<string[]> {
    const notes = await this.db.query<{ id: string }>(
      `SELECT DISTINCT e.source_id AS id FROM ${NO_IMPACT_CONTENT} AND e.source_kind='note'`,
      [identity.spaceId, projectId, identity.userId],
    );
    return [...await sourceLineageReadableTargets(this.db, identity.spaceId, "note", notes.rows.map(row => row.id),
      { viewerUserId: identity.userId })];
  }

  async openReviewPacket(
    identity: SpaceUserIdentity,
    projectId: string,
    limit = 10,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const packetSize = Math.max(1, Math.min(limit, 20));
    const now = new Date().toISOString();
    return withQueryableTransaction(this.db, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const previous = await db.query<{ id: string }>(
        `SELECT id FROM knowledge_promotion_review_packets
          WHERE space_id=$1 AND project_id=$2 AND opened_by_user_id=$3 AND status='open'
          FOR UPDATE`,
        [identity.spaceId, projectId, identity.userId],
      );
      if (previous.rows.length > 0) {
        const ids = previous.rows.map((row) => row.id);
        await db.query(
          `UPDATE knowledge_promotion_candidates SET review_packet_id=NULL
            WHERE review_packet_id=ANY($1::varchar[]) AND status='pending'`,
          [ids],
        );
        await db.query(
          `UPDATE knowledge_promotion_review_packets SET status='closed', closed_at=$2
            WHERE id=ANY($1::varchar[])`,
          [ids, now],
        );
      }
      const selected = await db.query<CandidateRow>(
        `SELECT * FROM knowledge_promotion_candidates
          WHERE space_id=$1 AND project_id=$2 AND status='pending' AND review_packet_id IS NULL
            AND (visibility='space_shared' OR owner_user_id=$4)
          ORDER BY CASE WHEN trigger='revalidation' THEN 0 ELSE 1 END, created_at ASC
          LIMIT $3 FOR UPDATE SKIP LOCKED`,
        [identity.spaceId, projectId, packetSize, identity.userId],
      );
      const packetId = randomUUID();
      await db.query(
        `INSERT INTO knowledge_promotion_review_packets
          (id,space_id,project_id,status,opened_by_user_id,created_at)
         VALUES ($1,$2,$3,'open',$4,$5)`,
        [packetId, identity.spaceId, projectId, identity.userId, now],
      );
      if (selected.rows.length > 0) {
        await db.query(
          `UPDATE knowledge_promotion_candidates SET review_packet_id=$1, updated_at=$2
            WHERE id=ANY($3::varchar[])`,
          [packetId, now, selected.rows.map((row) => row.id)],
        );
      }
      return {
        id: packetId,
        status: "open",
        created_at: now,
        candidates: selected.rows.map((row) => candidateToOut({ ...row, review_packet_id: packetId })),
      };
    });
  }

  async getReviewPacket(identity: SpaceUserIdentity, projectId: string, packetId: string): Promise<Record<string,unknown>> {
    await assertProjectReadable(this.db,identity.spaceId,projectId,identity.userId);
    const packet=(await this.db.query('SELECT id,status,created_at,closed_at FROM knowledge_promotion_review_packets WHERE id=$1 AND space_id=$2 AND project_id=$3 AND opened_by_user_id=$4',[packetId,identity.spaceId,projectId,identity.userId])).rows[0];
    if(!packet)throw new HttpError(404,'Review packet not found');
    const candidates=(await this.listCandidates(identity,projectId)).filter(row=>row.review_packet_id===packetId);
    return {...packet,created_at:dateIso(packet.created_at),closed_at:dateIso(packet.closed_at),candidates};
  }

  async closeReviewPacket(
    identity: SpaceUserIdentity,
    projectId: string,
    packetId: string,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const now = new Date().toISOString();
    return withQueryableTransaction(this.db, async (db) => {
      const packet = await db.query<{ id: string }>(
        `SELECT id FROM knowledge_promotion_review_packets
          WHERE id=$1 AND space_id=$2 AND project_id=$3 AND opened_by_user_id=$4
          FOR UPDATE`,
        [packetId, identity.spaceId, projectId, identity.userId],
      );
      if (!packet.rows[0]) throw new HttpError(404, "Review packet not found");
      await db.query(
        `UPDATE knowledge_promotion_candidates SET review_packet_id=NULL
          WHERE review_packet_id=$1 AND status='pending'`,
        [packetId],
      );
      await db.query(
        `UPDATE knowledge_promotion_review_packets SET status='closed', closed_at=COALESCE(closed_at,$2)
          WHERE id=$1`,
        [packetId, now],
      );
      return { id: packetId, status: "closed", closed_at: now };
    });
  }
}
