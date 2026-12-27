import { workspaceChangesForRuns } from "../../src/modules/projectFolders/workspaceReadModel.js";
import type { Queryable } from "../../src/modules/routeUtils/common.js";

/** The batches one Run carries for this reader, as its detail shows them: a set of one. */
export async function workspaceChangesForRun(db: Queryable, run: { id: string; space_id: string }, userId: string) {
  return (await workspaceChangesForRuns(db, run.space_id, [run.id], userId))(run.id);
}
