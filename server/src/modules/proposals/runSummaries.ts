import { proposalReadSql } from '../access/contentAccessSql.js';
import type { Queryable } from '../routeUtils/common.js';
import type { ProposalSummaryRecord } from '../runs/runRepositoryTypes.js';

/**
 * The non-staged Proposals a finished Run created that this viewer can
 * read, with the same report-derived title withholding as the Proposal collection.
 */
export async function listRunProposalSummaries(
  db: Queryable,
  spaceId: string,
  runId: string,
  viewerUserId: string,
): Promise<ProposalSummaryRecord[]> {
  const result = await db.query<ProposalSummaryRecord & { payload_json: unknown }>(
    `SELECT proposal.id, proposal.space_id, proposal.proposal_type,
            proposal.status, proposal.title, proposal.visibility, proposal.payload_json,
            proposal.created_at, proposal.preview, proposal.urgency,
            proposal.review_deadline, proposal.expires_at,
            proposal.created_by_run_id
       FROM proposals proposal
       JOIN runs run
         ON run.id = proposal.created_by_run_id
        AND run.space_id = proposal.space_id
      WHERE proposal.space_id = $1
        AND proposal.created_by_run_id = $2
        AND proposal.status <> 'staged'
        AND run.status IN ('succeeded', 'failed', 'degraded', 'cancelled', 'orphaned')
        AND ${proposalReadSql("$3", "proposal")}
      ORDER BY proposal.created_at ASC, proposal.id ASC`,
    [spaceId, runId, viewerUserId],
  );
  if (result.rows.length === 0) return [];
  const { proposalDisplayWithheld, withheldProposalTitle } = await import("../retrieval/proposalReportRelease.js");
  const summaries: ProposalSummaryRecord[] = [];
  for (const { payload_json, ...summary } of result.rows) {
    if (await proposalDisplayWithheld(db, { spaceId, userId: viewerUserId }, {
      proposal_type: summary.proposal_type, payload_json,
    })) summary.title = withheldProposalTitle(summary.proposal_type);
    summaries.push(summary);
  }
  return summaries;
}
