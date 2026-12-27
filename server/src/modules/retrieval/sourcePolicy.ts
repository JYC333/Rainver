import {
  loadSourceConnectionIdsForTargets, SOURCE_LINEAGE_PROVENANCE_TYPES, SOURCE_LINEAGE_READER_ARTIFACT_KEY,
  stringArray, stringValue, uniqueStrings,
} from "./sourceProvenanceRead.js";
export {
  loadSourceConnectionIdsForTargets, SOURCE_LINEAGE_PINNED_CONNECTIONS_KEY, SOURCE_LINEAGE_PROVENANCE_TYPES,
  SOURCE_LINEAGE_READER_ARTIFACT_KEY, sourceConnectionIdsFromJson, sourceConnectionIdsFromMetadata, sourceConnectionIdsFromSourceRefs,
} from "./sourceProvenanceRead.js";
import { isNoteAgentRead, noteAgentReadableIds } from "../access/noteAgentPrivacy.js";
import { contentAccessLevelSql, contentFullReadSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { sourceDerivedArtifactReadableClause, sourceItemDocumentReadableClause } from "../sources/sourceItemAccess.js";
import type { Queryable } from "../routeUtils/common.js";
import type { RetrievalSourceEgressPolicy } from "./egress/egressPolicy.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { optionalObject } from "../routeUtils/values.js";

const SOURCE_EGRESS_CLASSES = [
  "internal_only",
  "local_provider_allowed",
  "external_provider_allowed",
] as const;

type SourceEgressClass = (typeof SOURCE_EGRESS_CLASSES)[number];

interface SourceConnectionPolicyRow {
  id: string;
  owner_user_id: string;
  consent_json: unknown;
  policy_json: unknown;
}



interface SpaceMembershipRoleRow {
  role: string;
}

export interface SourcePolicySnapshot {
  id: string;
  ownerUserId: string;
  allowedReaderUserIds: string[];
  allowedAgentIds: string[];
  allowSpaceAdmins: boolean;
  allowLocalProviderEgress: boolean;
  allowExternalModelEgress: boolean;
  sourceEgressClass: SourceEgressClass;
}

export interface SourceReadContext {
  viewerUserId: string;
  includeOversight?: boolean;
  agentId?: string | null;
  viewerSpaceRole?: string | null;
}

/**
 * Holds every Source lineage entry of the targets `FOR SHARE` for the rest of the
 * transaction — the provenance links, each referenced item (direct, behind a snapshot
 * or behind evidence), snapshot and evidence row — so the connections
 * {@link loadSourceConnectionIdsForTargets} resolves cannot change before commit: a
 * concurrent rebind or detach (`source.item.update` updates the item row first) waits.
 * Locks follow item → snapshot → evidence order, as that writer does.
 */
export async function lockSourceLineageEntries(
  db: Queryable,
  spaceId: string,
  targetType: string,
  targetIds: readonly string[],
): Promise<void> {
  const ids = uniqueStrings(targetIds).sort();
  if (ids.length === 0) return;
  const links = (await db.query<{ source_type: string; source_id: string }>(
    `SELECT id, source_type, source_id FROM provenance_links
      WHERE space_id = $1 AND target_type = $2 AND target_id = ANY($3::varchar[]) AND source_type = ANY($4::varchar[])
      ORDER BY id FOR SHARE`,
    [spaceId, targetType, ids, [...SOURCE_LINEAGE_PROVENANCE_TYPES]],
  )).rows;
  const of = (type: string) => links.filter((link) => link.source_type === type).map((link) => link.source_id);
  const evidenceIds = uniqueStrings(of("extracted_evidence")).sort();
  const evidence = evidenceIds.length ? (await db.query<{ item_id: string | null; snapshot_id: string | null }>(
    "SELECT COALESCE(source_item_id, origin_source_item_id) AS item_id, source_snapshot_id AS snapshot_id FROM extracted_evidence WHERE space_id = $1 AND id = ANY($2::varchar[])",
    [spaceId, evidenceIds],
  )).rows : [];
  const snapshotIds = uniqueStrings([...of("source_snapshot"), ...evidence.map((row) => row.snapshot_id)]).sort();
  const snapshotItems = snapshotIds.length ? (await db.query<{ source_item_id: string | null }>(
    "SELECT source_item_id FROM source_snapshots WHERE space_id = $1 AND id = ANY($2::varchar[])",
    [spaceId, snapshotIds],
  )).rows.map((row) => row.source_item_id) : [];
  const itemIds = uniqueStrings([...of("source_item"), ...evidence.map((row) => row.item_id), ...snapshotItems]).sort();
  await lockSourceLineageRows(db, spaceId, { items: itemIds, snapshots: snapshotIds, evidence: evidenceIds });
}

/** Lock the ownership rows a caller discovered, in the Source writer's order. */
export async function lockSourceLineageRows(db: Queryable, spaceId: string, rows: {
  items: readonly string[]; snapshots: readonly string[]; evidence: readonly string[];
}): Promise<void> {
  const { items: itemIds, snapshots: snapshotIds, evidence: evidenceIds } = rows;
  if (itemIds.length) await db.query("SELECT id FROM source_items WHERE space_id = $1 AND id = ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, itemIds]);
  if (snapshotIds.length) await db.query("SELECT id FROM source_snapshots WHERE space_id = $1 AND id = ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, snapshotIds]);
  if (evidenceIds.length) await db.query("SELECT id FROM extracted_evidence WHERE space_id = $1 AND id = ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, evidenceIds]);
}

/**
 * Whether a viewer (and the Agent acting for them, if any) reads every Source in the
 * lineage of each target, by the same rule retrieval applies: a lineage Source without
 * a readable policy snapshot (archived, deleted, unparseable) denies. A target with no
 * Source lineage answers true. Content-ACL reads of derived text (a Note detail, its
 * history, a plugin's Note read, the Reader's research notebook, a Project notebook
 * and the prompts built from it) call this beside their own content gate.
 *
 * Lineage is of text that is in the body. A quote that a person put into a Note as a
 * reference (`readingExcerpt`) is not: the body holds its id alone and no provenance
 * link is written for it, so it hides itself (`ReaderNoteExcerpts.list`) and not the
 * Note around it. Do not record one, and do not write its words into a body here.
 */
export async function sourceLineageReadable(
  db: Queryable,
  spaceId: string,
  targetType: string,
  targetIds: readonly string[],
  context: SourceReadContext,
): Promise<boolean> {
  const ids = uniqueStrings(targetIds);
  return (await sourceLineageReadableTargets(db, spaceId, targetType, ids, context)).size === ids.length;
}

/**
 * {@link sourceLineageReadable} per target: the ids of `targetIds` whose whole Source
 * lineage the viewer reads. A list of bodies (a Project notebook, a prompt's Notes)
 * withholds each other target's body by this one rule. A Note is judged by its
 * canonical lineage (`objectSourceLineage`: through every Note, Artifact, Memory
 * entry or Source record it was derived from, not only its direct provenance), every
 * Note on that chain keeping its own captured-text gate
 * ({@link noteCaptureReadableTargets}); an unverifiable lineage is not read.
 */
export async function sourceLineageReadableTargets(
  db: Queryable,
  spaceId: string,
  targetType: string,
  targetIds: readonly string[],
  context: SourceReadContext,
): Promise<Set<string>> {
  if (targetType !== "note") return noteCaptureReadableTargets(db, spaceId, targetType, targetIds, context);
  const ids = uniqueStrings(targetIds);
  if (!ids.length) return new Set();
  // Loaded lazily: the lineage module builds on this one.
  const { objectSourceLineage } = await import("./objectLineageRead.js");
  const lineage = await objectSourceLineage(db, spaceId, ids.map(id => ({ resource_type: "space_object", id })));
  const found = ids.flatMap(id => {
    const value = lineage.get(`space_object:${id}`);
    return value ? [{ id, ...value }] : [];
  });
  const connections = await readableSourceConnectionIds(db, spaceId, found.flatMap(value => value.connections), context);
  const chain = uniqueStrings(found.flatMap(value => [value.id, ...value.notes]));
  const notes = await noteCaptureReadableTargets(db, spaceId, "note", chain, context);
  return new Set(found.filter(value => value.connections.every(id => connections.has(id))
    && notes.has(value.id) && value.notes.every(id => notes.has(id))).map(value => value.id));
}

/**
 * The direct half of {@link sourceLineageReadableTargets}: each target's direct
 * provenance connections and, for a Note, its captured Reader document still
 * readable. For a caller that has already walked the whole canonical lineage
 * (`readableObjectLineage`, `lineageRelease`, retrieval revalidation) and only
 * needs each Note on it to keep its own gate.
 */
export async function noteCaptureReadableTargets(
  db: Queryable,
  spaceId: string,
  targetType: string,
  targetIds: readonly string[],
  context: SourceReadContext,
): Promise<Set<string>> {
  const ids = uniqueStrings(targetIds);
  const lineage = await loadSourceConnectionIdsForTargets(db, spaceId, targetType, ids);
  const sourceIds = uniqueStrings([...lineage.values()].flat());
  const readable = await readableSourceConnectionIds(db, spaceId, sourceIds, context);
  const allowed = targetType === "note" && (context.agentId || isNoteAgentRead())
    ? await noteAgentReadableIds(db, spaceId, ids, true) : null;
  const candidates = ids.filter(id => (!allowed || allowed.has(id)) && (lineage.get(id) ?? []).every(sourceId => readable.has(sourceId)));
  if (targetType !== "note" || !candidates.length) return new Set(candidates);
  const capture = `pl.space_id=$1 AND pl.target_type='note' AND pl.target_id=ANY($2::varchar[])
    AND pl.source_type='source_item' AND pl.evidence_json ? '${SOURCE_LINEAGE_READER_ARTIFACT_KEY}'`;
  // Captured text retains the live item and original Reader artifact gates as
  // well as pinned connection policy. Missing dependencies withhold the note.
  const denied = await db.query<{ target_id: string }>(
    `SELECT DISTINCT pl.target_id FROM provenance_links pl
      WHERE ${capture}
        AND NOT EXISTS (
          SELECT 1 FROM source_items i
          JOIN artifacts a ON a.space_id=i.space_id AND a.id=pl.evidence_json->>'${SOURCE_LINEAGE_READER_ARTIFACT_KEY}'
          WHERE i.space_id=pl.space_id AND i.id=pl.source_id AND i.deleted_at IS NULL
            AND ${sourceItemDocumentReadableClause("i", "$3", context)}
            AND ${contentAccessLevelSql({ definition: contentResourceDefinition("source_item")!, alias: "i", userExpr: "$3", includeOversight: context.includeOversight })}='full'
            AND ${contentFullReadSql("artifact", "a", "$3", context)} AND ${sourceDerivedArtifactReadableClause("a", "$3", true, context)}
            AND ${roomRunReadAccessSql("a.run_id", "a.space_id", "$3")}
        )`,
    [spaceId, candidates, context.viewerUserId],
  );
  const blocked = new Set(denied.rows.map(row => row.target_id));
  return new Set(candidates.filter(id => !blocked.has(id)));
}

/**
 * The connections of `connectionIds` the viewer reads, by the lineage rule above: a
 * connection without a readable policy snapshot (archived, deleted, unparseable) is not
 * read. Connections pinned when a derivation started (a frozen prompt's Sources, a
 * pinned lineage entry) are judged by this same rule, beside the live lineage.
 */
export async function readableSourceConnectionIds(
  db: Queryable,
  spaceId: string,
  connectionIds: readonly string[],
  context: SourceReadContext,
): Promise<Set<string>> {
  const ids = uniqueStrings(connectionIds);
  if (!ids.length) return new Set();
  const snapshots = await loadSourcePolicySnapshots(db, spaceId, ids);
  const role = context.viewerSpaceRole !== undefined ? context.viewerSpaceRole : await loadViewerSpaceRole(db, spaceId, context.viewerUserId);
  return new Set(ids.filter((id) => {
    const snapshot = snapshots.get(id);
    return !!snapshot && sourcePolicyAllowsRead(snapshot, { ...context, viewerSpaceRole: role });
  }));
}

export async function loadSourcePolicySnapshots(
  db: Queryable,
  spaceId: string,
  sourceConnectionIds: readonly string[],
): Promise<Map<string, SourcePolicySnapshot>> {
  const ids = uniqueStrings(sourceConnectionIds);
  if (ids.length === 0) return new Map();
  const result = await db.query<SourceConnectionPolicyRow>(
    `SELECT id, owner_user_id, consent_json, policy_json
       FROM source_connections
      WHERE space_id = $1
        AND id = ANY($2::varchar[])
        AND status <> 'archived'
        AND deleted_at IS NULL`,
    [spaceId, ids],
  );
  const out = new Map<string, SourcePolicySnapshot>();
  for (const row of result.rows) {
    const snapshot = parseSourcePolicySnapshot(row);
    if (snapshot) out.set(snapshot.id, snapshot);
  }
  return out;
}

export async function loadViewerSpaceRole(
  db: Queryable,
  spaceId: string,
  viewerUserId: string,
): Promise<string | null> {
  const result = await db.query<SpaceMembershipRoleRow>(
    `SELECT role
       FROM space_memberships
      WHERE space_id = $1
        AND user_id = $2
        AND status = 'active'
      LIMIT 1`,
    [spaceId, viewerUserId],
  );
  return result.rows[0]?.role ?? null;
}

export function sourcePolicyAllowsRead(
  snapshot: SourcePolicySnapshot,
  context: SourceReadContext,
): boolean {
  if (
    context.agentId &&
    snapshot.allowedAgentIds.length > 0 &&
    !snapshot.allowedAgentIds.includes(context.agentId)
  ) {
    return false;
  }
  if (context.viewerUserId === snapshot.ownerUserId) return true;
  if (snapshot.allowedReaderUserIds.includes(context.viewerUserId)) return true;
  return (
    context.includeOversight !== false &&
    snapshot.allowSpaceAdmins &&
    isSpaceOwnerOrAdmin(context.viewerSpaceRole)
  );
}

export function sourceEgressPoliciesForSnapshots(
  snapshots: ReadonlyMap<string, SourcePolicySnapshot>,
): Record<string, RetrievalSourceEgressPolicy> {
  const out: Record<string, RetrievalSourceEgressPolicy> = {};
  for (const snapshot of snapshots.values()) {
    out[snapshot.id] = {
      source_egress_class: snapshot.sourceEgressClass,
      allow_local_provider_egress: snapshot.allowLocalProviderEgress,
      allow_external_model_egress: snapshot.allowExternalModelEgress,
    };
  }
  return out;
}

function parseSourcePolicySnapshot(row: SourceConnectionPolicyRow): SourcePolicySnapshot | null {
  const consent = optionalObject(row.consent_json);
  const policy = optionalObject(row.policy_json);
  if (!consent || !policy) return null;
  if (consent.schema_version !== 1 || policy.schema_version !== 1) return null;
  const ownerUserId = stringValue(consent.owner_user_id);
  if (!ownerUserId || ownerUserId !== row.owner_user_id) return null;
  const sourceEgressClass = enumValue(policy.source_egress_class, SOURCE_EGRESS_CLASSES);
  if (!sourceEgressClass) return null;
  const allowLocalProviderEgress = booleanValue(consent.allow_local_provider_egress);
  const allowExternalModelEgress = booleanValue(consent.allow_external_model_egress);
  if (sourceEgressClass === "external_provider_allowed" && !allowExternalModelEgress) return null;
  if (
    sourceEgressClass === "local_provider_allowed" &&
    !allowLocalProviderEgress &&
    !allowExternalModelEgress
  ) {
    return null;
  }
  return {
    id: row.id,
    ownerUserId,
    allowedReaderUserIds: stringArray(consent.allowed_reader_user_ids),
    allowedAgentIds: stringArray(consent.allowed_agent_ids),
    allowSpaceAdmins: booleanValue(consent.allow_space_admins),
    allowLocalProviderEgress,
    allowExternalModelEgress,
    sourceEgressClass,
  };
}

function booleanValue(value: unknown): boolean {
  return value === true;
}

function enumValue<const Values extends readonly string[]>(
  value: unknown,
  allowed: Values,
): Values[number] | null {
  const normalized = stringValue(value);
  return (allowed as readonly string[]).includes(normalized) ? normalized as Values[number] : null;
}
