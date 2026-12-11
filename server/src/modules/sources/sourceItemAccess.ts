import {retainedSourceEgressSql} from './sourcePromptEgress.js';
import {retainedAnalysisPolicySql} from './materialProcessing/policy.js';
import { registeredEntities } from "../ontology/entities.js";
import { contentAccessLevelSql, contentReadSql, projectReadAccessSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";

const SOURCE_SNAPSHOT_ACCESS = contentResourceDefinition("source_snapshot")!;
const SOURCE_ITEM_ACCESS = contentResourceDefinition("source_item")!;
const EVIDENCE_ACCESS = contentResourceDefinition("extracted_evidence")!;
const SPACE_OBJECT_ACCESS = contentResourceDefinition("space_object")!;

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
 * The one read for a Source item whose *content* is about to be used —
 * republished into a Proposal or Evidence, put in a prompt, or shown in a
 * briefing.
 *
 * Readable is not enough: a `summary`-level reader is served the item without
 * its body. Do not read the row and copy `excerpt` back out at `space_shared`
 * visibility. That would undo the withholding. Full access or nothing.
 *
 * The ordinary item gate, connection consent included, plus the level — not a
 * second shape of it. Oversight is excluded: a Space owner or admin may read a
 * member's item to supervise, and that does not extend to republishing it as
 * Evidence or as a Proposal (Decision Matrix #4).
 */
export function sourceItemFullContentReadClause(itemAlias: string, userParam: string): string {
  return `(
    ${sourceItemReadableClause(itemAlias, userParam, false, { includeOversight: false })}
    AND ${contentAccessLevelSql({ definition: SOURCE_ITEM_ACCESS, alias: itemAlias, userExpr: userParam, includeOversight: false })} = 'full'
  )`;
}

/**
 * Whether this reader is entitled to a connection's item: a live subscription
 * (with Library enabled, when the read is a Library read), or historical
 * eligibility — the item was first seen inside a window in which the reader
 * was subscribed. Either way the connection must still admit the reader:
 * unsubscribing stops new items and automatic profile facts, never the right
 * to re-read what was delivered, while losing the connection itself
 * (archived, deleted, visibility or grants narrowed, membership gone, its
 * channel archived) ends both. The connection's owner reads its items
 * directly while the connection is live, even with every monitor archived;
 * only their Library listing follows subscriptions.
 */
export function sourceItemConnectionGateClause(itemAlias: string, userParam: string, libraryOnly: boolean): string {
  return `(
    ${itemAlias}.connection_id IS NULL
    OR EXISTS (
      SELECT 1 FROM source_connections gate_connection
       WHERE gate_connection.space_id = ${itemAlias}.space_id
         AND gate_connection.id = ${itemAlias}.connection_id
         AND (
           ${sourceConnectionSubscribedOrDelivered("gate_connection", userParam, `${itemAlias}.first_seen_at`, libraryOnly)}
           ${libraryOnly ? "" : `OR ${sourceConnectionOwnerClause("gate_connection", userParam)}`}
         )
    )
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
 * The connection's owner reads its items directly (Reader, artifacts,
 * evidence) while the connection is live (not deleted or archived),
 * whatever happens to its monitors. What the
 * owner's Library lists still follows their own subscriptions.
 */
function sourceConnectionOwnerClause(connectionAlias: string, userParam: string): string {
  return `(${connectionAlias}.owner_user_id = ${userParam} AND ${connectionAlias}.deleted_at IS NULL AND ${connectionAlias}.status <> 'archived')`;
}

/** The historical half of the gate above, on its own for callers that reason about it. */
export function sourceItemHistoricalEligibilityClause(itemAlias: string, userParam: string): string {
  return `EXISTS (
    SELECT 1 FROM source_connections hist_connection
     WHERE hist_connection.space_id = ${itemAlias}.space_id
       AND hist_connection.id = ${itemAlias}.connection_id
       AND ${sourceConnectionDeliveredToReaderClause("hist_connection", userParam, `${itemAlias}.first_seen_at`)}
  )`;
}

/**
 * The connection still admits this reader as it stands today: not deleted or
 * archived, and readable to them under its current visibility and grants.
 * Oversight does not count: an admin may supervise, not subscribe.
 */
export function connectionAdmitsReaderClause(connectionAlias: string, userParam: string): string {
  return `(
    ${connectionAlias}.deleted_at IS NULL
    AND ${connectionAlias}.status <> 'archived'
    AND ${contentReadSql("source_connection", connectionAlias, userParam, { includeOversight: false })}
  )`;
}

/** The reader subscribes right now to a live channel of this connection, which still admits them. */
export function sourceConnectionLiveSubscriberClause(connectionAlias: string, userParam: string, libraryOnly = false): string {
  return `(${liveSubscriptionExists(connectionAlias, userParam, libraryOnly)} AND ${connectionAdmitsReaderClause(connectionAlias, userParam)})`;
}

function liveSubscriptionExists(connectionAlias: string, userParam: string, libraryOnly: boolean): string {
  return `EXISTS (
      SELECT 1
        FROM source_channel_user_subscriptions live_subscription
        JOIN source_channels live_channel
          ON live_channel.id = live_subscription.source_channel_id AND live_channel.space_id = live_subscription.space_id
       WHERE live_subscription.space_id = ${connectionAlias}.space_id
         AND live_channel.source_connection_id = ${connectionAlias}.id
         AND live_subscription.user_id = ${userParam}
         AND live_subscription.status = 'subscribed'
         AND live_channel.status <> 'archived'
         ${libraryOnly ? "AND live_subscription.library_enabled = true" : ""}
    )`;
}

/**
 * The reader received this connection's items when one delivered at
 * `deliveredAtExpr` arrived: a closed subscription window of one of its live
 * channels covers that moment, and the connection still admits the reader.
 * Each subscription period is its own window, so leaving and rejoining keeps
 * every earlier period readable.
 */
export function sourceConnectionDeliveredToReaderClause(connectionAlias: string, userParam: string, deliveredAtExpr: string): string {
  return `(${deliveredWindowExists(connectionAlias, userParam, deliveredAtExpr)} AND ${connectionAdmitsReaderClause(connectionAlias, userParam)})`;
}

function sourceConnectionSubscribedOrDelivered(connectionAlias: string, userParam: string, deliveredAtExpr: string, libraryOnly = false): string {
  return `(${connectionAdmitsReaderClause(connectionAlias, userParam)} AND (
    ${liveSubscriptionExists(connectionAlias, userParam, libraryOnly)} OR ${deliveredWindowExists(connectionAlias, userParam, deliveredAtExpr)}
  ))`;
}

function deliveredWindowExists(connectionAlias: string, userParam: string, deliveredAtExpr: string): string {
  return `EXISTS (
      SELECT 1
        FROM source_channel_subscription_windows delivered_window
        JOIN source_channels delivered_channel
          ON delivered_channel.id = delivered_window.source_channel_id AND delivered_channel.space_id = delivered_window.space_id
       WHERE delivered_window.space_id = ${connectionAlias}.space_id
         AND delivered_channel.source_connection_id = ${connectionAlias}.id
         AND delivered_window.user_id = ${userParam}
         AND delivered_window.unsubscribed_at IS NOT NULL
         AND ${deliveredAtExpr} >= delivered_window.subscribed_at
         AND ${deliveredAtExpr} < delivered_window.unsubscribed_at
         AND delivered_channel.status <> 'archived'
    )`;
}

/**
 * Whether one Source item's own document (its Reader text, extracted or raw
 * artifact, export) may be opened: the item is readable to the viewer and
 * the connection's consent admits them — the same single-document rule the
 * Reader applies (owner, named reader, live or historical subscriber, or a
 * Space owner/admin reviewing where the consent allows). A personal Library
 * listing is narrower and follows subscriptions only
 * (`sourceItemReadableClause`).
 */
export function sourceItemDocumentReadableClause(itemAlias: string, userParam: string, options?: { includeOversight?: boolean }): string {
  return `(
    ${contentReadSql("source_item", itemAlias, userParam, options)}
    AND (
      ${itemAlias}.connection_id IS NULL
      OR EXISTS (
        SELECT 1 FROM source_connections document_connection
         WHERE document_connection.space_id = ${itemAlias}.space_id
           AND document_connection.id = ${itemAlias}.connection_id
           AND ${sourceConnectionReaderConsentClause("document_connection", userParam, `${itemAlias}.first_seen_at`, options)}
      )
    )
  )`;
}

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
    ${sourceItemDocumentReadableClause(itemAlias, userParam, { includeOversight: false })}
    AND ${contentAccessLevelSql({ definition: SOURCE_ITEM_ACCESS, alias: itemAlias, userExpr: userParam, includeOversight: false })} = 'full'
  )`;
}

/** Artifact types that carry a Source item's own text and stay behind its gate. */
export const SOURCE_DERIVED_ARTIFACT_TYPES = ["source_reader_document", "source_raw_snapshot"] as const;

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
export function sourceDerivedArtifactReadableClause(artifactAlias: string, userParam: string, requireFull = false): string {
  return `(${sourceDerivedArtifactContextReadableClause(artifactAlias, userParam)} AND ${sourceDerivedArtifactOriginLevelSql(artifactAlias, userParam)} >= ${requireFull ? 2 : 1})`;
}

export function sourceDerivedArtifactContextReadableClause(artifactAlias: string, userParam: string): string {
  const analysisSourcePolicy=`(${artifactAlias}.metadata_json->>'reading_role' IS DISTINCT FROM 'analysis' OR NOT EXISTS (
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
  const deepContext=`(${artifactAlias}.metadata_json->'deep_read' IS NULL OR (
    ${artifactAlias}.owner_user_id=${userParam}
    AND ${projectReadAccessSql(`${artifactAlias}.space_id`,`${artifactAlias}.metadata_json->'deep_read'->>'project_id'`,userParam)}
    AND (${artifactAlias}.metadata_json->'deep_read'->'original' IS NULL OR ${artifactAlias}.metadata_json->'deep_read'->'original'='null'::jsonb OR EXISTS(
      SELECT 1 FROM source_snapshots deep_original JOIN artifacts deep_original_artifact ON deep_original_artifact.id=deep_original.artifact_id AND deep_original_artifact.space_id=deep_original.space_id
      LEFT JOIN source_connections deep_original_source ON deep_original_source.space_id=deep_original.space_id AND deep_original_source.id=deep_original.connection_id
      WHERE deep_original.space_id=${artifactAlias}.space_id AND deep_original.id=${artifactAlias}.metadata_json->'deep_read'->'original'->>'snapshot_id'
      AND deep_original.artifact_id=${artifactAlias}.metadata_json->'deep_read'->'original'->>'artifact_id' AND deep_original.content_hash=${artifactAlias}.metadata_json->'deep_read'->'original'->>'content_hash'
      AND ${contentReadSql('source_snapshot','deep_original',userParam,{includeOversight:false})} AND ${contentAccessLevelSql({definition:SOURCE_SNAPSHOT_ACCESS,alias:'deep_original',userExpr:userParam,includeOversight:false})}='full'
      AND ${contentReadSql('artifact','deep_original_artifact',userParam,{includeOversight:false})} AND ${contentAccessLevelSql({definition:contentResourceDefinition('artifact')!,alias:'deep_original_artifact',userExpr:userParam,includeOversight:false})}='full'
      AND (deep_original.connection_id IS NULL OR (${sourceConnectionReaderConsentClause('deep_original_source',userParam,'deep_original.captured_at',{includeOversight:false})} AND ${retainedAnalysisPolicySql('deep_original_source')} AND ${retainedSourceEgressSql('deep_original_source',`${artifactAlias}.metadata_json->>'reading_analysis_destination'`)}))
    ))
    AND (${artifactAlias}.metadata_json->'deep_read'->'following' IS NULL OR ${artifactAlias}.metadata_json->'deep_read'->'following'='null'::jsonb OR EXISTS(
      SELECT 1 FROM source_goals deep_goal JOIN source_goal_versions deep_version ON deep_version.space_id=deep_goal.space_id AND deep_version.goal_id=deep_goal.id AND deep_version.id=${artifactAlias}.metadata_json->'deep_read'->'following'->>'version_id'
      WHERE deep_goal.space_id=${artifactAlias}.space_id AND deep_goal.project_id=${artifactAlias}.project_id AND deep_goal.status<>'deleted' AND deep_goal.id=${artifactAlias}.metadata_json->'deep_read'->'following'->>'goal_id'
      AND EXISTS(SELECT 1 FROM source_connections deep_following_source WHERE deep_following_source.space_id=${artifactAlias}.space_id AND deep_following_source.id=${artifactAlias}.metadata_json->'deep_read'->'following'->>'connection_id'
       AND ${sourceConnectionReaderConsentClause('deep_following_source',userParam,`${artifactAlias}.created_at`,{includeOversight:false})} AND ${contentReadSql('source_connection','deep_following_source',userParam,{includeOversight:false})} AND ${contentAccessLevelSql({definition:contentResourceDefinition('source_connection')!,alias:'deep_following_source',userExpr:userParam,includeOversight:false})}='full'
       AND ${retainedAnalysisPolicySql('deep_following_source')} AND ${retainedSourceEgressSql('deep_following_source',`${artifactAlias}.metadata_json->>'reading_analysis_destination'`)})

    ))
  ))`;
  return `(${deepContext} AND ${analysisSourcePolicy} AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${artifactAlias}.metadata_json->'reading_history_refs')='array' THEN ${artifactAlias}.metadata_json->'reading_history_refs' ELSE '[]'::jsonb END) history_ref
    LEFT JOIN source_items history_item ON history_item.space_id=${artifactAlias}.space_id AND history_item.id=history_ref->>'item_id' AND history_item.deleted_at IS NULL
    LEFT JOIN source_connections history_connection ON history_connection.space_id=history_item.space_id AND history_connection.id=history_item.connection_id
    LEFT JOIN artifacts history_artifact ON history_artifact.space_id=${artifactAlias}.space_id AND history_artifact.id=history_ref->>'artifact_id'
    LEFT JOIN source_snapshots history_snapshot ON history_snapshot.space_id=${artifactAlias}.space_id AND history_snapshot.id=history_ref->>'snapshot_id'
    WHERE history_item.id IS NULL OR history_artifact.id IS NULL
      OR (history_item.connection_id IS NOT NULL AND (history_connection.id IS NULL OR NOT COALESCE(${retainedAnalysisPolicySql('history_connection')},false)))
      OR (history_ref->>'snapshot_id' IS NOT NULL AND (history_snapshot.id IS NULL OR NOT COALESCE(${contentReadSql('source_snapshot','history_snapshot',userParam,{includeOversight:false})},false) OR ${contentAccessLevelSql({definition:SOURCE_SNAPSHOT_ACCESS,alias:'history_snapshot',userExpr:userParam,includeOversight:false})}<>'full'))
      OR NOT COALESCE(${sourceItemFullContentReadClause('history_item',userParam)},false)
      OR NOT COALESCE(${contentReadSql('artifact','history_artifact',userParam,{includeOversight:false})},false)
      OR NOT COALESCE(${roomRunReadAccessSql('history_artifact.run_id','history_artifact.space_id',userParam)},false)
      OR ${contentAccessLevelSql({definition:contentResourceDefinition('artifact')!,alias:'history_artifact',userExpr:userParam,includeOversight:false})}<>'full'
  ))`;
}

/**
 * Highest level of any currently readable item or snapshot origin: 0 denied, 1 summary, 2 full. With
 * `includeOversight: false` each item and snapshot (and a snapshot's connection consent) is judged as the person alone:
 * what a model release or a member's notice reads an Artifact's copied body by (`normalizedArtifactBodyReadable`).
 */
export function sourceDerivedArtifactOriginLevelSql(artifactAlias: string, userParam: string, options?: { includeOversight?: boolean }): string {
  const oversight = options?.includeOversight;
  return `(CASE WHEN ${artifactAlias}.artifact_type NOT IN (${SOURCE_DERIVED_ARTIFACT_TYPES.map(type => `'${type}'`).join(", ")})
    THEN 2 ELSE COALESCE(GREATEST((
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
    )), 0) END)`;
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

/**
 * SQL form of the Reader connection-consent gate for Source-derived content
 * delivered at `deliveredAtExpr`: the connection's owner or a named reader, a
 * live subscriber, a reader it was delivered to inside a subscription window,
 * or a Space owner/admin when the consent allows them.
 */
export function sourceConnectionReaderConsentClause(connectionAlias: string, userParam: string, deliveredAtExpr: string, options?: { includeOversight?: boolean }): string {
  // A withdrawn connection (archived or soft-deleted) admits nobody through
  // any of the branches below, its owner and consent-listed readers included.
  return `(
    ${connectionAlias}.deleted_at IS NULL
    AND ${connectionAlias}.status <> 'archived'
    AND (
    ${connectionAlias}.owner_user_id = ${userParam}
    OR ${connectionAlias}.consent_json->>'owner_user_id' = ${userParam}
    OR ${connectionAlias}.consent_json->'allowed_reader_user_ids' @> to_jsonb(${userParam}::text)
    OR ${sourceConnectionSubscribedOrDelivered(connectionAlias, userParam, deliveredAtExpr)}
    OR (
      ${options?.includeOversight === false ? 'false' : 'true'}
      AND COALESCE((${connectionAlias}.consent_json->>'allow_space_admins')::boolean, true)
      AND EXISTS (
        SELECT 1 FROM space_memberships consent_membership
         WHERE consent_membership.space_id = ${connectionAlias}.space_id
           AND consent_membership.user_id = ${userParam}
           AND consent_membership.status = 'active'
           AND consent_membership.role IN ('owner','admin')
      )
    )
    )
  )`;
}

/**
 * A retained Source snapshot read on its own, in full, by this reader (no oversight): its own read gate and level,
 * and, when it came through a connection, that connection live and still admitting the reader at the item's
 * delivery (the Reader's consent gate). The item it belongs to and its body Artifact keep their own gates; a
 * caller that delivers what a snapshot carries judges them too.
 */
export function sourceSnapshotFullReadClause(snapshotAlias: string, userParam: string): string {
  return `(
    ${contentReadSql("source_snapshot", snapshotAlias, userParam, { includeOversight: false })}
    AND ${contentAccessLevelSql({ definition: SOURCE_SNAPSHOT_ACCESS, alias: snapshotAlias, userExpr: userParam, includeOversight: false })} = 'full'
    AND (
      ${snapshotAlias}.connection_id IS NULL
      OR EXISTS (
        SELECT 1 FROM source_connections snapshot_connection
         WHERE snapshot_connection.space_id = ${snapshotAlias}.space_id
           AND snapshot_connection.id = ${snapshotAlias}.connection_id
           AND snapshot_connection.deleted_at IS NULL AND snapshot_connection.status <> 'archived'
           AND ${sourceConnectionReaderConsentClause("snapshot_connection", userParam, `COALESCE((SELECT snapshot_item.first_seen_at FROM source_items snapshot_item WHERE snapshot_item.space_id = ${snapshotAlias}.space_id AND snapshot_item.id = ${snapshotAlias}.source_item_id), ${snapshotAlias}.captured_at)`, { includeOversight: false })}
      )
    )
  )`;
}

export function sourceSnapshotReadableForEvidenceClause(
  evidenceAlias: string, userParam: string, requireFull = false, options?: { includeOversight?: boolean },
): string {
  return `(
    ${evidenceAlias}.source_snapshot_id IS NULL
    OR EXISTS (
      SELECT 1
        FROM source_snapshots evidence_snapshot
        LEFT JOIN source_connections evidence_snapshot_connection
          ON evidence_snapshot_connection.space_id = evidence_snapshot.space_id
         AND evidence_snapshot_connection.id = evidence_snapshot.connection_id
         AND evidence_snapshot_connection.status <> 'archived'
         AND evidence_snapshot_connection.deleted_at IS NULL
       WHERE evidence_snapshot.space_id = ${evidenceAlias}.space_id
         AND evidence_snapshot.id = ${evidenceAlias}.source_snapshot_id
         AND ${contentReadSql("source_snapshot", "evidence_snapshot", userParam, options)}
         ${requireFull ? `AND ${contentAccessLevelSql({ definition: SOURCE_SNAPSHOT_ACCESS, alias: "evidence_snapshot", userExpr: userParam, includeOversight: options?.includeOversight })} = 'full'` : ""}
         AND (
           evidence_snapshot.connection_id IS NULL
           OR (
             evidence_snapshot_connection.id IS NOT NULL
             AND ${sourceConnectionReaderConsentClause("evidence_snapshot_connection", userParam, `COALESCE((SELECT evidence_snapshot_item.first_seen_at FROM source_items evidence_snapshot_item WHERE evidence_snapshot_item.space_id = evidence_snapshot.space_id AND evidence_snapshot_item.id = evidence_snapshot.source_item_id), evidence_snapshot.captured_at)`, options)}
           )
         )
    )
  )`;
}

/**
 * Evidence provenance is readable only through a readable origin SourceItem,
 * SourceSnapshot, and any canonical SpaceObject explicitly named as source.
 * Non-SpaceObject source kinds (for example reader_annotation or run_event)
 * retain their owning Evidence/Source gates and are not resolved here.
 */
export function evidenceProvenanceReadableClause(
  evidenceAlias: string, userParam: string, requireFull = false, options?: { includeOversight?: boolean },
): string {
  return `(
    (
      COALESCE(${evidenceAlias}.source_item_id, ${evidenceAlias}.origin_source_item_id) IS NULL
      OR EXISTS (
        SELECT 1
          FROM source_items evidence_provenance_source_item
         WHERE evidence_provenance_source_item.space_id = ${evidenceAlias}.space_id
           AND evidence_provenance_source_item.id = COALESCE(${evidenceAlias}.source_item_id, ${evidenceAlias}.origin_source_item_id)
           AND evidence_provenance_source_item.deleted_at IS NULL
           AND ${sourceItemReadableClause("evidence_provenance_source_item", userParam, false, options)}
           ${requireFull ? `AND ${contentAccessLevelSql({ definition: SOURCE_ITEM_ACCESS, alias: "evidence_provenance_source_item", userExpr: userParam, includeOversight: options?.includeOversight })} = 'full'` : ""}
      )
    )
    AND ${sourceSnapshotReadableForEvidenceClause(evidenceAlias, userParam, requireFull, options)}
    AND (
      ${evidenceAlias}.source_object_id IS NULL
      OR ${evidenceAlias}.source_object_type NOT IN (${ontologyObjectTypeLiterals()})
      OR EXISTS (
        SELECT 1
          FROM space_objects evidence_provenance_object
         WHERE evidence_provenance_object.space_id = ${evidenceAlias}.space_id
           AND evidence_provenance_object.id = ${evidenceAlias}.source_object_id
           AND evidence_provenance_object.deleted_at IS NULL
           AND ${contentReadSql("space_object", "evidence_provenance_object", userParam, options)}
           ${requireFull ? `AND ${contentAccessLevelSql({ definition: SPACE_OBJECT_ACCESS, alias: "evidence_provenance_object", userExpr: userParam, includeOversight: options?.includeOversight })} = 'full'` : ""}
      )
    )
  )`;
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
