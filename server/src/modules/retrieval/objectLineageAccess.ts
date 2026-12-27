import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import type { ReadInternalOrigins } from "./lineageReadTypes.js";
import { objectSourceLineage, sourcedObjectKey, type ObjectSourceLineage, type SourcedObjectRef } from "./objectLineageRead.js";
import { noteCaptureReadableTargets, readableSourceConnectionIds } from "./sourcePolicy.js";

/**
 * The keys of `refs` whose whole Source lineage the person reads now: every
 * connection by its consent (`readableSourceConnectionIds`: live, and the
 * person its owner, a named reader or an admitted admin) and every Note on
 * the way by its own lineage gate. An object whose lineage cannot be
 * verified is not readable. Browser routes and cards share this with the
 * model channel's lineage, so the two never disagree about where a row's
 * text came from.
 */
export async function readableObjectLineageWith(
  readableInternalOrigins: ReadInternalOrigins,
  db: Queryable, identity: SpaceUserIdentity, refs: readonly SourcedObjectRef[],
  /** `includeOversight: false`: each internal origin judged as the person alone (`readableInternalOrigins`). */
  options: { includeOversight?: boolean } = {},
): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const lineage = [...await objectSourceLineage(db, identity.spaceId, refs)];
  const readable = await readableLineagesWith(readableInternalOrigins, db, identity, lineage.map(([, value]) => value), options);
  return new Set(lineage.filter((_, index) => readable[index]).map(([key]) => key));
}

/**
 * Whether the person reads each lineage already resolved ({@link
 * readableObjectLineageWith}'s rule), in order; a `null` lineage is not readable.
 */
export async function readableLineagesWith(
  readableInternalOrigins: ReadInternalOrigins,
  db: Queryable, identity: SpaceUserIdentity, lineages: readonly (ObjectSourceLineage | null)[], options: { includeOversight?: boolean } = {},
): Promise<boolean[]> {
  const found = lineages.filter((value): value is ObjectSourceLineage => !!value);
  const context = { viewerUserId: identity.userId, ...options };
  const connections = await readableSourceConnectionIds(db, identity.spaceId, [...new Set(found.flatMap(value => value.connections))], context);
  const notes = await noteCaptureReadableTargets(db, identity.spaceId, "note", [...new Set(found.flatMap(value => value.notes))], context);
  const origins = await readableInternalOrigins(db, identity, found.flatMap(value => value.internalOrigins ?? []), options);
  return lineages.map(value => !!value
    && (value.internalOrigins ?? []).every(ref => origins.has(sourcedObjectKey(ref)))
    && value.connections.every(id => connections.has(id)) && value.notes.every(id => notes.has(id)));
}
