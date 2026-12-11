import type { Queryable } from "../routeUtils/common.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";

/**
 * Whether the person named by `userExpr` reads the Task `alias` (a `tasks` row) as the browser's Task reads do
 * (`getVisibleTaskRow`: `GET /api/v1/tasks/:taskId`, its work view and history): a live Task the canonical content
 * ACL admits — Space membership, its Project, its visibility and the person's own grant. Summary-level Tasks pass, as
 * they do there.
 */
export function taskReadableSql(alias: string, userExpr: string, options?: { includeOversight?: false }): string {
  return `${alias}.deleted_at IS NULL AND ${contentReadSql("task", alias, userExpr, options)}`;
}

/**
 * The reader's hold on a Task: the level the canonical ACL serves it at and its generation — the Task's own read-policy
 * revision (`tasks.access_revision`) with that of the reader's own grant on it.
 */
export interface TaskHold { level: "full" | "summary"; generation: string }

/**
 * The reader's current hold on these Tasks, by id: each live Task the canonical content ACL admits
 * (`taskReadableSql`), at the level it serves (`contentAccessLevelSql`, as `getVisibleTaskRow`'s full reads judge it)
 * and its generation: the Task's own read-policy revision (`tasks.access_revision`, advanced on any change of its
 * Space, Project, Folder, owner, visibility, access level or deletion) and the reader's own active grant on it (its row
 * and `access_revision`, or `-`). A revocation and re-grant since is seen, and so is a share withdrawn and restored, or
 * a deletion undone, for a reader who reads the Task through its sharing and holds no grant row of their own. The release's final judgement and a retained context's continuation (at queueing, at
 * bind and for history) share this (`personalSourceRelease`: every Task a delivered row was served through, at the
 * level its read needed).
 *
 * With `lock`, the Tasks and then the reader's grant rows on them are held `FOR SHARE` in id order first, and only
 * then judged, in a later statement: an access-policy change (`content.access.update` takes the Task `FOR UPDATE`,
 * updates it, then revokes and writes its grants) committed before the lock is seen by that statement even in a
 * READ COMMITTED transaction (the queue and the Host bind), whose single statement would otherwise judge the grant
 * as of its own start after waiting for the Task; one committing later waits for the caller. A REPEATABLE READ caller
 * whose snapshot predates such a change fails with 40001 at the lock and reads again.
 */
export async function taskReadHolds(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Map<string, TaskHold>> {
  const tasks = [...new Set(ids)].sort();
  if (!tasks.length) return new Map();
  if (lock) {
    await db.query("SELECT id FROM tasks WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, tasks]);
    await db.query(
      `SELECT id FROM content_access_grants WHERE space_id=$1 AND resource_type='task' AND resource_id=ANY($2::varchar[])
          AND grantee_user_id=$3 ORDER BY id FOR SHARE`, [spaceId, tasks, userId]);
  }
  const { rows } = await db.query<{ id: string; level: string; generation: string }>(
    `SELECT t.id, ${contentAccessLevelSql({ definition: contentResourceDefinition("task")!, alias: "t", userExpr: "$3" })} AS level,
            't' || t.access_revision::text || ':' || COALESCE((SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
                       WHERE g.space_id=t.space_id AND g.resource_type='task' AND g.resource_id=t.id AND g.grantee_user_id=$3
                         AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') AS generation
       FROM tasks t WHERE t.space_id=$1 AND t.id=ANY($2::varchar[]) AND ${taskReadableSql("t", "$3")} ORDER BY t.id`,
    [spaceId, tasks, userId]);
  return new Map(rows.map(row => [row.id, { level: row.level === "full" ? "full" : "summary", generation: row.generation }]));
}

/**
 * Which delivered Tasks (`task` roots: `tasks.get`, the work view and history, a Board's cards) the reader still reads
 * through that same gate (`taskReadHolds`), at any level: a Task whose grant was revoked, made private, moved out of
 * reach or deleted since it was read is neither given nor kept, while the Space and its Projects stay readable. With
 * `lock`, held and judged as `taskReadHolds` does.
 */
export async function readableTaskIds(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Set<string>> {
  return new Set((await taskReadHolds(db, spaceId, userId, ids, lock)).keys());
}
