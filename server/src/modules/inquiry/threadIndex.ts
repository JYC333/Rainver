import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { embedAfterEdit } from "../retrieval/embedding/afterEdit.js";
import { RetrievalProjectionService } from "../retrieval/projectionService.js";
import { inquiryRetrievalRegistry } from "./retrievalAdapter.js";

/** Indexes the Threads a person's command changed, in that command's transaction. */
export async function reindexThreads(db: Queryable, identity: SpaceUserIdentity, ...threadIds: string[]): Promise<void> {
  const indexed = await new RetrievalProjectionService(db, inquiryRetrievalRegistry)
    .reindexTogether(identity.spaceId, threadIds.map(objectId => ({ objectType: "inquiry_thread", objectId })));
  await embedAfterEdit(db, identity.spaceId, identity.userId, "inquiry_edit", indexed);
}
