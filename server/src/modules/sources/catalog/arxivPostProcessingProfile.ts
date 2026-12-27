import type { SourceItemRow } from "../sourceRepositoryRows.js";
import { nonBlankStrings, optionalObject, optionalString } from "../../routeUtils/values.js";

export const ARXIV_NEW_PAPERS_CONTENT_PROFILE = "arxiv_new_papers";

export const ARXIV_NEW_PAPERS_PROFILE_GUIDANCE = [
  "- Treat the input as newly materialized arXiv papers.",
  "- For screening runs, judge papers as Must read, Maybe, or Ignore before writing the digest.",
  "- Group papers by primary category or topic when that makes the digest easier to scan.",
  "- For notable papers, include the title, authors, arXiv id, category, research question, method, contribution, why it matters, and a concrete next action.",
  "- Use arXiv metadata fields when present; do not infer category, version, DOI, or publication dates that are not supplied.",
  "- Prefer research signal over feed mechanics; skip generic source bookkeeping unless it affects follow-up.",
];

export function arxivPostProcessingItemMetadataLines(item: SourceItemRow): string[] {
  const metadata = optionalObject(item.metadata_json);
  if (!metadata) return [];
  const lines: string[] = [];
  const arxivId = optionalString(metadata.arxiv_id);
  const version = optionalString(metadata.arxiv_version);
  if (arxivId) lines.push(`arXiv: ${arxivId}${version ? ` ${version}` : ""}`);
  const primaryCategory = optionalString(metadata.primary_category);
  const categories = nonBlankStrings(metadata.categories);
  if (primaryCategory || categories.length > 0) {
    const categoryLabels = [
      primaryCategory,
      ...categories.filter((category) => category !== primaryCategory),
    ].filter((category): category is string => Boolean(category));
    lines.push(`Categories: ${categoryLabels.join(", ")}`);
  }
  const publishedAt = optionalString(metadata.published_at);
  const updatedAt = optionalString(metadata.updated_at);
  if (publishedAt || updatedAt) {
    lines.push(`Published/updated: ${publishedAt ?? "unknown"} / ${updatedAt ?? "unknown"}`);
  }
  const doi = optionalString(metadata.doi);
  if (doi) lines.push(`DOI: ${doi}`);
  const comment = optionalString(metadata.comment);
  if (comment) lines.push(`Comment: ${comment.slice(0, 500)}`);
  return lines;
}
