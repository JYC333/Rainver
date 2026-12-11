import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { contentOwnerOnlySql } from "../access/contentAccessSql.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";

export type InternalOrigin =
  | { resource_type: "artifact" | "activity_record"; id: string }
  | { resource_type: "run_event"; id: string; runId: string };

/**
 * Only checks the origin's own gate. The lineage walk checks dependencies once. With `includeOversight: false` each
 * origin must also be read in full by its own ACL as the person alone (an Activity's, Artifact's or Run's B11
 * decision without oversight): what a model release or a member's notice judges, where oversight is audit and must not
 * become a route out (`architecture/SECURITY_AND_ACCESS_BOUNDARIES.md`).
 */
export async function readableInternalOrigins(
  db: Queryable, identity: SpaceUserIdentity, origins: readonly InternalOrigin[], options: { includeOversight?: boolean } = {},
): Promise<Set<string>> {
  const alone = options.includeOversight === false;
  const ownFull = async (type: string, id: string) => !alone || await contentDecisionFromDb(db, identity, type, id, { includeOversight: false }) === "full";
  const byKey = new Map(origins.map(origin => [`${origin.resource_type}:${origin.id}`, origin]));
  const readable = new Set<string>();
  for (const [key, origin] of byKey) {
    if (origin.resource_type === "artifact") {
      const { normalizedArtifactBodyReadable } = await import("../artifacts/repository.js");
      // As the person alone, the Source item or snapshot a Source-derived Artifact copies is judged without oversight too.
      if (await normalizedArtifactBodyReadable(db, identity, origin.id, alone ? { includeOversight: false } : {})
        && await ownFull("artifact", origin.id)) readable.add(key);
    } else if (origin.resource_type === "activity_record") {
      const available = await db.query(
        `SELECT id FROM activity_records WHERE space_id=$1 AND id=$2 AND status NOT IN ('archived', 'failed')
          AND NOT ${contentOwnerOnlySql("activity", "activity_records")}`,
        [identity.spaceId, origin.id],
      );
      if (available.rows.length && await contentDecisionFromDb(db, identity, "activity", origin.id) === "full" && await ownFull("activity", origin.id)) readable.add(key);
    } else if (origin.resource_type === "run_event") {
      const { PgRunRepository } = await import("../runs/repository.js");
      const run = await new PgRunRepository(db).getVisibleRun(identity.spaceId, identity.userId, origin.runId);
      if (run?.effective_access_level === "full" && await ownFull("run", origin.runId)) readable.add(key);
    }
  }
  return readable;
}
