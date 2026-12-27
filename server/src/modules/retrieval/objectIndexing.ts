import type { Queryable } from "../routeUtils/common.js";
import { extractRetrievalLinks, type ExtractedRetrievalLink } from "./linkExtractor.js";
import { normalizeAlias } from "./normalize.js";
import { dropProjection, lockProjections, objectHash, refKey, writeProjections, type ProjectedObject } from "./projectionRows.js";
import type { RetrievalDomainAdapter, RetrievalRegistry } from "./registry.js";
import type { CanonicalObject, RetrievalEdge, RetrievalObjectRef, RetrievalObjectType } from "./types.js";

/** Objects whose texts are written together; more would hold that many bodies in one statement. */
export const WRITTEN_TOGETHER = 50;

/** What is left to do for an object once it is written: its edges. Its text is not kept. */
export interface IndexedObject {
  ref: RetrievalObjectRef;
  links: ExtractedRetrievalLink[];
  /** `retrieval_objects.content_hash` as written. */
  hash: string;
  written: ProjectedObject;
}

export function adapterFor(registry: RetrievalRegistry, objectType: RetrievalObjectType): RetrievalDomainAdapter {
  const adapter = registry.adapterFor(objectType);
  if (!adapter) throw new Error(`no retrieval adapter registered for object type ${objectType}`);
  return adapter;
}

/**
 * Locks these distinct objects' rows, all at once, then reads each object as it is now and writes it to the index, or
 * takes it out of there when it is not to be indexed. Their edges are left to the caller (`edgesOf`, `writeEdges`).
 */
export async function indexObjects(
  db: Queryable, registry: RetrievalRegistry, spaceId: string, refs: readonly RetrievalObjectRef[],
): Promise<Map<string, IndexedObject>> {
  const ids = await lockProjections(db, spaceId, refs);
  const indexed = new Map<string, IndexedObject>();
  for (let start = 0; start < refs.length; start += WRITTEN_TOGETHER) {
    const objects: { id: string; object: CanonicalObject }[] = [];
    for (const ref of refs.slice(start, start + WRITTEN_TOGETHER)) {
      const object = await adapterFor(registry, ref.objectType).loadCanonical(db, spaceId, ref.objectType, ref.objectId);
      if (object) objects.push({ id: ids.get(refKey(ref))!, object });
    }
    const written = await writeProjections(db, spaceId, objects);
    objects.forEach(({ object }, index) => indexed.set(refKey(object), {
      ref: { objectType: object.objectType, objectId: object.objectId }, links: extractRetrievalLinks(object.text), hash: objectHash(object), written: written[index]!,
    }));
  }
  for (const ref of refs) if (!indexed.has(refKey(ref))) await dropProjection(db, spaceId, ref);
  return indexed;
}

/** The edges these objects give: the links in their text that name exactly one object, and their domain's own. */
export async function edgesOf(
  db: Queryable, registry: RetrievalRegistry, spaceId: string, objects: readonly Pick<IndexedObject, "ref" | "links">[],
): Promise<RetrievalEdge[]> {
  const links = objects.map(object => object.links.map(link => ({
    link, names: [normalizeAlias(link.target), normalizeAlias(link.label)].filter(name => name.length > 0),
  })));
  const named = await aliasTargets(db, spaceId, [...new Set(links.flat().flatMap(({ names }) => names))]);
  const edges: RetrievalEdge[] = [];
  for (const [index, { ref: self }] of objects.entries()) {
    for (const { link, names } of links[index]!) {
      const targets = new Map(names.flatMap(name => named.get(name) ?? []).map(target => [refKey(target), target]));
      const [target] = targets.values();
      if (!target || targets.size !== 1 || refKey(target) === refKey(self)) continue;
      const reference = link.origin === "source_ref";
      edges.push({
        from: self, to: target,
        linkType: reference ? "references" : "related_to",
        edgeOrigin: link.origin,
        edgeStatus: "suggested",
        confidence: reference ? 0.95 : 0.85,
        evidence: { extracted_target: link.target, label: link.label, evidence_text: link.evidenceText },
      });
    }
    const adapter = adapterFor(registry, self.objectType);
    if (adapter.projectEdges) edges.push(...await adapter.projectEdges(db, spaceId, self));
  }
  return edges;
}

async function aliasTargets(db: Queryable, spaceId: string, names: readonly string[]): Promise<Map<string, RetrievalObjectRef[]>> {
  const targets = new Map<string, RetrievalObjectRef[]>();
  if (!names.length) return targets;
  const rows = await db.query<{ normalized_alias: string; object_type: RetrievalObjectType; object_id: string }>(
    `SELECT DISTINCT normalized_alias, object_type, object_id
       FROM retrieval_aliases
      WHERE space_id = $1
        AND normalized_alias = ANY($2::text[])`,
    [spaceId, names],
  );
  for (const row of rows.rows) {
    const target = { objectType: row.object_type, objectId: row.object_id };
    targets.get(row.normalized_alias)?.push(target) ?? targets.set(row.normalized_alias, [target]);
  }
  return targets;
}
