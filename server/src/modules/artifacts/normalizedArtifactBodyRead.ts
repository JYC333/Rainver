import { bodyWithheld } from "../access/contentAccessTypes.js";
import { ResearchCallContentUnavailable } from "../projectResearch/researchCallSourceAccess.js";
import { releaseGatedArtifactType } from "../retrieval/artifactDependencies.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { sourceDerivedArtifactOriginLevelSql } from "../sources/sourceItemAccess.js";
import { loadDetailRow } from "./artifactRowRead.js";

/** The independent part of the Artifact body gate for a normalized copy.
 * The caller resolves Source lineage in its bounded walk. Reports with their
 * own release closure can refer back to Evidence, so they cannot use this gate.
 * With `includeOversight: false`, a Source-derived Artifact's body (a Reader
 * document or raw snapshot) also needs its live Source item or snapshot origin
 * read in full as the person alone (`sourceDerivedArtifactOriginLevelSql`): a
 * model release or a member's notice never borrows oversight of the content it copies. */
export async function normalizedArtifactBodyReadableWith(
  assertResearchArtifactReadable: typeof import("../projectResearch/reportAccess.js").assertResearchArtifactReadable,
  db: Queryable, identity: SpaceUserIdentity, id: string, options: { includeOversight?: boolean } = {},
): Promise<boolean> {
  // As the person alone, every part of the gate is theirs: the Artifact's own ACL and level, and the research call's
  // metadata and inputs (`assertResearchArtifactReadable` without oversight), as `artifactReadLevel` judges them.
  const alone = options.includeOversight === false ? { includeOversight: false } : {};
  const row = await loadDetailRow(db, identity.spaceId, identity.userId, id, alone);
  if (!row || bodyWithheld(row.effective_access_level) || releaseGatedArtifactType(row.artifact_type)) return false;
  if (options.includeOversight === false) {
    const alone = await db.query<{ level: number }>(
      `SELECT ${sourceDerivedArtifactOriginLevelSql("a", "$3", { includeOversight: false })} AS level FROM artifacts a WHERE a.id=$1 AND a.space_id=$2`,
      [id, identity.spaceId, identity.userId]);
    if (Number(alone.rows[0]?.level ?? 0) < 2) return false;
  }
  try {
    await assertResearchArtifactReadable(db, identity, id, alone);
    return true;
  } catch (error) {
    if (error instanceof ResearchCallContentUnavailable || (error instanceof HttpError && [404, 409].includes(error.statusCode))) return false;
    throw error;
  }
}
