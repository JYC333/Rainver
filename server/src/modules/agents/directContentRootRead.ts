import { connectionReaderBasisSql, grantGenerationSql, ownContentGenerationSql, sourceItemAdmissionSql } from "../access/contentGenerationSql.js";
import type { Queryable } from "../routeUtils/common.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentRowDecision } from "../access/contentRowAccess.js";
import { PgMemoryReadRepository } from "../memory/repository.js";
import { evidenceProvenanceReadableClause } from "../sources/sourceItemAccess.js";
import { evidenceNeedsOriginCheckSql } from "../sources/normalizedSourceReadAccess.js";
import type { unreadableOriginCopies as readOriginCopies } from "../sources/normalizedSourceReads.js";
import { objectSourceLineage, type ResolvedObjectSourceLineage } from "../retrieval/objectLineageRead.js";

/**
 * The content types a writer may name as the direct provenance of text it copied into a Proposal, each read
 * through its own formal gate and pinned to the reader's grant generation on it, by its table: a Note or other
 * Space object, a Memory entry, extracted evidence, an Activity and an imported conversation. A nested Proposal
 * is not among them: its own text's origins are not closed here, so it is given as metadata alone.
 */
export const DIRECT_CONTENT_ROOT_TABLES = {
  space_object: "space_objects",
  memory: "memory_entries",
  extracted_evidence: "extracted_evidence",
  activity: "activity_records",
  imported_session: "imported_sessions",
} as const;
export type DirectContentRootType = keyof typeof DIRECT_CONTENT_ROOT_TABLES;
export const isDirectContentRootType = (type: string): type is DirectContentRootType => Object.hasOwn(DIRECT_CONTENT_ROOT_TABLES, type);
/**
 * Every object the personal Assistant's release pins through its own formal gate as these are (`directContentRootGrants`):
 * the direct-provenance objects and a Reader annotation, given by a person's read of their own annotations
 * (`reader.documents.annotations`; one in a PDF is never held, so it reaches no model) — never a Proposal's or a Run's input (`DIRECT_CONTENT_ROOT_TABLES` alone judges those).
 */
export const OWN_CONTENT_ROOT_TABLES = { ...DIRECT_CONTENT_ROOT_TABLES, reader_annotation: "reader_annotations" } as const;
export type OwnContentRootType = keyof typeof OWN_CONTENT_ROOT_TABLES;

/**
 * Holds the objects `FOR KEY SHARE` (or, with `strength` `"SHARE"`, `FOR SHARE`), then the reader's grant rows on them
 * `FOR SHARE`, each in id order.
 */
export async function lockOwnGated(
  db: Queryable, table: string, type: string, spaceId: string, ids: readonly string[], userId: string, strength: "KEY SHARE" | "SHARE" = "KEY SHARE",
) {
  await db.query(`SELECT id FROM ${table} WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR ${strength}`, [spaceId, [...ids]]);
  await db.query(
    `SELECT id FROM content_access_grants WHERE space_id=$1 AND resource_type=$4 AND resource_id=ANY($2::varchar[])
        AND grantee_user_id=$3 ORDER BY id FOR SHARE`, [spaceId, [...ids], userId, type]);
}

/**
 * The reader's current hold on direct-provenance objects of one type, by id: each one the reader reads through its
 * own formal gate — the B11 content decision as the person alone (no oversight) and its access level, for a Memory
 * entry the Memory read itself (`PgMemoryReadRepository.get`: sensitivity, Agent scope, Project access and summary
 * redaction), and for extracted evidence its formal detail gate (`evidenceFormalHold`: the Source item, snapshot and
 * Space object its text was derived from, each read in full, and its copies' origins) — the level its body is served
 * at and its generation: the object's `access_revision` (migration 0044, advanced by any change of the columns its
 * gate reads), the reader's own active grant row and its revision, for a Space object its Project shares with theirs,
 * and for evidence the generation of each source it carries. The same judgement admits the object when a Proposal's
 * text is first given (`directProvenanceModelInputs`) and continues it (`personalSourceRelease`), so a demotion, a
 * deletion, a sensitivity raise or a revocation and re-grant — of the object or of a source its text carries — stops
 * the continuation. With `lock`, the rows those gates read are held `FOR SHARE` to the caller's commit, in the formal
 * writers' order: an evidence row's carried sources (its lineage's Source items, snapshots, their connections with
 * the connections' channels and the reader's subscriptions and windows on them, Space objects and their Project
 * shares) before it, then the objects (and a Space object's shares), then the reader's
 * grants, then an evidence row's internal origins (Activities, Runs, Artifacts) and the reader's grants on them; an
 * evidence row whose lineage moved between its discovery and those locks is not held (`content.access.update` takes the
 * object `FOR UPDATE`, then its grants). A share — not a key share — so an ordinary update of a column the gate reads
 * (`imported_sessions` visibility, evidence status, a Memory entry's sensitivity) committed first is seen, and one
 * arriving later waits for the caller.
 */
export async function directContentRootGrantsWith(
  unreadableOriginCopies: typeof readOriginCopies,
  db: Queryable, spaceId: string, userId: string, type: OwnContentRootType, ids: readonly string[], lock: boolean,
): Promise<Map<string, { level: "full" | "summary"; generation: string }>> {
  const wanted = [...new Set(ids)].sort();
  const held = new Map<string, { level: "full" | "summary"; generation: string }>();
  if (!wanted.length) return held;
  const table = OWN_CONTENT_ROOT_TABLES[type];
  // Evidence whose lineage moved between its discovery and its locks: not held (its text is not given).
  let unsettled = new Set<string>();
  if (lock) {
    if (type === "extracted_evidence") {
      const before = await evidenceLineage(db, spaceId, wanted);
      await lockEvidenceCarriedSources(db, spaceId, userId, wanted, before);
      await lockOwnGated(db, table, type, spaceId, wanted, userId, "SHARE");
      await lockInternalOrigins(db, spaceId, userId, before);
      const after = await evidenceLineage(db, spaceId, wanted);
      unsettled = new Set(wanted.filter(id => lineageKey(before.get(id)) !== lineageKey(after.get(id))));
    } else {
      await lockOwnGated(db, table, type, spaceId, wanted, userId, "SHARE");
    }
    if (type === "space_object") {
      await db.query(
        "SELECT id FROM space_object_project_shares WHERE space_id=$1 AND object_id=ANY($2::varchar[]) ORDER BY id FOR SHARE",
        [spaceId, wanted]);
    }
  }
  const { rows } = await db.query<{ id: string; level: string; generation: string }>(
    `SELECT o.id, ${contentAccessLevelSql({ definition: contentResourceDefinition(type)!, alias: "o", userExpr: "$3", includeOversight: false })} AS level,
            ${ownContentGenerationSql("o", type)} AS generation
       FROM ${table} o WHERE o.space_id=$1 AND o.id=ANY($2::varchar[])
        AND ${contentReadSql(type, "o", "$3", { includeOversight: false })}${type === "reader_annotation" ? " AND o.document_type <> 'file_version'" : ""} ORDER BY o.id`,
    [spaceId, wanted, userId]);
  const memories = type === "memory" ? new PgMemoryReadRepository(db) : null;
  const evidence = type === "extracted_evidence" ? await evidenceFormalHold(unreadableOriginCopies, db, spaceId, userId, rows.map(row => row.id)) : null;
  for (const row of rows) {
    if (unsettled.has(row.id)) continue;
    const decision = await contentRowDecision(db, { spaceId, userId }, type, row.id, { includeOversight: false });
    if (decision === "deny") continue;
    let full = decision === "full" && row.level === "full";
    let generation = row.generation;
    if (memories) {
      const memory = await memories.get(spaceId, userId, row.id, { recordRead: false });
      if (!memory) continue;
      full &&= memory.content !== null;
    }
    if (evidence) {
      // Its detail: what the formal gate serves (a source not read in full, an unreadable origin copy: summary), at the
      // generation of every source its text carries. Not shown by that gate at all: not held.
      const formal = evidence.get(row.id);
      if (!formal) continue;
      full &&= formal.full;
      generation += `|${formal.generation}`;
    }
    held.set(row.id, { level: full ? "full" : "summary", generation });
  }
  return held;
}

/** The Source item an evidence row's text was derived from: its own, else the item it was copied from. */
const EVIDENCE_ITEM = "COALESCE(ee.source_item_id, ee.origin_source_item_id)";

/** Each evidence row's resolved Source lineage (`objectSourceLineage`), by id; null when it cannot be resolved. */
async function evidenceLineage(db: Queryable, spaceId: string, ids: readonly string[]) {
  const lineage = await objectSourceLineage(db, spaceId, ids.map(id => ({ resource_type: "extracted_evidence", id })));
  return new Map(ids.map(id => [id, lineage.get(`extracted_evidence:${id}`) ?? null]));
}
type EvidenceLineage = Awaited<ReturnType<typeof evidenceLineage>>;
/** Resolved lineages by the id of the object they were resolved for (evidence rows, Source items). */
export type OriginLineage = ReadonlyMap<string, ResolvedObjectSourceLineage | null>;

/** The nodes a lineage visited and the origins it named, in a stable form: equal exactly when the closure is. */
const lineageKey = (value: ResolvedObjectSourceLineage | null | undefined) => value
  ? JSON.stringify([
    value.refs.map(ref => `${ref.resource_type}:${ref.id}`).sort(), [...value.connections].sort(), [...value.notes].sort(),
    (value.internalOrigins ?? []).map(origin => `${origin.resource_type}:${origin.id}${"runId" in origin ? `@${origin.runId}` : ""}`).sort(),
  ])
  : "null";

/** The ids of one type the lineages visited, sorted. */
const visited = (lineage: EvidenceLineage, type: string) =>
  [...new Set([...lineage.values()].flatMap(value => value?.refs.filter(ref => ref.resource_type === type).map(ref => ref.id) ?? []))].sort();

/** The internal origins (an Activity, a Run whose event was normalized, an Artifact) the lineages carry, by kind. */
function internalOriginIds(lineage: OriginLineage) {
  const origins = [...lineage.values()].flatMap(value => value?.internalOrigins ?? []);
  const sorted = (values: string[]) => [...new Set(values)].sort();
  return {
    activities: sorted(origins.filter(origin => origin.resource_type === "activity_record").map(origin => origin.id)),
    runs: sorted(origins.flatMap(origin => origin.resource_type === "run_event" ? [origin.runId] : [])),
    artifacts: sorted(origins.filter(origin => origin.resource_type === "artifact").map(origin => origin.id)),
  };
}

/**
 * Holds `FOR SHARE`, each in id order, the sources extracted evidence carries: its Source items and snapshots, their
 * connections — with the reader's authority on each, the Source release's own (`lockSourceRetrievalReleaseBatch`):
 * the connections' channels, then the reader's subscriptions to them, the reader's subscription windows on them and the
 * reader's grants on them —
 * and the Space objects named as its source or captured into it, with their Project shares — every one its resolved
 * lineage visited (`lineage`) and those its own columns name — before the evidence rows, as a Source writer takes an
 * item before the evidence derived from it (a rebind: the item, then its snapshots). The formal subscription writer
 * (`source.channel.set_subscription`: the subscription, then its window) then commits before this answer or waits.
 */
async function lockEvidenceCarriedSources(db: Queryable, spaceId: string, userId: string, ids: readonly string[], lineage: EvidenceLineage) {
  const carried = `FROM extracted_evidence ee WHERE ee.space_id=$1 AND ee.id=ANY($2::varchar[])`;
  const connections = [...new Set([...visited(lineage, "source_connection"), ...[...lineage.values()].flatMap(value => value?.connections ?? [])])].sort();
  const objects = [...new Set([...visited(lineage, "space_object"), ...[...lineage.values()].flatMap(value => value?.notes ?? [])])].sort();
  await db.query(
    `SELECT id FROM source_items WHERE space_id=$1 AND (id IN (SELECT ${EVIDENCE_ITEM} ${carried})
        OR id IN (SELECT s.source_item_id FROM source_snapshots s WHERE s.space_id=$1 AND s.id IN (SELECT ee.source_snapshot_id ${carried}))
        OR id=ANY($3::varchar[]))
      ORDER BY id FOR SHARE`, [spaceId, [...ids], visited(lineage, "source_item")]);
  await db.query(
    `SELECT id FROM source_snapshots WHERE space_id=$1 AND (id IN (SELECT ee.source_snapshot_id ${carried}) OR id=ANY($3::varchar[]))
      ORDER BY id FOR SHARE`,
    [spaceId, [...ids], visited(lineage, "source_snapshot")]);
  const held = (await db.query<{ id: string }>(
    `SELECT id FROM source_connections WHERE space_id=$1
        AND (id IN (SELECT i.connection_id FROM source_items i WHERE i.space_id=$1 AND i.id IN (SELECT ${EVIDENCE_ITEM} ${carried}))
          OR id IN (SELECT s.connection_id FROM source_snapshots s WHERE s.space_id=$1 AND s.id IN (SELECT ee.source_snapshot_id ${carried}))
          OR id=ANY($3::varchar[]))
      ORDER BY id FOR SHARE`, [spaceId, [...ids], connections])).rows.map(row => row.id);
  if (held.length) {
    // What admits the reader to a connection's items besides the connection itself (`sourceItemConnectionGateClause`,
    // `sourceConnectionReaderConsentClause`): its channels, the reader's live subscriptions and delivery windows.
    await db.query(`SELECT id FROM source_channels WHERE space_id=$1 AND source_connection_id=ANY($2::varchar[]) ORDER BY id FOR SHARE`, [spaceId, held]);
    await db.query(
      `SELECT s.id FROM source_channel_user_subscriptions s JOIN source_channels c ON c.id=s.source_channel_id AND c.space_id=s.space_id
        WHERE s.space_id=$1 AND c.source_connection_id=ANY($2::varchar[]) AND s.user_id=$3 ORDER BY s.id FOR SHARE OF s`, [spaceId, held, userId]);
    await db.query(
      `SELECT w.id FROM source_channel_subscription_windows w JOIN source_channels c ON c.id=w.source_channel_id AND c.space_id=w.space_id
        WHERE w.space_id=$1 AND c.source_connection_id=ANY($2::varchar[]) AND w.user_id=$3 ORDER BY w.id FOR SHARE OF w`, [spaceId, held, userId]);
    // The reader's grants on those connections (a `selected_users` connection's ACL), after the connections, as
    // `content.access.update` takes the object and then its grants.
    await db.query(
      `SELECT id FROM content_access_grants WHERE space_id=$1 AND resource_type='source_connection' AND resource_id=ANY($2::varchar[])
          AND grantee_user_id=$3 ORDER BY id FOR SHARE`, [spaceId, held, userId]);
  }
  const object = `(id IN (SELECT ee.source_object_id ${carried}) OR id=ANY($3::varchar[]))`;
  await db.query(`SELECT id FROM space_objects WHERE space_id=$1 AND ${object} ORDER BY id FOR SHARE`, [spaceId, [...ids], objects]);
  // A Space object's Project shares, after the object (`directContentRootGrants`' order for a Space object root): a
  // share revoked or restored while this answer is held waits for it.
  await db.query(
    `SELECT id FROM space_object_project_shares WHERE space_id=$1 AND object_id IN (SELECT id FROM space_objects WHERE space_id=$1 AND ${object})
      ORDER BY id FOR SHARE`, [spaceId, [...ids], objects]);
}

/**
 * Holds `FOR SHARE`, after the evidence rows and the reader's grants on them (or the Source items a Source link read
 * names, `personalSourceRelease`'s own-read item gate), the internal origins their lineage carries and the reader's
 * grants on each — the Activities, then the Runs whose events were normalized, then the
 * Artifacts (the release's order: no writer of an Activity takes a Run after it, and a Run's settlement writes its
 * Artifacts while it holds the Run). The formal writers that withdraw such an origin (`activity.archive`, a Run or
 * Artifact policy change) then commit before this answer or wait for its caller.
 */
export async function lockInternalOrigins(db: Queryable, spaceId: string, userId: string, lineage: OriginLineage) {
  const { activities, runs, artifacts } = internalOriginIds(lineage);
  if (activities.length) await lockOwnGated(db, "activity_records", "activity", spaceId, activities, userId, "SHARE");
  if (runs.length) await lockOwnGated(db, "runs", "run", spaceId, runs, userId, "SHARE");
  if (artifacts.length) await lockOwnGated(db, "artifacts", "artifact", spaceId, artifacts, userId, "SHARE");
}

/**
 * The Source items and snapshots a Source-derived Artifact `o` copies (its Reader document or raw snapshot, as
 * `sourceDerivedArtifactOriginLevelSql` reads them; an item that is itself a copy of `o` is not among them), each at its generation
 * (`access_revision` and the reader's grant; an item with its admission through its connection, a snapshot with its
 * item's — that item's admission too, as the snapshot's body gate reads the item's subscription gate even once the item's
 * `raw_artifact_id` names a newer snapshot — and its connection's consent basis), in a stable order; empty for any other
 * Artifact. `$3` is the reader.
 */
const artifactOriginSourcesGenerationSql = (o: string) => `COALESCE((SELECT '|src:' || string_agg(g, ',' ORDER BY g) FROM (
    SELECT 'item:' || oi.id || '@' || oi.access_revision::text || '/' || ${grantGenerationSql("oi", "source_item")} || '/' || ${sourceItemAdmissionSql("oi")} AS g
      FROM source_items oi WHERE oi.space_id=${o}.space_id AND ${o}.id IN (oi.raw_artifact_id, oi.extracted_artifact_id)
       AND (oi.source_object_type, oi.source_object_id) IS DISTINCT FROM ('artifact', ${o}.id)
    UNION ALL
    SELECT 'snapshot:' || os.id || '@' || os.access_revision::text || '/' || ${grantGenerationSql("os", "source_snapshot")}
        || '/' || COALESCE((SELECT osi.id || '@' || osi.access_revision::text || '/' || ${grantGenerationSql("osi", "source_item")}
                  || '/' || ${sourceItemAdmissionSql("osi")}
             FROM source_items osi WHERE osi.space_id=os.space_id AND osi.id=os.source_item_id), '-')
        || '/' || COALESCE(osc.access_revision::text, '-') || '/' || ${connectionReaderBasisSql("osc", "$3", "os.captured_at", "consent")} AS g
      FROM source_snapshots os LEFT JOIN source_connections osc ON osc.space_id=os.space_id AND osc.id=os.connection_id
     WHERE os.space_id=${o}.space_id AND os.artifact_id=${o}.id) origin_sources), '')`;

/**
 * The generation of each internal origin an evidence row's lineage carries: its `access_revision` (an Activity's
 * also advanced when it is archived or failed, or brought back: migration 0045) and the reader's grant on it; for a
 * Source-derived Artifact also the Source items and snapshots its body copies (`artifactOriginSourcesGenerationSql`).
 */
export async function internalOriginGenerations(db: Queryable, spaceId: string, userId: string, lineage: OriginLineage) {
  const { activities, runs, artifacts } = internalOriginIds(lineage);
  const out = new Map<string, string>();
  for (const [kind, table, type, ids] of [
    ["activity_record", "activity_records", "activity", activities], ["run", "runs", "run", runs], ["artifact", "artifacts", "artifact", artifacts],
  ] as const) {
    if (!ids.length) continue;
    const { rows } = await db.query<{ id: string; generation: string }>(
      `SELECT o.id, o.access_revision::text || '/' || ${grantGenerationSql("o", type)}${kind === "artifact" ? ` || ${artifactOriginSourcesGenerationSql("o")}` : ""} AS generation
         FROM ${table} o WHERE o.space_id=$1 AND o.id=ANY($2::varchar[])`, [spaceId, ids, userId]);
    for (const row of rows) out.set(`${kind}:${row.id}`, row.generation);
  }
  return out;
}

/** One evidence row's internal origins with their generations, in a stable order (`-` for an origin no longer found). */
export function originsGeneration(value: ResolvedObjectSourceLineage | null | undefined, generations: Map<string, string>): string {
  const keys = (value?.internalOrigins ?? []).map(origin => origin.resource_type === "run_event" ? `run:${origin.runId}` : `${origin.resource_type}:${origin.id}`);
  return [...new Set(keys)].sort().map(key => `${key}@${generations.get(key) ?? "-"}`).join(",") || "-";
}

/**
 * Extracted evidence as its formal detail serves it (`PgSourcesRepository.getEvidenceRow` and its effective access
 * level), read as the person alone (no oversight): whether its text is served in full — its own level and every source
 * it was derived from (the Source item, the snapshot with its connection's consent, a Space object named as its source)
 * read in full, and, where its origin is internal, every copy's origin still readable (`unreadableOriginCopies`) —
 * and the generation of each source it carries (id, `access_revision` and the reader's grant on it, and the
 * connection's revision with the reader's authority it was admitted by: `connectionReaderBasisSql`). Evidence the
 * detail would not show at all is absent.
 */
async function evidenceFormalHold(
  unreadableOriginCopies: typeof readOriginCopies,
  db: Queryable, spaceId: string, userId: string, ids: readonly string[],
): Promise<Map<string, { full: boolean; generation: string }>> {
  const held = new Map<string, { full: boolean; generation: string }>();
  if (!ids.length) return held;
  const noOversight = { includeOversight: false };
  const carried = (alias: string, type: string, connection?: { alias: string; deliveredAt: string; consent: boolean }) =>
    `COALESCE(${alias}.id || '@' || ${alias}.access_revision::text || '/' || ${grantGenerationSql(alias, type)}${connection
      ? ` || '/' || COALESCE(${connection.alias}.access_revision::text, '-') || '/' || ${connectionReaderBasisSql(connection.alias, "$3", connection.deliveredAt, connection.consent ? "consent" : "item")}`
      : ""}, '-')`;
  const ask = async (asked: readonly string[], full: boolean) => (await db.query<{ id: string; check_origin: boolean; generation: string }>(
    `SELECT ee.id,
            ${evidenceNeedsOriginCheckSql("ee")} AS check_origin,
            'item:' || ${carried("si", "source_item", { alias: "sic", deliveredAt: "si.first_seen_at", consent: false })}
              || '|snapshot:' || ${carried("ss", "source_snapshot", { alias: "ssc", consent: true,
                deliveredAt: "COALESCE((SELECT ssi.first_seen_at FROM source_items ssi WHERE ssi.space_id=ss.space_id AND ssi.id=ss.source_item_id), ss.captured_at)" })}
              || '|object:' || ${carried("so", "space_object")}
              || '|shares:' || COALESCE((SELECT string_agg(s.id || '@' || s.access_revision::text, ',' ORDER BY s.id)
                   FROM space_object_project_shares s WHERE s.space_id=so.space_id AND s.object_id=so.id), '-') AS generation
       FROM extracted_evidence ee
       LEFT JOIN source_items si ON si.space_id=ee.space_id AND si.id=${EVIDENCE_ITEM}
       LEFT JOIN source_connections sic ON sic.space_id=si.space_id AND sic.id=si.connection_id
       LEFT JOIN source_snapshots ss ON ss.space_id=ee.space_id AND ss.id=ee.source_snapshot_id
       LEFT JOIN source_connections ssc ON ssc.space_id=ss.space_id AND ssc.id=ss.connection_id
       LEFT JOIN space_objects so ON so.space_id=ee.space_id AND so.id=ee.source_object_id
      WHERE ee.space_id=$1 AND ee.id=ANY($2::varchar[]) AND ee.deleted_at IS NULL
        AND ${evidenceProvenanceReadableClause("ee", "$3", full, noOversight)}`,
    [spaceId, [...asked], userId])).rows.map(row => ({ ...row, full }));
  // Most are read in full, and planning either rule is most of what this costs: the wider one is asked only of the rest.
  const rows = await ask(ids, true);
  const inFull = new Set(rows.map(row => row.id)), rest = ids.filter(id => !inFull.has(id));
  if (rest.length) rows.push(...await ask(rest, false));
  const unreadable = new Set(await unreadableOriginCopies(db, { spaceId, userId }, "extracted_evidence",
    rows.filter(row => row.check_origin).map(row => row.id)));
  // The internal origins a copy's text carries (an Activity, a Run's event, an Artifact), each at its generation: an
  // origin withdrawn and restored since the text was given (archived and brought back, a revoked and re-given grant)
  // does not continue it.
  const lineage = await evidenceLineage(db, spaceId, rows.map(row => row.id));
  const origins = await internalOriginGenerations(db, spaceId, userId, lineage);
  for (const row of rows) {
    held.set(row.id, {
      full: row.full && !unreadable.has(row.id),
      generation: `${row.generation}|origins:${originsGeneration(lineage.get(row.id), origins)}`,
    });
  }
  return held;
}
