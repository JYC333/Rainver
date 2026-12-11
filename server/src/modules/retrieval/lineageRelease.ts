import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { releasableModelOutputRuns } from "../agents/personalModelSources.js";
import { readableInternalOrigins } from "../sources/internalOriginAccess.js";
import type { Queryable } from "../routeUtils/common.js";
import { objectSourceLineage, sourcedObjectKey, type ObjectSourceLineage, type SourcedObjectRef } from "./objectSourceConnections.js";
import { retrievalEgressAllowed, type RetrievalEgressDestination } from "./egress/egressPolicy.js";
import { readSpaceRetrievalSettings } from "./settings.js";
import {
  loadSourcePolicySnapshots,
  loadViewerSpaceRole,
  sourceEgressPoliciesForSnapshots,
  noteCaptureReadableTargets,
  sourcePolicyAllowsRead,
} from "./sourcePolicy.js";

/** Who receives a released object: the person, the Agent that will hold it and where its model call goes. */
export interface LineageReleaseRecipient {
  viewerUserId: string;
  agentId: string | null;
  /** Resolved only when a connection is to be judged. A missing destination grant withholds sourced content. */
  destination: RetrievalEgressDestination | (() => Promise<RetrievalEgressDestination | null>);
}

/** Why an object's content may not reach this recipient, or `null` when it may. */
export type LineageWithheld = "source_not_released" | "unverifiable_source";

/** Which lineages can reuse a producing Run's output. This also protects indexing and retrieval revalidation. */
export async function modelOutputLineagesReadable(
  db: Queryable, spaceId: string, lineages: readonly (ObjectSourceLineage | null)[],
): Promise<boolean[]> {
  const outputs = await releasableModelOutputRuns(db, spaceId, lineages.flatMap(value => value?.modelOutputRuns ?? []));
  return lineages.map(value => !!value && (value.modelOutputRuns ?? []).every(id => outputs.has(id)));
}

/**
 * The connections of `ids` this recipient may receive: each live, readable by
 * the person and the Agent (`allowed_agent_ids`), and consenting to the
 * destination under the Space's egress setting. The connections are held
 * `FOR SHARE`, so a withdrawal commits before this read or after the caller's
 * transaction.
 */
export async function releasedConnectionIds(
  db: Queryable, spaceId: string, ids: readonly string[], recipient: LineageReleaseRecipient,
): Promise<Set<string>> {
  const wanted = [...new Set(ids)].sort();
  if (!wanted.length) return new Set();
  // Delivery also pins its provider before taking Source connection locks.
  const destination = typeof recipient.destination === "function" ? await recipient.destination() : recipient.destination;
  if (!destination) return new Set();
  await db.query("SELECT id FROM source_connections WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, wanted]);
  const snapshots = await loadSourcePolicySnapshots(db, spaceId, wanted);
  const viewerSpaceRole = await loadViewerSpaceRole(db, spaceId, recipient.viewerUserId);
  const { externalEgressEnabled } = await readSpaceRetrievalSettings(db, spaceId);
  const sourcePolicies = sourceEgressPoliciesForSnapshots(snapshots);
  return new Set(wanted.filter(id => {
    const snapshot = snapshots.get(id);
    return !!snapshot
      && sourcePolicyAllowsRead(snapshot, { viewerUserId: recipient.viewerUserId, agentId: recipient.agentId, viewerSpaceRole })
      && retrievalEgressAllowed({ object_type: "source_connection", object_id: id, source_connection_ids: [id] },
        { externalEgressEnabled, destination, sourcePolicies });
  }));
}

/**
 * Whether each object's content may reach this recipient, by its whole
 * Source lineage (`objectSourceLineage`): every connection it carries must be
 * released to the person, the Agent and the destination
 * ({@link releasedConnectionIds}), and every Note on the way must keep its own
 * gate for the person and the Agent. An object whose lineage cannot be
 * verified is `unverifiable_source`. Keyed by {@link sourcedObjectKey}.
 */
export async function lineageRelease(
  db: Queryable, spaceId: string, refs: readonly SourcedObjectRef[], recipient: LineageReleaseRecipient,
): Promise<Map<string, LineageWithheld | null>> {
  const lineage = await objectSourceLineage(db, spaceId, refs);
  const keys = refs.map(sourcedObjectKey);
  const verdicts = await lineagesRelease(db, spaceId, keys.map(key => lineage.get(key) ?? null), recipient);
  return new Map(keys.map((key, index) => [key, verdicts[index]!]));
}

/**
 * {@link lineageRelease} for lineages already resolved (a published summary
 * version's citations, read from the row being released): each verdict in
 * order, `unverifiable_source` for a `null` lineage.
 */
export async function lineagesRelease(
  db: Queryable, spaceId: string, lineages: readonly (ObjectSourceLineage | null)[], recipient: LineageReleaseRecipient,
): Promise<(LineageWithheld | null)[]> {
  const found = lineages.filter((value): value is ObjectSourceLineage => !!value);
  const allowed = await releasedConnectionIds(db, spaceId, found.flatMap(value => value.connections), recipient);
  const noteIds = [...new Set(found.flatMap(value => value.notes))].sort();
  const notes = noteIds.length
    ? await noteCaptureReadableTargets(db, spaceId, "note", noteIds, { viewerUserId: recipient.viewerUserId, agentId: recipient.agentId })
    : new Set<string>();
  const readableLearningKnowledge = new Set<string>();
  for (const id of new Set(found.flatMap(value => value.learningKnowledge ?? []))) {
    const identity = { spaceId, userId: recipient.viewerUserId };
    if (await contentDecisionFromDb(db, identity, "space_object", id) === "full") readableLearningKnowledge.add(id);
  }
  const origins = await readableInternalOrigins(db, { spaceId, userId: recipient.viewerUserId }, found.flatMap(value => value.internalOrigins ?? []));
  const modelOutputs = await modelOutputLineagesReadable(db, spaceId, lineages);
  return lineages.map((value, index) => !value ? "unverifiable_source"
    : (value.internalOrigins ?? []).every(ref => origins.has(sourcedObjectKey(ref)))
      && modelOutputs[index]
      && value.connections.every(id => allowed.has(id)) && value.notes.every(id => notes.has(id))
      && (value.learningKnowledge ?? []).every(id => readableLearningKnowledge.has(id)) ? null : "source_not_released");
}
