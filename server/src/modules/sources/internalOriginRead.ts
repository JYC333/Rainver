import { readVisibleRunRows, type DomainRunReadGate } from "../runs/visibleRunRead.js";
import { applyContentReadGuard, contentRowAccess, contentRowDecision } from "../access/contentRowAccess.js";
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
export async function readableInternalOriginsWith(
  gate: DomainRunReadGate,
  normalizedArtifactBodyReadable: typeof import("../artifacts/repository.js").normalizedArtifactBodyReadable,
  db: Queryable, identity: SpaceUserIdentity, origins: readonly InternalOrigin[], options: { includeOversight?: boolean } = {},
): Promise<Set<string>> {
  const alone = options.includeOversight === false;
  const ownFull = async (type: string, id: string) => !alone || await contentRowDecision(db, identity, type, id, { includeOversight: false }) === "full";
  const byKey = new Map(origins.map(origin => [`${origin.resource_type}:${origin.id}`, origin]));
  const readable = new Set<string>();
  for (const [key, origin] of byKey) {
    if (origin.resource_type === "artifact") {
      // As the person alone, the Source item or snapshot a Source-derived Artifact copies is judged without oversight too.
      if (!await normalizedArtifactBodyReadable(db, identity, origin.id, options)) continue;
      if (alone) {
        // The normalized gate has already checked Research and refused all
        // report/derived types. Only the own row decision and guard remain.
        const row = await contentRowAccess(db, identity, "artifact", origin.id, false);
        if (await applyContentReadGuard(db, identity, "artifact", origin.id, row?.effective_access_level) !== "full") continue;
      }
      readable.add(key);
    } else if (origin.resource_type === "activity_record") {
      const available = await db.query(
        `SELECT id FROM activity_records WHERE space_id=$1 AND id=$2 AND status NOT IN ('archived', 'failed')
          AND NOT ${contentOwnerOnlySql("activity", "activity_records")}`,
        [identity.spaceId, origin.id],
      );
      if (available.rows.length && await contentRowDecision(db, identity, "activity", origin.id) === "full" && await ownFull("activity", origin.id)) readable.add(key);
    } else if (origin.resource_type === "run_event") {
      const read = (await readVisibleRunRows(gate, db, identity.spaceId, identity.userId, [origin.runId])).get(origin.runId);
      if (read && "error" in read) throw read.error;
      if (read?.run.effective_access_level === "full" && await ownFull("run", origin.runId)) readable.add(key);
    }
  }
  return readable;
}
