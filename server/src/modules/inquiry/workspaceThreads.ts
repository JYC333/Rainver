import { escapeLikePattern, HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { assertProjectReadable } from "../projects/access.js";
import { threadReadableSql } from "./threadAccess.js";

export const WORKSPACE_THREAD_PAGE = 50;
const STATUSES = new Set(["active", "history", "all"]);

/**
 * One page of a Project's problem work list, by Thread id after `after`: the
 * Threads the reader may read (`read`), each statement cut at 500 characters
 * and its current judgment (300) only where they may read its content.
 * `limit` rows, 1–50 (50 by default). A repeated `q` (`?q=a&q=b`, parsed as an
 * array) is searched as its string form (`a,b`), as the route always did.
 */
export async function listWorkspaceThreads(
  db: Queryable,
  identity: SpaceUserIdentity,
  project: string,
  input: { status?: string; after?: string; q?: unknown; limit?: number },
) {
  await assertProjectReadable(db, identity.spaceId, project, identity.userId);
  const status = input.status ?? "active";
  if (!STATUSES.has(status)) throw new HttpError(422, "Invalid problem filter");
  const limit = input.limit ?? WORKSPACE_THREAD_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > WORKSPACE_THREAD_PAGE) throw new HttpError(422, `limit must be 1..${WORKSPACE_THREAD_PAGE}`);
  const rows = await db.query<{ id: string }>(
    `SELECT t.object_id AS id,t.kind,left(t.statement,500) AS statement,length(t.statement)>500 AS statement_truncated,t.lifecycle_status,t.attention_state,so.updated_at,
            CASE WHEN ${threadReadableSql("so", "$3", "read_content")} THEN left(COALESCE(qs.current_answer_summary,hs.proposed_claim),300) ELSE NULL END AS judgment
       FROM inquiry_threads t JOIN space_objects so ON so.id=t.object_id AND so.space_id=t.space_id
       LEFT JOIN inquiry_question_states qs ON qs.thread_id=t.object_id LEFT JOIN inquiry_hypothesis_states hs ON hs.thread_id=t.object_id
      WHERE t.space_id=$1 AND t.project_id=$2 AND ${threadReadableSql("so", "$3", "read")}
        AND ($4='all' OR ($4='active' AND t.lifecycle_status='active') OR ($4='history' AND t.lifecycle_status<>'active'))
        AND ($5::varchar IS NULL OR t.object_id>$5) AND t.statement ILIKE $6 ESCAPE '\\'
      ORDER BY t.object_id LIMIT $7`,
    [identity.spaceId, project, identity.userId, status, input.after ?? null, "%" + escapeLikePattern(String(input.q ?? "").slice(0, 200)) + "%", limit + 1],
  );
  return { items: rows.rows.slice(0, limit), next_cursor: rows.rows.length > limit ? rows.rows[limit - 1]!.id : null };
}
