import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import type { ContentAccessDecision } from "./contentAccessTypes.js";
import type { ArtifactReleaseCheck, ContentReadOptions } from "./artifactContentDecision.js";
import { contentRowDecision } from "./contentRowAccess.js";

export { contentOwnerFromDb } from "./contentRowAccess.js";
export type { ArtifactReleaseCheck, ContentReadOptions } from "./artifactContentDecision.js";

export type DecideContent = (
  db: Queryable, identity: SpaceUserIdentity, resourceType: string, resourceId: string, options: ContentReadOptions,
) => Promise<ContentAccessDecision>;

export type DecideContentWithRelease = (
  check: ArtifactReleaseCheck, db: Queryable, identity: SpaceUserIdentity, resourceType: string, resourceId: string, options: ContentReadOptions
) => Promise<ContentAccessDecision>;

/** Use person-only authority for content that will be shown to another audience. */
export async function contentDecisionFromDb(
  db: Queryable, identity: SpaceUserIdentity, type: string, id: string, options: ContentReadOptions = {},
): Promise<ContentAccessDecision> {
  return type === "artifact"
    ? requireDatabaseReadAuthority(db).content(db, identity, type, id, options)
    : contentRowDecision(db, identity, type, id, options);
}

export const decideContentWithArtifactRelease: DecideContentWithRelease = async (check, db, identity, type, id, options) =>
  type === "artifact"
    ? requireDatabaseReadAuthority(db).contentWithRelease(check, db, identity, type, id, options)
    : contentRowDecision(db, identity, type, id, options);
