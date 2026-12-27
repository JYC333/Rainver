import { SOURCE_DERIVED_ARTIFACT_TYPES } from "../access/artifactGateCandidates.js";
import {retainedSourceEgressSql} from './sourcePromptEgress.js';
import {retainedAnalysisPolicySql} from './materialProcessing/policy.js';
import { rawOfTextArtifactLevelSql, rawOfTextLevelSql } from "./pdfOriginals.js";
import { registeredEntities } from "../ontology/entities.js";
import {
  contentAccessLevelSql, contentFullReadSql, contentReadSql, projectReadAccessSql, roomRunReadAccessSql, spaceObjectReadableSql, contentRuleSql,
  sourceItemFullContentReadClause, sourceItemConnectionGateClause, sourceConnectionLiveSubscriberClause, sourceConnectionReaderConsentClause,
} from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";

export { sourceItemFullContentReadClause, sourceItemConnectionGateClause, sourceItemHistoricalEligibilityClause, connectionAdmitsReaderClause, sourceConnectionLiveSubscriberClause, sourceConnectionDeliveredToReaderClause, sourceConnectionReaderConsentClause } from "../access/contentAccessSql.js";

const SOURCE_SNAPSHOT_ACCESS = contentResourceDefinition("source_snapshot")!;
const SOURCE_ITEM_ACCESS = contentResourceDefinition("source_item")!;
const EVIDENCE_ACCESS = contentResourceDefinition("extracted_evidence")!;

export function sourceItemReadableClause(
  itemAlias: string,
  userParam: string,
  libraryOnly: boolean,
  options?: { includeOversight?: boolean },
): string {
  return `(
    ${contentReadSql("source_item", itemAlias, userParam, options)}
    AND ${sourceItemConnectionGateClause(itemAlias, userParam, libraryOnly)}
  )`;
}


/**
 * Whether a Project's link to a Source item is shown to this reader, as the
 * Project's item list shows it (`sources.project_items`): the link and its
 * binding active, the item live and readable by its own ACL, and the item
 * either delivered to every Project member by its binding or admitted by its
 * connection and the reader's subscription (`sourceItemConnectionGateClause`).
 * Project read access is the caller's own gate. Aliases name the link, its
 * binding and its item, joined by the caller.
 */
export function projectSourceItemLinkGateSql(input: {
  link: string; binding: string; item: string; userParam: string; includeOversight?: boolean;
}): string {
  const { link, binding, item, userParam } = input;
  return `(
    ${link}.status = 'active'
    AND ${binding}.status = 'active'
    AND ${item}.deleted_at IS NULL
    AND ${contentReadSql("source_item", item, userParam, { includeOversight: input.includeOversight })}
    AND (${binding}.delivery_scope = 'project_members' OR ${sourceItemConnectionGateClause(item, userParam, false)})
  )`;
}

/** {@link projectSourceItemLinkGateSql} for a link row alone: its binding and item are looked up by it. */
export function projectSourceItemLinkReadableClause(linkAlias: string, userParam: string, options?: { includeOversight?: boolean }): string {
  return `EXISTS (
    SELECT 1 FROM project_source_bindings link_binding
      JOIN source_items link_item ON link_item.space_id = ${linkAlias}.space_id AND link_item.id = ${linkAlias}.source_item_id
     WHERE link_binding.space_id = ${linkAlias}.space_id AND link_binding.id = ${linkAlias}.project_source_binding_id
       AND ${projectSourceItemLinkGateSql({ link: linkAlias, binding: "link_binding", item: "link_item", userParam, includeOversight: options?.includeOversight })}
  )`;
}

/**
 * Whether one Source item's own document (its Reader text, extracted or raw
 * artifact, export) may be opened: the item is readable to the viewer and
 * the connection's consent admits them — the same single-document rule the
 * Reader applies (owner, named reader, live or historical subscriber, or a
 * Space owner/admin reviewing where the consent allows), with the delivery
 * read to the millisecond as there. A personal Library
 * listing is narrower and follows subscriptions only
 * (`sourceItemReadableClause`).
 */
export function sourceItemDocumentReadableClause(itemAlias: string, userParam: string, options?: { includeOversight?: boolean }): string {
  return `(
    ${contentReadSql("source_item", itemAlias, userParam, options)}
    AND ${sourceItemDocumentConsentClause(itemAlias, userParam, options)}
  )`;
}

/** The connection's half of the rule above. */
const sourceItemDocumentConsentClause = (itemAlias: string, userParam: string, options?: { includeOversight?: boolean }): string =>
  sourceItemDocumentConsentRuleSql(itemAlias, userParam, options?.includeOversight === false ? "false" : "true");
const sourceItemDocumentConsentRuleSql = (item: string, userParam: string, oversight: string): string =>
  `(${item}.connection_id IS NULL OR EXISTS (
      SELECT 1 FROM access_consented_connection(${userParam}, ${item}.space_id, ${item}.connection_id, date_trunc('milliseconds', ${item}.first_seen_at), ${oversight})))`;

/** The condition of `access_source_document` on an item: what `sourceItemDocumentReadableClause` asks, in full if `inFull`. */
export const sourceItemDocumentRuleSql = (item: string, userParam: string, inFull: string, oversight: string): string =>
  `${contentRuleSql({ definition: SOURCE_ITEM_ACCESS, alias: item, userExpr: userParam, inFull, oversight })}
    AND ${sourceItemDocumentConsentRuleSql(item, userParam, oversight)}`;

/**
 * A Source item's body as the Reader serves it (`readableSourceItemsForDocument`), read in full as this reader alone:
 * the item's own ACL and level without oversight, and its connection live and admitting the reader as the Reader's
 * consent gate does — its owner, a consent-listed reader (subscribed or not), a live subscriber or one it was delivered
 * to inside a subscription window — never a Space owner or admin through the consent's admin admission, which is
 * oversight. The personal Assistant's model read of a Reader document is released and continued on it (`reader` gate,
 * `personalSourceRelease`), and a content egress notice of that read is shown by it; other reads keep their own item
 * gates (`sourceItemReadableClause`).
 */
export function sourceItemReaderBodyReadClause(itemAlias: string, userParam: string): string {
  return `(
    ${contentFullReadSql("source_item", itemAlias, userParam, { includeOversight: false })}
    AND ${sourceItemDocumentConsentClause(itemAlias, userParam, { includeOversight: false })}
  )`;
}

/** Artifact types that carry a Source item's own text and stay behind its gate. */

/**
 * A Source-derived artifact (the extracted Reader document or the raw
 * snapshot) is readable only while the content it copies is: through a
 * readable item that references it, or through a snapshot whose connection
 * still admits the reader. Its own visibility, copied from the item at
 * capture, is not enough — it would outlive an unsubscribe window or a
 * revoked connection. Full-body reads additionally require full access to
 * that live origin; an old artifact's copied level cannot undo a demotion.
 * Other artifacts are unaffected.
 */
export function sourceDerivedArtifactReadableClause(artifactAlias: string, userParam: string, requireFull = false, options?: { includeOversight?: boolean }): string {
  return `(${sourceDerivedArtifactContextReadableClause(artifactAlias, userParam)} AND ${sourceDerivedArtifactOriginLevelSql(artifactAlias, userParam, options)} ${requireFull ? "= 2" : ">= 1"})`;
}

const noDeepRead = (artifact: string) => `${artifact}.metadata_json->'deep_read' IS NULL`;
const noAnalysis = (artifact: string) => `${artifact}.metadata_json->>'reading_role' IS DISTINCT FROM 'analysis'`;
const namesHistory = (artifact: string) => `jsonb_typeof(${artifact}.metadata_json->'reading_history_refs')='array'`;

/** Whether the Artifact's own type says that it carries a Source item's text: any other has origin level 2. */
export const sourceDerivedTypeSql = (artifact: string): string =>
  `${artifact}.artifact_type IN (${SOURCE_DERIVED_ARTIFACT_TYPES.map(type => `'${type}'`).join(", ")})`;

/**
 * The rule for Source context: a deep read, an analysis and an Artifact that names its reading history are read only while
 * what they were made from is. Few Artifacts are any of these, so the rule is asked by a called function
 * (`sourceContextReadableRuleSql`), for those only.
 */
export const sourceDerivedArtifactContextReadableClause = (artifactAlias: string, userParam: string): string =>
  `((${noDeepRead(artifactAlias)} AND ${noAnalysis(artifactAlias)} AND (${namesHistory(artifactAlias)}) IS NOT TRUE) OR access_source_context(${userParam}, ${artifactAlias}.id))`;

/** The body of `access_source_context`. */
export function sourceContextReadableRuleSql(artifactAlias: string, userParam: string): string {
  const namedInFull=(alias:string)=>contentFullReadSql('artifact',alias,userParam,{includeOversight:false});
  const analysisSourcePolicy=`(${noAnalysis(artifactAlias)} OR NOT EXISTS (
    SELECT 1 FROM source_connections analysis_source
    WHERE analysis_source.space_id=${artifactAlias}.space_id AND analysis_source.id IN (
      SELECT parent_item.connection_id FROM source_snapshots parent_snapshot JOIN source_items parent_item ON parent_item.id=parent_snapshot.source_item_id AND parent_item.space_id=parent_snapshot.space_id WHERE parent_snapshot.artifact_id=${artifactAlias}.id AND parent_snapshot.space_id=${artifactAlias}.space_id
      UNION SELECT NULLIF(${artifactAlias}.metadata_json->'deep_read'->'following'->>'connection_id','')
      UNION SELECT dependency.connection_id FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${artifactAlias}.metadata_json->'reading_history_refs')='array' THEN ${artifactAlias}.metadata_json->'reading_history_refs' ELSE '[]'::jsonb END) ref JOIN source_items dependency ON dependency.id=ref->>'item_id' AND dependency.space_id=${artifactAlias}.space_id
    ) AND NOT COALESCE((
      ${retainedAnalysisPolicySql('analysis_source')}
      AND ${retainedSourceEgressSql('analysis_source',`${artifactAlias}.metadata_json->>'reading_analysis_destination'`)}
    ),false)
  ))`;
  const deepContext=`(${noDeepRead(artifactAlias)} OR (
    ${artifactAlias}.owner_user_id=${userParam}
    AND ${projectReadAccessSql(`${artifactAlias}.space_id`,`${artifactAlias}.metadata_json->'deep_read'->>'project_id'`,userParam)}
    AND (${artifactAlias}.metadata_json->'deep_read'->'original' IS NULL OR ${artifactAlias}.metadata_json->'deep_read'->'original'='null'::jsonb OR EXISTS(
      SELECT 1 FROM source_snapshots deep_original JOIN artifacts deep_original_artifact ON deep_original_artifact.id=deep_original.artifact_id AND deep_original_artifact.space_id=deep_original.space_id
      LEFT JOIN source_connections deep_original_source ON deep_original_source.space_id=deep_original.space_id AND deep_original_source.id=deep_original.connection_id
      WHERE deep_original.space_id=${artifactAlias}.space_id AND deep_original.id=${artifactAlias}.metadata_json->'deep_read'->'original'->>'snapshot_id'
      AND deep_original.artifact_id=${artifactAlias}.metadata_json->'deep_read'->'original'->>'artifact_id' AND deep_original.content_hash=${artifactAlias}.metadata_json->'deep_read'->'original'->>'content_hash'
      AND ${rawOfTextLevelSql('deep_original',userParam,{includeOversight:false})}=2
      AND ${contentFullReadSql('source_snapshot','deep_original',userParam,{includeOversight:false})}
      AND ${namedInFull('deep_original_artifact')}
      AND (deep_original.connection_id IS NULL OR (${sourceConnectionReaderConsentClause('deep_original_source',userParam,'deep_original.captured_at',{includeOversight:false})} AND ${retainedAnalysisPolicySql('deep_original_source')} AND ${retainedSourceEgressSql('deep_original_source',`${artifactAlias}.metadata_json->>'reading_analysis_destination'`)}))
    ))
    AND (${artifactAlias}.metadata_json->'deep_read'->'following' IS NULL OR ${artifactAlias}.metadata_json->'deep_read'->'following'='null'::jsonb OR EXISTS(
      SELECT 1 FROM source_goals deep_goal JOIN source_goal_versions deep_version ON deep_version.space_id=deep_goal.space_id AND deep_version.goal_id=deep_goal.id AND deep_version.id=${artifactAlias}.metadata_json->'deep_read'->'following'->>'version_id'
      WHERE deep_goal.space_id=${artifactAlias}.space_id AND deep_goal.project_id=${artifactAlias}.project_id AND deep_goal.status<>'deleted' AND deep_goal.id=${artifactAlias}.metadata_json->'deep_read'->'following'->>'goal_id'
      AND EXISTS(SELECT 1 FROM source_connections deep_following_source WHERE deep_following_source.space_id=${artifactAlias}.space_id AND deep_following_source.id=${artifactAlias}.metadata_json->'deep_read'->'following'->>'connection_id'
       AND ${sourceConnectionReaderConsentClause('deep_following_source',userParam,`${artifactAlias}.created_at`,{includeOversight:false})} AND ${contentFullReadSql('source_connection','deep_following_source',userParam,{includeOversight:false})}
       AND ${retainedAnalysisPolicySql('deep_following_source')} AND ${retainedSourceEgressSql('deep_following_source',`${artifactAlias}.metadata_json->>'reading_analysis_destination'`)})

    ))
  ))`;
  return `(${deepContext} AND ${analysisSourcePolicy} AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN ${namesHistory(artifactAlias)} THEN ${artifactAlias}.metadata_json->'reading_history_refs' ELSE '[]'::jsonb END) history_ref
    LEFT JOIN source_items history_item ON history_item.space_id=${artifactAlias}.space_id AND history_item.id=history_ref->>'item_id' AND history_item.deleted_at IS NULL
    LEFT JOIN source_connections history_connection ON history_connection.space_id=history_item.space_id AND history_connection.id=history_item.connection_id
    LEFT JOIN artifacts history_artifact ON history_artifact.space_id=${artifactAlias}.space_id AND history_artifact.id=history_ref->>'artifact_id'
    LEFT JOIN source_snapshots history_snapshot ON history_snapshot.space_id=${artifactAlias}.space_id AND history_snapshot.id=history_ref->>'snapshot_id'
    WHERE history_item.id IS NULL OR history_artifact.id IS NULL
      OR (history_item.connection_id IS NOT NULL AND (history_connection.id IS NULL OR NOT COALESCE(${retainedAnalysisPolicySql('history_connection')},false)))
      OR (history_ref->>'snapshot_id' IS NOT NULL AND (history_snapshot.id IS NULL OR NOT COALESCE(${contentFullReadSql('source_snapshot','history_snapshot',userParam,{includeOversight:false})},false)))
      OR NOT COALESCE(${sourceItemFullContentReadClause('history_item',userParam)},false)
      OR NOT COALESCE(${namedInFull('history_artifact')},false)
      OR NOT COALESCE(${roomRunReadAccessSql('history_artifact.run_id','history_artifact.space_id',userParam)},false)
      OR ${rawOfTextArtifactLevelSql('history_artifact',userParam,{includeOversight:false})}<2
  ))`;
}

/**
 * Highest level of any currently readable item or snapshot origin: 0 denied, 1 summary, 2 full. With
 * `includeOversight: false` each item and snapshot (and a snapshot's connection consent) is judged as the person alone:
 * what a model release or a member's notice reads an Artifact's copied body by (`normalizedArtifactBodyReadable`).
 * A saved PDF's text is never above what the reader has of the PDF it was taken from (`rawOfTextLevelSql`). An Artifact
 * that carries no Source text is at 2; for the others a called function answers (`sourceOriginLevelRuleSql`).
 */
export const sourceDerivedArtifactOriginLevelSql = (artifactAlias: string, userParam: string, options?: { includeOversight?: boolean }): string =>
  `(CASE WHEN ${sourceDerivedTypeSql(artifactAlias)} THEN access_source_origin_level(${userParam}, ${artifactAlias}.id, ${options?.includeOversight !== false}) ELSE 2 END)`;

/** The body of `access_source_origin_level`, for an Artifact that carries a Source item's text. */
export function sourceOriginLevelRuleSql(artifactAlias: string, userParam: string, options?: { includeOversight?: boolean }): string {
  const oversight = options?.includeOversight;
  return `LEAST(${rawOfTextArtifactLevelSql(artifactAlias, userParam, options)}, COALESCE(GREATEST((
      SELECT max(CASE WHEN ${contentAccessLevelSql({ definition: SOURCE_ITEM_ACCESS, alias: "artifact_item", userExpr: userParam, includeOversight: oversight })} = 'full' THEN 2 ELSE 1 END)
        FROM source_items artifact_item
       WHERE artifact_item.space_id = ${artifactAlias}.space_id
         AND artifact_item.deleted_at IS NULL
         AND ${artifactAlias}.id IN (artifact_item.raw_artifact_id, artifact_item.extracted_artifact_id)
         -- A copy of this Artifact cannot itself authorize opening the original.
         AND (artifact_item.source_object_type, artifact_item.source_object_id) IS DISTINCT FROM ('artifact', ${artifactAlias}.id)
         AND ${sourceItemDocumentReadableClause("artifact_item", userParam, options)}
    ), (
      SELECT max(CASE WHEN ${contentAccessLevelSql({ definition: SOURCE_SNAPSHOT_ACCESS, alias: "artifact_snapshot", userExpr: userParam, includeOversight: oversight })} = 'full'
                     AND (artifact_snapshot.source_item_id IS NULL OR
                          ${contentAccessLevelSql({ definition: SOURCE_ITEM_ACCESS, alias: "artifact_snapshot_item", userExpr: userParam, includeOversight: oversight })} = 'full')
                     THEN 2 ELSE 1 END)
        FROM source_snapshots artifact_snapshot
        LEFT JOIN source_items artifact_snapshot_item
          ON artifact_snapshot_item.space_id = artifact_snapshot.space_id
         AND artifact_snapshot_item.id = artifact_snapshot.source_item_id
         AND artifact_snapshot_item.deleted_at IS NULL
        LEFT JOIN source_connections artifact_snapshot_connection
          ON artifact_snapshot_connection.space_id = artifact_snapshot.space_id
         AND artifact_snapshot_connection.id = artifact_snapshot.connection_id
       WHERE artifact_snapshot.space_id = ${artifactAlias}.space_id
         AND artifact_snapshot.artifact_id = ${artifactAlias}.id
         AND ${contentReadSql("source_snapshot", "artifact_snapshot", userParam, options)}
         AND (
           (artifact_snapshot_item.id IS NOT NULL
             AND (artifact_snapshot_item.source_object_type, artifact_snapshot_item.source_object_id) IS DISTINCT FROM ('artifact', ${artifactAlias}.id)
             AND ${sourceItemReadableClause("artifact_snapshot_item", userParam, false, options)})
           OR (
             artifact_snapshot.source_item_id IS NULL
             AND (
               artifact_snapshot.connection_id IS NULL
               OR (
                 artifact_snapshot_connection.deleted_at IS NULL
                 AND artifact_snapshot_connection.status <> 'archived'
                 AND ${sourceConnectionReaderConsentClause("artifact_snapshot_connection", userParam, "artifact_snapshot.captured_at", options)}
               )
             )
           )
         )
    )), 0))`;
}

/**
 * Whether an item may count as this reader's *interest evidence*: their own
 * saved URL, or a connection they are subscribed to right now. Historical
 * eligibility keeps the text readable; it does not keep feeding the profile.
 */
export function sourceItemProfileEvidenceClause(itemAlias: string, userParam: string): string {
  return `(
    (${itemAlias}.connection_id IS NULL AND ${itemAlias}.project_id IS NULL AND ${itemAlias}.owner_user_id = ${userParam})
    OR EXISTS (
      SELECT 1 FROM source_connections sc_own
       WHERE sc_own.space_id = ${itemAlias}.space_id AND sc_own.id = ${itemAlias}.connection_id
         AND sc_own.owner_user_id = ${userParam}
         AND sc_own.deleted_at IS NULL AND sc_own.status <> 'archived'
    )
    OR EXISTS (
      SELECT 1 FROM source_connections fact_connection
       WHERE fact_connection.space_id = ${itemAlias}.space_id
         AND fact_connection.id = ${itemAlias}.connection_id
         AND ${sourceConnectionLiveSubscriberClause("fact_connection", userParam)}
    )
  )`;
}

export { sourceSnapshotFullReadClause } from "../access/sourceSnapshotReadSql.js";

export function sourceSnapshotReadableForEvidenceClause(
  evidenceAlias: string, userParam: string, requireFull = false, options?: { includeOversight?: boolean },
): string {
  return `(${evidenceAlias}.source_snapshot_id IS NULL
    OR EXISTS (SELECT 1 FROM access_source_snapshot(${userParam}, ${evidenceAlias}.space_id, ${evidenceAlias}.source_snapshot_id, ${requireFull}, ${options?.includeOversight !== false})))`;
}

/** The condition of `access_source_snapshot` on a snapshot, its connection and its item: the snapshot's own access, the saved PDF its text was taken from, and its connection live and admitting the reader. */
export const sourceSnapshotReadRuleSql = (snapshot: string, connection: string, item: string, userParam: string, inFull: string, oversight: string): string =>
  `${contentRuleSql({ definition: SOURCE_SNAPSHOT_ACCESS, alias: snapshot, userExpr: userParam, inFull, oversight })}
    AND (${snapshot}.snapshot_type <> 'extracted' OR access_pdf_text_level(${userParam}, ${snapshot}.id, ${oversight}) >= CASE WHEN ${inFull} THEN 2 ELSE 1 END)
    AND (${snapshot}.connection_id IS NULL OR EXISTS (SELECT 1 FROM access_consented_connection(${userParam}, ${connection}.space_id, ${connection}.id, COALESCE(${item}.first_seen_at, ${snapshot}.captured_at), ${oversight})))`;

/** The condition of `access_source_item` on an item: its own access and its connection's gate. */
export const sourceItemReadRuleSql = (item: string, userParam: string, inFull: string, oversight: string): string =>
  `${contentRuleSql({ definition: SOURCE_ITEM_ACCESS, alias: item, userExpr: userParam, inFull, oversight })}
    AND ${sourceItemConnectionGateClause(item, userParam, false)}`;

/**
 * Evidence provenance is readable only through a readable origin SourceItem,
 * SourceSnapshot (for a saved PDF's text, that PDF too), and any canonical SpaceObject explicitly named as source.
 * Non-SpaceObject source kinds (for example reader_annotation or run_event)
 * retain their owning Evidence/Source gates and are not resolved here.
 */
export function evidenceProvenanceReadableClause(
  evidenceAlias: string, userParam: string, requireFull = false, options?: { includeOversight?: boolean },
): string {
  const how = `${requireFull}, ${options?.includeOversight !== false}`;
  const item = `COALESCE(${evidenceAlias}.source_item_id, ${evidenceAlias}.origin_source_item_id)`;
  return `((${item} IS NULL OR EXISTS (SELECT 1 FROM access_source_item(${userParam}, ${evidenceAlias}.space_id, ${item}, ${how})))
    AND ${sourceSnapshotReadableForEvidenceClause(evidenceAlias, userParam, requireFull, options)}
    AND (${evidenceAlias}.source_object_id IS NULL
      OR ${evidenceAlias}.source_object_type NOT IN (${ontologyObjectTypeLiterals()})
      OR ${spaceObjectReadableSql(`${evidenceAlias}.space_id`, `${evidenceAlias}.source_object_id`, userParam, requireFull, options)}))`;
}

/**
 * Effective Evidence access is the narrowest access granted by the Evidence
 * row and every Source object from which its content was derived.
 */
export function evidenceEffectiveAccessLevelSql(evidenceAlias: string, userParam: string): string {
  return `(CASE WHEN
    ${contentAccessLevelSql({ definition: EVIDENCE_ACCESS, alias: evidenceAlias, userExpr: userParam })} = 'full'
    AND ${evidenceProvenanceReadableClause(evidenceAlias, userParam, true)}
    THEN 'full' ELSE 'summary' END)`;
}

/**
 * The ontology object types, as SQL literals, for the fail-closed guard below:
 * if an evidence row points at an ontology object, that object must be readable.
 * Derived from the registry. Do not restate it: a copy can name a type with
 * no entity, no table, and no writer.
 */
function ontologyObjectTypeLiterals(): string {
  return registeredEntities()
    .filter((entity) => entity.rootEntity === "space_object")
    .map((entity) => `'${entity.entityType}'`)
    .join(", ");
}
