import { setTimeout as delay } from "node:timers/promises";
import { independentPoolOrNull, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import type { ExtractedRetrievalLink } from "./linkExtractor.js";
import { edgesOf, indexObjects, WRITTEN_TOGETHER, type IndexedObject } from "./objectIndexing.js";
import { clearEdgesFromUnindexed, holdIndexed, lockProjections, refKey, writeEdges } from "./projectionRows.js";
import type { RetrievalRegistry } from "./registry.js";
import type { RetrievalEdge, RetrievalObjectRef, RetrievalObjectType } from "./types.js";

/**
 * Rebuilds a Space's index for the domains of one registry beside whoever writes it, a few objects at a time.
 *
 * Each batch is a transaction of its own, so somebody who saves one of its objects waits for that batch and never for
 * the rebuild. Nothing holds the Space's index as a whole. A batch locks its objects as every writer does, in one
 * statement and one order, and reads them afterwards. Where it does not get a lock at once it is rolled back, which
 * frees what it held, and tried again: a writer that holds one object and wants another never meets a rebuild that does
 * not give way, so neither can deadlock.
 *
 * Between batches old and new rows are there together, but each object is whole. What is saved, created or archived
 * meanwhile stays as its writer indexed it, because every batch reads the canonical object under its lock.
 */

/** How long a batch waits for a lock. Well under `deadlock_timeout` (1 s), so it is always the rebuild that gives way. */
const LOCK_WAIT_MS = 100;
/** How often one batch is tried before the rebuild stops for now; the pauses in between add up to about 5 seconds. */
const BATCH_ATTEMPTS = 8;
const PAUSE_MIN_MS = 50;
const PAUSE_MAX_MS = 2_000;
/** What the first stage may keep of the links it read, in characters. The objects past that are read again for theirs. */
const LINKS_KEPT_CHARS = 32 * 1024 * 1024;

/**
 * How far a rebuild is. `objects` brings every object's own rows up to date and takes out those no longer indexed;
 * `edges` relates them, when every name a link may use is there. `after` is the last object done.
 */
export interface RebuildProgress {
  stage: "objects" | "edges";
  after: RetrievalObjectRef | null;
}

/** Other writers held objects of one batch each time. Everything up to `progress` is done and stays. */
export class RebuildHeldUpError extends Error {
  constructor(readonly progress: RebuildProgress, options?: ErrorOptions) {
    super(`The index rebuild is not finished: it kept giving way to other writers in its ${progress.stage} stage and goes on from there`, options);
    this.name = "RebuildHeldUpError";
  }
}

export interface RebuildOptions {
  /** Where an earlier attempt stopped. */
  from?: RebuildProgress | null;
  /** Called after each batch is committed. What it throws stops the rebuild there. */
  onProgress?: (progress: RebuildProgress) => Promise<void>;
}

/** Returns how many objects of each type the index holds afterwards. */
export async function rebuildSpaceIndex(
  db: Queryable, registry: RetrievalRegistry, spaceId: string, { from, onProgress }: RebuildOptions = {},
): Promise<Record<string, number>> {
  // Within somebody's transaction every batch would keep its locks until that ends.
  if (!independentPoolOrNull(db)) throw new Error("A rebuild of a Space's index commits as it goes and cannot run within a transaction");
  const types = registry.objectTypes(), links = new KeptLinks();
  let progress: RebuildProgress = from ?? { stage: "objects", after: null };
  const batch = <T>(work: (tx: Queryable) => Promise<T>) => givingWay(db, progress, work);
  const reached = async (next: RebuildProgress) => { progress = next; await onProgress?.(next); };

  if (progress.stage === "objects") {
    const refs = await everyObject(db, registry, spaceId), done = progress.after && refKey(progress.after);
    const left = done ? refs.filter(ref => refKey(ref) > done) : refs;
    for (let start = 0; start < left.length; start += WRITTEN_TOGETHER) {
      const some = left.slice(start, start + WRITTEN_TOGETHER);
      for (const object of (await batch(tx => indexObjects(tx, registry, spaceId, some))).values()) links.keep(object);
      await reached({ stage: "objects", after: some.at(-1)! });
    }
    await reached({ stage: "edges", after: null });
  }
  for (;;) {
    const last = await batch(tx => relateNext(tx, registry, spaceId, types, progress.after, links));
    if (!last) break;
    await reached({ stage: "edges", after: last });
  }
  await batch(tx => clearEdgesFromUnindexed(tx, spaceId, types));
  return countIndexed(db, spaceId, types);
}

/** What is to be indexed and what is in the index, by key; ids only. */
async function everyObject(db: Queryable, registry: RetrievalRegistry, spaceId: string): Promise<RetrievalObjectRef[]> {
  const refs = new Map<string, RetrievalObjectRef>();
  const held = await db.query<{ object_type: RetrievalObjectType; object_id: string }>(
    "SELECT object_type, object_id FROM retrieval_objects WHERE space_id = $1 AND object_type = ANY($2::retrieval_object_type[])", [spaceId, registry.objectTypes()],
  );
  for (const row of held.rows) refs.set(`${row.object_type}:${row.object_id}`, { objectType: row.object_type, objectId: row.object_id });
  for (const adapter of registry.adapters()) for (const ref of await adapter.listObjectIds(db, spaceId)) refs.set(refKey(ref), ref);
  return [...refs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, ref]) => ref);
}

/**
 * Writes the edges of the next indexed objects after `after`, those created meanwhile among them, and returns the last;
 * null when there is none. An object whose links were kept and whose row is still the one written then is not read again.
 */
async function relateNext(
  db: Queryable, registry: RetrievalRegistry, spaceId: string, types: readonly RetrievalObjectType[], after: RetrievalObjectRef | null, links: KeptLinks,
): Promise<RetrievalObjectRef | null> {
  const page = (await db.query<{ object_type: RetrievalObjectType; object_id: string }>(
    `SELECT object_type, object_id FROM retrieval_objects
      WHERE space_id = $1 AND object_type = ANY($2::retrieval_object_type[])
        AND ($3::retrieval_object_type IS NULL OR (object_type, object_id) > ($3::retrieval_object_type, $4::varchar))
      ORDER BY object_type, object_id LIMIT ${WRITTEN_TOGETHER}`,
    [spaceId, types, after?.objectType ?? null, after?.objectId ?? null],
  )).rows.map(row => ({ objectType: row.object_type, objectId: row.object_id }));
  if (!page.length) return null;
  const ids = await lockProjections(db, spaceId, page);
  const hashes = new Map((await db.query<{ id: string; content_hash: string }>(
    "SELECT id, content_hash FROM retrieval_objects WHERE id = ANY($1::varchar[])", [[...ids.values()]],
  )).rows.map(row => [row.id, row.content_hash]));
  const objects = new Map<string, Pick<IndexedObject, "ref" | "links">>(), unread: RetrievalObjectRef[] = [];
  for (const ref of page) {
    const kept = links.of(ref, hashes.get(ids.get(refKey(ref))!));
    if (kept) objects.set(refKey(ref), { ref, links: kept }); else unread.push(ref);
  }
  if (unread.length) for (const [key, object] of await indexObjects(db, registry, spaceId, unread)) objects.set(key, object);
  await relate(db, registry, spaceId, types, objects);
  return page.at(-1)!;
}

/**
 * Brings the edges of these locked objects to what they give. An object's domain also gives edges that leave another
 * one. That one's own turn writes them, unless it is not indexed itself.
 */
async function relate(
  db: Queryable, registry: RetrievalRegistry, spaceId: string, types: readonly RetrievalObjectType[], objects: ReadonlyMap<string, Pick<IndexedObject, "ref" | "links">>,
): Promise<void> {
  const given = await edgesOf(db, registry, spaceId, [...objects.values()]);
  const others = new Map(given.flatMap(({ from, to }) => [from, to]).filter(ref => !objects.has(refKey(ref))).map(ref => [refKey(ref), ref]));
  // Held, so that none is taken out of the index between being found by its name and being linked to.
  const indexed = await holdIndexed(db, spaceId, [...others.values()]);
  const isIndexed = (ref: RetrievalObjectRef) => objects.has(refKey(ref)) || indexed.has(refKey(ref));
  const edges = given.filter((edge: RetrievalEdge) => objects.has(refKey(edge.from)) ? edge.edgeStatus === "derived" || isIndexed(edge.to) : !isIndexed(edge.from));
  const refs = [...objects.values()].map(({ ref }) => ref);
  await writeEdges(db, spaceId, refs, edges);
  await clearEdgesFromUnindexed(db, spaceId, types, { to: refs, except: edges });
}

async function countIndexed(db: Queryable, spaceId: string, types: readonly RetrievalObjectType[]): Promise<Record<string, number>> {
  const rows = await db.query<{ object_type: string; count: number }>(
    `SELECT object_type, count(*)::int AS count FROM retrieval_objects
      WHERE space_id = $1 AND object_type = ANY($2::retrieval_object_type[]) GROUP BY object_type ORDER BY object_type`,
    [spaceId, types],
  );
  return Object.fromEntries(rows.rows.map(row => [row.object_type, row.count]));
}

/** Runs `work` in a transaction that waits for no lock longer than a moment, again while it does not get one. */
async function givingWay<T>(db: Queryable, progress: RebuildProgress, work: (tx: Queryable) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withQueryableTransaction(db, async tx => {
        await tx.query("SELECT set_config('lock_timeout', $1, true)", [`${LOCK_WAIT_MS}ms`]);
        return work(tx);
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "55P03" && code !== "40P01") throw error;
      if (attempt >= BATCH_ATTEMPTS) throw new RebuildHeldUpError(progress, { cause: error });
    }
    const pause = Math.min(PAUSE_MAX_MS, PAUSE_MIN_MS * 2 ** (attempt - 1));
    await delay(pause / 2 + Math.random() * pause / 2);
  }
}

/** The links of the objects read in the first stage, for the second; never their texts. */
class KeptLinks {
  private readonly kept = new Map<string, { hash: string; links: string }>();
  private room = LINKS_KEPT_CHARS;

  keep({ ref, hash, links }: IndexedObject): void {
    // As JSON: a string cut out of a text keeps that whole text in memory.
    const json = JSON.stringify(links);
    if (json.length > this.room) return;
    this.room -= json.length;
    this.kept.set(refKey(ref), { hash, links: json });
  }

  /** Those of `ref` if its row still has the `hash` it had then. */
  of(ref: RetrievalObjectRef, hash: string | undefined): ExtractedRetrievalLink[] | null {
    const kept = this.kept.get(refKey(ref));
    return kept && kept.hash === hash ? JSON.parse(kept.links) as ExtractedRetrievalLink[] : null;
  }
}
