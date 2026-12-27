import {HttpError} from '../routeUtils/common.js';
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { applyContentReadGuard, contentRowAccess, contentRowDecision } from "./contentRowAccess.js";
import type { ContentAccessDecision } from "./contentAccessTypes.js";

export type ContentReadOptions = { includeOversight?: boolean };

export type ArtifactReleaseCheck = (
  db: Queryable,
  identity: SpaceUserIdentity,
  artifact: { id: string; artifact_type: string; metadata_json: unknown },
  auditReason: null,
  options: ContentReadOptions,
) => Promise<boolean>;

/** Decide a descendant using the release check from the active traversal. */
export async function decideContentWithArtifactRelease(
  assertResearchArtifactReadable: typeof import("../projectResearch/reportAccess.js").assertResearchArtifactReadable,
  artifactWithheld: ArtifactReleaseCheck,
  db: Queryable,
  identity: SpaceUserIdentity,
  resourceType: string,
  resourceId: string,
  options: ContentReadOptions,
): Promise<ContentAccessDecision> {
  if (resourceType !== "artifact") return contentRowDecision(db, identity, resourceType, resourceId, options);
  const includeOversight = options.includeOversight;
  const row = await contentRowAccess(db, identity, resourceType, resourceId, includeOversight);
  if (row) {
    try {
      await assertResearchArtifactReadable(db, identity, resourceId, includeOversight === false ? { includeOversight: false } : {});
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404) return "deny";
      throw error;
    }
    // Retrieval-derived and persisted reports recheck contributing refs without recording a read.
    const derived = (await db.query<Parameters<ArtifactReleaseCheck>[2]>(
      "SELECT id,artifact_type,metadata_json FROM artifacts WHERE space_id=$1 AND id=$2",
      [identity.spaceId, resourceId],
    )).rows[0];
    if (derived && await artifactWithheld(db, identity, derived, null, options)) return "deny";
  }
  return applyContentReadGuard(db, identity, resourceType, resourceId, row?.effective_access_level);
}
