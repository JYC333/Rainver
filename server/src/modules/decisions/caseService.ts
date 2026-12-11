import {DecisionMutationError} from './mutationError.js';
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { bodyWithheld, type ContentAccessLevel } from "../access/contentAccessTypes.js";
import { ContentAccessAuditService } from "../contentAccess/audit.js";
import { assertWritableSpaceObject } from "../knowledge/knowledgeWriteAccess.js";
import { buildSpaceObjectInsert } from "../../db/spaceObjectWriter.js";
import { assertLinkTypeAllowed } from "../ontology/validation.js";
import { randomUUID } from "node:crypto";
import {
  contentAuditFailure,
  HttpError,
  dateIso,
  optionalString,
  requiredString,
  withQueryableTransaction,
  type Queryable,
  type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { assertProjectReadable, assertProjectWriter, lockActiveProjectForMutation } from "../projects/access.js";
import { assertThreadReadable, threadReadableSql } from "../inquiry/threadAccess.js";
import { PgTaskRepository } from "../tasks/repository.js";

const CASE_STATUSES = new Set(["open", "decided", "archived"]);

// A Decision Case is an ontology object (ADR 0012): its title, ownership,
// provenance, and timestamps come from `space_objects`.
const CASE_FROM = `decision_cases c
     JOIN space_objects so ON so.id = c.object_id AND so.space_id = c.space_id`;
const CASE_COLUMNS = `c.object_id AS id, c.space_id, c.project_id, so.title, c.framing, c.status,
    c.decided_option_id, c.decided_at, c.decided_by_user_id,
    so.created_by_user_id, so.created_at, so.updated_at`;

/** The viewer's effective level on the Case root; viewer-facing reads may include oversight. */
function caseLevelSql(userExpr: string): string {
  const definition = contentResourceDefinition("space_object");
  if (!definition) throw new Error("space_object content resource is not registered");
  return `${contentAccessLevelSql({ definition, alias: "so", userExpr })} AS effective_access_level`;
}

interface CaseRow {
  id: string; space_id: string; project_id: string; title: string; framing: string | null; status: string;
  decided_option_id: string | null; decided_at: unknown; decided_by_user_id: string | null;
  created_by_user_id: string | null; created_at: unknown; updated_at: unknown;
  effective_access_level: ContentAccessLevel;
}

interface OptionRow {
  id: string; decision_case_id: string; title: string; description: string | null; status: string;
  created_by_user_id: string | null; created_at: unknown;
}

interface CriterionRow {
  id: string; decision_case_id: string; name: string; weight: number; created_by_user_id: string | null; created_at: unknown;
}

interface ScoreRow {
  id: string; decision_case_id: string; option_id: string; criterion_id: string; score: number;
  rationale: string | null; created_by_user_id: string | null; created_at: unknown; updated_at: unknown;
}

interface CommitmentRow {
  id: string; decision_case_id: string; statement: string; committed_by_user_id: string | null;
  committed_at: unknown; created_delivery_task_id: string | null; created_at: unknown; updated_at: unknown;
}

/**
 * A summary-level reader is told the Case exists — title, status, who decided
 * and when — and never its framing or its Options, Criteria, scores and
 * Commitments, which are the Case's content.
 */
function caseToOut(row: CaseRow): Record<string, unknown> {
  const withheld = bodyWithheld(row.effective_access_level);
  return {
    id: row.id, project_id: row.project_id, title: row.title, framing: withheld ? null : row.framing, status: row.status,
    decided_option_id: row.decided_option_id, decided_at: dateIso(row.decided_at), decided_by_user_id: row.decided_by_user_id,
    created_by_user_id: row.created_by_user_id,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
    effective_access_level: withheld ? "summary" : "full",
  };
}

/** What a writer is served after a mutation: writability already required `full`. */
const WRITER_LEVEL_SQL = `'full'::text AS effective_access_level`;

function optionToOut(row: OptionRow): Record<string, unknown> {
  return {
    id: row.id, decision_case_id: row.decision_case_id, title: row.title, description: row.description,
    status: row.status, created_by_user_id: row.created_by_user_id, created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function criterionToOut(row: CriterionRow): Record<string, unknown> {
  return {
    id: row.id, decision_case_id: row.decision_case_id, name: row.name, weight: row.weight,
    created_by_user_id: row.created_by_user_id, created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function scoreToOut(row: ScoreRow): Record<string, unknown> {
  return {
    id: row.id, decision_case_id: row.decision_case_id, option_id: row.option_id, criterion_id: row.criterion_id,
    score: row.score, rationale: row.rationale, created_by_user_id: row.created_by_user_id,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(), updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function commitmentToOut(row: CommitmentRow): Record<string, unknown> {
  return {
    id: row.id, decision_case_id: row.decision_case_id, statement: row.statement,
    committed_by_user_id: row.committed_by_user_id, committed_at: dateIso(row.committed_at) ?? new Date(0).toISOString(),
    created_delivery_task_id: row.created_delivery_task_id,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(), updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

/**
 * Decision Domain. A Decision Case
 * references the Inquiry Threads that motivated it and, once a Commitment
 * is recorded, can create a Delivery Task — both are explicit reference
 * actions, never a copy of the source into this module's own tables.
 */
export class DecisionCaseService {
  constructor(private readonly pool: Queryable) {}

  /** Domain-owned content/aggregate admission, shared by execution and historical receipt replay. */
  async authorizeMutation(identity: SpaceUserIdentity, projectId: string, targets: {caseId?: string; sourceThreadIds?: string[]}): Promise<void> {
    const ids = [...new Set([targets.caseId, ...targets.sourceThreadIds ?? []].filter((id): id is string => !!id))].sort();
    if (ids.length) {
      await this.pool.query('SELECT id FROM space_objects WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE', [identity.spaceId,ids]);
      await this.pool.query('SELECT id FROM content_access_grants WHERE space_id=$1 AND resource_id=ANY($2::varchar[]) ORDER BY id FOR SHARE', [identity.spaceId,ids]);
    }
    for (const thread of targets.sourceThreadIds ?? []) await assertThreadReadable(this.pool,identity,projectId,thread,'change');
    if (targets.caseId) {
      await this.requireWritableCase(this.pool,identity,projectId,targets.caseId);
      await this.pool.query('SELECT object_id FROM decision_cases WHERE object_id=$1 AND space_id=$2 AND project_id=$3 FOR UPDATE', [targets.caseId,identity.spaceId,projectId]);
    }
  }

  async createCase(identity: SpaceUserIdentity, projectId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.pool, identity.spaceId, projectId, identity.userId);
    const title = requiredString(body.title, "title");
    const framing = optionalString(body.framing);
    const threadIds = Array.isArray(body.source_thread_ids)
      ? body.source_thread_ids.filter((v): v is string => typeof v === "string")
      : [];
    const now = new Date().toISOString();
    return withQueryableTransaction(this.pool, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const id = randomUUID();
      const object = buildSpaceObjectInsert({
        id,
        spaceId: identity.spaceId,
        objectType: "decision_case",
        title,
        ownerUserId: identity.userId,
        primaryProjectId: projectId,
        createdByUserId: identity.userId,
        createdAt: now,
      });
      await db.query(object.sql, object.params);
      await db.query(
        `INSERT INTO decision_cases (object_id, space_id, project_id, framing, status)
         VALUES ($1, $2, $3, $4, 'open')`,
        [id, identity.spaceId, projectId, framing],
      );
      for (const threadId of new Set(threadIds)) {
        // The Thread's own gate, not the Project's: a private Thread is its
        // owner's, and refusing as "not found" does not confirm it exists.
        await assertThreadReadable(db, identity, projectId, threadId, "change");
        // The link is an `object_relations` row. The relation has no attributes
        // of its own. Do not keep a domain join table for it.
        assertLinkTypeAllowed({
          linkType: "derived_from",
          fromObjectType: "decision_case",
          toObjectType: "inquiry_thread",
          via: "direct",
        });
        await db.query(
          `INSERT INTO object_relations
             (id, space_id, from_object_id, to_object_id, link_type, status, created_by_user_id, created_at, updated_at)
           VALUES ($1,$2,$3,$4,'derived_from','active',$5,$6,$6)
           ON CONFLICT (space_id, from_object_id, to_object_id, link_type) WHERE status = 'active' DO NOTHING`,
          [randomUUID(), identity.spaceId, id, threadId, identity.userId, now],
        );
      }
      const row = await db.query<CaseRow>(`SELECT ${CASE_COLUMNS}, ${WRITER_LEVEL_SQL} FROM ${CASE_FROM} WHERE c.object_id=$1 AND c.space_id=$2`, [id, identity.spaceId]);
      return caseToOut(row.rows[0]!);
    });
  }

  /**
   * The Cases of a Project the reader may read, newest first. `record: false` (a card showing a recorded read again)
   * records no B11 read; `recorded` (a card's display) records none for the Cases named, already recorded for it. The
   * body is the same.
   */
  async listCases(
    identity: SpaceUserIdentity, projectId: string, status?: string,
    { record = true, recorded }: { record?: boolean; recorded?: ReadonlySet<string> } = {},
  ): Promise<Record<string, unknown>[]> {
    await assertProjectReadable(this.pool, identity.spaceId, projectId, identity.userId);
    const params: unknown[] = [identity.spaceId, projectId];
    let clause = "";
    if (status) {
      if (!CASE_STATUSES.has(status)) throw new HttpError(422, `status must be one of: ${[...CASE_STATUSES].join(", ")}`);
      params.push(status);
      clause = " AND c.status = $3";
    }
    // Project membership is necessary but not sufficient. A Case is an
    // ontology object: the root's visibility decides who sees it, and a
    // `visibility` column nothing enforces is worse than none.
    params.push(identity.userId);
    const userParam = `$${params.length}`;
    const rows = await this.pool.query<CaseRow>(
      `SELECT ${CASE_COLUMNS}, ${caseLevelSql(userParam)} FROM ${CASE_FROM}
        WHERE c.space_id=$1 AND c.project_id=$2${clause}
          AND ${contentReadSql("space_object", "so", userParam)}
        ORDER BY so.created_at DESC`,
      params,
    );
    // The list serves each full-level Case's framing; those are the reads B11 records.
    if (record) {
      const served = rows.rows.filter((row) => !bodyWithheld(row.effective_access_level) && !recorded?.has(row.id));
      await auditCaseReads(this.pool, identity, served.map((row) => row.id), "list_read");
    }
    return rows.rows.map(caseToOut);
  }

  /** One Case as the reader may read it; `record: false` records no B11 read (`listCases`). */
  async getCase(identity: SpaceUserIdentity, projectId: string, caseId: string, { record = true }: { record?: boolean } = {}): Promise<Record<string, unknown>> {
    await assertProjectReadable(this.pool, identity.spaceId, projectId, identity.userId);
    const row = await this.requireCase(this.pool, identity.spaceId, projectId, caseId, identity.userId);
    const withheld = bodyWithheld(row.effective_access_level);
    const [sources, options, criteria, scores, commitments] = await Promise.all([
      // Only the source Threads this reader can reach: a Thread made private
      // or deleted after the Case referenced it stays out of the Case's view.
      this.pool.query<{ thread_id: string }>(
        `SELECT r.to_object_id AS thread_id
           FROM object_relations r
           JOIN inquiry_threads t ON t.object_id = r.to_object_id AND t.space_id = r.space_id
           JOIN space_objects so ON so.id = t.object_id AND so.space_id = t.space_id
          WHERE r.from_object_id=$1 AND r.space_id=$2 AND r.link_type='derived_from' AND r.status='active'
            AND t.project_id=$3 AND so.deleted_at IS NULL
            AND ${threadReadableSql("so", "$4", "read")}
          ORDER BY r.created_at ASC`,
        [caseId, identity.spaceId, projectId, identity.userId],
      ),
      withheld ? { rows: [] as OptionRow[] } : this.pool.query<OptionRow>(`SELECT * FROM decision_options WHERE decision_case_id=$1 AND space_id=$2 ORDER BY created_at ASC`, [caseId, identity.spaceId]),
      withheld ? { rows: [] as CriterionRow[] } : this.pool.query<CriterionRow>(`SELECT * FROM decision_criteria WHERE decision_case_id=$1 AND space_id=$2 ORDER BY created_at ASC`, [caseId, identity.spaceId]),
      withheld ? { rows: [] as ScoreRow[] } : this.pool.query<ScoreRow>(`SELECT * FROM decision_option_scores WHERE decision_case_id=$1 AND space_id=$2`, [caseId, identity.spaceId]),
      withheld ? { rows: [] as CommitmentRow[] } : this.pool.query<CommitmentRow>(`SELECT * FROM decision_commitments WHERE decision_case_id=$1 AND space_id=$2 ORDER BY created_at ASC`, [caseId, identity.spaceId]),
    ]);
    if (!withheld && record) await auditCaseReads(this.pool, identity, [caseId], "detail_read");
    return {
      ...caseToOut(row),
      source_thread_ids: sources.rows.map((r) => r.thread_id),
      options: options.rows.map(optionToOut),
      criteria: criteria.rows.map(criterionToOut),
      scores: scores.rows.map(scoreToOut),
      commitments: commitments.rows.map(commitmentToOut),
    };
  }

  /** The active `derived_from` relation tying a Case to each of these source Threads, by Thread id. */
  async sourceRelations(spaceId: string, caseId: string, threadIds: readonly string[]): Promise<Map<string, string>> {
    if (!threadIds.length) return new Map();
    const rows = await this.pool.query<{ id: string; to_object_id: string }>(
      `SELECT id, to_object_id FROM object_relations
        WHERE space_id=$1 AND from_object_id=$2 AND to_object_id=ANY($3::varchar[]) AND link_type='derived_from' AND status='active'`,
      [spaceId, caseId, [...threadIds]]);
    return new Map(rows.rows.map((row) => [row.to_object_id, row.id]));
  }

  async addOption(identity: SpaceUserIdentity, projectId: string, caseId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.pool, identity.spaceId, projectId, identity.userId);
    const title = requiredString(body.title, "title");
    const description = optionalString(body.description);
    const now = new Date().toISOString();
    return withQueryableTransaction(this.pool, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const decisionCase = await this.requireWritableCase(db, identity, projectId, caseId);
      if (decisionCase.status !== "open") throw new DecisionMutationError(409, "Options can only be added to an open Decision Case");
      const id = randomUUID();
      await db.query(
        `INSERT INTO decision_options (id, space_id, project_id, decision_case_id, title, description, status, created_by_user_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8)`,
        [id, identity.spaceId, projectId, caseId, title, description, identity.userId, now],
      );
      const row = await db.query<OptionRow>(`SELECT * FROM decision_options WHERE id=$1 AND space_id=$2`, [id, identity.spaceId]);
      return optionToOut(row.rows[0]!);
    });
  }

  async addCriterion(identity: SpaceUserIdentity, projectId: string, caseId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.pool, identity.spaceId, projectId, identity.userId);
    const name = requiredString(body.name, "name");
    const weight = typeof body.weight === "number" && Number.isInteger(body.weight) ? body.weight : 3;
    if (weight < 1 || weight > 5) throw new HttpError(422, "weight must be between 1 and 5");
    const now = new Date().toISOString();
    return withQueryableTransaction(this.pool, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const decisionCase = await this.requireWritableCase(db, identity, projectId, caseId);
      if (decisionCase.status !== "open") throw new DecisionMutationError(409, "Criteria can only be added to an open Decision Case");
      const id = randomUUID();
      await db.query(
        `INSERT INTO decision_criteria (id, space_id, project_id, decision_case_id, name, weight, created_by_user_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, identity.spaceId, projectId, caseId, name, weight, identity.userId, now],
      );
      const row = await db.query<CriterionRow>(`SELECT * FROM decision_criteria WHERE id=$1 AND space_id=$2`, [id, identity.spaceId]);
      return criterionToOut(row.rows[0]!);
    });
  }

  async scoreOption(identity: SpaceUserIdentity, projectId: string, caseId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.pool, identity.spaceId, projectId, identity.userId);
    const optionId = requiredString(body.option_id, "option_id");
    const criterionId = requiredString(body.criterion_id, "criterion_id");
    const score = body.score;
    if (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5) {
      throw new HttpError(422, "score must be an integer between 1 and 5");
    }
    const rationale = optionalString(body.rationale);
    const now = new Date().toISOString();
    return withQueryableTransaction(this.pool, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const decisionCase = await this.requireWritableCase(db, identity, projectId, caseId, true);
      if (decisionCase.status !== "open") throw new DecisionMutationError(409, "Options can only be scored in an open Decision Case");
      const option = await db.query(`SELECT id FROM decision_options WHERE id=$1 AND decision_case_id=$2 AND space_id=$3`, [optionId, caseId, identity.spaceId]);
      if (!option.rows[0]) throw new HttpError(404, "Option not found in this Decision Case");
      const criterion = await db.query(`SELECT id FROM decision_criteria WHERE id=$1 AND decision_case_id=$2 AND space_id=$3`, [criterionId, caseId, identity.spaceId]);
      if (!criterion.rows[0]) throw new HttpError(404, "Criterion not found in this Decision Case");
      const id = randomUUID();
      await db.query(
        `INSERT INTO decision_option_scores (id, space_id, decision_case_id, option_id, criterion_id, score, rationale, created_by_user_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
         ON CONFLICT (option_id, criterion_id) DO UPDATE SET score=$6, rationale=$7, updated_at=$9`,
        [id, identity.spaceId, caseId, optionId, criterionId, score, rationale, identity.userId, now],
      );
      const row = await db.query<ScoreRow>(`SELECT * FROM decision_option_scores WHERE option_id=$1 AND criterion_id=$2 AND space_id=$3`, [optionId, criterionId, identity.spaceId]);
      return scoreToOut(row.rows[0]!);
    });
  }

  async decide(identity: SpaceUserIdentity, projectId: string, caseId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.pool, identity.spaceId, projectId, identity.userId);
    const optionId = requiredString(body.option_id, "option_id");
    const now = new Date().toISOString();
    return withQueryableTransaction(this.pool, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      // Deciding is a mutation and the response carries the Case's content:
      // the read gate finds it, the write rule below decides who may change it.
      const lockedCase = await db.query<CaseRow>(
        `SELECT ${CASE_COLUMNS}, ${WRITER_LEVEL_SQL} FROM ${CASE_FROM}
          WHERE c.object_id=$1 AND c.space_id=$2 AND c.project_id=$3
            AND ${contentReadSql("space_object", "so", "$4")}
          FOR UPDATE OF c`,
        [caseId, identity.spaceId, projectId, identity.userId],
      );
      const decisionCase = lockedCase.rows[0];
      if (!decisionCase) throw new HttpError(404, "Decision Case not found");
      await assertWritableSpaceObject(db, identity, caseId, "Decision Case not found");
      if (decisionCase.status !== "open") throw new DecisionMutationError(409, `Decision Case already ${decisionCase.status}`);
      const option = await db.query<{ status: string }>(`SELECT status FROM decision_options WHERE id=$1 AND decision_case_id=$2 AND space_id=$3`, [optionId, caseId, identity.spaceId]);
      if (!option.rows[0]) throw new HttpError(404, "Option not found in this Decision Case");
      if (option.rows[0].status !== "active") throw new DecisionMutationError(409, "Only an active Option can be decided");
      await db.query(
        `UPDATE decision_cases SET status='decided', decided_option_id=$3, decided_at=$4, decided_by_user_id=$5
         WHERE object_id=$1 AND space_id=$2`,
        [caseId, identity.spaceId, optionId, now, identity.userId],
      );
      // The timestamp is on `space_objects` (B12D). A domain-only write leaves
      // it stale. Do not skip the root update.
      await db.query(
        `UPDATE space_objects SET updated_at=$1 WHERE id=$2 AND space_id=$3`,
        [now, caseId, identity.spaceId],
      );
      const row = await db.query<CaseRow>(`SELECT ${CASE_COLUMNS}, ${WRITER_LEVEL_SQL} FROM ${CASE_FROM} WHERE c.object_id=$1 AND c.space_id=$2`, [caseId, identity.spaceId]);
      return caseToOut(row.rows[0]!);
    });
  }

  async addCommitment(identity: SpaceUserIdentity, projectId: string, caseId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.pool, identity.spaceId, projectId, identity.userId);
    const statement = requiredString(body.statement, "statement");
    const now = new Date().toISOString();
    return withQueryableTransaction(this.pool, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      const decisionCase = await this.requireWritableCase(db, identity, projectId, caseId);
      if (decisionCase.status !== "decided") throw new DecisionMutationError(409, "A Commitment requires a decided Decision Case");
      const id = randomUUID();
      await db.query(
        `INSERT INTO decision_commitments (id, space_id, project_id, decision_case_id, statement, committed_by_user_id, committed_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7)`,
        [id, identity.spaceId, projectId, caseId, statement, identity.userId, now],
      );
      const row = await db.query<CommitmentRow>(`SELECT * FROM decision_commitments WHERE id=$1 AND space_id=$2`, [id, identity.spaceId]);
      return commitmentToOut(row.rows[0]!);
    });
  }

  /** Explicit, atomic confirmed Decision -> Delivery Task action. */
  async createDeliveryFromCommitment(
    identity: SpaceUserIdentity,
    projectId: string,
    caseId: string,
    commitmentId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await assertProjectWriter(this.pool, identity.spaceId, projectId, identity.userId);
    return withQueryableTransaction(this.pool, async (db) => {
      await lockActiveProjectForMutation(db, identity.spaceId, projectId);
      await this.requireWritableCase(db, identity, projectId, caseId);
      const commitment = await db.query<CommitmentRow>(
        `SELECT * FROM decision_commitments
          WHERE id=$1 AND decision_case_id=$2 AND project_id=$3 AND space_id=$4
          FOR UPDATE`,
        [commitmentId, caseId, projectId, identity.spaceId],
      );
      const row = commitment.rows[0];
      if (!row) throw new HttpError(404, "Commitment not found");
      if (row.created_delivery_task_id) throw new DecisionMutationError(409, "Delivery already created for this Commitment");

      const task = await new PgTaskRepository(this.pool).createTask(identity, {
        project_id: projectId,
        title: `Deliver: ${row.statement.slice(0, 120)}`,
        task_type: "delivery",
        visibility: "space_shared",
        description: optionalString(body.description),
        metadata_json: { source_decision_commitment_id: commitmentId, source_decision_case_id: caseId },
      }, db);

      const now = new Date().toISOString();
      await db.query(
        `UPDATE decision_commitments SET created_delivery_task_id=$3, updated_at=$4
          WHERE id=$1 AND space_id=$2`,
        [commitmentId, identity.spaceId, task.id, now],
      );
      return { commitment: { ...commitmentToOut(row), created_delivery_task_id: task.id }, task };
    });
  }

  /**
   * The single-Case lookup every read and mutation goes through. It applies the
   * object read gate, not just Project membership: the list already did, and a
   * visibility rule that holds for the list but not for a direct fetch is not a
   * rule. Mutations pass through it too — you should not be able to change what
   * you cannot see.
   */
  private async requireCase(
    db: Queryable,
    spaceId: string,
    projectId: string,
    caseId: string,
    viewerUserId: string,
    lock = false,
  ): Promise<CaseRow> {
    const row = await db.query<CaseRow>(
      `SELECT ${CASE_COLUMNS}, ${caseLevelSql("$4")} FROM ${CASE_FROM}
        WHERE c.object_id=$1 AND c.space_id=$2 AND c.project_id=$3
          AND ${contentReadSql("space_object", "so", "$4")}
          ${lock ? "FOR UPDATE OF c" : ""}`,
      [caseId, spaceId, projectId, viewerUserId],
    );
    if (!row.rows[0]) throw new HttpError(404, "Decision Case not found");
    return row.rows[0];
  }

  /**
   * Readable is not writable. Every Case mutation — execution, its admission
   * and historical receipt replay — goes through the one Knowledge write rule:
   * Project writer, the Case's owner unless it is `space_shared`, and `full`
   * access without oversight. A `selected_users` grantee, a summary-level
   * reader and an oversight admin read the Case; none of them change it.
   */
  private async requireWritableCase(db: Queryable, identity: SpaceUserIdentity, projectId: string, caseId: string, lock = false): Promise<CaseRow> {
    const row = await this.requireCase(db, identity.spaceId, projectId, caseId, identity.userId, lock);
    await assertWritableSpaceObject(db, identity, caseId, "Decision Case not found");
    return { ...row, effective_access_level: "full" };
  }
}

/**
 * B11: a Case body served to someone other than its owner is recorded before it
 * is released; owner reads are dropped by the audit itself. A failed audit
 * withholds the response rather than serving unrecorded content.
 */
async function auditCaseReads(db: Queryable, identity: SpaceUserIdentity, caseIds: string[], accessType: "detail_read" | "list_read"): Promise<void> {
  if (caseIds.length === 0) return;
  try {
    await new ContentAccessAuditService(db).recordReads({ spaceId: identity.spaceId, resourceType: "space_object", resourceIds: caseIds, viewerUserId: identity.userId, accessType });
  } catch (error) {
    throw contentAuditFailure(error);
  }
}
