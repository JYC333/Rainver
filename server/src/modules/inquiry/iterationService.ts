import {InquiryMutationError} from "./operationErrors.js";
import { assertProblemReferences, referenceReadableSql } from "./problemReferences.js";
import { ProblemPrimaryIntentSchema } from "@rainver/protocol";
import { checkProblemVersion, closeRoundFact, lockProblem, problemCommandKey, problemRound, refreshProblem, replayProblemCommand, saveProblemCommand, startPrimary } from "./problemFacts.js";
import { assertLinkTypeAllowed } from "../ontology/validation.js";
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import {
  HttpError,
  optionalString,
  requiredString,
  withQueryableTransaction,
  type Queryable,
  type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { getDbPool } from "../../db/pool.js";
import { assertProjectReadable, assertProjectWriter, lockActiveProjectForMutation } from "../projects/access.js";
import { buildSpaceObjectInsert } from "../../db/spaceObjectWriter.js";
import { THREAD_COLUMNS, THREAD_FROM, TOUCH_THREAD_ROOT_SQL, threadToOut, type ThreadRow } from "./threadService.js";
import {
  closeOpenSteps, listOpenProjectSteps, listOpenSteps, listSteps, stepToOut,
} from "./stepService.js";
import { RetrievalProjectionService } from "../retrieval/index.js";
import { inquiryRetrievalRegistry } from "./retrievalAdapter.js";
import { assertThreadReadable, threadAccessLevelSql } from "./threadAccess.js";
import type { WithAccessLevel } from "../access/contentAccessTypes.js";
import { recordThreadRevision } from "./threadRevisionService.js";
import { recordThreadWorkEvent, type ThreadEventProvenance } from "./threadWorkEvents.js";

// Protected cognitive fields. Only `recordIteration` may write these — the
// generic project PATCH route does not exist for Threads at all, and this
// service's own `reviseDefinition`/`updateWork` deliberately never read
// these keys. Protected cognitive fields are writable only through the Iteration
// command.
const QUESTION_COGNITIVE_FIELDS = ["current_answer_summary", "answer_state", "known_gaps", "answerability"] as const;
const HYPOTHESIS_COGNITIVE_FIELDS = ["evaluation_state", "confidence", "confidence_method"] as const;

const QUESTION_ANSWER_STATES = ["open", "partial", "answered", "unanswerable"] as const;
const HYPOTHESIS_EVALUATION_STATES = ["untested", "supported", "challenged", "contradicted", "inconclusive"] as const;

interface QuestionStateRow {
  current_answer_summary: string | null;
  answer_state: string;
  known_gaps: string | null;
  answerability: string | null;
  resolution_criteria: string | null;
}
interface HypothesisStateRow {
  proposed_claim: string | null;
  predictions: string | null;
  falsification_criteria: string | null;
  evaluation_state: string;
  confidence: number | null;
  confidence_method: string | null;
}

export class InquiryIterationService {
  constructor(private readonly db: Queryable) {}

  static fromConfig(config: ServerConfig): InquiryIterationService {
    if (!config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return new InquiryIterationService(getDbPool(config.databaseUrl));
  }

  // The cognitive Iteration command. Substantive user
  // edits to the confirmed position create this directly — no proposal is
  // needed for a direct user edit; AI-proposed changes become Candidates in
  // the Candidate review service, not here.
  async recordIteration(
    identity: SpaceUserIdentity,
    projectId: string,
    threadId: string,
    body: Record<string, unknown>,
    /** Set by a Run so the Project's account can say the Agent concluded. */
    provenance?: ThreadEventProvenance,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const changeSummary = requiredString(body.change_summary, "change_summary");
    if (body.method_version !== "problem_solving.v1") {
      throw new InquiryMutationError(422, "method_version must be problem_solving.v1");
    }
    if (body.round_intent !== "position_only" && body.round_intent !== "close_round") {
      throw new InquiryMutationError(422, "round_intent is required");
    }
    const closeRound = body.round_intent === "close_round";
    if (typeof body.idempotency_key !== "string" || !body.idempotency_key || body.idempotency_key.length > 128) {
      throw new InquiryMutationError(422, "idempotency_key is required");
    }
    if (!Number.isInteger(body.expected_version) || !Number.isInteger(body.expected_revision)) {
      throw new InquiryMutationError(422, "expected_version and expected_revision are required");
    }
    const nextPrimary = body.start_next_primary === undefined ? undefined : ProblemPrimaryIntentSchema.safeParse(body.start_next_primary);
    if (nextPrimary && !nextPrimary.success) throw new InquiryMutationError(422,"Invalid start_next_primary");
    const now = new Date().toISOString();

    const result = await withQueryableTransaction(this.db, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      // The person's own content gate, not Project membership alone. A
      // conclusion on a Thread the person cannot read would commit and then
      // produce no row in the Project's updates, which the read model drops
      // for exactly that reason — a direct write with no review-after is the
      // one thing ADR 0017 §4 does not allow.
      await assertThreadReadable(db, identity, projectId, threadId, "change");
      const threadRow = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM ${THREAD_FROM}
          WHERE t.object_id = $1 AND t.space_id = $2 AND t.project_id = $3
          FOR UPDATE OF t`,
        [threadId, identity.spaceId, projectId],
      );
      const thread = threadRow.rows[0];
      if (!thread) throw new HttpError(404, "Thread not found");
      if (thread.lifecycle_status !== "active") {
        throw new InquiryMutationError(409, "Only an active Thread can record an Iteration");
      }

      const problem = await lockProblem(db,identity,projectId,threadId);
      const receiptKey=problemCommandKey(identity,String(body.idempotency_key),provenance);
      await assertProblemReferences(db,identity,projectId,Array.isArray(body.input_refs)?body.input_refs:[]);
      const replay = await replayProblemCommand(db,identity.spaceId,threadId,receiptKey,body);
      if (replay) return replay;
      checkProblemVersion(problem,body);
      if(nextPrimary?.success && problem.blocked_reason) throw new InquiryMutationError(409,"Unblock the Thread before starting work");
      const round = await problemRound(db,identity.spaceId,threadId);
      let previousPosition: Record<string, unknown>;
      let newPosition: Record<string, unknown>;

      if (thread.kind === "question") {
        const current = await db.query<QuestionStateRow>(
          `SELECT current_answer_summary, answer_state, known_gaps, answerability, resolution_criteria
             FROM inquiry_question_states WHERE thread_id = $1 FOR UPDATE`,
          [threadId],
        );
        const state = current.rows[0];
        if (!state) throw new HttpError(500, "Question state row missing");
        previousPosition = pick(state, QUESTION_COGNITIVE_FIELDS);
        const answerState = optionalString(body.answer_state);
        if (answerState && !QUESTION_ANSWER_STATES.includes(answerState as (typeof QUESTION_ANSWER_STATES)[number])) {
          throw new InquiryMutationError(422, `answer_state must be one of: ${QUESTION_ANSWER_STATES.join(", ")}`);
        }
        const updated = await db.query<QuestionStateRow>(
          `UPDATE inquiry_question_states SET
             current_answer_summary = CASE WHEN $1::boolean THEN $2 ELSE current_answer_summary END,
             answer_state = COALESCE($3, answer_state),
             known_gaps = CASE WHEN $4::boolean THEN $5 ELSE known_gaps END,
             answerability = CASE WHEN $6::boolean THEN $7 ELSE answerability END
           WHERE thread_id = $8
           RETURNING current_answer_summary, answer_state, known_gaps, answerability, resolution_criteria`,
          [
            hasOwn(body, "current_answer_summary"),
            optionalString(body.current_answer_summary),
            answerState,
            hasOwn(body, "known_gaps"),
            optionalString(body.known_gaps),
            hasOwn(body, "answerability"),
            optionalString(body.answerability),
            threadId,
          ],
        );
        newPosition = pick(updated.rows[0]!, QUESTION_COGNITIVE_FIELDS);
      } else {
        const current = await db.query<HypothesisStateRow>(
          `SELECT proposed_claim, predictions, falsification_criteria, evaluation_state, confidence, confidence_method
             FROM inquiry_hypothesis_states WHERE thread_id = $1 FOR UPDATE`,
          [threadId],
        );
        const state = current.rows[0];
        if (!state) throw new HttpError(500, "Hypothesis state row missing");
        previousPosition = pick(state, HYPOTHESIS_COGNITIVE_FIELDS);
        const evaluationState = optionalString(body.evaluation_state);
        if (evaluationState && !HYPOTHESIS_EVALUATION_STATES.includes(evaluationState as (typeof HYPOTHESIS_EVALUATION_STATES)[number])) {
          throw new InquiryMutationError(422, `evaluation_state must be one of: ${HYPOTHESIS_EVALUATION_STATES.join(", ")}`);
        }
        const confidence = hasOwn(body, "confidence") ? optionalNumber(body.confidence, "confidence") : undefined;
        if (confidence !== undefined && confidence !== null && (confidence < 0 || confidence > 100)) {
          throw new InquiryMutationError(422, "confidence must be between 0 and 100");
        }
        const updated = await db.query<HypothesisStateRow>(
          `UPDATE inquiry_hypothesis_states SET
             evaluation_state = COALESCE($1, evaluation_state),
             confidence = CASE WHEN $2::boolean THEN $3 ELSE confidence END,
             confidence_method = CASE WHEN $4::boolean THEN $5 ELSE confidence_method END
           WHERE thread_id = $6
           RETURNING proposed_claim, predictions, falsification_criteria, evaluation_state, confidence, confidence_method`,
          [
            evaluationState,
            confidence !== undefined,
            confidence ?? null,
            hasOwn(body, "confidence_method"),
            optionalString(body.confidence_method),
            threadId,
          ],
        );
        newPosition = pick(updated.rows[0]!, HYPOTHESIS_COGNITIVE_FIELDS);
      }

      if (JSON.stringify(previousPosition) === JSON.stringify(newPosition)) {
        throw new InquiryMutationError(422, "An Iteration must change at least one protected cognitive field");
      }
      const previousConfidence = typeof previousPosition.confidence === "number" ? previousPosition.confidence : null;
      const nextConfidence = typeof newPosition.confidence === "number" ? newPosition.confidence : null;
      const confidenceDelta =
        previousConfidence !== null && nextConfidence !== null ? nextConfidence - previousConfidence : null;

      const iterationId = randomUUID();
      const inserted = await db.query(
        `INSERT INTO inquiry_iterations (
           id, space_id, project_id, thread_id, trigger_kind, trigger_ref, input_refs_json,
           previous_position_json, new_position_json, confidence_delta, change_summary,
           reasoning_summary, unresolved_gaps, created_by_user_id, created_by_run_id, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15, $16)
         RETURNING *`,
        [
          iterationId,
          identity.spaceId,
          projectId,
          threadId,
          optionalString(body.trigger_kind) ?? "user_edit",
          optionalString(body.trigger_ref),
          JSON.stringify(Array.isArray(body.input_refs) ? body.input_refs : []),
          JSON.stringify(previousPosition),
          JSON.stringify(newPosition),
          confidenceDelta,
          changeSummary,
          optionalString(body.reasoning_summary),
          optionalString(body.unresolved_gaps),
          identity.userId,
          null,
          now,
        ],
      );

      await db.query(`UPDATE inquiry_iterations SET round_number=$2 WHERE id=$1`,[iterationId,round]);
      let closeout: Record<string,unknown> | null = null;
      if (closeRound) {
        closeout=await closeRoundFact(db,identity,projectId,problem,{
          summary:changeSummary,input_refs:Array.isArray(body.input_refs)?body.input_refs:[],
          iteration_id:iterationId,
          method_version:"problem_solving.v1",
          ...(nextPrimary?.success?{start_next_primary:nextPrimary.data}:{}),
        },provenance);
      } else {
        if (nextPrimary?.success) {
          await startPrimary(db,identity,projectId,threadId,nextPrimary.data,round);
        }
        await refreshProblem(db,identity.spaceId,threadId);
      }
      await db.query(
        `UPDATE inquiry_threads SET
           version = version + 1,
           blocked_reason = CASE WHEN $1::boolean THEN NULL ELSE blocked_reason END
         WHERE object_id = $2 AND space_id = $3`,
        [Boolean(nextPrimary?.success), threadId, identity.spaceId],
      );
      await db.query(TOUCH_THREAD_ROOT_SQL, [now, threadId, identity.spaceId]);
      const updatedThread = await db.query<WithAccessLevel<ThreadRow>>(
        `SELECT ${THREAD_COLUMNS}, ${threadAccessLevelSql("so", "$3")} AS effective_access_level FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2`,
        [threadId, identity.spaceId, identity.userId],
      );

      const finalThread = updatedThread.rows[0]!;
      // An Iteration is, by definition, a confirmed cognitive-position
      // change (the guard above already rejected a no-op Iteration), so its
      // revision is always 'material' — never a candidate for 'trivial'.
      await recordThreadRevision(db, {
        spaceId: identity.spaceId, projectId, threadId, version: finalThread.version, kind: thread.kind as "question" | "hypothesis",
        statement: finalThread.statement,
        answerState: thread.kind === "question" ? optionalString(newPosition.answer_state) : null,
        evaluationState: thread.kind === "hypothesis" ? optionalString(newPosition.evaluation_state) : null,
        confidence: thread.kind === "hypothesis" && typeof newPosition.confidence === "number" ? newPosition.confidence : null,
        changeSignificance: "material",
        userId: identity.userId,
        at: now,
      });

      await new RetrievalProjectionService(db, inquiryRetrievalRegistry).reindex(identity.spaceId, "inquiry_thread", threadId);
      // Both positions travel with the event: reverting a conclusion is
      // recording the previous position again, and the feed is where the
      // person asks for that.
      await recordThreadWorkEvent(db, {
        spaceId: identity.spaceId,
        projectId,
        threadId,
        userId: identity.userId,
        eventKind: "thread.concluded",
        occurredAt: now,
        idempotencySuffix: iterationId,
        data: {
          statement: finalThread.statement,
          iteration_id: iterationId,
          closeout_id:closeout?.id??null,
          reference_refs:Array.isArray(body.input_refs)?body.input_refs:[],
          change_summary: changeSummary,
          previous_position: previousPosition,
          new_position: newPosition,
        },
        ...(provenance ? { provenance } : {}),
      });
      const result={ ...inserted.rows[0], created_at:now, round_number:round, closeout, method_version:"problem_solving.v1", thread: threadToOut(finalThread) };
      await saveProblemCommand(db,identity,projectId,threadId,receiptKey,body,result);
      return result;
    });

    return result;
  }

  async listIterations(identity: SpaceUserIdentity, projectId: string, threadId: string): Promise<Record<string, unknown>[]> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    await assertThreadReadable(this.db, identity, projectId, threadId, "read_content");
    // The references an Iteration names are given only when the reader may read every one of them, as a round
    // closeout's (`referenceReadableSql`); references never grant access, and a reference of another shape is withheld.
    const unreadable = `EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(i.input_refs_json)='array' THEN i.input_refs_json ELSE '[null]'::jsonb END) ref
      WHERE NOT COALESCE(${referenceReadableSql("ref", "$4", "i.space_id", "i.project_id")},false))`;
    const rows = await this.db.query(
      `SELECT i.id, i.space_id, i.project_id, i.thread_id, i.round_number, i.trigger_kind, i.trigger_ref,
              CASE WHEN ${unreadable} THEN '[]'::jsonb ELSE i.input_refs_json END AS input_refs_json,
              ${unreadable} AS input_refs_withheld,
              i.previous_position_json, i.new_position_json, i.confidence_delta, i.change_summary,
              i.reasoning_summary, i.unresolved_gaps, i.created_by_user_id, i.created_by_run_id, i.created_at
         FROM inquiry_iterations i
         JOIN inquiry_threads t ON t.object_id = i.thread_id AND t.space_id = i.space_id
        WHERE i.space_id = $1 AND i.project_id = $2 AND i.thread_id = $3
        ORDER BY i.created_at DESC`,
      [identity.spaceId, projectId, threadId, identity.userId],
    );
    return rows.rows;
  }

  async listRevisions(identity: SpaceUserIdentity, projectId: string, threadId: string): Promise<Record<string, unknown>[]> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    await assertThreadReadable(this.db, identity, projectId, threadId, "read_content");
    const rows = await this.db.query(
      `SELECT r.id, r.thread_id, r.version, r.kind, r.statement, r.answer_state,
              r.evaluation_state, r.confidence, r.state_snapshot_json,
              r.change_significance, r.created_by_user_id, r.created_at
         FROM inquiry_thread_revisions r
         JOIN inquiry_threads t
           ON t.object_id=r.thread_id AND t.project_id=r.project_id AND t.space_id=r.space_id
        WHERE r.space_id=$1 AND r.project_id=$2 AND r.thread_id=$3
        ORDER BY r.version DESC`,
      [identity.spaceId, projectId, threadId],
    );
    return rows.rows;
  }

  // Thread Definition Revision command. `wording_only`
  // updates presentation text without a Definition Revision's structural
  // consequence; `semantic_change` cannot be downgraded by the client and
  // must choose narrow-in-place, child-with-a-new-Thread, or
    // supersede-with-a-new-Thread.
  async reviseDefinition(
    identity: SpaceUserIdentity,
    projectId: string,
    threadId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    // A child or superseding branch copies this Thread's fields, so reaching
    // it is required before any branch of the command.
    await assertThreadReadable(this.db, identity, projectId, threadId, "change");
    const revisionKind = requiredString(body.revision_kind, "revision_kind");
    if (revisionKind !== "wording_only" && revisionKind !== "semantic_change") {
      throw new InquiryMutationError(422, "revision_kind must be wording_only or semantic_change");
    }
    const newStatement = requiredString(body.new_statement, "new_statement");
    if(Object.hasOwn(body,'new_scope_boundary') && revisionKind!=='semantic_change')throw new InquiryMutationError(422,'Boundary changes require a semantic Definition revision');
    const structureAction = optionalString(body.structure_action);
    if (revisionKind === "semantic_change") {
      if (structureAction !== "narrow" && structureAction !== "child" && structureAction !== "supersede") {
        throw new InquiryMutationError(422, "semantic_change requires structure_action: narrow, child, or supersede");
      }
    } else if (structureAction) {
      throw new InquiryMutationError(422, "structure_action is only valid for semantic_change");
    }
    const now = new Date().toISOString();

    return withQueryableTransaction(this.db, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const threadRow = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2 AND t.project_id = $3 FOR UPDATE OF t`,
        [threadId, identity.spaceId, projectId],
      );
      const thread = threadRow.rows[0];
      if (!thread) throw new HttpError(404, "Thread not found");
      if (thread.lifecycle_status !== "active") {
        throw new InquiryMutationError(409, "Only an active Thread can revise its Definition");
      }

      // Claim/prediction/falsification/resolution-criteria content is
      // substantive, not wording — only a semantic_change revision may touch
      // it. `wording_only` is restricted to cosmetic statement text so it
      // cannot be used to smuggle a material definition change through.
      if (revisionKind === "semantic_change" && structureAction === "narrow") {
        await this.applyDefinitionFieldUpdates(db, thread, body);
      }

      if (revisionKind === "wording_only" || structureAction === "narrow") {
        await db.query(
          `INSERT INTO inquiry_thread_statement_revisions (
             id, space_id, project_id, thread_id, revision_kind, previous_statement, new_statement, structure_action, impact_note, created_by_user_id, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [randomUUID(), identity.spaceId, projectId, threadId, revisionKind, thread.statement, newStatement, structureAction, optionalString(body.impact_note), identity.userId, now],
        );
        await db.query(
          `UPDATE inquiry_threads SET statement = $1, version = version + 1
            WHERE object_id = $2 AND space_id = $3`,
          [newStatement, threadId, identity.spaceId],
        );
        // The root title is a projection of the statement (ADR 0012 decision 10).
        await db.query(
          `UPDATE space_objects SET title = $1, updated_at = $2 WHERE id = $3 AND space_id = $4`,
          [newStatement, now, threadId, identity.spaceId],
        );
        const updated = await db.query<WithAccessLevel<ThreadRow>>(
          `SELECT ${THREAD_COLUMNS}, ${threadAccessLevelSql("so", "$3")} AS effective_access_level FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2`,
          [threadId, identity.spaceId, identity.userId],
        );
        const revised = updated.rows[0]!;
        const cognitiveState = await this.currentCognitiveState(db, threadId, thread.kind);
        await recordThreadRevision(db, {
          spaceId: identity.spaceId, projectId, threadId, version: revised.version, kind: thread.kind as "question" | "hypothesis",
          statement: revised.statement,
          answerState: cognitiveState.answerState, evaluationState: cognitiveState.evaluationState, confidence: cognitiveState.confidence,
          changeSignificance: revisionKind === "wording_only" ? "trivial" : "material",
          userId: identity.userId,
          at: now,
        });
        await new RetrievalProjectionService(db, inquiryRetrievalRegistry).reindex(identity.spaceId, "inquiry_thread", threadId);
        return { thread: threadToOut(revised), superseded_by_thread_id: null };
      }

      // child/supersede: create a new Thread carrying the revised definition.
      // Do not mutate the Thread being superseded before the branch.
      const newThreadId = randomUUID();
      // The branch copies this Thread's fields, so it starts no wider than this
      // Thread: same visibility and level. Selected-people grants are not
      // copied, which leaves such a branch with its new owner alone.
      const sourceRoot = await db.query<{ visibility: string; access_level: string }>(
        `SELECT visibility, access_level FROM space_objects WHERE id = $1 AND space_id = $2`,
        [threadId, identity.spaceId],
      );
      const branchObject = buildSpaceObjectInsert({
        id: newThreadId,
        spaceId: identity.spaceId,
        objectType: "inquiry_thread",
        title: newStatement,
        ownerUserId: identity.userId,
        visibility: sourceRoot.rows[0]!.visibility,
        accessLevel: sourceRoot.rows[0]!.access_level,
        primaryProjectId: projectId,
        createdByUserId: identity.userId,
        createdAt: now,
      });
      await db.query(branchObject.sql, branchObject.params);
      await db.query(
        `INSERT INTO inquiry_threads (
           object_id, space_id, project_id, kind, statement, lifecycle_status, attention_state, priority,
           primary_parent_id, created_from
         ) VALUES ($1, $2, $3, $4, $5, 'active', 'backlog', $6, $7, 'user')`,
        [
          newThreadId,
          identity.spaceId,
          projectId,
          thread.kind,
          newStatement,
          thread.priority,
          structureAction === "child" ? thread.id : thread.primary_parent_id,
        ],
      );
      if (thread.kind === "question") {
        await db.query(
          `INSERT INTO inquiry_question_states (thread_id, space_id, answer_state, resolution_criteria)
           SELECT $1, space_id, 'open', resolution_criteria FROM inquiry_question_states WHERE thread_id = $2`,
          [newThreadId, threadId],
        );
      } else {
        await db.query(
          `INSERT INTO inquiry_hypothesis_states (thread_id, space_id, proposed_claim, predictions, falsification_criteria, evaluation_state)
           SELECT $1, space_id, proposed_claim, predictions, falsification_criteria, 'untested' FROM inquiry_hypothesis_states WHERE thread_id = $2`,
          [newThreadId, threadId],
        );
      }
      await db.query(`UPDATE inquiry_threads SET scope_boundary=$1 WHERE object_id=$2 AND space_id=$3`,[thread.scope_boundary,newThreadId,thread.space_id]);
      await this.applyDefinitionFieldUpdates(db, { ...thread, id: newThreadId }, body);
      // A child/superseding Thread is a brand-new promotable entity — record
      // its initial (version 1) revision now rather than leaving a gap
      // until its first Iteration or wording revision.
      const newThreadCognitiveState = await this.currentCognitiveState(db, newThreadId, thread.kind);
      await recordThreadRevision(db, {
        spaceId: identity.spaceId, projectId, threadId: newThreadId, version: 1, kind: thread.kind as "question" | "hypothesis",
        statement: newStatement,
        answerState: newThreadCognitiveState.answerState, evaluationState: newThreadCognitiveState.evaluationState, confidence: newThreadCognitiveState.confidence,
        changeSignificance: "material",
        userId: identity.userId,
        at: now,
      });
      const relationKind = structureAction === "child" ? "decomposes_into" : "supersedes";
      // Every edge write asks the registry, including the ones a domain makes
      // directly — otherwise governance and endpoints hold only where someone
      // remembered to check.
      assertLinkTypeAllowed({
        linkType: relationKind,
        fromObjectType: "inquiry_thread",
        toObjectType: "inquiry_thread",
        via: "direct",
      });
      await db.query(
        `INSERT INTO object_relations
           (id, space_id, from_object_id, to_object_id, link_type, status, created_by_user_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $7)`,
        structureAction === "child"
          ? [randomUUID(), identity.spaceId, threadId, newThreadId, relationKind, identity.userId, now]
          : [randomUUID(), identity.spaceId, newThreadId, threadId, relationKind, identity.userId, now],
      );
      await db.query(
        `INSERT INTO inquiry_thread_statement_revisions (
           id, space_id, project_id, thread_id, revision_kind, previous_statement, new_statement, structure_action, impact_note, created_by_user_id, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [randomUUID(), identity.spaceId, projectId, threadId, revisionKind, thread.statement, newStatement, structureAction, optionalString(body.impact_note), identity.userId, now],
      );
      await db.query(
        `INSERT INTO inquiry_thread_structure_events
          (id,space_id,project_id,thread_id,action_kind,from_value_json,to_value_json,actor_user_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9)`,
        [
          randomUUID(),
          identity.spaceId,
          projectId,
          threadId,
          structureAction === "child" ? "definition_child_created" : "definition_superseded",
          JSON.stringify({ thread_id: threadId, statement: thread.statement }),
          JSON.stringify({ thread_id: newThreadId, statement: newStatement }),
          identity.userId,
          now,
        ],
      );
      if (structureAction === "child") {
        const child = await db.query<WithAccessLevel<ThreadRow>>(
          `SELECT ${THREAD_COLUMNS}, ${threadAccessLevelSql("so", "$3")} AS effective_access_level FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2`,
          [newThreadId, identity.spaceId, identity.userId],
        );
        await new RetrievalProjectionService(db, inquiryRetrievalRegistry).reindex(identity.spaceId, "inquiry_thread", newThreadId);
        return { thread: threadToOut(child.rows[0]!), child_of_thread_id: threadId, superseded_by_thread_id: null };
      }
      await db.query(
        `INSERT INTO inquiry_thread_lifecycle_events
          (id,space_id,project_id,thread_id,from_status,to_status,reason,actor_user_id,created_at)
         VALUES ($1,$2,$3,$4,$5,'superseded',$6,$7,$8)`,
        [randomUUID(), identity.spaceId, projectId, threadId, thread.lifecycle_status, optionalString(body.impact_note), identity.userId, now],
      );
      // Like any Thread leaving `active` (transitionLifecycle): its open steps
      // end here and the projection follows, or rows no command can ever
      // close stay behind, since a superseded Thread transitions no further.
      // Its open recommendation retires with it.
      await closeOpenSteps(db, {
        spaceId: identity.spaceId,
        threadId,
        reason: "abandoned",
        at: now,
        includeBackground: true,
      });
      await db.query(
        `UPDATE inquiry_threads SET lifecycle_status = 'superseded', attention_state = 'archived',
           blocked_reason = NULL
          WHERE object_id = $1 AND space_id = $2`,
        [threadId, identity.spaceId],
      );
      await db.query(TOUCH_THREAD_ROOT_SQL, [now, threadId, identity.spaceId]);
      const supersededThread = await db.query<WithAccessLevel<ThreadRow>>(
        `SELECT ${THREAD_COLUMNS}, ${threadAccessLevelSql("so", "$3")} AS effective_access_level FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2`,
        [threadId, identity.spaceId, identity.userId],
      );
      const projection = new RetrievalProjectionService(db, inquiryRetrievalRegistry);
      await projection.reindex(identity.spaceId, "inquiry_thread", threadId);
      await projection.reindex(identity.spaceId, "inquiry_thread", newThreadId);
      return { thread: threadToOut(supersededThread.rows[0]!), superseded_by_thread_id: newThreadId };
    });
  }

  private async currentCognitiveState(
    db: Queryable,
    threadId: string,
    kind: string,
  ): Promise<{ answerState: string | null; evaluationState: string | null; confidence: number | null }> {
    if (kind === "question") {
      const row = await db.query<{ answer_state: string }>(`SELECT answer_state FROM inquiry_question_states WHERE thread_id = $1`, [threadId]);
      return { answerState: row.rows[0]?.answer_state ?? null, evaluationState: null, confidence: null };
    }
    const row = await db.query<{ evaluation_state: string; confidence: number | null }>(
      `SELECT evaluation_state, confidence FROM inquiry_hypothesis_states WHERE thread_id = $1`,
      [threadId],
    );
    return { answerState: null, evaluationState: row.rows[0]?.evaluation_state ?? null, confidence: row.rows[0]?.confidence ?? null };
  }

  private async applyDefinitionFieldUpdates(db: Queryable, thread: ThreadRow, body: Record<string, unknown>): Promise<void> {
    if(Object.hasOwn(body,'new_scope_boundary')){
      if(body.new_scope_boundary!==null&&typeof body.new_scope_boundary!=='string')throw new InquiryMutationError(422,'Boundary must be text or null');
      const scope=optionalString(body.new_scope_boundary);if(scope && scope.length>4000)throw new InquiryMutationError(422,'Boundary is too long');
      await db.query(`UPDATE inquiry_threads SET scope_boundary=$1 WHERE object_id=$2 AND space_id=$3`,[scope,thread.id,thread.space_id]);
    }
    if (thread.kind === "question" && hasOwn(body, "new_resolution_criteria")) {
      await db.query(`UPDATE inquiry_question_states SET resolution_criteria = $1 WHERE thread_id = $2`, [
        optionalString(body.new_resolution_criteria),
        thread.id,
      ]);
    }
    if (thread.kind === "hypothesis") {
      if (hasOwn(body, "new_proposed_claim") || hasOwn(body, "new_predictions") || hasOwn(body, "new_falsification_criteria")) {
        await db.query(
          `UPDATE inquiry_hypothesis_states SET
             proposed_claim = CASE WHEN $1::boolean THEN $2 ELSE proposed_claim END,
             predictions = CASE WHEN $3::boolean THEN $4 ELSE predictions END,
             falsification_criteria = CASE WHEN $5::boolean THEN $6 ELSE falsification_criteria END
           WHERE thread_id = $7`,
          [
            hasOwn(body, "new_proposed_claim"),
            optionalString(body.new_proposed_claim),
            hasOwn(body, "new_predictions"),
            optionalString(body.new_predictions),
            hasOwn(body, "new_falsification_criteria"),
            optionalString(body.new_falsification_criteria),
            thread.id,
          ],
        );
      }
    }
  }

  // Work-management command: priority, owner, Focus
  // membership, Current Next Focus, blocking reason. Audited action history,
  // never a cognitive Iteration — this method never touches
  // inquiry_question_states/inquiry_hypothesis_states/inquiry_iterations, and
  // never reads `body.statement` or any cognitive field, by construction.
  async updateWork(
    identity: SpaceUserIdentity,
    projectId: string,
    threadId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    await assertThreadReadable(this.db, identity, projectId, threadId, "change");
    const now = new Date().toISOString();

    return withQueryableTransaction(this.db, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const threadRow = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2 AND t.project_id = $3 FOR UPDATE OF t`,
        [threadId, identity.spaceId, projectId],
      );
      const thread = threadRow.rows[0];
      if (!thread) throw new HttpError(404, "Thread not found");

      const requestedPriority = hasOwn(body, "priority") ? optionalNumber(body.priority, "priority") : undefined;
      if (requestedPriority === null) throw new InquiryMutationError(422, "priority must be a number");
      const nextPriority = requestedPriority ?? thread.priority;
      if (!Number.isInteger(nextPriority)) throw new InquiryMutationError(422, "priority must be an integer");
      const nextOwner = hasOwn(body, "owner_user_id") ? optionalString(body.owner_user_id) : thread.owner_user_id;
      // Ownership is what makes a private Thread readable, so handing a Thread
      // to someone else is its owner's call alone.
      if (nextOwner !== thread.owner_user_id && thread.owner_user_id !== null && thread.owner_user_id !== identity.userId) {
        throw new HttpError(403, "Only the Thread's owner can reassign it");
      }
      if (nextOwner) {
        const owner = await db.query(
          `SELECT 1 FROM space_memberships
            WHERE space_id=$1 AND user_id=$2 AND status='active' LIMIT 1`,
          [identity.spaceId, nextOwner],
        );
        if (!owner.rows[0]) throw new InquiryMutationError(422, "owner_user_id must be an active Space member");
      }
      const nextAttention = hasOwn(body, "attention_state") ? requiredString(body.attention_state, "attention_state") : thread.attention_state;
      if (nextAttention === "resolved" || nextAttention === "rejected" || nextAttention === "archived") {
        throw new InquiryMutationError(422, "Terminal states must be changed through the lifecycle command");
      }
      if (!["focused", "monitoring", "backlog", "blocked"].includes(nextAttention)) {
        throw new InquiryMutationError(422, "attention_state must be focused, monitoring, backlog, or blocked");
      }
      const nextBlockedReason = hasOwn(body, "blocked_reason") ? optionalString(body.blocked_reason) : thread.blocked_reason;
      const openSteps = await listOpenSteps(db, {spaceId:identity.spaceId,threadId});
      const willHaveOpenStep = openSteps.length>0;
      // A step and a blocking reason contradict each other, and that includes a
      // background one: declaring a Thread blocked while its search runs states
      // two incompatible things about the same Thread. Holding neither is
      // legitimate — a Thread between rounds is doing nothing a person must
      // name.
      let wipLimitExceeded = false;
      if (willHaveOpenStep && nextBlockedReason) {
        throw new InquiryMutationError(422, "A Thread cannot be blocked while a step is still open — clear the step first");
      }
      if (nextAttention === "focused" && thread.attention_state !== "focused") {
        // The WIP limit bounds how many Threads a person is actively working.
        // A Thread whose only open step is a search running in the background
        // costs no attention, so it does not occupy a slot; it counts again
        // once that step finishes and the Thread needs a person.
        const focusedCount = await db.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM inquiry_threads t
            WHERE t.space_id = $1 AND t.project_id = $2 AND t.attention_state = 'focused'
              AND (
                EXISTS(SELECT 1 FROM inquiry_thread_steps primary_step WHERE primary_step.thread_id=t.object_id AND primary_step.space_id=t.space_id AND primary_step.slot='primary' AND primary_step.status='in_progress') OR t.blocked_reason IS NOT NULL
                OR NOT EXISTS (
                  SELECT 1 FROM inquiry_thread_steps s
                   WHERE s.thread_id = t.object_id AND s.space_id = t.space_id
                     AND s.slot = 'background' AND s.status = 'in_progress'
                )
              )`,
          [identity.spaceId, projectId],
        );
        const limitRow = await db.query<{ shared_focus_wip_limit: number }>(
          `SELECT shared_focus_wip_limit FROM inquiry_project_settings WHERE project_id = $1 AND space_id = $2`,
          [projectId, identity.spaceId],
        );
        const limit = limitRow.rows[0]?.shared_focus_wip_limit ?? 3;
        wipLimitExceeded = Number(focusedCount.rows[0]?.total ?? "0") >= limit;
      }

      const events: Array<[string, string | null, string | null]> = [];
      if (nextPriority !== thread.priority) events.push(["priority", String(thread.priority), String(nextPriority)]);
      if (nextOwner !== thread.owner_user_id) events.push(["owner", thread.owner_user_id, nextOwner]);
      if (nextAttention !== thread.attention_state) events.push(["attention_state", thread.attention_state, nextAttention]);
      if (nextBlockedReason !== thread.blocked_reason) events.push(["blocked_reason", thread.blocked_reason, nextBlockedReason]);

      for (const [actionKind, fromValue, toValue] of events) {
        await db.query(
          `INSERT INTO inquiry_thread_work_events (id, space_id, project_id, thread_id, action_kind, from_value, to_value, actor_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [randomUUID(), identity.spaceId, projectId, threadId, actionKind, fromValue, toValue, identity.userId, now],
        );
      }

      await db.query(
        `UPDATE inquiry_threads SET
           priority = $1, attention_state = $2, blocked_reason = $3, problem_revision=problem_revision+1
         WHERE object_id = $4 AND space_id = $5`,
        [nextPriority, nextAttention, nextBlockedReason, threadId, identity.spaceId],
      );
      // Ownership is a root column (B12D). Reassignment writes there.
      await db.query(
        `UPDATE space_objects SET owner_user_id = $1, updated_at = $2 WHERE id = $3 AND space_id = $4`,
        [nextOwner, now, threadId, identity.spaceId],
      );
      const updated = await db.query<WithAccessLevel<ThreadRow>>(
        `SELECT ${THREAD_COLUMNS}, ${threadAccessLevelSql("so", "$3")} AS effective_access_level FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2`,
        [threadId, identity.spaceId, identity.userId],
      );
      return { ...threadToOut(updated.rows[0]!), wip_limit_exceeded: wipLimitExceeded };
    });
  }

  /**
   * This Thread's steps, newest first. The Advance surface derives the stage
   * and the round from these rather than from a stored stage field, which is
   * what keeps stages from becoming one more thing a user has to maintain.
   */
  async listSteps(identity: SpaceUserIdentity, projectId: string, threadId: string): Promise<Record<string, unknown>[]> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    await assertThreadReadable(this.db, identity, projectId, threadId, "read_content");
    const rows = await listSteps(this.db, { spaceId: identity.spaceId, projectId, threadId });
    return rows.map(stepToOut);
  }

  /**
   * Every open step in the Project, for the bar that tells a user which Thread
   * sent them into this Area.
   */
  async listOpenProjectSteps(identity: SpaceUserIdentity, projectId: string): Promise<Record<string, unknown>[]> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const rows = await listOpenProjectSteps(this.db, {
      spaceId: identity.spaceId, projectId, userId: identity.userId,
    });
    return rows.map((row) => ({ ...stepToOut(row), statement: row.statement }));
  }

  async listWorkEvents(identity: SpaceUserIdentity, projectId: string, threadId: string): Promise<Record<string, unknown>[]> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    await assertThreadReadable(this.db, identity, projectId, threadId, "read_content");
    const rows = await this.db.query(
      `SELECT e.* FROM inquiry_thread_work_events e
         JOIN inquiry_threads t ON t.object_id = e.thread_id AND t.space_id = e.space_id
        WHERE e.space_id = $1 AND t.project_id = $2 AND e.thread_id = $3
        ORDER BY e.created_at DESC`,
      [identity.spaceId, projectId, threadId],
    );
    return rows.rows;
  }

  async transitionLifecycle(
    identity: SpaceUserIdentity,
    projectId: string,
    threadId: string,
    body: Record<string, unknown>,
    provenance?: ThreadEventProvenance,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    await assertThreadReadable(this.db, identity, projectId, threadId, "change");
    const toStatus = requiredString(body.lifecycle_status, "lifecycle_status");
    const allowed = ["active", "resolved", "rejected", "archived"] as const;
    if (!allowed.includes(toStatus as (typeof allowed)[number])) {
      throw new InquiryMutationError(422, `lifecycle_status must be one of: ${allowed.join(", ")}`);
    }
    return withQueryableTransaction(this.db, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const row = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM ${THREAD_FROM}
          WHERE t.object_id=$1 AND t.space_id=$2 AND t.project_id=$3 FOR UPDATE OF t`,
        [threadId, identity.spaceId, projectId],
      );
      const current = row.rows[0];
      if (!current) throw new HttpError(404, "Thread not found");
      if (current.lifecycle_status === "superseded") throw new InquiryMutationError(409, "A superseded Thread cannot transition");
      if (current.lifecycle_status === toStatus) throw new InquiryMutationError(409, `Thread is already ${toStatus}`);
      const attention = toStatus === "active" ? "backlog" : toStatus;
      const now = new Date().toISOString();
      const lifecycleEventId = randomUUID();
      await db.query(
        `INSERT INTO inquiry_thread_lifecycle_events
          (id, space_id, project_id, thread_id, from_status, to_status, reason, actor_user_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [lifecycleEventId, identity.spaceId, projectId, threadId, current.lifecycle_status, toStatus, optionalString(body.reason), identity.userId, now],
      );
      // A Thread leaving `active` stops doing anything at all, so its open
      // steps end here. Nulling the projection without them would leave rows
      // that no command can ever close and that hold the single-primary index
      // against the Thread if it is ever reopened.
      if (toStatus !== "active") {
        await closeOpenSteps(db, {
          spaceId: identity.spaceId,
          threadId,
          reason: "abandoned",
          at: now,
          includeBackground: true,
        });
      }
      await db.query(
        `UPDATE inquiry_threads SET lifecycle_status=$1, attention_state=$2,
           blocked_reason=NULL
         WHERE object_id=$3 AND space_id=$4`,
        [toStatus, attention, threadId, identity.spaceId],
      );
      await db.query(TOUCH_THREAD_ROOT_SQL, [now, threadId, identity.spaceId]);
      const updated = await db.query<WithAccessLevel<ThreadRow>>(
        `SELECT ${THREAD_COLUMNS}, ${threadAccessLevelSql("so", "$3")} AS effective_access_level FROM ${THREAD_FROM} WHERE t.object_id = $1 AND t.space_id = $2`,
        [threadId, identity.spaceId, identity.userId],
      );
      await new RetrievalProjectionService(db, inquiryRetrievalRegistry).reindex(identity.spaceId, "inquiry_thread", threadId);
      // Only the two transitions a person reverses from the feed are recorded
      // as updates. `resolved`/`rejected` are conclusions of the work, not
      // something the account offers to put back.
      const lifecycleEventKind = toStatus === "archived"
        ? "thread.archived" as const
        : (toStatus === "active" && current.lifecycle_status === "archived")
            ? "thread.reopened" as const
            : null;
      if (lifecycleEventKind) {
        await recordThreadWorkEvent(db, {
          spaceId: identity.spaceId,
          projectId,
          threadId,
          userId: identity.userId,
          eventKind: lifecycleEventKind,
          occurredAt: now,
          // The lifecycle event row this transition just wrote: unique per
          // successful transition, which is all this key can be here. A replay
          // never reaches this line — `transitionLifecycle` rejects a repeat
          // with 409 before it, because the Thread is already in the target
          // status — so the domain guard, not the key, is what makes the
          // transition idempotent.
          idempotencySuffix: lifecycleEventId,
          data: {
            statement: current.statement,
            ...(optionalString(body.reason) ? { reason: optionalString(body.reason) } : {}),
          },
          ...(provenance ? { provenance } : {}),
        });
      }
      return threadToOut(updated.rows[0]!);
    });
  }
}

function hasOwn(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
}

function optionalNumber(value: unknown, label: string): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new InquiryMutationError(422, `${label} must be a number`);
  return n;
}

function pick<T extends object>(row: T, keys: readonly string[]): Record<string, unknown> {
  const source = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = source[key];
  return out;
}
