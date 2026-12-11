import type { Queryable } from "../routeUtils/common.js";

/** Held after the writing Project's lock by callers that check or replace publications. */
export async function lockSpacePublicSummaryPublications(db: Queryable, spaceId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`project-public-summary-publications:${spaceId}`]);
}

type PublicSummaryCitationPublication = {
  project_id: string;
  id: string;
  source_draft_version: number;
  active: boolean;
};

export async function publicSummaryCitationPublications(db: Queryable, spaceId: string, projectIds: string[]) {
  const rows = projectIds.length ? (await db.query<PublicSummaryCitationPublication>(
    `SELECT pub.project_id, pub.id, pub.source_draft_version,
            (p.status = 'active' AND p.deleted_at IS NULL) AS active
       FROM project_public_summary_publications pub
       JOIN projects p ON p.id = pub.project_id AND p.space_id = pub.space_id
      WHERE pub.space_id = $1 AND pub.project_id = ANY($2::varchar[])`, [spaceId, [...new Set(projectIds)]],
  )).rows : [];
  return new Map(rows.map(row => [row.project_id, row]));
}
