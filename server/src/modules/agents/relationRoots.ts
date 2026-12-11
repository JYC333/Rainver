import type { Queryable } from "../routeUtils/common.js";
import { directContentRootGrants } from "./directContentRoots.js";
import { readableRelationRows } from "../knowledge/relationAccess.js";
import type { ObjectRelationRow } from "../knowledge/knowledgeRepositoryRows.js";

interface RelationRow {
  id: string; status: string; from_object_id: string; to_object_id: string;
  source_claim_id: string | null; source_object_id: string | null;
}

/** Every object a relation names, in a fixed order: its ends, then the claim and the object it was drawn from. */
const named = (row: RelationRow) => [row.from_object_id, row.to_object_id, row.source_claim_id, row.source_object_id];

/**
 * The reader's current hold on object relations a row delivered with what their writer recorded about the tie (an
 * affiliation's role, title and dates, `relations.affiliations`), by the relation's own formal read
 * (`knowledge/relationAccess.ts`: its metadata only to a reader who reads every object it names in full): the relation
 * still active, and both ends and the claim or object it was drawn from each read in full through its own formal gate
 * as the person alone (`directContentRootGrants`). Its generation is the relation's state — status, ends and sources —
 * with each named object's generation (its `access_revision`, the reader's grant row and the Project shares), so the
 * tie ended or archived, or any named object demoted, revoked, or revoked and granted again, stops a continuation. A
 * relation no longer found, or whose named objects moved between its discovery and its lock, is not held. With `lock`
 * the named objects and any other delivered Space-object roots are locked together in id order, like the roots of
 * an incoming Note link. Their grants and shares are held before taking the relation rows `FOR SHARE` in id order.
 * A relation whose ends are both held but whose claim or object it was drawn from is not is held at summary level —
 * the tie itself, as the browser's edge reads serve it (an Academic author or citation row), never its metadata — its
 * generation naming that source as missing (`-`), so the source granted since is a new generation too.
 */
export async function relationRootGrants(
  db: Queryable, spaceId: string, userId: string, ids: readonly string[], lock: boolean, objectIds: readonly string[] = [],
) {
  const wanted = [...new Set(ids)].sort();
  const held = new Map<string, { level: "full" | "summary"; generation: string }>();
  const read = async (share: boolean) => (await db.query<RelationRow>(
    `SELECT id, status, from_object_id, to_object_id, source_claim_id, source_object_id FROM object_relations
      WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id${share ? " FOR SHARE" : ""}`, [spaceId, wanted])).rows;
  const before = wanted.length ? await read(false) : [];
  const objects = await directContentRootGrants(db, spaceId, userId, "space_object",
    [...objectIds, ...before.flatMap(row => named(row).filter((id): id is string => !!id))], lock);
  const discovered = new Map(before.map(row => [row.id, JSON.stringify(named(row))]));
  for (const row of lock && before.length ? await read(true) : before) {
    if (row.status !== "active" || discovered.get(row.id) !== JSON.stringify(named(row))) continue;
    const grants = named(row).filter((id): id is string => !!id).map(id => objects.get(id));
    // Both ends first (`named`'s order): a tie between objects the reader cannot both read is not held at all.
    if (!grants[0] || !grants[1]) continue;
    held.set(row.id, {
      level: grants.every(grant => grant?.level === "full") ? "full" : "summary",
      generation: JSON.stringify([row.status, ...named(row), ...grants.map(grant => grant?.generation ?? "-")]),
    });
  }
  return { objects, relations: held };
}

type Reader = { spaceId: string; userId: string };

/** The Space objects among `ids` the reader holds in full through their own formal gate, as the person alone. */
export async function spaceObjectsHeldInFull(db: Queryable, reader: Reader, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const held = await directContentRootGrants(db, reader.spaceId, reader.userId, "space_object", ids, false);
  return new Set([...held].filter(([, grant]) => grant.level === "full").map(([id]) => id));
}

/**
 * The object relations among `ids` whose metadata a model may be given as the person alone: Knowledge's own relation
 * read would serve it (`readableRelationRows`: both ends and the claim or object it was drawn from read in full, and
 * the lineage the relation carries readable), and the reader holds the relation in full through its own gate
 * (`relationRootGrants`, where its delivery is pinned).
 */
export async function relationsReleased(db: Queryable, reader: Reader, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const relations = (await db.query<ObjectRelationRow>(
    `SELECT r.*, from_so.object_type AS from_object_type, to_so.object_type AS to_object_type
       FROM object_relations r
       JOIN space_objects from_so ON from_so.space_id=r.space_id AND from_so.id=r.from_object_id
       JOIN space_objects to_so ON to_so.space_id=r.space_id AND to_so.id=r.to_object_id
      WHERE r.space_id=$1 AND r.id=ANY($2::varchar[])`, [reader.spaceId, [...ids]])).rows;
  // Knowledge withholds a relation's metadata (`metadata_json`) from a reader who may not read all it names in full.
  const served = new Set((await readableRelationRows(db, reader, relations)).filter(row => row.metadata_json !== null).map(row => row.id));
  const { relations: held } = await relationRootGrants(db, reader.spaceId, reader.userId, ids, false);
  return new Set([...served].filter(id => held.get(id)?.level === "full"));
}
