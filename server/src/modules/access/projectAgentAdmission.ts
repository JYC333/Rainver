import type { Queryable } from "../routeUtils/common.js";

/**
 * Whether this Agent may start new work placed in this Project: it is on the
 * Project's Agent list, or it is the Project's own managed Assistant.
 */
export async function projectUsesAgent(db: Queryable, input: { spaceId: string; projectId: string; agentId: string; lock?: boolean }): Promise<boolean> {
  // `lock`: the admitting transaction holds the link, so a concurrent removal waits for it.
  if (input.lock) {
    const link = await db.query(
      `SELECT link.id FROM project_agent_links link
         JOIN agents a ON a.id = link.agent_id AND a.space_id = link.space_id
        WHERE link.space_id = $1 AND link.project_id = $2 AND link.agent_id = $3 AND link.status = 'active'
        FOR SHARE OF link`,
      [input.spaceId, input.projectId, input.agentId],
    );
    if (link.rows.length > 0) return true;
  }
  const result = await db.query(
    `SELECT 1 FROM agents a
      WHERE a.space_id = $1 AND a.id = $3
        AND (
          (a.agent_kind = 'system_assistant' AND a.project_id = $2)
          OR EXISTS (
            SELECT 1 FROM project_agent_links link
             WHERE link.space_id = a.space_id AND link.project_id = $2
               AND link.agent_id = a.id AND link.status = 'active'
          )
        )`,
    [input.spaceId, input.projectId, input.agentId],
  );
  return result.rows.length > 0;
}
