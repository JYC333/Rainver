import { readableObjectLineage } from "../retrieval/objectSourceConnections.js";
import { unreadableOriginCandidatesWith, unreadableOriginCopiesWith } from "./normalizedSourceReadAccess.js";

export { itemHasInternalOriginSql, evidenceNeedsOriginCheckSql } from "./normalizedSourceReadAccess.js";
export const unreadableOriginCandidates = unreadableOriginCandidatesWith.bind(null, readableObjectLineage);
export const unreadableOriginCopies = unreadableOriginCopiesWith.bind(null, readableObjectLineage);
