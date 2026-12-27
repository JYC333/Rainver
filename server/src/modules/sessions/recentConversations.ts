import type { RecentConversationPage } from "@rainver/protocol";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { dateIso, listPageOf, listPageSql, withReadSnapshot, type ListPageRow, type Queryable } from "../routeUtils/common.js";
import { roomDirectorySql } from "./directorySql.js";
import { directSessionReadableSql } from "./releaseGate.js";
import { directPageColumns } from "./repository.js";

interface Row {
  id: string; room_id: string | null; project_id: string | null; project_name: string | null;
  title: string | null; activity: Date; notebook_chat: boolean | null; direct_agent_id: string | null;
}

/** One authorized, ordered window per Space. A saved address can also point
 * to a readable archived Project, but must never enumerate its neighbours. */
export function recentConversations(pool: Queryable, spaceId: string, userId: string,
  limit: number, offset: number, sessionId?: string): Promise<RecentConversationPage> {
  return withReadSnapshot(pool, async db => {
    const { fromRooms, visible, latestMessage } = roomDirectorySql();
    const list = `
      SELECT s.id, s.space_id, s.user_id, s.project_id, s.room_id, s.agent_id, s.title,
             p.name AS project_name, s.updated_at AS activity
      FROM sessions s
      LEFT JOIN projects p ON p.id=s.project_id AND p.space_id=s.space_id AND p.deleted_at IS NULL
        AND (p.status='active' OR $5::varchar IS NOT NULL)
      WHERE s.space_id=$1 AND ($5::varchar IS NULL OR s.id=$5) AND ${directSessionReadableSql("s", "$2")}
      UNION ALL
      SELECT s.id, s.space_id, s.user_id, s.project_id, s.room_id, s.agent_id, s.title,
             p.name AS project_name, COALESCE(last.created_at,s.created_at) AS activity
      ${fromRooms}
      JOIN projects p ON p.id=s.project_id AND p.space_id=s.space_id
        AND (p.status='active' OR $5::varchar IS NOT NULL)
      LEFT JOIN LATERAL (SELECT m.created_at ${latestMessage}) last ON true
      ${visible} AND ($5::varchar IS NULL OR s.id=$5)
        AND ${projectReadAccessSql("p.space_id", "p.id", "$2")}`;
    const page = listPageOf((await db.query<ListPageRow<Row>>(listPageSql({
      list, order: 'activity DESC, id COLLATE "C" ASC', versionKeys: ["id", "activity"],
      limit: "$3", offset: "$4", pageColumns: directPageColumns(),
    }), [spaceId, userId, limit, offset, sessionId ?? null])).rows);
    return {
      space_id: spaceId, user_id: userId, total: page.total, list_version: page.list_version,
      items: page.rows.map(row => ({
        id: row.id, title: row.title, room_id: row.room_id, project_id: row.project_id,
        project_name: row.project_name, activity: dateIso(row.activity)!,
        agent_id: row.notebook_chat ? null : row.direct_agent_id,
        notebook_chat: row.notebook_chat || undefined,
      })),
    };
  });
}
