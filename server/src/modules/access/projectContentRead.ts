import type { Queryable } from "../routeUtils/common.js";

/**
 * Concrete project read gate used by project-scoped private data.
 *
 * Public project metadata and approved public summaries have their own broader
 * space-scoped read surfaces. This gate is for content that should follow the
 * project_members ACL: personal-space projects are readable by the sole member;
 * shared-space projects are readable by the project owner or an active project
 * member, including viewer.
 */
export async function canReadProject(
  db: Queryable,
  spaceId: string,
  projectId: string,
  userId: string,
): Promise<boolean> {
  const project = await db.query<{ owner_user_id: string | null }>(
    `SELECT owner_user_id
       FROM projects
      WHERE id = $1
        AND space_id = $2
        AND deleted_at IS NULL`,
    [projectId, spaceId],
  );
  const row = project.rows[0];
  if (!row) return false;

  const space = await db.query<{ type: string }>(
    `SELECT type FROM spaces WHERE id = $1`,
    [spaceId],
  );
  if (space.rows[0]?.type === "personal") return true;

  if (row.owner_user_id && row.owner_user_id === userId) return true;

  const member = await db.query<{ one: number }>(
    `SELECT 1 AS one
       FROM project_members
      WHERE space_id = $1
        AND project_id = $2
        AND user_id = $3
        AND status = 'active'
      LIMIT 1`,
    [spaceId, projectId, userId],
  );
  return member.rows.length > 0;
}
