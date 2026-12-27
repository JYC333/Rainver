import type { Queryable } from "../routeUtils/common.js";
import type { ReadObjectLineage } from "../retrieval/lineageReadTypes.js";

/**
 * Whether every one of `userIds` reads a Brief version's whole Source lineage
 * (`readableObjectLineage` on the `project_brief_version`), the condition for
 * a consumer outside the Brief browser — a reading context, a briefing, a
 * notification, a refinement prompt — to carry the Brief's text to them. An
 * empty audience reads nothing.
 */
export async function briefReadableWith(readableObjectLineage: ReadObjectLineage, db: Queryable, spaceId: string, briefId: string, userIds: readonly string[]): Promise<boolean> {
  if (!userIds.length) return false;
  for (const userId of [...new Set(userIds)].sort()) {
    const readable = await readableObjectLineage(db, { spaceId, userId }, [{ resource_type: "project_brief_version", id: briefId }]);
    if (!readable.has(`project_brief_version:${briefId}`)) return false;
  }
  return true;
}
