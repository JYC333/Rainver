import type { Queryable } from "../routeUtils/common.js";

export async function listReadableSpaces(db: Queryable, userId: string, ids: string[] | null = null, limit: number | null = null) {
  return (await db.query<{ id: string; name: string }>(
    `SELECT s.id,s.name FROM spaces s
       JOIN space_memberships m ON m.space_id=s.id AND m.user_id=$1 AND m.status='active'
       JOIN users person ON person.id=m.user_id AND person.status='active'
       WHERE ($2::varchar[] IS NULL OR s.id=ANY($2))
       ORDER BY s.name,s.id LIMIT $3`,
    [userId, ids, limit],
  )).rows;
}
