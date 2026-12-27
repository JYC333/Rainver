import { proposalToOut, type Queryable, type ProposalRow } from "./rowProjection.js";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { assertProjectInSpace } from "../projects/access.js";
import {CodePatchDecisionReceiptSchema, type ProposalOut, type ProposalPage } from "@rainver/protocol";
import { contentReadSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { numberValue } from "../routeUtils/values.js";

export type { Queryable, QueryResult, ProposalRow } from "./rowProjection.js";

export interface ProposalListFilters {
  status: string | null;
  proposalType?: string | null;
  proposalTypes?: string[];
  urgency?: string | null;
  expired?: boolean | null;
  projectId?: string | null;
  createdByRunId?: string | null;
  agentId?: string | null;
  limit: number;
  offset: number;
  now?: Date;
}

export class PgProposalRepository {
  constructor(private readonly db: Queryable) {}

  static fromConfig(config: ServerConfig): PgProposalRepository {
    if (!config.databaseUrl) {
      throw new Error("Proposal repository requires SERVER_DATABASE_URL");
    }
    return new PgProposalRepository(getDbPool(config.databaseUrl));
  }

  async listVisible(
    spaceId: string,
    userId: string,
    filters: ProposalListFilters,
  ): Promise<ProposalPage> {
    await assertProjectInSpace(this.db, spaceId, filters.projectId);
    const built = buildVisibleWhere(spaceId, userId, filters);
    const totalResult = await this.db.query<{ total: string | number }>(
      `SELECT count(p.id)::text AS total
         FROM proposals p
         LEFT JOIN runs run_for_instructed
           ON run_for_instructed.id = p.created_by_run_id
          AND run_for_instructed.space_id = $1
        ${built.whereSql}`,
      built.params,
    );

    const limitParam = built.params.length + 1;
    const offsetParam = built.params.length + 2;
    const rowsResult = await this.db.query<ProposalRow>(
      `${proposalSelectSql()}
         LEFT JOIN runs run_for_instructed
           ON run_for_instructed.id = p.created_by_run_id
          AND run_for_instructed.space_id = $1
         ${activeEgressApprovalJoinSql()}
        ${built.whereSql}
        ${proposalOrderSql()}
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...built.params, filters.limit, filters.offset],
    );
    const now = filters.now ?? new Date();
    const items: ProposalOut[] = [];
    for (const row of rowsResult.rows) items.push(await this.releaseReportFields(spaceId, userId, row, proposalToOut(row, now)));
    return {
      items,
      total: numberValue(totalResult.rows[0]?.total) ?? 0,
      limit: filters.limit,
      offset: filters.offset,
    };
  }

  /**
   * A report-derived Proposal (a review packet, or a child generated from
   * one) repeats its report's findings in its title, summary, rationale and
   * provenance. Those fields follow the report's current release closure
   * (`proposalReportWithheld`); a withheld one keeps its id, type, status and
   * decision fields with the type label as title. Visibility is unchanged.
   * A legacy definition Proposal, whose stored Brief may repeat an inherited
   * goal, follows its citations the same way (`proposalDisplayWithheld`).
   */
  private async releaseReportFields(spaceId: string, userId: string, row: ProposalRow, out: ProposalOut): Promise<ProposalOut> {
    const { proposalDisplayWithheld, withheldProposalTitle } = await import("../retrieval/proposalReportRelease.js");
    if (!await proposalDisplayWithheld(this.db, { spaceId, userId }, row)) return out;
    return {
      ...out,
      proposed_title: withheldProposalTitle(row.proposal_type),
      title_parts: null,
      proposed_content: "",
      rationale: "",
      provenance_entries: null,
      source_activity_id: null,
    };
  }

  async getVisible(
    spaceId: string,
    userId: string,
    proposalId: string,
    now: Date = new Date(),
  ): Promise<ProposalOut | null> {
    const result = await this.db.query<ProposalRow>(
      `${proposalSelectSql()}
         LEFT JOIN runs run_for_instructed
           ON run_for_instructed.id = p.created_by_run_id
          AND run_for_instructed.space_id = $1
         ${activeEgressApprovalJoinSql()}
        WHERE p.space_id = $1
          AND p.id = $2
          AND ${contentReadSql("proposal", "p", "$3")}
          AND ${roomRunReadAccessSql("p.created_by_run_id", "p.space_id", "$3")}`,
      [spaceId, proposalId, userId],
    );
    const row = result.rows[0];
    if(!row)return null;
    const out=await this.releaseReportFields(spaceId,userId,row,proposalToOut(row,now));
    if(row.proposal_type==='code_patch'){
      // File-effect receipts remain personal to the deciding user, just like Jobs.
      // The Proposal's canonical content/Room gate has already allowed this read.
      const decision=(await this.db.query(`SELECT id,proposal_id,phase,status,job_id,
        CASE WHEN error IS NULL THEN NULL ELSE 'code_patch_decision_'||status END AS error
        FROM code_patch_decisions WHERE space_id=$1 AND proposal_id=$2 AND user_id=$3
        ORDER BY created_at DESC,id DESC LIMIT 1`,[spaceId,proposalId,userId])).rows[0];
      if(decision)out.code_patch_decision=CodePatchDecisionReceiptSchema.parse(decision);
    }
    return out;
  }
}

/** The display-authorized Proposal on a caller's transaction, including its live release gate. */
export function readVisibleProposal(db: Queryable, spaceId: string, userId: string, proposalId: string): Promise<ProposalOut | null> {
  return new PgProposalRepository(db).getVisible(spaceId, userId, proposalId);
}

/**
 * Whether the Proposal detail reader would show this person the Proposal's
 * own title now: its content ACL and creating Run's Room (as `getVisible`),
 * then the release closure (`proposalDisplayWithheld`) that replaces a
 * report-derived or legacy definition title with its type label. Records no read.
 */
export async function proposalTitleReleased(db: Queryable, identity: { spaceId: string; userId: string }, proposalId: string): Promise<boolean> {
  const row = (await db.query<{ proposal_type: string; payload_json: unknown }>(
    `SELECT p.proposal_type, p.payload_json FROM proposals p
      WHERE p.space_id = $1 AND p.id = $2
        AND ${contentReadSql("proposal", "p", "$3")}
        AND ${roomRunReadAccessSql("p.created_by_run_id", "p.space_id", "$3")}`,
    [identity.spaceId, proposalId, identity.userId],
  )).rows[0];
  if (!row) return false;
  const { proposalDisplayWithheld } = await import("../retrieval/proposalReportRelease.js");
  return !await proposalDisplayWithheld(db, identity, row);
}

function buildVisibleWhere(
  spaceId: string,
  userId: string,
  filters: ProposalListFilters,
): { whereSql: string; params: unknown[] } {
  const params: unknown[] = [spaceId, userId];
  const clauses = [
    "p.space_id = $1",
    contentReadSql("proposal", "p", "$2"),
    roomRunReadAccessSql("p.created_by_run_id", "p.space_id", "$2"),
  ];
  const addParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (filters.projectId) clauses.push(`p.project_id = ${addParam(filters.projectId)}`);
  if (filters.createdByRunId) clauses.push(`p.created_by_run_id = ${addParam(filters.createdByRunId)}`);
  if (filters.agentId) {
    const ref = addParam(filters.agentId);
    clauses.push(`(p.created_by_agent_id = ${ref} OR (p.payload_json->>'agent_id') = ${ref})`);
  }
  if (filters.status) clauses.push(`p.status = ${addParam(filters.status)}`);
  if (filters.proposalType) clauses.push(`p.proposal_type = ${addParam(filters.proposalType)}`);
  if (filters.proposalTypes) clauses.push(`p.proposal_type = ANY(${addParam(filters.proposalTypes)}::text[])`);
  if (filters.urgency) clauses.push(`p.urgency = ${addParam(filters.urgency)}`);
  if (filters.expired !== null && filters.expired !== undefined) {
    const nowParam = addParam((filters.now ?? new Date()).toISOString());
    const expiredSql = `(p.status = 'pending' AND p.expires_at IS NOT NULL AND p.expires_at < ${nowParam}::timestamptz)`;
    clauses.push(filters.expired ? expiredSql : `NOT ${expiredSql}`);
  }

  return { whereSql: `WHERE ${clauses.join("\n          AND ")}`, params };
}

function proposalSelectSql(): string {
  return `SELECT p.id,
                 p.space_id,
                 p.created_by_user_id,
                 p.owner_user_id,
                 p.project_folder_id,
                 p.created_by_run_id,
                 p.proposal_type,
                 p.status,
                 p.risk_level,
                 p.urgency,
                 p.preview,
                 p.title,
                 p.payload_json,
                 p.rationale,
                 p.visibility,
                 p.access_level,
                 p.review_deadline,
                 p.expires_at,
                 p.created_at,
                 p.reviewed_at,
                 p.project_id,
                 active_egress_approval.id AS egress_approval_id,
                 active_egress_approval.status AS egress_approval_status
            FROM proposals p`;
}

function activeEgressApprovalJoinSql(): string {
  return `LEFT JOIN LATERAL (
           SELECT pa.id, pa.status
             FROM proposal_approvals pa
            WHERE pa.proposal_id = p.id
              AND pa.approval_type = 'egress_granting_user'
              AND pa.status = 'approved'
              AND pa.revoked_at IS NULL
              AND (
                p.payload_json->>'requires_approval_type' IS DISTINCT FROM 'egress_content_owner'
                OR CASE
                  WHEN jsonb_typeof(p.payload_json->'required_egress_approver_user_ids') = 'array'
                    AND jsonb_array_length(p.payload_json->'required_egress_approver_user_ids') > 0
                  THEN NOT EXISTS (
                    SELECT 1
                      FROM jsonb_array_elements_text(p.payload_json->'required_egress_approver_user_ids') required(user_id)
                     WHERE NOT EXISTS (
                       SELECT 1 FROM proposal_approvals owner_approval
                        WHERE owner_approval.proposal_id = p.id
                          AND owner_approval.approval_type = 'egress_granting_user'
                          AND owner_approval.approver_user_id = required.user_id
                          AND owner_approval.grant_id IS NULL
                          AND owner_approval.status = 'approved'
                          AND owner_approval.revoked_at IS NULL
                     )
                  )
                  ELSE false
                END
              )
            ORDER BY pa.created_at DESC
            LIMIT 1
         ) active_egress_approval ON true`;
}

function proposalOrderSql(): string {
  return `ORDER BY CASE
             WHEN p.urgency = 'critical' THEN 4
             WHEN p.urgency = 'high' THEN 3
             WHEN p.urgency = 'normal' THEN 2
             WHEN p.urgency = 'low' THEN 1
             ELSE 0
           END DESC,
           p.review_deadline ASC NULLS LAST,
           p.expires_at ASC NULLS LAST,
           p.created_at DESC,
           -- A unique last key: a packet's children share every key above to
           -- the millisecond, and OFFSET pages over an undefined order repeat
           -- one row and skip another.
           p.id DESC`;
}
