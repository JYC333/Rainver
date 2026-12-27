import { HttpError, objectValue, type Queryable } from "../routeUtils/common.js";
import { provenanceEntriesFromPayload } from "../proposals/rowProjection.js";
import { legacyDefinitionCitations } from "./legacyDefinitionCitations.js";
import { lineageSourceRows, objectSourceLineage, PROVENANCE_EDGE, sourcedObjectKey, type SourcedObjectRef } from "../retrieval/objectLineageRead.js";
import { isSourceDecisionProposalSql } from "../retrieval/sourceDecisionProposalSql.js";
import { proposalReportDependencies } from "../retrieval/proposalReportDependencies.js";
import { sourceConnectionIdsFromMetadata } from "../retrieval/sourcePolicy.js";
import type { PublicSummarySourceRef } from "./publicSummaryPrompt.js";

const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort();

/** Resolve the formal origins of every row rendered into the prompt, including title-only rows. */
export async function publicSummaryDraftLineage(
  db: Queryable, spaceId: string, sources: readonly PublicSummarySourceRef[],
  pinnedConnections: readonly string[] = [],
) {
  const roots = sources.flatMap(({ source_type: type, source_id: id }) =>
    type === "memory" || type === "activity" || type === "artifact"
      ? [{ resource_type: type === "activity" ? "activity_record" : type, id }] : []);
  const proposals = sorted(sources.filter(ref => ref.source_type === "proposal").map(ref => ref.source_id));
  const proposalRoots = await proposalLineageRoots(db, spaceId, proposals);
  const lineages = await objectSourceLineage(db, spaceId, [...roots, ...proposalRoots ?? []]);
  const found = [...lineages.values()].flatMap(lineage => lineage ? [lineage] : []);
  const refs = [...new Map(found.flatMap(lineage => lineage.refs)
    .map(ref => [sourcedObjectKey(ref), ref])).entries()]
    .sort(([a], [b]) => a.localeCompare(b)).map(([, ref]) => ref);
  const connections = sorted([...pinnedConnections, ...found.flatMap(lineage => lineage.connections)]);
  const versions = found.flatMap(lineage => lineage.summaryVersions ?? [])
    .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.storage.localeCompare(b.storage));
  const projects = connections.length ? (await db.query<{ project_id: string }>(
    "SELECT DISTINCT project_id FROM source_connections WHERE space_id=$1 AND id=ANY($2::varchar[]) AND project_id IS NOT NULL ORDER BY project_id",
    [spaceId, connections],
  )).rows.map(row => row.project_id) : [];
  return {
    verifiable: proposalRoots !== null && found.length === lineages.size,
    connections, refs, versions,
    projects: sorted([...projects, ...versions.map(version => version.projectId)]),
    sourceRows: lineageSourceRows(refs),
    artifacts: sorted(refs.filter(ref => ref.resource_type === "artifact").map(ref => ref.id)),
  };
}

export type PublicSummaryDraftLineage = Awaited<ReturnType<typeof publicSummaryDraftLineage>>;

async function proposalLineageRoots(db: Queryable, spaceId: string, ids: readonly string[]): Promise<SourcedObjectRef[] | null> {
  if (!ids.length) return [];
  const proposals = (await db.query<{ proposal_type: string; payload_json: unknown }>(
    `SELECT p.proposal_type, p.payload_json FROM proposals p
      WHERE p.space_id=$1 AND p.id=ANY($2::varchar[]) AND NOT ${isSourceDecisionProposalSql("p")}
      ORDER BY p.id`, [spaceId, ids],
  )).rows;
  if (proposals.length !== ids.length) return null;
  const refs: SourcedObjectRef[] = [];
  for (const proposal of proposals) {
    const { proposal_type: type, payload_json: payload } = proposal;
    const reports = proposalReportDependencies(type, payload);
    const citations = legacyDefinitionCitations(type, payload);
    if (reports?.malformed || citations === null) return null;
    refs.push(...citations ?? [], ...(reports?.artifactIds ?? []).map(id => ({ resource_type: "artifact", id })));
    const data = objectValue(payload);
    const entries = provenanceEntriesFromPayload(data);
    if (type === "knowledge_create" || type === "knowledge_update") {
      // The Knowledge applier accepts both the historical and current citation keys.
      if (Array.isArray(data.source_refs)) entries.push(...data.source_refs.map(objectValue));
    }
    for (const entry of entries) {
      const sourceType = String(entry.source_type ?? entry.type);
      const resourceType = PROVENANCE_EDGE[sourceType];
      const id = entry.source_id ?? entry.id;
      if (typeof resourceType === "string") {
        if (typeof id !== "string" || !id.trim()) return null;
        refs.push({ resource_type: resourceType, id: id.trim() });
      }
      refs.push(...sourceConnectionIdsFromMetadata(entry.evidence_json)
        .map(id => ({ resource_type: "source_connection", id })));
    }
  }
  return refs;
}

export function assertPublicSummaryLineageCurrent(before: PublicSummaryDraftLineage, current: PublicSummaryDraftLineage) {
  if (!current.verifiable) throw new HttpError(403, "Public summary draft Source lineage is unavailable");
  if (!samePublicSummaryDraftLineage(before, current)) {
    throw new HttpError(409, "Public summary draft Source lineage changed; request a new draft");
  }
}

export function samePublicSummaryDraftLineage(before: PublicSummaryDraftLineage, current: PublicSummaryDraftLineage): boolean {
  return JSON.stringify(before) === JSON.stringify(current);
}
