import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { contentAccessLevelSql, contentReadSql, proposalReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { isContentAccessLevel } from "../access/contentAccessTypes.js";
import { readableObjectLineage } from "../retrieval/objectSourceConnections.js";
import { sourcedObjectKey, type SourcedObjectRef } from "../retrieval/objectLineageRead.js";
import { claimSourceOut } from "./knowledgeRepositoryMappers.js";
import { runBodyReadableSql } from "../runs/runBodyReadSql.js";
import { registeredEntities, resolveContentResourceType } from "../ontology/entities.js";
import { CLAIM_SOURCE_COLUMNS, type ClaimSourceRow } from "./knowledgeRepositoryRows.js";
import { artifactReadLevel } from "../artifacts/repository.js";
import {
  evidenceEffectiveAccessLevelSql,
  evidenceProvenanceReadableClause,
  sourceConnectionReaderConsentClause,
  sourceItemDocumentReadableClause,
} from "../sources/sourceItemAccess.js";
import { rawOfTextLevelSql } from "../sources/pdfOriginals.js";

const level = (type: string, alias: string, user: string) =>
  contentAccessLevelSql({ definition: contentResourceDefinition(type)!, alias, userExpr: user });

/**
 * Each record type's own read gate beyond its content ACL, as its owning
 * reader applies it: evidence through its provenance (`evidenceProvenanceReadableClause`,
 * at its effective level), a Source item through its document gate and
 * connection consent, a snapshot through its item or its connection's
 * consent, a proposal through its Run's Room (B8A).
 */
const RECORD_GATE: Record<string, { table: string; sql: (alias: string) => { where: string; level: string } }> = {
  extracted_evidence: { table: "extracted_evidence", sql: alias => ({
    where: `${alias}.deleted_at IS NULL AND ${contentReadSql("extracted_evidence", alias, "$3")} AND ${evidenceProvenanceReadableClause(alias, "$3")}`,
    level: evidenceEffectiveAccessLevelSql(alias, "$3"),
  }) },
  source_item: { table: "source_items", sql: alias => ({
    where: `${alias}.deleted_at IS NULL AND ${sourceItemDocumentReadableClause(alias, "$3")}`,
    level: level("source_item", alias, "$3"),
  }) },
  source_snapshot: { table: "source_snapshots", sql: alias => ({
    where: `${contentReadSql("source_snapshot", alias, "$3")} AND ${rawOfTextLevelSql(alias, "$3")} > 0 AND (
      (${alias}.source_item_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM source_items snapshot_item WHERE snapshot_item.space_id=${alias}.space_id AND snapshot_item.id=${alias}.source_item_id
           AND snapshot_item.deleted_at IS NULL AND ${sourceItemDocumentReadableClause("snapshot_item", "$3")}))
      OR (${alias}.source_item_id IS NULL AND (${alias}.connection_id IS NULL OR EXISTS (
        SELECT 1 FROM source_connections snapshot_connection WHERE snapshot_connection.space_id=${alias}.space_id AND snapshot_connection.id=${alias}.connection_id
           AND ${sourceConnectionReaderConsentClause("snapshot_connection", "$3", `${alias}.captured_at`)}))))`,
    level: `(CASE WHEN ${rawOfTextLevelSql(alias, "$3")} = 2 THEN ${level("source_snapshot", alias, "$3")} ELSE 'summary' END)`,
  }) },
  proposal: { table: "proposals", sql: alias => ({ where: proposalReadSql("$3", alias), level: level("proposal", alias, "$3") }) },
};

/**
 * The reader's level on one referenced record, by that record's own reader:
 * a Run by its body (as a Memory version's source Run), an Artifact by its
 * detail reader (`artifactReadLevel`), evidence, Source items, snapshots and
 * proposals by their domain gates (`RECORD_GATE`), anything else by its
 * content gate. `deny` when it is gone or unreadable.
 */
export async function referenceLevel(db: Queryable, identity: SpaceUserIdentity, type: string, id: string): Promise<string> {
  if (type === "run") {
    const { rows } = await db.query(
      `SELECT 1 FROM runs r WHERE r.space_id=$1 AND r.id=$2 AND ${runBodyReadableSql("r", "$3")}`, [identity.spaceId, id, identity.userId],
    );
    return rows.length ? "full" : "deny";
  }
  if (type === "artifact") return artifactReadLevel(db, identity, id);
  const gate = (Object.hasOwn(RECORD_GATE, type) ? RECORD_GATE[type] : undefined);
  if (!gate) return contentDecisionFromDb(db, identity, type, id);
  const { where, level: levelSql } = gate.sql("referenced");
  const { rows } = await db.query<{ level: string }>(
    `SELECT ${levelSql} AS level FROM ${gate.table} referenced WHERE referenced.space_id=$1 AND referenced.id=$2 AND ${where}`,
    [identity.spaceId, id, identity.userId],
  );
  return isContentAccessLevel(rows[0]?.level) ? rows[0]!.level : "deny";
}

/**
 * {@link referenceLevel} for many references, one query per type for a Run,
 * evidence, a Source item or snapshot and a proposal (their gates are SQL);
 * an Artifact or another record is read by its own reader, one at a time.
 */
export async function referenceLevels(db: Queryable, identity: SpaceUserIdentity, refs: readonly SourcedObjectRef[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const byType = new Map<string, string[]>();
  for (const ref of refs) if (!byType.has(ref.resource_type) || !byType.get(ref.resource_type)!.includes(ref.id)) byType.set(ref.resource_type, [...byType.get(ref.resource_type) ?? [], ref.id]);
  for (const [type, ids] of [...byType].sort(([a], [b]) => a.localeCompare(b))) {
    const gate = (Object.hasOwn(RECORD_GATE, type) ? RECORD_GATE[type] : undefined);
    if (type === "run" || gate) {
      const { rows } = type === "run"
        ? await db.query<{ id: string; level: string }>(
          `SELECT r.id, 'full' AS level FROM runs r WHERE r.space_id=$1 AND r.id=ANY($2::varchar[]) AND ${runBodyReadableSql("r", "$3")}`,
          [identity.spaceId, ids, identity.userId])
        : await (async () => {
          const { where, level: levelSql } = gate!.sql("referenced");
          return db.query<{ id: string; level: string }>(
            `SELECT referenced.id, ${levelSql} AS level FROM ${gate!.table} referenced WHERE referenced.space_id=$1 AND referenced.id=ANY($2::varchar[]) AND ${where}`,
            [identity.spaceId, ids, identity.userId]);
        })();
      const found = new Map(rows.map(row => [row.id, row.level]));
      for (const id of ids) out.set(sourcedObjectKey({ resource_type: type, id }), isContentAccessLevel(found.get(id)) ? found.get(id)! : "deny");
      continue;
    }
    for (const id of ids) out.set(sourcedObjectKey({ resource_type: type, id }), await referenceLevel(db, identity, type, id));
  }
  return out;
}

/** A typed reference that names a managed record, by its canonical content type. */
const REF_CONTENT_TYPES = new Set(["activity", "artifact", "extracted_evidence", "source_snapshot", "source_item"]);

type EvidenceRow = ClaimSourceRow & {
  source_object_type: string | null;
  /** The reader's level on the cited object; `deny` when it is gone or unreadable, null when none is cited. */
  source_object_level: string | null;
  /** The Run a `run_event` reference belongs to, in the same Space. */
  source_ref_run_id: string | null;
};

/**
 * The managed objects one evidence row names: its Source connection, the
 * object it cites, and the record its typed reference names (a `run_event`
 * is the Run it belongs to; an `external_pointer` names nothing managed and
 * leaves only through its connection). `null` for a reference this reader
 * cannot check, which withholds the row.
 */
function evidenceRefs(row: EvidenceRow): SourcedObjectRef[] | null {
  const refs: SourcedObjectRef[] = [];
  if (row.source_connection_id) refs.push({ resource_type: "source_connection", id: row.source_connection_id });
  if (row.source_object_id) refs.push({ resource_type: "space_object", id: row.source_object_id });
  const type = row.source_ref_type;
  if (!type && !row.source_ref_id) return refs;
  if (!type || !row.source_ref_id) return null;
  if (REF_CONTENT_TYPES.has(type)) return [...refs, { resource_type: type, id: row.source_ref_id }];
  if (type === "run_event") return row.source_ref_run_id ? [...refs, { resource_type: "run", id: row.source_ref_run_id }] : null;
  if (type === "external_pointer") return row.source_connection_id ? refs : null;
  return null;
}

/**
 * A claim's evidence rows as `identity` may read them now, shared by the
 * claim detail and its evidence list (browser and Assistant alike). A row is
 * returned only when every object it names is readable: the cited object
 * (content ACL, and a Note's Source lineage), the record its typed reference
 * names (a Run event by its Run), and every Source connection the row
 * carries content of (its own, the cited object's and the reference's).
 * Its quote, locator and metadata are withheld unless the claim and every
 * object it names are readable in full. Anything that cannot be checked
 * withholds the row, indistinguishable from no evidence.
 */
export async function readableClaimSourceRows(
  db: Queryable, identity: SpaceUserIdentity, claimId: string, claimWithheld: boolean,
): Promise<Record<string, unknown>[]> {
  const columns = CLAIM_SOURCE_COLUMNS.split(",").map(column => `cs.${column.trim()}`).join(", ");
  const { rows } = await db.query<EvidenceRow>(
    `SELECT ${columns}, so.object_type AS source_object_type,
            CASE WHEN cs.source_object_id IS NULL THEN NULL
                 WHEN so.id IS NOT NULL AND so.deleted_at IS NULL AND ${contentReadSql("space_object", "so", "$3")}
                   THEN ${contentAccessLevelSql({ definition: contentResourceDefinition("space_object")!, alias: "so", userExpr: "$3" })}
                 ELSE 'deny' END AS source_object_level,
            re.run_id AS source_ref_run_id
       FROM claim_sources cs
       LEFT JOIN space_objects so ON so.id = cs.source_object_id AND so.space_id = cs.space_id
       LEFT JOIN run_events re ON cs.source_ref_type = 'run_event' AND re.id = cs.source_ref_id AND re.space_id = cs.space_id
      WHERE cs.claim_id = $1 AND cs.space_id = $2
      ORDER BY cs.created_at ASC, cs.id ASC`,
    [claimId, identity.spaceId, identity.userId],
  );
  const named = rows.map(row => ({ row, refs: evidenceRefs(row) }));
  const allRefs = named.flatMap(({ refs }) => refs ?? []);
  // Every object the row names carries its whole Source lineage (a cited claim's own evidence, a Note's captured text, an Artifact's Source).
  const readableLineage = await readableObjectLineage(db, identity, allRefs);
  const levels = await referenceLevels(db, identity,
    allRefs.filter(ref => ref.resource_type !== "space_object" && ref.resource_type !== "source_connection"));

  const out: Record<string, unknown>[] = [];
  for (const { row, refs } of named) {
    if (!refs) continue;
    const rowLevels = [claimWithheld ? "summary" : "full"];
    if (row.source_object_id) {
      if (!isContentAccessLevel(row.source_object_level)) continue;
      rowLevels.push(row.source_object_level);
    }
    const referenced = refs.filter(ref => ref.resource_type !== "space_object" && ref.resource_type !== "source_connection");
    if (referenced.some(ref => !["full", "summary"].includes(levels.get(sourcedObjectKey(ref)) ?? "deny"))) continue;
    rowLevels.push(...referenced.map(ref => levels.get(sourcedObjectKey(ref))!));
    if (refs.some(ref => !readableLineage.has(sourcedObjectKey(ref)))) continue;
    const { source_object_type: _type, source_object_level: _level, ...evidence } = row;
    out.push(claimSourceOut(evidence, rowLevels.some(level => level !== "full")));
  }
  return out;
}

/** The content type a provenance `source_type` token names (`note` is a `space_object`), or null for a token naming no content. */
function provenanceContentType(token: string): string | null {
  const entity = registeredEntities().find(definition => definition.provenanceSourceable?.sourceType === token);
  const type = entity ? resolveContentResourceType(entity.entityType) ?? entity.entityType : null;
  return type && contentResourceDefinition(type) ? type : null;
}

/**
 * A Knowledge item's provenance as `identity` may read it now. An entry
 * naming a record (a Note, Run, Source item, Memory entry …) shows only when
 * the reader may read that record by its own reader (`referenceLevel`) and
 * its whole Source lineage (`readableObjectLineage`: a Note's captured text,
 * a Source item's connection), its evidence only when the item and the
 * record are readable in full. An entry naming no content (the person who
 * confirmed it, an external source) is the item's own record and follows the
 * item's level. An unregistered token cannot be checked and is left out.
 */
export async function readableKnowledgeSourceRefs<Ref extends Record<string, unknown>>(
  db: Queryable, identity: SpaceUserIdentity, refs: readonly Ref[], itemWithheld: boolean,
): Promise<Ref[]> {
  const typed = refs.map(ref => {
    const token = String(ref.source_type), id = String(ref.source_id);
    const type = provenanceContentType(token);
    return { ref, id, type, contentless: !type && (token === "user_confirmation" || token === "external_source") };
  });
  const lineage = await readableObjectLineage(db, identity,
    typed.flatMap(({ type, id }) => type ? [{ resource_type: type, id }] : []));
  const out: Ref[] = [];
  for (const { ref, id, type, contentless } of typed) {
    if (!type && !contentless) continue;
    if (type && !lineage.has(sourcedObjectKey({ resource_type: type, id }))) continue;
    const level = type ? await referenceLevel(db, identity, type, id) : "full";
    if (level !== "full" && level !== "summary") continue;
    out.push(itemWithheld || level !== "full" ? { ...ref, evidence_json: null } : ref);
  }
  return out;
}
