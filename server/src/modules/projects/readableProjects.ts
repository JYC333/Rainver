import type { Queryable } from "../routeUtils/common.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";

export async function listReadableProjects(db: Queryable, userId: string, ids: string[] | null = null, limit: number | null = null, spaceId: string | null = null, includeArchived = false) {
  return (await db.query<{ id: string; space_id: string; name: string; space_name: string; status: "active" | "archived" }>(
    `SELECT p.id,p.space_id,p.name,s.name AS space_name,p.status FROM projects p JOIN spaces s ON s.id=p.space_id
      JOIN space_memberships member ON member.space_id=s.id AND member.user_id=$1 AND member.status='active'
      JOIN users person ON person.id=member.user_id AND person.status='active'
      WHERE (p.status='active' OR ($5 AND p.status='archived')) AND p.deleted_at IS NULL
        AND ($2::varchar[] IS NULL OR p.id=ANY($2))
        AND ($4::varchar IS NULL OR s.id=$4)
        AND ${projectReadAccessSql("p.space_id", "p.id", "$1")}
      ORDER BY p.updated_at DESC,s.name,p.name,p.id LIMIT $3`, [userId, ids, limit, spaceId, includeArchived],
  )).rows;
}
