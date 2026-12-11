import type { Queryable } from "../routeUtils/common.js";
import { projectFolderReadAccessSql } from "./access.js";

/**
 * Which of `ids` — Project Folders a personal Assistant read delivered (`projects.folders`, `projects.folder`) — the
 * reader still reads through the Folder read gate the Project page uses (`projectFolderReadAccessSql`): the Folder
 * registered, its Project live and read by them. The release's final judgement and a continuation's share this
 * (`deliveredRootsUnreadable`), so a Folder unregistered since it was read is not given or kept.
 *
 * With `lock`, the Projects of those Folders and then the Folders themselves are held `FOR SHARE` in id order — the
 * order the formal unregister takes them (the Project `FOR UPDATE`, then the Folder): an unregister committed after a
 * REPEATABLE READ caller's snapshot fails the caller with 40001 (it reads again), and one committing later waits for
 * the caller's commit. The reader's Project membership stays pinned by the Team reader authority, as for every
 * Project read.
 */
export async function readableProjectFolders(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean,
): Promise<Set<string>> {
  const wanted = [...new Set(ids)].sort();
  if (!wanted.length) return new Set();
  if (lock) {
    await db.query(
      `SELECT p.id FROM projects p WHERE p.space_id=$1
          AND p.id IN (SELECT f.project_id FROM project_folders f WHERE f.space_id=$1 AND f.id=ANY($2::varchar[]))
        ORDER BY p.id FOR SHARE`, [spaceId, wanted]);
    await db.query("SELECT id FROM project_folders WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, wanted]);
  }
  const { rows } = await db.query<{ id: string }>(
    `SELECT folder.id FROM project_folders folder
      WHERE folder.space_id=$1 AND folder.id=ANY($2::varchar[])
        AND ${projectFolderReadAccessSql({ spaceExpr: "folder.space_id", projectFolderExpr: "folder.id", userExpr: "$3" })}`,
    [spaceId, wanted, userId]);
  return new Set(rows.map(row => row.id));
}
