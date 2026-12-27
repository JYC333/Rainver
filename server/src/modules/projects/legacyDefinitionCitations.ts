import { projectBriefCitations } from "../retrieval/briefCitations.js";
import type { SourcedObjectRef } from "../retrieval/objectLineageRead.js";
import { optionalObject } from "../routeUtils/values.js";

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
  const payload = optionalObject(payloadJson) ?? {};
  if (Object.hasOwn(payload, "base_brief_version_id") || payload.source_refs === undefined) return undefined;
  const cited = projectBriefCitations(payload.source_refs);
  if (!cited) return null;
  return cited.flatMap(citation => [
    citation.ref,
    ...citation.connection ? [{ resource_type: "source_connection", id: citation.connection }] : [],
  ]);
}
