import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { projectBriefCitations, readableObjectLineage, sourcedObjectKey, type SourcedObjectRef } from "../retrieval/objectSourceConnections.js";

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/**
 * A `project_brief_publish` Proposal stored before definition proposals
 * recorded only their base (`base_brief_version_id`): its payload carries the
 * whole Brief it would publish, citations included, and its title may repeat
 * a goal inherited from the Brief it was drafted on (an import kept the
 * base's goal). The Brief-shaped citations it carries, or `undefined` for any
 * other Proposal; `null` when they cannot be read, so they cannot be checked.
 */
export function legacyDefinitionCitations(proposalType: string, payloadJson: unknown): SourcedObjectRef[] | null | undefined {
  if (proposalType !== "project_brief_publish") return undefined;
  const payload = record(payloadJson) ?? {};
  if (Object.hasOwn(payload, "base_brief_version_id") || payload.source_refs === undefined) return undefined;
  const cited = projectBriefCitations(payload.source_refs);
  if (!cited) return null;
  return cited.flatMap(citation => [
    citation.ref,
    ...citation.connection ? [{ resource_type: "source_connection", id: citation.connection }] : [],
  ]);
}

/**
 * Whether such a legacy definition Proposal's title and Brief text must be
 * withheld from this person now: they read the whole Source lineage of every
 * object it cites (`readableObjectLineage`, the Brief's own read rule), or it
 * is shown as its type label. Acceptance keeps these citations unbound
 * (`composeDefinitionBrief`).
 */
export async function legacyDefinitionWithheld(
  db: Queryable, identity: SpaceUserIdentity, proposal: { proposal_type: string; payload_json: unknown },
): Promise<boolean> {
  const refs = legacyDefinitionCitations(proposal.proposal_type, proposal.payload_json);
  if (refs === undefined) return false;
  if (refs === null) return true;
  if (!refs.length) return false;
  const readable = await readableObjectLineage(db, identity, refs);
  return refs.some(ref => !readable.has(sourcedObjectKey(ref)));
}
