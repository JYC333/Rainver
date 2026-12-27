import { readableObjectLineage } from "../retrieval/objectSourceConnections.js";
import type { Queryable } from "../routeUtils/common.js";
import { briefReadableWith } from "./briefLineageAccess.js";

export function briefReadableByAll(db: Queryable, spaceId: string, briefId: string, userIds: readonly string[]): Promise<boolean> {
  return briefReadableWith(readableObjectLineage, db, spaceId, briefId, userIds);
}
