import { ProjectSummaryCitationVersionsSchema } from "@rainver/protocol";
import { resolveContentResourceType } from "../ontology/entities.js";
import { nonBlankString, optionalObject } from "../routeUtils/values.js";
import type { SourcedObjectRef } from "./objectLineageRead.js";

/**
 * A lineage-internal reference to one version of a Project's public summary
 * (`projectId:publicationId:draftVersion`), resolved by `resolveNodes`.
 */
export const SUMMARY_VERSION = "project_public_summary_version";
export const SUMMARY_PUBLICATION = "project_public_summary_publication";
const UNBOUND_SUMMARY = "project_public_summary_unbound";

// Public summaries cannot carry copied Source review text, even when a particular reader may open the Proposal.
export const SUMMARY_PROPOSAL = "project_public_summary_proposal";
export const SUMMARY_BRIEF = "project_public_summary_brief";
const INTERNAL_SUMMARY_CITATION_TYPES = new Set([
  SUMMARY_PUBLICATION, SUMMARY_VERSION, UNBOUND_SUMMARY, SUMMARY_PROPOSAL, SUMMARY_BRIEF,
]);

export function publicSummaryCitationRef(ref: SourcedObjectRef): SourcedObjectRef {
  if (ref.resource_type === "proposal") return { resource_type: SUMMARY_PROPOSAL, id: ref.id };
  if (ref.resource_type === "project_brief_version") return { resource_type: SUMMARY_BRIEF, id: ref.id };
  if (ref.resource_type === "project_public_summary") return { resource_type: UNBOUND_SUMMARY, id: ref.id };
  return ref;
}

export function publicSummaryCitations(value: unknown): BriefCitation[] | null {
  const citations = briefCitations(value);
  if (!citations || !Array.isArray(value)) return null;
  return citations.map((citation, index) => {
    const ref = citation.ref;
    const entry = optionalObject(value[index]);
    const publicationId = nonBlankString(entry?.publication_id);
    const version = entry?.source_draft_version;
    if (ref.resource_type === "project_public_summary" && publicationId && typeof version === "number"
      && Number.isSafeInteger(version) && version > 0 && !ref.id.includes(":") && !publicationId.includes(":")) {
      return { ...citation, ref: summaryPublicationRef(ref.id, publicationId, version) };
    }
    return { ...citation, ref: publicSummaryCitationRef(ref) };
  });
}

/** Brief bindings come from the dedicated server column. Historical author JSON is only a citation. */
export function projectBriefCitations(value: unknown, bindingsJson: unknown = [], forPublicSummary = false): BriefCitation[] | null {
  const citations = briefCitations(value);
  const bindings = ProjectSummaryCitationVersionsSchema.safeParse(bindingsJson);
  if (!citations || !bindings.success) return null;
  const byProject = new Map(bindings.data.map(binding => [binding.project_id, binding]));
  return citations.map(citation => {
    const ref = citation.ref;
    if (ref.resource_type === "project_public_summary") {
      const binding = byProject.get(ref.id);
      return { ...citation, ref: binding
        ? summaryPublicationRef(ref.id, binding.publication_id, binding.source_draft_version)
        : publicSummaryCitationRef(ref) };
    }
    return forPublicSummary ? { ...citation, ref: publicSummaryCitationRef(ref) } : citation;
  });
}

function summaryPublicationRef(projectId: string, publicationId: string, version: number): SourcedObjectRef {
  return { resource_type: SUMMARY_PUBLICATION, id: `${projectId}:${publicationId}:${version}` };
}

/** One citation of a Brief version: the object it names (by canonical type) and the connection it came through. */
export interface BriefCitation { ref: SourcedObjectRef; connection: string | null }

/**
 * A Brief version's `source_refs`, each naming one object by type and id
 * (`source_type`/`source_id`, or `type`/`id` as an import records it) and
 * optionally the Source connection it came through. `null` when the list is
 * not a list, or a citation names no object or a malformed connection: such
 * a Brief cannot be attributed. The Brief's lineage, its person reads and
 * its model pointers all read citations through this one function.
 */
export function briefCitations(value: unknown): BriefCitation[] | null {
  if (!Array.isArray(value)) return null;
  const out: BriefCitation[] = [];
  for (const entry of value) {
    const ref = optionalObject(entry);
    if (!ref) return null;
    const type = nonBlankString(ref.source_type) ?? nonBlankString(ref.type);
    const id = nonBlankString(ref.source_id) ?? nonBlankString(ref.id);
    const connection = ref.source_connection_id;
    const hasConnection = connection !== undefined && connection !== null;
    // These nodes are manufactured by trusted lineage readers, not supplied as citations.
    if (!type || !id || INTERNAL_SUMMARY_CITATION_TYPES.has(type) || (hasConnection && !nonBlankString(connection))) return null;
    out.push({ ref: { resource_type: resolveContentResourceType(type) ?? type, id }, connection: hasConnection ? connection as string : null });
  }
  return out;
}
