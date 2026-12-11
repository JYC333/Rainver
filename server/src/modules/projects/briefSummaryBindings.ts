import { ProjectSummaryCitationVersionsSchema, type ProjectBriefVersionWriteRequest } from "@rainver/protocol";
import { briefCitations } from "../retrieval/objectSourceConnections.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { ProjectManagementMutationError } from "./managementErrors.js";
import { lockSpacePublicSummaryPublications, publicSummaryCitationPublications } from "./summaryPublicationVersions.js";

export async function briefSummaryBindings(
  db: Queryable, spaceId: string, brief: ProjectBriefVersionWriteRequest, inheritedBindings: unknown,
) {
  const expected = brief.summary_citation_expectations ?? [];
  const baseId = brief.base_brief_version_id;
  if (!baseId && !expected.length) return [];
  const citations = briefCitations(brief.source_refs ?? []);
  const citedProjects = new Set(citations?.filter(citation => citation.ref.resource_type === "project_public_summary")
    .map(citation => citation.ref.id));
  if (expected.some(version => !citedProjects.has(version.project_id))) {
    throw new HttpError(422, "Each expected summary version must name a summary cited by this Brief");
  }

  const parsed = ProjectSummaryCitationVersionsSchema.safeParse(inheritedBindings ?? []);
  if (!parsed.success) throw new HttpError(409, "The base Brief has invalid summary bindings");
  const bindings = new Map(parsed.data.filter(version => citedProjects.has(version.project_id))
    .map(version => [version.project_id, version]));
  if (!expected.length) return [...bindings.values()];

  await lockSpacePublicSummaryPublications(db, spaceId);
  const publications = await publicSummaryCitationPublications(db, spaceId, expected.map(version => version.project_id));
  for (const version of expected) {
    const publication = publications.get(version.project_id);
    const prior = bindings.get(version.project_id);
    if (!publication?.active || publication.id !== version.publication_id
      || Number(publication.source_draft_version) !== version.source_draft_version
      || (prior && (prior.publication_id !== version.publication_id || prior.source_draft_version !== version.source_draft_version))) {
      throw new ProjectManagementMutationError(
        409,
        "Review the cited public summary version before saving the Brief.",
        { code: "project_public_summary_citation_version_unavailable" },
      );
    }
    bindings.set(version.project_id, version);
  }
  return [...bindings.values()];
}
