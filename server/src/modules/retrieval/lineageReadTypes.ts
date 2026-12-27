import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import type { InternalOrigin } from "../sources/internalOriginAccess.js";
import type { SourcedObjectRef } from "./objectLineageRead.js";
import type { LineageReleaseRecipient, LineageWithheld } from "./lineageReleaseAccess.js";

export type LineageReadOptions = { includeOversight?: boolean };

export type ReadInternalOrigins = (
  db: Queryable, identity: SpaceUserIdentity, origins: readonly InternalOrigin[], options?: LineageReadOptions,
) => Promise<Set<string>>;

export type ReadObjectLineage = (
  db: Queryable, identity: SpaceUserIdentity, refs: readonly SourcedObjectRef[], options?: LineageReadOptions,
) => Promise<Set<string>>;

export type ReleaseObjectLineage = (
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[], recipient: LineageReleaseRecipient,
) => Promise<Map<string, LineageWithheld | null>>;
