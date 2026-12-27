import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { contentAccessLevelSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { writableProjectIds } from "../projects/access.js";

/**
 * The one write check for a Knowledge space object — a note, a source, and
 * anything else that hangs off `space_objects`.
 *
 * Readable is not writable. A `selected_users` grant and the oversight branch
 * both hand out *reading*. Do not gate a mutation on the read predicate
 * alone. A grantee could rewrite the owner's note, and an admin could
 * rewrite a member's. Two terms decide it:
 *
 * - anything but `space_shared` belongs to its owner, who is the only person
 *   who may change it. `space_shared` stays collaboratively writable. Key on
 *   visibility rather than on `owner_user_id`, which a shared object may also carry;
 * - a Project-bound object additionally needs writer authority in that Project,
 *   because a Project share widens read scope only;
 * - a reader who is served this object at `summary` may not write it. The body
 *   is withheld from them; letting them replace it would cross the same
 *   content boundary from the other side. Oversight is excluded from
 *   that level: supervising a member's note is reading, and an admin computing
 *   `full` through oversight must not thereby become its writer.
 *
 * Deleted rows are deliberately *not* excluded: the read gate does not exclude
 * them either, and a write check that disagreed would make `deleteNote`
 * non-idempotent and refuse a rollback of a deleted note.
 *
 * The rule is one; how it is *spelled* depends on what the caller has already
 * told this person. A surface that refused before saying the object exists
 * answers 404, so a denial cannot be read as "it is there, you may not have
 * it". A surface that already returned the object to them — every placement
 * and relocation path reads it first — answers 403,
 * because hiding what they are looking at tells them nothing and loses the
 * reason.
 */
export async function assertWritableSpaceObject(
  db: Queryable,
  identity: SpaceUserIdentity,
  objectId: string,
  notFoundMessage: string,
  /** 403 only where the caller has already been shown the object. */
  refusalStatus: 403 | 404 = 404,
): Promise<void> {
  const writable = (await spaceObjectWriteDecisions(db, identity, [objectId])).get(objectId);
  if (!writable) throw new HttpError(writable === undefined ? 404 : refusalStatus, notFoundMessage);
}

/** The write check above for each of many objects of one Space at once: false where refused, absent where there is no such object. */
export async function spaceObjectWriteDecisions(
  db: Queryable, identity: SpaceUserIdentity, objectIds: readonly string[],
): Promise<Map<string, boolean>> {
  if (!objectIds.length) return new Map();
  const definition = contentResourceDefinition("space_object");
  if (!definition) throw new Error("space_object content resource is not registered");
  const { rows } = await db.query<{
    id: string;
    visibility: string;
    owner_user_id: string | null;
    primary_project_id: string | null;
    effective_access_level: string;
  }>(
    `SELECT so.id, so.visibility, so.owner_user_id, so.primary_project_id,
            ${contentAccessLevelSql({ definition, alias: "so", userExpr: "$3", includeOversight: false })} AS effective_access_level
       FROM space_objects so
      WHERE so.id = ANY($1::varchar[]) AND so.space_id = $2`,
    [[...objectIds], identity.spaceId, identity.userId],
  );
  const admitted = rows.filter(object => object.owner_user_id === identity.userId
    || (object.visibility === "space_shared" && object.effective_access_level === "full"));
  const projects = await writableProjectIds(db, identity.spaceId, identity.userId,
    admitted.flatMap(object => object.primary_project_id ? [object.primary_project_id] : []));
  const writable = new Set(admitted.filter(object => !object.primary_project_id || projects.has(object.primary_project_id)).map(object => object.id));
  return new Map(rows.map(object => [object.id, writable.has(object.id)]));
}
