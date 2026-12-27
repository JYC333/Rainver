import { randomUUID } from "node:crypto";
import { RETRIEVAL_OBJECT_TYPE_VALUES } from "@rainver/protocol";
import { isContentVisibility, type ContentVisibility } from "../access/contentAccessTypes.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentPolicyGuard } from "../access/contentPolicyGuards.js";
import { contentAccessLevelSql, contentOwnerOnlySql, runReadSql } from "../access/contentAccessSql.js";
import { artifactTitleReleased } from "../artifacts/repository.js";
import { proposalTitleReleased } from "../proposals/repository.js";
import { HttpError, type Queryable, type SpaceUserIdentity, withQueryableTransaction } from "../routeUtils/common.js";
import { contentResourceTypeForRetrievalObject } from "./audit.js";
import { lockingTransaction } from "../files/index.js";
import { lockDemotionReleaseClosure, prepareDemotionReleaseClosure } from "./demotionReleaseClosure.js";

const DISCLOSURE_TTL_MS = 15 * 60 * 1000;

interface DemotionExposure {
  readers: Array<{
    user_id: string;
    display_name: string;
    access_count: number;
    last_accessed_at: string;
    link: string;
  }>;
  consuming_runs: Array<{
    run_id: string;
    title: string;
    status: string;
    link: string;
  }>;
  shared_derived_outputs: Array<{
    resource_type: "artifact" | "proposal";
    id: string;
    title: string;
    visibility: string;
    link: string;
  }>;
}

interface DemotionDisclosure {
  confirmation_id: string;
  expires_at: string;
  resource_type: string;
  resource_id: string;
  target_visibility: ContentVisibility;
  exposure: DemotionExposure;
}

/** The Runs and outputs whose read closure a transaction holds together with a guarded row. */
const heldTogether = new WeakMap<object, string>();

/**
 * Whether the type's guard covers the row, which the guard then holds. A guarded row lies behind its document's file,
 * where no Project and no Run may be locked any more. So the read closure of the Runs and outputs that the row's exposure
 * names, or of these `objects`, is locked in the same pass, ahead of the file.
 */
export async function lockGuardedContent(
  tx: Queryable, identity: SpaceUserIdentity, resourceType: string, resourceId: string, objects?: ExposureObjects,
): Promise<boolean> {
  return await contentPolicyGuard(resourceType)?.lockForUpdate(tx, identity, resourceId, async () => {
    const named = objects ?? exposureObjects(await new ContentDemotionService(tx).exposure(identity, resourceType, resourceId));
    heldTogether.set(lockingTransaction(tx), stableJson(named));
    return prepareDemotionReleaseClosure(tx, identity, { resource: { type: resourceType, id: resourceId }, resourceElsewhere: true, ...named });
  }) ?? false;
}

export class ContentDemotionService {
  constructor(private readonly db: Queryable) {}

  async disclose(
    identity: SpaceUserIdentity,
    resourceType: string,
    resourceId: string,
    targetVisibility: ContentVisibility,
  ): Promise<DemotionDisclosure> {
    return failClosedOnLockConflict(() => withQueryableTransaction(this.db, async (tx) => {
      await lockGuardedContent(tx, identity, resourceType, resourceId);
      const currentVisibility = await this.requireOwner(tx, identity, resourceType, resourceId);
      if (!narrowsVisibility(currentVisibility, targetVisibility)) {
        throw new HttpError(422, "Demotion target must be narrower than current visibility");
      }
      const exposure = await this.lockedExposure(tx, identity, resourceType, resourceId);
      await this.requireOwner(tx, identity, resourceType, resourceId);
      const confirmationId = randomUUID();
      const expiresAt = new Date(Date.now() + DISCLOSURE_TTL_MS).toISOString();
      await tx.query(
        `INSERT INTO content_demotion_disclosures (
           id, space_id, resource_type, resource_id, owner_user_id,
           target_visibility, exposure_snapshot_json, disclosed_at, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,now(),$8)`,
        [confirmationId, identity.spaceId, resourceType, resourceId,
          identity.userId, targetVisibility, JSON.stringify(exposure), expiresAt],
      );
      return {
        confirmation_id: confirmationId,
        expires_at: expiresAt,
        resource_type: resourceType,
        resource_id: resourceId,
        target_visibility: targetVisibility,
        exposure,
      };
    }));
  }

  /**
   * The disclosure a command recorded, released only to the person who still
   * owns the resource. The stored snapshot stays byte-for-byte what the later
   * demotion is compared against, but owning the source does not authorize the
   * Runs and outputs it names: each title is released only while that object's
   * own detail reader would release it to the owner now (a Run's title is its
   * instruction, so it needs full access), otherwise the entry keeps its
   * pointer and a placeholder. One transaction: the named objects' read
   * closure is share-locked (`lockDemotionReleaseClosure`) before ownership
   * and every title decision are re-read, and stays held until the response
   * built from them commits, so a revocation either commits first and is seen
   * or waits for this read. Expired and consumed disclosures read back the
   * same way.
   */
  async read(identity: SpaceUserIdentity, resourceType: string, resourceId: string, confirmationId: string): Promise<DemotionDisclosure & { consumed: boolean }> {
    return failClosedOnLockConflict(() => withQueryableTransaction(this.db, async (tx) => {
      const disclosure = async (lock: boolean) => (await tx.query<{ target_visibility: string; exposure_snapshot_json: DemotionExposure; expires_at: Date | string; consumed_at: Date | string | null }>(
        `SELECT target_visibility, exposure_snapshot_json, expires_at, consumed_at
           FROM content_demotion_disclosures
          WHERE id = $1 AND space_id = $2 AND resource_type = $3 AND resource_id = $4 AND owner_user_id = $5${lock ? " FOR SHARE" : ""}`,
        [confirmationId, identity.spaceId, resourceType, resourceId, identity.userId],
      )).rows[0];
      const recorded = await disclosure(false), objects = recorded && exposureObjects(recorded.exposure_snapshot_json);
      // A guarded row is held before anything is said of it.
      await lockGuardedContent(tx, identity, resourceType, resourceId, objects ?? NO_OBJECTS);
      await this.requireOwner(tx, identity, resourceType, resourceId);
      if (!objects) throw new HttpError(404, "Demotion disclosure not found");
      await this.lockReleaseClosure(tx, identity, resourceType, resourceId, objects);
      // After the locks: the resource row, then its disclosure (the demotion writer's order).
      await this.requireOwner(tx, identity, resourceType, resourceId);
      const row = await disclosure(true);
      if (!row || !isContentVisibility(row.target_visibility)) throw new HttpError(404, "Demotion disclosure not found");
      const released = await releasedTitles(tx, identity, objects);
      return {
        confirmation_id: confirmationId,
        expires_at: new Date(row.expires_at).toISOString(),
        resource_type: resourceType,
        resource_id: resourceId,
        target_visibility: row.target_visibility,
        exposure: releaseExposure(row.exposure_snapshot_json, released),
        consumed: row.consumed_at !== null,
      };
    }));
  }

  /** Whether the person still owns the active resource (a replayed disclosure receipt is released only then). */
  async ownsResource(identity: SpaceUserIdentity, resourceType: string, resourceId: string): Promise<boolean> {
    if (await contentPolicyGuard(resourceType)?.manageable(this.db, identity, resourceId) === false) return false;
    try { await this.requireOwner(this.db, identity, resourceType, resourceId); return true; } catch { return false; }
  }

  async validate(
    db: Queryable,
    identity: SpaceUserIdentity,
    resourceType: string,
    resourceId: string,
    targetVisibility: ContentVisibility,
    confirmationId: string | null | undefined,
  ): Promise<void> {
    if (!confirmationId) {
      throw new HttpError(409, "Demotion requires exposure disclosure", { code: "demotion_disclosure_required" });
    }
    const result = await db.query<{
      exposure_snapshot_json: unknown;
      expires_at: Date | string;
      consumed_at: Date | string | null;
    }>(
      `SELECT exposure_snapshot_json, expires_at, consumed_at
         FROM content_demotion_disclosures
        WHERE id = $1 AND space_id = $2 AND resource_type = $3
          AND resource_id = $4 AND owner_user_id = $5 AND target_visibility = $6
        FOR UPDATE`,
      [confirmationId, identity.spaceId, resourceType, resourceId,
        identity.userId, targetVisibility],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, "Demotion disclosure not found");
    if (row.consumed_at) throw new HttpError(409, "Demotion disclosure already consumed");
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      throw new HttpError(409, "Demotion disclosure expired");
    }
    const current = await this.lockedExposure(db, identity, resourceType, resourceId);
    if (stableJson(row.exposure_snapshot_json) !== stableJson(current)) {
      throw new HttpError(409, "Exposure changed; review demotion again", { code: "demotion_exposure_changed" });
    }
  }

  async consume(db: Queryable, confirmationId: string): Promise<void> {
    await db.query(
      `UPDATE content_demotion_disclosures SET consumed_at = now() WHERE id = $1`,
      [confirmationId],
    );
  }

  /** What the row reached, with no title released. */
  exposure(identity: SpaceUserIdentity, resourceType: string, resourceId: string): Promise<DemotionExposure> {
    return this.loadExposure(this.db, identity, resourceType, resourceId, null);
  }

  /** The read closure of the Runs and outputs that an exposure names. For a guarded row it is held with the row, or the exposure changed since. */
  private async lockReleaseClosure(tx: Queryable, identity: SpaceUserIdentity, resourceType: string, resourceId: string, objects: ExposureObjects): Promise<void> {
    if (!await lockGuardedContent(tx, identity, resourceType, resourceId)) {
      return lockDemotionReleaseClosure(tx, identity, { resource: { type: resourceType, id: resourceId }, ...objects });
    }
    if (heldTogether.get(lockingTransaction(tx)) !== stableJson(objects)) {
      throw new HttpError(409, "Exposure changed; review demotion again", { code: "demotion_exposure_changed" });
    }
  }

  private async requireOwner(
    db: Queryable,
    identity: SpaceUserIdentity,
    resourceType: string,
    resourceId: string,
  ): Promise<ContentVisibility> {
    const definition = contentResourceDefinition(resourceType);
    if (!definition) throw new HttpError(404, "Content type not found");
    const alias = "demoted_resource";
    const active = definition.activePredicate?.(alias) ?? "true";
    const result = await db.query<{ visibility: string }>(
      `SELECT ${alias}.visibility FROM ${definition.tableName} ${alias}
        WHERE ${alias}.space_id = $1 AND ${alias}.id = $2
          AND ${active} AND ${alias}.${definition.ownerColumn} = $3
        LIMIT 1`,
      [identity.spaceId, resourceId, identity.userId],
    );
    const visibility = result.rows[0]?.visibility;
    if (!isContentVisibility(visibility)) throw new HttpError(404, "Content not found");
    return visibility;
  }

  /**
   * The current exposure, computed under the named objects' read closure:
   * discover which Runs and outputs it names, share-lock their closure
   * (`lockDemotionReleaseClosure`), then compute it again with every title
   * decision. Different names after the wait are a changed exposure.
   * Creation and the confirming recompute both come here.
   */
  private async lockedExposure(db: Queryable, identity: SpaceUserIdentity, resourceType: string, resourceId: string): Promise<DemotionExposure> {
    const first = exposureObjects(await this.loadExposure(db, identity, resourceType, resourceId, null));
    await this.lockReleaseClosure(db, identity, resourceType, resourceId, first);
    const objects = exposureObjects(await this.loadExposure(db, identity, resourceType, resourceId, null));
    if (stableJson(objects) !== stableJson(first)) {
      throw new HttpError(409, "Exposure changed; review demotion again", { code: "demotion_exposure_changed" });
    }
    return this.loadExposure(db, identity, resourceType, resourceId, await releasedTitles(db, identity, objects));
  }

  /** Readers, consuming Runs and still-shared outputs; each title only as `released` allows (none when null). */
  private async loadExposure(
    db: Queryable,
    identity: SpaceUserIdentity,
    resourceType: string,
    resourceId: string,
    released: ReleasedTitles | null,
  ): Promise<DemotionExposure> {
    const { spaceId, userId: ownerUserId } = identity;
    const readers = await db.query<{
      user_id: string;
      display_name: string;
      access_count: string | number;
      last_accessed_at: Date | string;
    }>(
      `SELECT l.viewer_user_id AS user_id, u.display_name,
              count(*)::text AS access_count, max(l.accessed_at) AS last_accessed_at
         FROM content_access_logs l
         JOIN users u ON u.id = l.viewer_user_id
        WHERE l.space_id = $1 AND l.resource_type = $2 AND l.resource_id = $3
          AND l.owner_user_id = $4
        GROUP BY l.viewer_user_id, u.display_name
        ORDER BY u.display_name, l.viewer_user_id`,
      [spaceId, resourceType, resourceId, ownerUserId],
    );
    const contextTypes = await this.contextItemTypes(db, spaceId, resourceType, resourceId);
    // Every consuming Run is disclosed; its title is its instruction (its body).
    const runs = await db.query<{ run_id: string; title: string; status: string }>(
      `SELECT DISTINCT r.id AS run_id,
              COALESCE(NULLIF(r.instruction, ''), NULLIF(r.prompt, ''), 'Run ' || left(r.id, 8)) AS title,
              r.status
         FROM invocation_snapshots snapshot
         JOIN runs r ON r.id = snapshot.invocation_id AND r.space_id = snapshot.space_id
        WHERE snapshot.space_id = $1
          AND EXISTS (
            SELECT 1
              FROM jsonb_array_elements(snapshot.safe_snapshot_json->'source_refs') AS source_ref
             WHERE source_ref->>'id' = $2
               AND source_ref->>'type' = ANY($3::varchar[])
          )
       UNION
       SELECT r.id, COALESCE(NULLIF(r.instruction, ''), NULLIF(r.prompt, ''), 'Run ' || left(r.id, 8)), r.status
         FROM runs r
        WHERE r.space_id = $1 AND r.id IN (
          SELECT given.run_id FROM agent_data_read_logs given
           WHERE given.space_id = $1 AND given.resource_type = $4 AND given.action_id = ANY($5::varchar[]) AND given.resource_ids_json ? $2)`,
      [spaceId, resourceId, contextTypes, resourceType, contentPolicyGuard(resourceType)?.releasedBy ?? []],
    );
    const runIds = runs.rows.map((row) => row.run_id);
    const outputs = runIds.length === 0
      ? { rows: [] as Array<{ resource_type: "artifact" | "proposal"; id: string; title: string; visibility: string }> }
      : await db.query<{ resource_type: "artifact" | "proposal"; id: string; title: string; visibility: string }>(
        `SELECT 'artifact'::text AS resource_type, a.id, a.title, a.visibility
           FROM artifacts a
          WHERE a.space_id = $1 AND a.run_id = ANY($2::varchar[]) AND a.visibility <> 'private'
         UNION ALL
         SELECT 'proposal'::text AS resource_type, p.id, p.title, p.visibility
           FROM proposals p
          WHERE p.space_id = $1 AND p.created_by_run_id = ANY($2::varchar[]) AND p.visibility <> 'private'
            AND NOT ${contentOwnerOnlySql("proposal", "p")}`,
        [spaceId, runIds],
      );
    const runTitle = (row: { run_id: string; title: string }) =>
      released?.runs.has(row.run_id) ? row.title : placeholderTitle("run", row.run_id);
    const outputTitle = (row: { resource_type: "artifact" | "proposal"; id: string; title: string }) =>
      (row.resource_type === "artifact" ? released?.artifacts : released?.proposals)?.has(row.id) ? row.title : placeholderTitle(row.resource_type, row.id);
    return {
      readers: readers.rows.map((row) => ({
        user_id: row.user_id,
        display_name: row.display_name,
        access_count: Number(row.access_count),
        last_accessed_at: new Date(row.last_accessed_at).toISOString(),
        link: "/space-settings",
      })),
      consuming_runs: runs.rows
        .map((row) => ({ run_id: row.run_id, title: runTitle(row), status: row.status, link: `/runs/${row.run_id}` }))
        .sort((a, b) => compare(a.title, b.title) || compare(a.run_id, b.run_id)),
      shared_derived_outputs: outputs.rows
        .map((row) => ({
          resource_type: row.resource_type,
          id: row.id,
          title: outputTitle(row),
          visibility: row.visibility,
          link: row.resource_type === "artifact" ? `/artifacts/${row.id}` : `/proposals/${row.id}`,
        }))
        .sort((a, b) => compare(a.resource_type, b.resource_type) || compare(a.title, b.title) || compare(a.id, b.id)),
    };
  }

  private async contextItemTypes(
    db: Queryable,
    spaceId: string,
    resourceType: string,
    resourceId: string,
  ): Promise<string[]> {
    // Runtime Context records a retrieved item under its retrieval object
    // type (a memory as `memory_entry`), so look for those names too.
    const retrievalTypes = RETRIEVAL_OBJECT_TYPE_VALUES.filter(
      (objectType) => contentResourceTypeForRetrievalObject(objectType) === resourceType,
    );
    if (resourceType !== "space_object") return [...new Set([resourceType, ...retrievalTypes])];
    const result = await db.query<{ object_type: string }>(
      `SELECT object_type FROM space_objects WHERE space_id = $1 AND id = $2 LIMIT 1`,
      [spaceId, resourceId],
    );
    return [...new Set([resourceType, result.rows[0]?.object_type].filter((value): value is string => Boolean(value)))];
  }
}

interface ReleasedTitles { runs: Set<string>; artifacts: Set<string>; proposals: Set<string> }

interface ExposureObjects { runIds: string[]; artifactIds: string[]; proposalIds: string[] }
const NO_OBJECTS: ExposureObjects = { runIds: [], artifactIds: [], proposalIds: [] };

function exposureObjects(exposure: DemotionExposure): ExposureObjects {
  return {
    runIds: [...new Set(exposure.consuming_runs.map((run) => run.run_id))].sort(),
    artifactIds: [...new Set(exposure.shared_derived_outputs.filter((o) => o.resource_type === "artifact").map((o) => o.id))].sort(),
    proposalIds: [...new Set(exposure.shared_derived_outputs.filter((o) => o.resource_type === "proposal").map((o) => o.id))].sort(),
  };
}

/**
 * Which named titles the owner may see now, each by its own object's reader:
 * a Run's at full level (`runTitleReadableSql`), an Artifact's through the
 * Artifact detail gates (`artifactTitleReleased`: ACL, Run Room,
 * Source-derived, research and retrieval/report release), a Proposal's
 * through the Proposal detail gates (`proposalTitleReleased`: ACL, Run Room,
 * report-derived release). Creation, readback and the confirming recompute
 * share this one decision; the caller holds the read closure.
 */
async function releasedTitles(db: Queryable, identity: SpaceUserIdentity, objects: ExposureObjects): Promise<ReleasedTitles> {
  const runs = objects.runIds.length === 0 ? new Set<string>() : new Set((await db.query<{ id: string }>(
    `SELECT r.id FROM runs r WHERE r.space_id = $1 AND r.id = ANY($2::varchar[]) AND ${runTitleReadableSql("$3", "r")}`,
    [identity.spaceId, objects.runIds, identity.userId],
  )).rows.map((row) => row.id));
  const artifacts = new Set<string>(), proposals = new Set<string>();
  for (const id of objects.artifactIds) if (await artifactTitleReleased(db, identity, id)) artifacts.add(id);
  for (const id of objects.proposalIds) if (await proposalTitleReleased(db, identity, id)) proposals.add(id);
  return { runs, artifacts, proposals };
}

/** A recorded exposure as the owner may see it now: readers and pointers as recorded, titles as `released` allows. */
function releaseExposure(recorded: DemotionExposure, released: ReleasedTitles): DemotionExposure {
  return {
    readers: recorded.readers,
    consuming_runs: recorded.consuming_runs.map((run) => released.runs.has(run.run_id)
      ? run
      : { ...run, title: placeholderTitle("run", run.run_id) }),
    shared_derived_outputs: recorded.shared_derived_outputs.map((output) =>
      (output.resource_type === "artifact" ? released.artifacts : released.proposals).has(output.id)
        ? output
        : { ...output, title: placeholderTitle(output.resource_type, output.id) }),
  };
}

/** A lock wait Postgres resolves by aborting this transaction (deadlock,
 * lock timeout, serialization) releases or records nothing: read again. */
async function failClosedOnLockConflict<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "40P01" || code === "55P03" || code === "40001") {
      throw new HttpError(409, "Exposure changed; review demotion again", { code: "demotion_exposure_changed" });
    }
    throw error;
  }
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A Run's title is its instruction, so it is released only to a full-level reader. */
function runTitleReadableSql(userParam: string, alias: string): string {
  const definition = contentResourceDefinition("run");
  if (!definition) throw new Error("Run content definition missing");
  return `(${runReadSql(userParam, alias)}
    AND ${contentAccessLevelSql({ definition, alias, userExpr: userParam })} = 'full')`;
}

function placeholderTitle(resourceType: "run" | "artifact" | "proposal", id: string): string {
  const label = resourceType === "run" ? "Run" : resourceType === "artifact" ? "Artifact" : "Proposal";
  return `${label} ${id.slice(0, 8)}`;
}

function stableJson(value: unknown): string {
  return JSON.stringify(canonicalJson(value));
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalJson(entry)]),
    );
  }
  return value;
}

function narrowsVisibility(current: ContentVisibility, requested: ContentVisibility): boolean {
  const rank: Record<ContentVisibility, number> = {
    private: 0,
    selected_users: 1,
    space_shared: 2,
  };
  return rank[requested] < rank[current];
}
