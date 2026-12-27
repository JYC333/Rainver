import { hasLineageEdgeSql } from "../access/artifactGateCandidates.js";
import { hasResearchOriginSql } from "../access/researchArtifactOriginSql.js";
import { contentAccessLevelSql, contentReadSql, projectReadAccessSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import type { WithAccessLevel } from "../access/contentAccessTypes.js";
import { versionCoveredSql } from "../files/shownSql.js";
import type { Queryable } from "../routeUtils/common.js";
import { sourceDerivedArtifactContextReadableClause, sourceDerivedArtifactOriginLevelSql } from "../sources/sourceItemAccess.js";
import type { ArtifactRow } from "./repository.js";

const ARTIFACT_ACCESS = contentResourceDefinition("artifact")!;

/** The detail reader's row gate: content ACL, the producing Run's Room and
 * the Source-derived context and current origin level. With `includeOversight: false` the ACL, the level it serves and
 * the Source-derived origin level are the person's alone: the Space's oversight lends none of them. */
/** The row gate of the detail read: Space `$2`, person `$3`. */
export const detailGateSql = (alone: { includeOversight: false } | undefined) => `a.space_id = $2
        AND ${contentReadSql("artifact", "a", "$3", alone)}
        AND ${roomRunReadAccessSql("a.run_id", "a.space_id", "$3")}
        AND ${sourceDerivedArtifactContextReadableClause("a", "$3")} AND source_origin.level > 0`;

export async function loadDetailRow(
  db: Queryable, spaceId: string, userId: string, artifactId: string,
  { projectId, includeContent, includeOversight }: { projectId?: string | null; includeContent?: boolean; includeOversight?: boolean } = {},
): Promise<WithAccessLevel<ArtifactRow> | null> {
  const alone = includeOversight === false ? { includeOversight: false as const } : undefined;
  const { rows: [row = null] } = await db.query<WithAccessLevel<ArtifactRow>>(
    `${artifactSelectSql("$3", { summary: !includeContent, ...alone })}
      WHERE a.id = $1
        AND ${detailGateSql(alone)}
        ${projectId ? `AND a.project_id = $4 AND ${projectReadAccessSql("a.space_id", "a.project_id", "$3")}` : ""}`,
    projectId ? [artifactId, spaceId, userId, projectId] : [artifactId, spaceId, userId],
  );
  return row;
}

export function artifactOriginLevelJoin(userExpr: string, alone?: { includeOversight: false }): string {
  // Keep the origin result shared by the read filter and the returned access level.
  return `CROSS JOIN LATERAL (SELECT ${sourceDerivedArtifactOriginLevelSql("a", userExpr, alone)} AS level OFFSET 0) source_origin`;
}

function artifactEffectiveAccessLevelSql(userExpr: string, sourceLevel: string, alone?: { includeOversight: false }): string {
  return `CASE WHEN ${contentAccessLevelSql({ definition: ARTIFACT_ACCESS, alias: "a", userExpr, ...alone })} = 'full'
                        AND ${sourceLevel} = 2
                      THEN 'full' ELSE 'summary' END`;
}

/** `includeOversight: false`: the level served and the Source-derived origin level are the person's alone. */
export function artifactSelectSql(userExpr: string, options: { summary?: boolean; research?: boolean; paged?: boolean; includeOversight?: false } = {}): string {
  const alone = options.includeOversight === false ? { includeOversight: false as const } : undefined;
  return `SELECT a.id, a.space_id, a.run_id, a.proposal_id, a.artifact_type, a.surface_role,
                 a.title, ${options.summary ? "NULL::text AS content, COALESCE(octet_length(a.content)>0,false) AS has_inline_content" : "a.content"}, a.storage_ref, a.storage_path, a.file_version_id, a.canonical_format, a.mime_type,
                 a.exportable, a.preview, a.metadata_json, a.visibility, a.access_level,
                 a.owner_user_id, a.created_at, a.updated_at, a.project_id, a.project_folder_id, ${versionCoveredSql("a.file_version_id")} AS has_cover,
                 ${artifactEffectiveAccessLevelSql(userExpr, options.paged ? "p.level" : "source_origin.level", alone)} AS effective_access_level
                 ${options.research ? `, ${hasResearchOriginSql("a")} AS has_research_origin, ${hasLineageEdgeSql("a")} AS has_lineage_edge` : ""}
            FROM artifacts a ${options.paged ? "" : artifactOriginLevelJoin(userExpr, alone)}`;
}
