import { createHash, randomUUID } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { normalizeAlias, stripMarkdownForSearch } from "./normalize.js";
import type { CanonicalObject, RetrievalAlias, RetrievalEdge, RetrievalObjectRef, RetrievalObjectType } from "./types.js";

/**
 * The one writer of the derived index rows (`retrieval_objects`, `_aliases`, `_chunks`, `_edges`), for one object and
 * for a whole Space alike. Each write brings the rows to what the canonical objects say and touches only those that
 * differ, a table at a time, not a row at a time.
 *
 * A chunk row never changes its text: other text is another row. So a vector, or one being computed for a claimed
 * chunk, always belongs to the text beside it, and a chunk whose text stays keeps its vector wherever it moves to.
 */

/** What the index holds of one object after a write. */
export interface ProjectedObject {
  ref: RetrievalObjectRef;
  /** Whose object this is, as projected. */
  ownerUserId: string | null;
  /** Chunks nobody has tried to embed yet. */
  unembedded: number;
}

/**
 * Locks the objects' index rows, creating those that do not exist yet, and returns their ids. Whoever holds them reads
 * the canonical object afterwards, so of two concurrent writes the last to finish has read the newest text. The rows are
 * locked by type and id, whatever order `refs` is in; a transaction that needs several names them all in one call.
 */
export async function lockProjections(db: Queryable, spaceId: string, refs: readonly RetrievalObjectRef[]): Promise<Map<string, string>> {
  const types = refs.map(ref => ref.objectType), objectIds = refs.map(ref => ref.objectId);
  // On a conflict `DO UPDATE` locks the row that is there; its condition keeps it from being written.
  await db.query(
    `INSERT INTO retrieval_objects (id, space_id, object_type, object_id, status, title, content_hash, indexed_at, updated_at)
     SELECT id, $1, object_type, object_id, 'indexing', '', '', now(), now()
       FROM unnest($2::varchar[], $3::retrieval_object_type[], $4::varchar[]) AS wanted(id, object_type, object_id)
      ORDER BY object_type, object_id
     ON CONFLICT (space_id, object_type, object_id) DO UPDATE SET status = retrieval_objects.status WHERE false`,
    [spaceId, refs.map(() => randomUUID()), types, objectIds],
  );
  const held = await db.query<{ id: string; object_type: RetrievalObjectType; object_id: string }>(
    `SELECT ro.id, ro.object_type, ro.object_id
       FROM retrieval_objects ro
       JOIN unnest($2::retrieval_object_type[], $3::varchar[]) AS wanted(object_type, object_id) USING (object_type, object_id)
      WHERE ro.space_id = $1`,
    [spaceId, types, objectIds],
  );
  return new Map(held.rows.map(row => [refKey({ objectType: row.object_type, objectId: row.object_id }), row.id]));
}

/** Brings the objects, their aliases and their chunks to `objects`. Their rows are locked (`lockProjections`). */
export async function writeProjections(db: Queryable, spaceId: string, objects: readonly { id: string; object: CanonicalObject }[]): Promise<ProjectedObject[]> {
  if (!objects.length) return [];
  const unembedded = await writeChunks(db, spaceId, objects);
  await writeObjects(db, objects);
  await writeAliases(db, spaceId, objects);
  return objects.map(({ id, object }) => ({
    ref: { objectType: object.objectType, objectId: object.objectId }, ownerUserId: object.ownerUserId, unembedded: unembedded.get(id) ?? 0,
  }));
}

/** `indexed_at` is when the object was last read for the index, so every write sets it, also one that finds nothing new. */
async function writeObjects(db: Queryable, objects: readonly { id: string; object: CanonicalObject }[]): Promise<void> {
  const of = <T>(value: (object: CanonicalObject) => T) => objects.map(({ object }) => value(object));
  await db.query(
    `UPDATE retrieval_objects ro
        SET project_folder_id = o.project_folder_id, owner_user_id = o.owner_user_id, visibility = o.visibility, status = o.status,
            title = o.title, slug = o.slug, object_profile = o.object_profile, content_hash = o.content_hash,
            source_connection_ids_json = o.source_connection_ids::jsonb, source_updated_at = o.source_updated_at,
            indexed_at = $12::timestamptz, updated_at = $12::timestamptz
       FROM unnest($1::varchar[], $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[], $6::text[], $7::text[], $8::varchar[],
                   $9::varchar[], $10::text[], $11::timestamptz[])
         AS o(id, project_folder_id, owner_user_id, visibility, status, title, slug, object_profile, content_hash, source_connection_ids, source_updated_at)
      WHERE ro.id = o.id`,
    [
      objects.map(({ id }) => id), of(o => o.projectFolderId), of(o => o.ownerUserId), of(o => o.visibility), of(o => o.status), of(o => o.title),
      of(o => o.slug), of(o => o.objectProfile), of(objectHash), of(sourcesOf),
      // Canonical content freshness, as distinct from when it was indexed.
      of(o => o.updatedAt), new Date().toISOString(),
    ],
  );
}

async function writeAliases(db: Queryable, spaceId: string, objects: readonly { id: string; object: CanonicalObject }[]): Promise<void> {
  const rows = objects.flatMap(({ id, object }) => aliasesOf(object).map(alias => ({ owner: id, object, ...alias })));
  await db.query(
    `WITH wanted AS (
       SELECT * FROM unnest($3::varchar[], $4::varchar[], $5::retrieval_object_type[], $6::varchar[], $7::text[], $8::text[], $9::varchar[], $10::float8[])
         AS w(id, retrieval_object_id, object_type, object_id, alias, normalized_alias, alias_kind, confidence)
     ), gone AS (
       DELETE FROM retrieval_aliases ra
        WHERE ra.retrieval_object_id = ANY($2::varchar[])
          AND NOT EXISTS (SELECT 1 FROM wanted w WHERE w.retrieval_object_id = ra.retrieval_object_id
                             AND w.normalized_alias = ra.normalized_alias AND w.alias_kind = ra.alias_kind)
     )
     INSERT INTO retrieval_aliases (id, retrieval_object_id, space_id, object_type, object_id, alias, normalized_alias, alias_kind, confidence, created_at)
     SELECT w.id, w.retrieval_object_id, $1, w.object_type, w.object_id, w.alias, w.normalized_alias, w.alias_kind, w.confidence, now()
       FROM wanted w
      WHERE NOT EXISTS (SELECT 1 FROM retrieval_aliases ra WHERE ra.retrieval_object_id = w.retrieval_object_id AND ra.normalized_alias = w.normalized_alias
                           AND ra.alias_kind = w.alias_kind AND ra.alias = w.alias AND ra.confidence = w.confidence)
     ON CONFLICT (space_id, object_type, object_id, normalized_alias, alias_kind)
     DO UPDATE SET alias = EXCLUDED.alias, confidence = EXCLUDED.confidence`,
    [
      spaceId, objects.map(({ id }) => id), rows.map(() => randomUUID()), rows.map(row => row.owner), rows.map(row => row.object.objectType),
      rows.map(row => row.object.objectId), rows.map(row => row.alias), rows.map(row => row.normalizedAlias), rows.map(row => row.aliasKind), rows.map(row => row.confidence),
    ],
  );
}

/**
 * Per object, how many of its chunks nobody has tried to embed yet. One that was found not sendable under the object's
 * Sources counts again when those change, which is read from the object's row before it is written.
 */
async function writeChunks(db: Queryable, spaceId: string, objects: readonly { id: string; object: CanonicalObject }[]): Promise<Map<string, number>> {
  const held = await db.query<{ id: string; retrieval_object_id: string; chunk_index: number; content_hash: string; untried: boolean }>(
    `SELECT chunk.id, chunk.retrieval_object_id, chunk.chunk_index, chunk.content_hash,
            chunk.embedding IS NULL AND chunk.embedding_attempts = 0 AND chunk.embedding_claim_id IS NULL
              AND (chunk.embedding_blocked_generation IS NULL OR ro.source_connection_ids_json IS DISTINCT FROM o.sources::jsonb) AS untried
       FROM unnest($1::varchar[], $2::text[]) AS o(id, sources)
       JOIN retrieval_objects ro ON ro.id = o.id
       JOIN retrieval_chunks chunk ON chunk.retrieval_object_id = o.id
      ORDER BY chunk.retrieval_object_id, chunk.chunk_index`,
    [objects.map(({ id }) => id), objects.map(({ object }) => sourcesOf(object))],
  );
  const heldBy = grouped(held.rows, row => row.retrieval_object_id);
  const unembedded = new Map<string, number>(), gone: string[] = [], moved: { id: string; to: number }[] = [];
  const added: { owner: string; object: CanonicalObject; index: number; text: string; hash: string }[] = [];
  for (const { id: owner, object } of objects) {
    const wanted = chunksOf(object), rows = heldBy.get(owner) ?? [];
    // The chunk already in a place stays there; what is left of the same text goes to the places still open.
    const at = new Map(rows.map(row => [row.chunk_index, row]));
    const kept = new Map(wanted.flatMap((chunk, index) => at.get(index)?.content_hash === chunk.hash ? [[index, at.get(index)!] as const] : []));
    const stays = new Set([...kept.values()]);
    const spare = grouped(rows.filter(row => !stays.has(row)), row => row.content_hash);
    let untried = 0;
    wanted.forEach((chunk, index) => {
      const row = kept.get(index) ?? spare.get(chunk.hash)?.shift();
      if (!row) added.push({ owner, object, index, ...chunk });
      else if (row.chunk_index !== index) moved.push({ id: row.id, to: index });
      if (!row || row.untried) untried += 1;
    });
    for (const rest of spare.values()) gone.push(...rest.map(row => row.id));
    unembedded.set(owner, untried);
  }
  if (gone.length) await db.query("DELETE FROM retrieval_chunks WHERE id = ANY($1::varchar[])", [gone]);
  if (moved.length) {
    // Two chunks can trade places, and a place is unique at every moment: all leave before any arrives.
    await db.query(
      `UPDATE retrieval_chunks chunk SET chunk_index = -1 - moved.place FROM unnest($1::varchar[], $2::int[]) AS moved(id, place) WHERE chunk.id = moved.id`,
      [moved.map(row => row.id), moved.map(row => row.to)],
    );
    await db.query("UPDATE retrieval_chunks SET chunk_index = -1 - chunk_index, updated_at = now() WHERE id = ANY($1::varchar[])", [moved.map(row => row.id)]);
  }
  if (added.length) {
    await db.query(
      `INSERT INTO retrieval_chunks (id, retrieval_object_id, space_id, object_type, object_id, chunk_index, plain_text, tsv, content_hash, created_at, updated_at)
       SELECT id, retrieval_object_id, $1, object_type, object_id, chunk_index, plain_text, to_tsvector('simple', plain_text), content_hash, now(), now()
         FROM unnest($2::varchar[], $3::varchar[], $4::retrieval_object_type[], $5::varchar[], $6::int[], $7::text[], $8::varchar[])
           AS added(id, retrieval_object_id, object_type, object_id, chunk_index, plain_text, content_hash)`,
      [
        spaceId, added.map(() => randomUUID()), added.map(row => row.owner), added.map(row => row.object.objectType), added.map(row => row.object.objectId),
        added.map(row => row.index), added.map(row => row.text), added.map(row => row.hash),
      ],
    );
  }
  return unembedded;
}

/**
 * Brings the edges that leave the objects `from` to those of `edges` that leave them. An edge in `edges` that leaves
 * another object is written too, and that object's others are left alone.
 */
export async function writeEdges(db: Queryable, spaceId: string, from: readonly RetrievalObjectRef[], edges: readonly RetrievalEdge[]): Promise<void> {
  if (!from.length && !edges.length) return;
  const last = [...new Map(edges.map(edge => [JSON.stringify([edge.from.objectType, edge.from.objectId, edge.to.objectType, edge.to.objectId, edge.linkType, edge.edgeOrigin]), edge])).values()];
  const of = <T>(value: (edge: RetrievalEdge) => T) => last.map(value);
  await db.query(
    `WITH wanted AS (
       SELECT id, from_object_type, from_object_id, to_object_type, to_object_id, link_type, edge_origin, edge_status, confidence, evidence::jsonb AS evidence_json
         FROM unnest($4::varchar[], $5::retrieval_object_type[], $6::varchar[], $7::retrieval_object_type[], $8::varchar[], $9::varchar[], $10::varchar[], $11::varchar[], $12::float8[], $13::text[])
           AS w(id, from_object_type, from_object_id, to_object_type, to_object_id, link_type, edge_origin, edge_status, confidence, evidence)
     ), gone AS (
       DELETE FROM retrieval_edges e
        USING unnest($2::retrieval_object_type[], $3::varchar[]) AS o(object_type, object_id)
        WHERE e.space_id = $1 AND e.from_object_type = o.object_type AND e.from_object_id = o.object_id
          AND NOT EXISTS (SELECT 1 FROM wanted w WHERE ${SAME_EDGE})
     )
     INSERT INTO retrieval_edges (id, space_id, from_object_type, from_object_id, to_object_type, to_object_id, link_type, edge_origin, edge_status, confidence, evidence_json, created_at, updated_at)
     SELECT w.id, $1, w.from_object_type, w.from_object_id, w.to_object_type, w.to_object_id, w.link_type, w.edge_origin, w.edge_status, w.confidence, w.evidence_json, now(), now()
       FROM wanted w
      WHERE NOT EXISTS (SELECT 1 FROM retrieval_edges e WHERE e.space_id = $1 AND ${SAME_EDGE}
                           AND e.edge_status = w.edge_status AND e.confidence = w.confidence AND e.evidence_json = w.evidence_json)
     ON CONFLICT (space_id, from_object_type, from_object_id, to_object_type, to_object_id, link_type, edge_origin)
     DO UPDATE SET edge_status = EXCLUDED.edge_status, confidence = EXCLUDED.confidence, evidence_json = EXCLUDED.evidence_json, updated_at = EXCLUDED.updated_at`,
    [
      spaceId, from.map(ref => ref.objectType), from.map(ref => ref.objectId), of(() => randomUUID()), of(e => e.from.objectType), of(e => e.from.objectId),
      of(e => e.to.objectType), of(e => e.to.objectId), of(e => e.linkType), of(e => e.edgeOrigin), of(e => e.edgeStatus), of(e => e.confidence), of(e => JSON.stringify(e.evidence)),
    ],
  );
}

/** Which of these objects are indexed. They stay so until the transaction ends; changing one of them does not wait. */
export async function holdIndexed(db: Queryable, spaceId: string, refs: readonly RetrievalObjectRef[]): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const rows = await db.query<{ object_type: RetrievalObjectType; object_id: string }>(
    `SELECT ro.object_type, ro.object_id
       FROM retrieval_objects ro
       JOIN unnest($2::retrieval_object_type[], $3::varchar[]) AS named(object_type, object_id) USING (object_type, object_id)
      WHERE ro.space_id = $1
      ORDER BY ro.object_type, ro.object_id
        FOR KEY SHARE OF ro`,
    [spaceId, refs.map(ref => ref.objectType), refs.map(ref => ref.objectId)],
  );
  return new Set(rows.rows.map(row => refKey({ objectType: row.object_type, objectId: row.object_id })));
}

/**
 * Removes stale edges that leave an object of these types which is not indexed, and so has nobody else to remove them:
 * of those that lead to the objects `of.to` all but `of.except`; without `of`, those that lead to no object of these
 * types that is indexed.
 */
export async function clearEdgesFromUnindexed(
  db: Queryable, spaceId: string, types: readonly RetrievalObjectType[], of?: { to: readonly RetrievalObjectRef[]; except: readonly RetrievalEdge[] },
): Promise<void> {
  const unindexed = (end: "from" | "to") => `NOT EXISTS (SELECT 1 FROM retrieval_objects ro WHERE ro.space_id = $1 AND ro.object_type = e.${end}_object_type AND ro.object_id = e.${end}_object_id)`;
  if (!of) {
    await db.query(
      `DELETE FROM retrieval_edges e
        WHERE e.space_id = $1 AND e.from_object_type = ANY($2::retrieval_object_type[]) AND ${unindexed("from")}
          AND (e.to_object_type <> ALL($2::retrieval_object_type[]) OR ${unindexed("to")})`,
      [spaceId, types],
    );
    return;
  }
  const but = (value: (edge: RetrievalEdge) => string) => of.except.map(value);
  await db.query(
    `DELETE FROM retrieval_edges e
      USING unnest($3::retrieval_object_type[], $4::varchar[]) AS o(object_type, object_id)
      WHERE e.space_id = $1 AND e.to_object_type = o.object_type AND e.to_object_id = o.object_id
        AND e.from_object_type = ANY($2::retrieval_object_type[]) AND ${unindexed("from")}
        AND NOT EXISTS (
          SELECT 1 FROM unnest($5::retrieval_object_type[], $6::varchar[], $7::retrieval_object_type[], $8::varchar[], $9::varchar[], $10::varchar[])
                     AS w(from_object_type, from_object_id, to_object_type, to_object_id, link_type, edge_origin)
           WHERE ${SAME_EDGE})`,
    [
      spaceId, types, of.to.map(ref => ref.objectType), of.to.map(ref => ref.objectId), but(e => e.from.objectType), but(e => e.from.objectId),
      but(e => e.to.objectType), but(e => e.to.objectId), but(e => e.linkType), but(e => e.edgeOrigin),
    ],
  );
}

/** Removes an object's projection, and every edge it is an end of. */
export async function dropProjection(db: Queryable, spaceId: string, { objectType, objectId }: RetrievalObjectRef): Promise<void> {
  await db.query(
    `DELETE FROM retrieval_edges
      WHERE space_id = $1 AND ((from_object_type = $2 AND from_object_id = $3) OR (to_object_type = $2 AND to_object_id = $3))`,
    [spaceId, objectType, objectId],
  );
  await db.query("DELETE FROM retrieval_objects WHERE space_id = $1 AND object_type = $2 AND object_id = $3", [spaceId, objectType, objectId]);
}

const SAME_EDGE = `e.from_object_type = w.from_object_type AND e.from_object_id = w.from_object_id AND e.to_object_type = w.to_object_type
                       AND e.to_object_id = w.to_object_id AND e.link_type = w.link_type AND e.edge_origin = w.edge_origin`;

const sourcesOf = (object: CanonicalObject): string => JSON.stringify([...new Set(object.sourceConnectionIds)].sort());

function aliasesOf(object: CanonicalObject): RetrievalAlias[] {
  const source = object.objectType === "source";
  const entry = (alias: string, aliasKind: string, confidence: number): RetrievalAlias => ({ alias, normalizedAlias: normalizeAlias(alias), aliasKind, confidence });
  const seen = new Set<string>();
  return [
    entry(object.title, "title", 1),
    ...(object.slug ? [entry(object.slug, source ? "url" : "slug", 0.95)] : []),
    ...object.aliases.map(alias => entry(alias, source ? "url" : "alias", 0.9)),
  ].filter(alias => {
    const key = `${alias.aliasKind}:${alias.normalizedAlias}`;
    return alias.normalizedAlias !== "" && !seen.has(key) && Boolean(seen.add(key));
  });
}

function grouped<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.get(key(row))?.push(row) ?? groups.set(key(row), [row]);
  return groups;
}

const CHUNK_CHARS = 2200;

/** In order; a chunk's place is its index. */
function chunksOf(object: CanonicalObject): { text: string; hash: string }[] {
  const source = stripMarkdownForSearch(object.text).trim();
  const chunks: { text: string; hash: string }[] = [];
  for (let start = 0; start < source.length; start += CHUNK_CHARS) {
    const plainText = source.slice(start, start + CHUNK_CHARS).trim();
    if (plainText) chunks.push({ text: plainText, hash: hashOf({ plainText }) });
  }
  return chunks;
}

/** Says whether an object's row was written from this text and what goes with it. */
export const objectHash = (object: CanonicalObject): string => hashOf({
  objectType: object.objectType, objectId: object.objectId, title: object.title, slug: object.slug, status: object.status, visibility: object.visibility,
  aliases: object.aliases, text: object.text, sourceConnectionIds: object.sourceConnectionIds,
});

const hashOf = (value: Record<string, unknown>): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const refKey = (ref: RetrievalObjectRef): string => `${ref.objectType}:${ref.objectId}`;
