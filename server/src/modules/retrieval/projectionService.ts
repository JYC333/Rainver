import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { adapterFor, edgesOf, indexObjects } from "./objectIndexing.js";
import { dropProjection, refKey, writeEdges, type ProjectedObject } from "./projectionRows.js";
import type { RetrievalRegistry } from "./registry.js";
import { rebuildSpaceIndex, type RebuildOptions } from "./spaceRebuild.js";
import type { RetrievalObjectRef, RetrievalObjectType } from "./types.js";

/**
 * Generic, domain-agnostic projection writer. It loads a canonical object via
 * the registered domain adapter and maintains the derived index tables
 * (`retrieval_objects`, `retrieval_aliases`, `retrieval_chunks`,
 * `retrieval_edges`; `projectionRows.ts`). It never reads or writes domain
 * tables directly.
 */
export class RetrievalProjectionService {
  constructor(
    private readonly db: Queryable,
    private readonly registry: RetrievalRegistry,
  ) {}

  /**
   * Brings the index to one object as it is now, in one transaction. Rows that
   * still say the same stay, their vectors with them. Returns what is indexed
   * of it, or null when it is not to be.
   */
  async reindex(spaceId: string, objectType: RetrievalObjectType, objectId: string): Promise<ProjectedObject | null> {
    return (await this.reindexTogether(spaceId, [{ objectType, objectId }]))[0]!;
  }

  /**
   * The same for several objects one change touches; the results are in the
   * order given. Their rows are locked at once, in the one order every writer
   * uses: locked one after another in the caller's transaction, two changes
   * that name the same objects in another order would wait for each other.
   */
  async reindexTogether(spaceId: string, refs: readonly RetrievalObjectRef[]): Promise<(ProjectedObject | null)[]> {
    if (!refs.length) return [];
    const distinct = [...new Map(refs.map(ref => [refKey(ref), ref])).values()];
    for (const { objectType } of distinct) adapterFor(this.registry, objectType);
    return withQueryableTransaction(this.db, async (db) => {
      const indexed = await indexObjects(db, this.registry, spaceId, distinct), objects = [...indexed.values()];
      // Only their outgoing edges are replaced. An incoming one is recomputed
      // when *its* source object is reindexed; dropping it here would orphan it.
      await writeEdges(db, spaceId, objects.map(({ ref }) => ref), await edgesOf(db, this.registry, spaceId, objects));
      return refs.map(ref => indexed.get(refKey(ref))?.written ?? null);
    });
  }

  async deleteProjectionForObject(spaceId: string, objectType: RetrievalObjectType, objectId: string): Promise<void> {
    await withQueryableTransaction(this.db, db => dropProjection(db, spaceId, { objectType, objectId }));
  }

  /**
   * Rebuild the whole space across every registered domain. Returns per-type counts.
   *
   * Every object is written as a single reindex writes it, so text that is
   * unchanged keeps its vectors. It takes long and commits as it goes
   * (`spaceRebuild.ts`): it runs in the background (`reindexJob.ts`), never
   * within a request or a caller's transaction.
   */
  async reindexAll(spaceId: string, options?: RebuildOptions): Promise<Record<string, number>> {
    return rebuildSpaceIndex(this.db, this.registry, spaceId, options);
  }
}
