import type { Queryable } from "../routeUtils/common.js";

/** Something a person just allowed may let records in: the next look at this Project (`upkeep.ts`) is due at once. */
export async function requestUpkeep(db: Queryable, spaceId: string, projectId: string): Promise<void> {
  await db.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=NULL WHERE space_id=$1 AND project_id=$2`, [spaceId, projectId]);
}
