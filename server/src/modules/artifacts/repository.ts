import { hasLineageEdgeSql } from "../access/artifactGateCandidates.js";
import { hasResearchOriginSql } from "../access/researchArtifactOriginSql.js";
import { artifactOriginLevelJoin, artifactSelectSql, detailGateSql, loadDetailRow } from "./artifactRowRead.js";
export { normalizedArtifactBodyReadable } from "./normalizedArtifactAccess.js";
import { carriesSourceLineage, sourcePostProcessingOutput } from "../access/artifactGateCandidates.js";
import {assertResearchArtifactReadable} from '../projectResearch/reportAccess.js';
import {ResearchCallContentUnavailable} from '../projectResearch/researchCallSourceAccess.js';
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type { Queryable } from "../proposals/repository.js";
import { PROJECT_DOCUMENT_MIME } from "@rainver/protocol";
import { contentFullReadSql, contentReadSql, projectReadAccessSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { bodyWithheld, type WithAccessLevel } from "../access/contentAccessTypes.js";
import { HttpError, independentPoolOrNull, type SpaceUserIdentity } from "../routeUtils/common.js";
import { recordDetailRead } from "../contentAccess/audit.js";
import { evidenceProvenanceReadableClause, sourceDerivedArtifactContextReadableClause, sourceItemFullContentReadClause } from "../sources/sourceItemAccess.js";
import { retrievalArtifactWithheld } from "../retrieval/artifactRelease.js";
import { releaseGatedArtifactType, withheldArtifactTitle } from "../retrieval/artifactDependencies.js";
import { readableObjectLineage } from "../retrieval/objectSourceConnections.js";


export interface ArtifactOut {
  id: string;
  space_id: string;
  run_id: string | null;
  proposal_id: string | null;
  artifact_type: string;
  surface_role: "user_output" | "operational" | "system_archive";
  title: string;
  mime_type: string | null;
  exportable: boolean;
  preview: boolean;
  storage_ref: string | null;
  storage_path: string | null;
  metadata_json: Record<string, unknown> | null;
  has_inline_content: boolean;
  visibility: string;
  access_level: string;
  owner_user_id: string | null;
  content: string | null;
  /** Whether a stored file can be opened (`content`) or, when exportable, downloaded. */
  has_file: boolean;
  /** The stored version, in the detail of one that can be opened: what its annotations and reading place belong to. */
  file_version_id: string | null;
  /** Whether `cover` shows a picture of its first page. */
  has_cover: boolean;
  created_at: string;
  updated_at: string;
  project_id: string | null;
  project_folder_id: string | null;
}

export interface ArtifactPage {
  items: ArtifactOut[];
  total: number;
  limit: number;
  offset: number;
}

export interface ArtifactRow {
  has_cover?: boolean;
  has_inline_content?: boolean;
  id: string;
  space_id: string;
  run_id: string | null;
  proposal_id: string | null;
  artifact_type: string;
  surface_role: "user_output" | "operational" | "system_archive";
  title: string;
  content: string | null;
  storage_ref: string | null;
  storage_path: string | null;
  file_version_id: string | null;
  canonical_format: string | null;
  mime_type: string | null;
  exportable: boolean;
  preview: boolean;
  metadata_json: Record<string, unknown> | null;
  visibility: string;
  access_level: string;
  owner_user_id: string | null;
  created_at: unknown;
  updated_at: unknown;
  project_id: string | null;
  project_folder_id: string | null;
}

interface ArtifactFilters {
  artifactType?: string | null;
  runId?: string | null;
  projectId?: string | null;
  projectFolderId?: string | null;
  includeSystemArchives?: boolean;
  documentsOnly?: boolean;
}

interface ArtifactListFilters extends ArtifactFilters {
  limit: number;
  offset: number;
}

/** The rows that the detail gate let a person read in full, and whom. A row lives as long as the request that loaded it. */
const FULL_READS = new WeakMap<object, SpaceUserIdentity>();

/** `proof` as a row of this Artifact that the detail gate, with the Space's oversight, has just let this reader read in full; else null. */
export function readInFull(proof: unknown, reader: SpaceUserIdentity & { includeOversight: boolean }, artifactId: string): Pick<ArtifactRow, "visibility" | "access_level"> | null {
  const by = typeof proof === "object" && proof !== null ? FULL_READS.get(proof) : undefined, row = proof as ArtifactRow;
  return by && reader.includeOversight && by.spaceId === reader.spaceId && by.userId === reader.userId && row.id === artifactId ? row : null;
}

export class PgArtifactRepository {
  constructor(
    protected readonly db: Queryable,
    protected readonly config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">,
  ) {}

  static fromConfig(config: ServerConfig): PgArtifactRepository {
    if (!config.databaseUrl) {
      throw new Error("Artifact repository requires SERVER_DATABASE_URL");
    }
    return new PgArtifactRepository(getDbPool(config.databaseUrl), config);
  }

  async listVisible(
    spaceId: string,
    userId: string,
    filters: ArtifactListFilters,
  ): Promise<ArtifactPage> {
    if (filters.projectId) {
      const project = await this.db.query(
        `SELECT id FROM projects WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL`,
        [filters.projectId, spaceId],
      );
      if ((project.rowCount ?? 0) === 0) throw new ArtifactValidationError("Project not found");
    }
    if (filters.projectFolderId) {
      const folder = await this.db.query(
        `SELECT id FROM project_folders WHERE id = $1 AND space_id = $2`,
        [filters.projectFolderId, spaceId],
      );
      if ((folder.rowCount ?? 0) === 0) throw new ArtifactValidationError("Project Folder not found");
    }
    // When the filters select no
    // row at all, no rule can make one readable, so an indexed probe answers
    // the common empty page (a Run without Artifacts) without planning them.
    const candidates = candidateWhere(spaceId, filters);
    const candidate = await this.db.query(`SELECT 1 FROM artifacts a ${candidates.whereSql} LIMIT 1`, candidates.params);
    if ((candidate.rowCount ?? 0) === 0) return { items: [], total: 0, limit: filters.limit, offset: filters.offset };
    // Count and page come from one statement, so both see one snapshot: a
    // concurrent write cannot make `total` disagree with the page, and a page
    // past the end still reports the visible total. The read rules are
    // evaluated once, into `visible`; the access level only for the page's
    // rows. Equal timestamps order by id, so offsets neither repeat nor skip.
    const built = buildWhere(spaceId, userId, filters);
    const limitParam = built.params.length + 1;
    const offsetParam = built.params.length + 2;
    const result = await this.db.query<{ total: string; has_research_origin: boolean } & Partial<WithAccessLevel<ArtifactRow>>>(
      `WITH visible AS MATERIALIZED (
         SELECT a.id, a.created_at, source_origin.level FROM artifacts a ${artifactOriginLevelJoin("$2")} ${built.whereSql}
       ),
       page AS (
         SELECT id, level FROM visible ORDER BY created_at DESC, id DESC
          LIMIT $${limitParam} OFFSET $${offsetParam}
       )
       SELECT t.total, r.*, ${hasResearchOriginSql("r")} AS has_research_origin, ${hasLineageEdgeSql("r")} AS has_lineage_edge
         FROM (SELECT count(*)::text AS total FROM visible) t
         LEFT JOIN LATERAL (
           ${artifactSelectSql("$2", { summary: true, paged: true })} JOIN page p ON p.id = a.id
         ) r ON true
        ORDER BY r.created_at DESC, r.id DESC`,
      [...built.params, filters.limit, filters.offset],
    );
    const rows = result.rows.filter((row) => row.id != null) as Array<WithAccessLevel<ArtifactRow> & { has_research_origin: boolean }>;
    const projectRow = async (row: typeof rows[number]) => {
      const visible = await this.gateResearchOrigin(spaceId, userId, row, "artifact list read", row.has_research_origin !== false);
      return artifactToOut(visible, false);
    };
    const items: ArtifactOut[] = [];
    if (independentPoolOrNull(this.db)) {
      items.push(...await Promise.all(rows.map(projectRow)));
    } else {
      for (const row of rows) items.push(await projectRow(row));
    }
    return {
      items,
      total: numberValue(result.rows[0]?.total) ?? 0,
      limit: filters.limit,
      offset: filters.offset,
    };
  }

  async listVisibleForRun(spaceId: string, userId: string, runId: string): Promise<ArtifactOut[]> {
    const filters = { runId, includeSystemArchives: true };
    const candidates = candidateWhere(spaceId, filters);
    const candidate = await this.db.query(`SELECT 1 FROM artifacts a ${candidates.whereSql} LIMIT 1`, candidates.params);
    if ((candidate.rowCount ?? 0) === 0) return [];

    const built = buildWhere(spaceId, userId, filters);
    const { rows } = await this.db.query<WithAccessLevel<ArtifactRow> & { has_research_origin: boolean }>(
      `${artifactSelectSql("$2", { summary: true, research: true })} ${built.whereSql} ORDER BY a.created_at ASC, a.id ASC`,
      built.params,
    );
    return Promise.all(rows.map(async (row) =>
      artifactToOut(await this.gateResearchOrigin(spaceId, userId, row, "artifact list read", row.has_research_origin !== false), false)));
  }

  async getVisible(
    spaceId: string,
    userId: string,
    artifactId: string,
    includeContent = false,
    _projectFolderId?: string | null,
    /** False when the person's card shows an Artifact it already read. */
    recordRead = true,
    /** Named: the Artifact must be that Project's and the reader admitted there. */
    projectId?: string | null,
  ): Promise<ArtifactOut | null> {
    const row = await this.loadVisibleRow(spaceId, userId, artifactId, { includeContent, projectId });
    if (!row) return null;
    if (recordRead) await recordDetailRead(this.db, {
      spaceId,
      viewerUserId: userId,
      resourceType: "artifact",
      resourceId: artifactId,
    });
    return artifactToOut(row, includeContent);
  }

  protected async loadVisibleRow(
    spaceId: string,
    userId: string,
    artifactId: string,
    options: { projectId?: string | null; includeContent?: boolean },
  ): Promise<WithAccessLevel<ArtifactRow> | null> {
    const row = await loadDetailRow(this.db, spaceId, userId, artifactId, options);
    const gated = row && await this.gateResearchOrigin(spaceId, userId, row, "artifact detail read");
    if (gated && !bodyWithheld(gated.effective_access_level)) FULL_READS.set(gated, { spaceId, userId });
    return gated;
  }
  private async gateResearchOrigin(spaceId:string,userId:string,row:WithAccessLevel<ArtifactRow>,auditReason:string,checkResearchOrigin=true):Promise<WithAccessLevel<ArtifactRow>>{
    const withheld=await originWithholding(this.db,spaceId,userId,row,auditReason,checkResearchOrigin);
    if(withheld==="research")return {...row,title:"Research report artifact",content:null,has_inline_content:false,metadata_json:null,storage_ref:null,storage_path:null,file_version_id:null,mime_type:null,owner_user_id:null,run_id:null,proposal_id:null,project_folder_id:null,exportable:false,preview:false,access_level:"summary",effective_access_level:"summary"};
    if(withheld==="lineage")return {...row,title:"Source post-processing output",content:null,has_inline_content:false,metadata_json:null,storage_ref:null,storage_path:null,file_version_id:null,exportable:false,preview:false,access_level:"summary",effective_access_level:"summary"};
    if(withheld==="source_lineage")return {...row,title:"Source-derived artifact",content:null,has_inline_content:false,metadata_json:null,storage_ref:null,storage_path:null,file_version_id:null,exportable:false,preview:false,access_level:"summary",effective_access_level:"summary"};
    if(withheld==="retrieval")return {...row,title:withheldArtifactTitle(row.artifact_type,row.title),content:null,has_inline_content:false,metadata_json:null,storage_ref:null,storage_path:null,file_version_id:null,exportable:false,preview:false,access_level:"summary",effective_access_level:"summary"};
    return row;
  }
}

/**
 * A Run's Host output files this reader could open in a preview, by the
 * detail read's own gate (`loadDetailRow` and the origin gate), without
 * recording a detail read: a conversation lists these to decide which
 * links to offer, and only an actual open is a read. `launch_id` is the
 * uploading launch (`hosts/runOutputDelivery`).
 */
export async function listReadableHostOutputs(db: Queryable, spaceId: string, userId: string, runId: string): Promise<Array<{ id: string; name: string; launch_id: string }>> {
  const result = await db.query<WithAccessLevel<ArtifactRow>>(
    `${artifactSelectSql("$3", { summary: true })}
      WHERE a.run_id = $1
        AND a.space_id = $2
        AND a.metadata_json->>'source_filename' IS NOT NULL AND a.metadata_json->>'launch_id' IS NOT NULL
        AND ${contentReadSql("artifact", "a", "$3")}
        AND ${roomRunReadAccessSql("a.run_id", "a.space_id", "$3")}
        AND ${sourceDerivedArtifactContextReadableClause("a", "$3")} AND source_origin.level > 0
      ORDER BY a.created_at ASC, a.id ASC`,
    [runId, spaceId, userId],
  );
  const readable: Array<{ id: string; name: string; launch_id: string }> = [];
  for (const row of result.rows) {
    const gated = await originWithholding(db, spaceId, userId, row, null);
    if (gated || bodyWithheld(row.effective_access_level)) continue;
    const metadata = row.metadata_json as { source_filename?: unknown; launch_id?: unknown } | null;
    if (typeof metadata?.source_filename !== "string" || typeof metadata.launch_id !== "string") continue;
    readable.push({ id: row.id, name: metadata.source_filename, launch_id: metadata.launch_id });
  }
  return readable;
}

/** Which origin gate withholds a readable row's own fields (title included):
 * a research-call output whose chain is no longer readable, a Source
 * post-processing output whose canonical lineage the reader does not read, or a Brief /
 * Explain / persisted report whose contributing refs no longer pass the
 * canonical release gate. A Brief/Explain body and metadata (answer,
 * citations, gaps, target) and a persisted report's findings, counts and
 * count-bearing title are derived from other objects: list, detail and export
 * release them only while every contributing ref passes that gate. */
async function originWithholding(
  db: Queryable, spaceId: string, userId: string, row: ArtifactRow, auditReason: string | null, checkResearchOrigin = true,
  /** `includeOversight: false`: each internal origin of its lineage read as the person alone (`readableObjectLineage`). */
  lineage: { includeOversight?: boolean } = {},
): Promise<"research" | "retrieval" | "lineage" | "source_lineage" | null> {
  // A Research output: each bound call's metadata and inputs, as the person alone when the lineage is (`lineage`).
  if (checkResearchOrigin) try{await assertResearchArtifactReadable(db,{spaceId,userId},row.id,lineage);}catch(error){if(!(error instanceof ResearchCallContentUnavailable))throw error;return "research";}
  // A Source post-processing output restates its input items, evidence, retrieval context and the Project summary
  // versions it quoted (its canonical metadata lineage): its fields reach the person only while they read all of it.
  const postProcessing = sourcePostProcessingOutput(row);
  if (postProcessing
    && (!(await sourcePostProcessingInputsReadable(db, spaceId, userId, row.metadata_json))
      || !(await readableObjectLineage(db, { spaceId, userId }, [{ resource_type: "artifact", id: row.id }], lineage)).has(`artifact:${row.id}`))) return "lineage";
  // Any other Artifact that carries Source lineage — its own provenance, a
  // Source item's summary, or Sources its metadata names — reaches the person
  // only while they read that whole lineage, by the rule every other reader of
  // it uses. Release-gated retrieval and context reports keep their own gate below.
  if (!postProcessing && !releaseGatedArtifactType(row.artifact_type) && await carriesSourceLineage(db, spaceId, row)
    && !(await readableObjectLineage(db, { spaceId, userId }, [{ resource_type: "artifact", id: row.id }], lineage)).has(`artifact:${row.id}`)) return "source_lineage";
  return await retrievalArtifactWithheld(db,{spaceId,userId},row,auditReason) ? "retrieval" : null;
}

/** Lineage checks connections; generated text also requires each input's own full-content access. */
async function sourcePostProcessingInputsReadable(db: Queryable, spaceId: string, userId: string, value: unknown): Promise<boolean> {
  const metadata = value as Record<string, unknown>;
  const ids = (field: string): string[] => Array.isArray(metadata[field])
    ? metadata[field].filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
    : [];
  const itemIds = new Set(ids("input_item_ids"));
  const evidenceIds = new Set(ids("input_evidence_ids"));
  if (typeof metadata.source_item_id === "string") itemIds.add(metadata.source_item_id);
  for (const ref of ids("retrieval_context_refs")) {
    const [, type, ...parts] = ref.split(":");
    if (type === "source_item") itemIds.add(parts.join(":"));
    if (type === "extracted_evidence") evidenceIds.add(parts.join(":"));
  }
  if (!itemIds.size && !evidenceIds.size) return true;
  const result = await db.query<{ readable: boolean }>(
    `SELECT NOT EXISTS (
       SELECT 1 FROM unnest($3::text[]) AS input(id)
        WHERE NOT EXISTS (
          SELECT 1 FROM source_items ii
           WHERE ii.space_id = $1 AND ii.id = input.id AND ii.deleted_at IS NULL
             AND ${sourceItemFullContentReadClause("ii", "$2")}
        )
     ) AND NOT EXISTS (
       SELECT 1 FROM unnest($4::text[]) AS input(id)
        WHERE NOT EXISTS (
          SELECT 1 FROM extracted_evidence ee
           WHERE ee.space_id = $1 AND ee.id = input.id AND ee.deleted_at IS NULL
             AND ${contentFullReadSql("extracted_evidence", "ee", "$2", { includeOversight: false })}
             AND ${evidenceProvenanceReadableClause("ee", "$2", true, { includeOversight: false })}
        )
     ) AS readable`,
    [spaceId, userId, [...itemIds], [...evidenceIds]],
  );
  return result.rows[0]?.readable === true;
}

/** Export availability for linked artifact rows, without recording a detail read. */
export async function artifactExportAvailable(db: Queryable, identity: { spaceId: string; userId: string }, artifactId: string): Promise<boolean> {
  const row = await loadDetailRow(db, identity.spaceId, identity.userId, artifactId);
  if (!row || !row.exportable || bodyWithheld(row.effective_access_level)) return false;
  return artifactOriginReleased(db, identity, row);
}

async function artifactOriginReleased(
  db: Queryable, identity: { spaceId: string; userId: string }, row: ArtifactRow, options: { includeOversight?: boolean } = {}, checkResearchOrigin = true,
): Promise<boolean> {
  try {
    return await originWithholding(db, identity.spaceId, identity.userId, row, null, checkResearchOrigin, options) === null;
  } catch (error) {
    // A missing or unreconciled origin cannot release this artifact's fields.
    if (error instanceof HttpError && (error.statusCode === 404 || error.statusCode === 409)) return false;
    throw error;
  }
}

/**
 * Whether the Artifact detail reader would show this person the Artifact's
 * own title now: the same row gate (content ACL, Run Room, Source-derived
 * gate) and origin gates (research call, retrieval/report release) as
 * `getVisible`, recording no read. A summary-level Artifact's title is
 * released, as on its detail page; a withheld or unreadable one is not.
 */
export async function artifactTitleReleased(db: Queryable, identity: { spaceId: string; userId: string }, artifactId: string): Promise<boolean> {
  const row = await loadDetailRow(db, identity.spaceId, identity.userId, artifactId);
  return row ? artifactOriginReleased(db, identity, row) : false;
}

/**
 * The level at which the Artifact detail reader would show this Artifact to
 * this person now — its row gate (content ACL, Run Room, Source-derived
 * context and origin level) and origin gates — without recording a read:
 * `full`, `summary`, or `deny` when it would not show it at all. A record
 * that cites an Artifact (a claim's evidence) is read at this level.
 *
 * With `includeOversight: false` (a model release's own gate: a Task's present output, an evaluation's evidence, an
 * Artifact pinned through its own gate) every part of that gate is the person's alone: the Artifact's own ACL and the
 * level it serves, a Source-derived Artifact's (a Reader document or raw snapshot) live Source item and snapshot origins
 * (`sourceDerivedArtifactOriginLevelSql`: none denies it, only a summary-level one serves it at summary), and each
 * internal origin of the Source lineage it carries (`readableObjectLineage`) — so the Space's oversight of the Artifact
 * or of the content it copies never lends it a level.
 */
export async function artifactReadLevel(
  db: Queryable, identity: { spaceId: string; userId: string }, artifactId: string, options: { includeOversight?: boolean } = {},
): Promise<"full" | "summary" | "deny"> {
  const row = await loadDetailRow(db, identity.spaceId, identity.userId, artifactId, { includeOversight: options.includeOversight });
  if (!row || !(await artifactOriginReleased(db, identity, row, options))) return "deny";
  return bodyWithheld(row.effective_access_level) ? "summary" : "full";
}

/** Those of many Artifacts whose `artifactReadLevel` is `full`, asked together as in a list read. */
export async function artifactsReadInFull(
  db: Queryable, identity: { spaceId: string; userId: string }, artifactIds: readonly string[], options: { includeOversight?: boolean } = {},
): Promise<{ id: string; title: string; visibility: string; access_level: string }[]> {
  const alone = options.includeOversight === false ? { includeOversight: false as const } : undefined;
  if (!artifactIds.length) return [];
  const { rows } = await db.query<WithAccessLevel<ArtifactRow> & { has_research_origin: boolean }>(
    `${artifactSelectSql("$3", { summary: true, research: true, ...alone })} WHERE a.id = ANY($1::varchar[]) AND ${detailGateSql(alone)}`,
    [artifactIds, identity.spaceId, identity.userId]);
  const full = [];
  for (const row of rows) {
    if (!bodyWithheld(row.effective_access_level) && await artifactOriginReleased(db, identity, row, options, row.has_research_origin)) full.push(row);
  }
  return full;
}

/**
 * The Artifact's inline body as the detail reader would release it to this
 * person now — the same row gate and origin gates (research call with its
 * recursive `input_refs`, retrieval/report release) as `getVisible`, at
 * `full` level — or null when that reader would withhold it. Records no read;
 * a caller that must hold the decision to its response holds
 * `lockArtifactReleaseClosure` first.
 */
export async function artifactBodyReleased(db: Queryable, identity: { spaceId: string; userId: string }, artifactId: string): Promise<string | null> {
  const row = await loadDetailRow(db, identity.spaceId, identity.userId, artifactId, { includeContent: true });
  if (!row || bodyWithheld(row.effective_access_level)) return null;
  return await originWithholding(db, identity.spaceId, identity.userId, row, null) === null ? row.content : null;
}

export class ArtifactValidationError extends Error {
  readonly statusCode = 422;
}

/** Files that open or download as documents: every Project document, and other output only when it is a PDF or Word file. */
function documentFilter(param: string): string {
  return `(a.file_version_id IS NOT NULL OR a.storage_path IS NOT NULL) AND a.exportable AND (
    a.artifact_type = 'project_document' OR a.mime_type = ANY(${param}::text[])
    OR (COALESCE(a.mime_type, 'application/octet-stream') = 'application/octet-stream'
      AND COALESCE(a.storage_path ~* '[.](pdf|docx)$', a.canonical_format IN ('pdf', 'docx'), false))
  )`;
}

/** Whether the row keeps a file besides or instead of an inline body: in the file store, or by its path alone. */
export const hasFile = (row: ArtifactRow) => row.file_version_id !== null || row.storage_path !== null;

function buildWhere(
  spaceId: string,
  userId: string,
  filters: ArtifactFilters,
): { whereSql: string; params: unknown[] } {
  const params: unknown[] = [spaceId, userId];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const workspaceParam = filters.projectFolderId ? add(filters.projectFolderId) : null;
  const clauses = [
    `a.space_id = $1`,
    contentReadSql("artifact", "a", "$2"),
    roomRunReadAccessSql("a.run_id", "a.space_id", "$2"),
    sourceDerivedArtifactContextReadableClause("a", "$2"),
    "source_origin.level > 0",
  ];
  if (!filters.includeSystemArchives) clauses.push(`a.surface_role <> 'system_archive'`);
  if (filters.documentsOnly) clauses.push(documentFilter(add(Object.values(PROJECT_DOCUMENT_MIME))));
  if (filters.artifactType) clauses.push(`a.artifact_type = ${add(filters.artifactType)}`);
  if (filters.runId) clauses.push(`a.run_id = ${add(filters.runId)}`);
  if (filters.projectId) clauses.push(`a.project_id = ${add(filters.projectId)}`);
  if (filters.documentsOnly && filters.projectId) clauses.push(projectReadAccessSql("a.space_id", "a.project_id", "$2"));
  if (workspaceParam) clauses.push(`a.project_folder_id = ${workspaceParam}`);
  return { whereSql: `WHERE ${clauses.join(" AND ")}`, params };
}

/**
 * The rows `buildWhere`'s filters select before any read rule. It may only
 * prove that nothing exists to read (the read rules can only remove rows),
 * never that something is readable.
 */
function candidateWhere(
  spaceId: string,
  filters: ArtifactFilters,
): { whereSql: string; params: unknown[] } {
  const params: unknown[] = [spaceId];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const clauses = [`a.space_id = $1`];
  if (!filters.includeSystemArchives) clauses.push(`a.surface_role <> 'system_archive'`);
  if (filters.documentsOnly) clauses.push(documentFilter(add(Object.values(PROJECT_DOCUMENT_MIME))));
  if (filters.artifactType) clauses.push(`a.artifact_type = ${add(filters.artifactType)}`);
  if (filters.runId) clauses.push(`a.run_id = ${add(filters.runId)}`);
  if (filters.projectId) clauses.push(`a.project_id = ${add(filters.projectId)}`);
  if (filters.projectFolderId) clauses.push(`a.project_folder_id = ${add(filters.projectFolderId)}`);
  return { whereSql: `WHERE ${clauses.join(" AND ")}`, params };
}

export function artifactToOut(row: WithAccessLevel<ArtifactRow>, includeContent: boolean): ArtifactOut {
  return {
    id: row.id,
    space_id: row.space_id,
    run_id: row.run_id,
    proposal_id: row.proposal_id,
    artifact_type: row.artifact_type,
    surface_role: row.surface_role,
    title: row.title,
    mime_type: row.mime_type,
    exportable: Boolean(row.exportable) && !bodyWithheld(row.effective_access_level),
    preview: Boolean(row.preview),
    storage_ref: row.storage_ref,
    storage_path: row.storage_path,
    metadata_json: row.metadata_json,
    has_inline_content: row.has_inline_content ?? Boolean(row.content),
    has_file: hasFile(row),
    file_version_id: includeContent && !bodyWithheld(row.effective_access_level) ? row.file_version_id : null,
    has_cover: Boolean(row.has_cover) && row.file_version_id !== null && !bodyWithheld(row.effective_access_level),
    visibility: row.visibility,
    access_level: row.access_level,
    owner_user_id: row.owner_user_id,
    content: includeContent && !bodyWithheld(row.effective_access_level) ? row.content : null,
    created_at: dateValue(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateValue(row.updated_at) ?? new Date(0).toISOString(),
    project_id: row.project_id,
    project_folder_id: row.project_folder_id,
  };
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function dateValue(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}
