import {
  type CanonicalObject,
  type RetrievalDomainAdapter,
  type RetrievalObjectRef,
  type RetrievalObjectType,
  type RevalidatedObject,
} from "../retrieval/index.js";
// Runtime imports name their own files, not the retrieval barrel: registries register this adapter at
// module load, so this module must stay outside the import cycle the barrel belongs to.
import { RetrievalRegistry } from "../retrieval/registry.js";
import { noteCaptureReadableTargets } from "../retrieval/sourcePolicy.js";
import { citedSourceLineages } from "../retrieval/objectSourceConnections.js";
import { withReadSnapshot } from "../routeUtils/common.js";

const PROJECT_PUBLIC_SUMMARY_OBJECT_TYPES = ["project_public_summary"] as const;

interface ProjectPublicSummaryProjectionRow {
  project_id: string;
  name: string;
  description: string | null;
  current_focus: string | null;
  owner_user_id: string | null;
  status: string;
  summary_text: string;
  topics_json: unknown;
  highlights_json: unknown;
  source_refs_json: unknown;
  published_at: Date | string | null;
}

type ProjectPublicSummaryReadRow = ProjectPublicSummaryProjectionRow & {
  publication_id: string;
  source_draft_version: number;
};

/**
 * Projects domain adapter for the shared zero-LLM retrieval engine.
 *
 * It indexes only the deliberately public, redacted high-level project summary,
 * and only its **published** snapshot (`project_public_summary_publications`).
 * The working draft is never read here: a writer's unapproved edit must not
 * reach the index. Concrete project memory, artifacts, docs, and memo content
 * are never read here either and remain behind their own project/member gates.
 */
export const projectRetrievalAdapter: RetrievalDomainAdapter = {
  objectTypes: PROJECT_PUBLIC_SUMMARY_OBJECT_TYPES,

  async loadCanonical(db, spaceId, _objectType, objectId): Promise<CanonicalObject | null> {
    const row = await loadSummaryRow(db, spaceId, objectId);
    if (!row || row.status !== "active") return null;
    const [lineage] = await citedSourceLineages(db, spaceId, [row.source_refs_json]);
    if (!lineage) return null;
    const topics = stringArray(row.topics_json);
    const highlights = stringArray(row.highlights_json);
    return {
      objectType: "project_public_summary",
      objectId: row.project_id,
      title: row.name,
      slug: null,
      projectFolderId: null,
      ownerUserId: row.owner_user_id,
      visibility: "space_shared",
      status: "published",
      objectProfile: "project_public_summary",
      aliases: [...topics],
      text: joinText([
        row.name,
        row.description,
        row.current_focus,
        row.summary_text,
        topics.join("\n"),
        highlights.join("\n"),
      ]),
      // The published version's whole cited lineage; one that cannot be verified is not projected.
      sourceConnectionIds: lineage.connections,
      summaryPublication: {
        publication_id: row.publication_id,
        source_draft_version: Number(row.source_draft_version),
      },
      updatedAt: summaryIsoOrNull(row.published_at),
    };
  },

  async revalidate(db, spaceId, _objectType, objectId, viewerUserId): Promise<RevalidatedObject | null> {
    return (await revalidateProjectSummaries(db, spaceId, [objectId], viewerUserId)).get(objectId) ?? null;
  },

  async revalidateMany(db, spaceId, _objectType, objectIds, viewerUserId): Promise<Map<string, RevalidatedObject>> {
    return revalidateProjectSummaries(db, spaceId, objectIds, viewerUserId);
  },

  async listObjectIds(db, spaceId): Promise<RetrievalObjectRef[]> {
    const result = await db.query<{ project_id: string }>(
      `SELECT pub.project_id
         FROM project_public_summary_publications pub
         JOIN projects p
           ON p.id = pub.project_id
          AND p.space_id = pub.space_id
        WHERE pub.space_id = $1
          AND p.status = 'active'
          AND p.deleted_at IS NULL`,
      [spaceId],
    );
    return result.rows.map((row) => ({
      objectType: "project_public_summary" as RetrievalObjectType,
      objectId: row.project_id,
    }));
  },
};

export const projectRetrievalRegistry = new RetrievalRegistry();
projectRetrievalRegistry.register(projectRetrievalAdapter);

async function revalidateProjectSummaries(
  db: Parameters<RetrievalDomainAdapter["revalidate"]>[0],
  spaceId: string,
  projectIds: readonly string[],
  viewerUserId: string,
): Promise<Map<string, RevalidatedObject>> {
  const ids = uniqueIds(projectIds);
  if (ids.length === 0) return new Map();
  // The version, the lineage of what it cites and the Notes on the way, from one snapshot (as the Knowledge and
  // Memory adapters read theirs): an edit between them never pairs one version's text with another's lineage.
  return withReadSnapshot(db, async (db) => {
  const result = await db.query<ProjectPublicSummaryReadRow>(
    `SELECT pub.project_id,
            pub.id AS publication_id,
            pub.source_draft_version,
            p.name,
            p.description,
            p.current_focus,
            p.owner_user_id,
            p.status,
            pub.summary_text,
            pub.topics_json,
            pub.highlights_json,
            pub.source_refs_json
       FROM project_public_summary_publications pub
       JOIN projects p
         ON p.id = pub.project_id
        AND p.space_id = pub.space_id
      WHERE pub.space_id = $1
        AND pub.project_id = ANY($2::varchar[])
        AND p.deleted_at IS NULL
        AND p.status = 'active'`,
    [spaceId, ids],
  );
  // The published version's citations, read in the same statement, and the whole lineage they carry now
  // (`citedSourceLineages`: through any cited Note, Memory entry or Artifact). A version whose lineage cannot
  // be verified is dropped, and so is one carrying a Note whose captured text the viewer may not read.
  const lineages = await citedSourceLineages(db, spaceId, result.rows.map((row) => row.source_refs_json));
  const notes = [...new Set(lineages.flatMap((found) => found?.notes ?? []))];
  const readableNotes = notes.length ? await noteCaptureReadableTargets(db, spaceId, "note", notes, { viewerUserId }) : new Set<string>();
  return new Map(
    result.rows.flatMap((row, index) => {
      const lineage = lineages[index];
      if (!lineage || !lineage.notes.every((note) => readableNotes.has(note))) return [];
      const topics = stringArray(row.topics_json);
      return [[row.project_id, {
        sourceConnectionIds: lineage.connections,
        title: row.name,
        exactAliases: topics,
        summaryPublication: {
          publication_id: row.publication_id,
          source_draft_version: row.source_draft_version,
        },
        text: joinText([
          row.current_focus,
          row.summary_text,
          topics.join("\n"),
          stringArray(row.highlights_json).join("\n"),
        ]),
      }] as const];
    }),
  );
  });
}

async function loadSummaryRow(
  db: Parameters<RetrievalDomainAdapter["loadCanonical"]>[0],
  spaceId: string,
  projectId: string,
): Promise<ProjectPublicSummaryReadRow | null> {
  const result = await db.query<ProjectPublicSummaryReadRow>(
    `SELECT pub.project_id,
            pub.id AS publication_id,
            pub.source_draft_version,
            p.name,
            p.description,
            p.current_focus,
            p.owner_user_id,
            p.status,
            pub.summary_text,
            pub.topics_json,
            pub.highlights_json,
            pub.source_refs_json,
            pub.published_at
       FROM project_public_summary_publications pub
       JOIN projects p
         ON p.id = pub.project_id
        AND p.space_id = pub.space_id
      WHERE pub.space_id = $1
        AND pub.project_id = $2
        AND p.deleted_at IS NULL
      LIMIT 1`,
    [spaceId, projectId],
  );
  return result.rows[0] ?? null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function joinText(parts: Array<string | null>): string {
  return parts
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .join("\n");
}

/** Normalize a pg timestamptz (Date or string) to an ISO string, or null. */
function summaryIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => id.length > 0))];
}
