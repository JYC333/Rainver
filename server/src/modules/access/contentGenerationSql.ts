/** The reader's active grant row on an object with its revision, or `-` (the reader is `$3`). */
export const grantGenerationSql = (alias: string, type: string) => `access_grant_generation($3, ${alias}.space_id, '${type}', ${alias}.id)`;

/** The body of `access_grant_generation`. */
export const grantGenerationRuleSql = (viewer: string, space: string, resourceType: string, resource: string) => `COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=${space} AND g.resource_type=${resourceType} AND g.resource_id=${resource} AND g.grantee_user_id=${viewer}
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-')`;

/**
 * An object's generation as its own formal gate pins it (`directContentRootGrants`; the reader is `$3`): its
 * `access_revision`, the reader's active grant row with its revision and, for a Space object, its Project shares, each
 * at its revision — so a revocation and re-grant, a share withdrawn and made again, or any change of a column its gate
 * reads gives a value no earlier state had.
 */
export const ownContentGenerationSql = (alias: string, type: string) => `${alias}.access_revision::text || '|' || ${grantGenerationSql(alias, type)}${type === "space_object"
  ? ` || '|' || COALESCE((SELECT string_agg(s.id || '@' || s.access_revision::text, ',' ORDER BY s.id)
          FROM space_object_project_shares s WHERE s.space_id=${alias}.space_id AND s.object_id=${alias}.id), '-')`
  : ""}`;

/**
 * Which of the reader's authorities on a connection admits them to content it delivered at `deliveredAt`, as a
 * generation: the connection's owner; for a snapshot's consent gate (`consent`), a reader its consent names; else the
 * subscription windows of its live channels covering that delivery — open or closed, a window's id is its subscription
 * period, so unsubscribing later (closing it) keeps the same generation and its historical eligibility; else, for
 * content no window covers (delivered before the reader subscribed), the live subscriptions that alone admit it, each
 * at its revision (`access_revision`, migration 0046: advanced by every status change, so unsubscribing and subscribing
 * again within one millisecond is a new generation, never the old one). Each window and subscription also names its
 * channel's revision (`access_revision`, migration 0047: advanced when the channel is archived or brought back), as the
 * gate admits neither while its channel is archived: a channel archived and restored through `source.channel.update`
 * — its id, the subscription and the window unchanged — is a new generation, while unsubscribing (which closes the
 * window and leaves the channel) keeps the window's. Both subscription branches also pass the
 * connection's own ACL (`connectionAdmitsReaderClause`), which for a `selected_users` connection is the reader's grant
 * on it: there, the generation names that grant row and its revision (migration 0041), so a member removed and added
 * back through `content.access.update` — the connection row itself unchanged — does not continue the delivery.
 * `-` when nothing admits the reader (the gate then refuses). The basis the gate actually used, and nothing else, so an
 * unrelated subscription or grant change does not stop a delivery its window still covers.
 *
 * In `library` mode the basis is the Library listing's own gate (`sourceItemReadableClause(…, true)`), not the item's
 * single-document read: the connection's owner is not admitted as owner (the Library lists by subscription only), a
 * live subscription counts only with the Library enabled (`library_enabled`), and each window and live subscription
 * also names the reader's subscription on that channel at its Library revision (`library_revision`, migration 0048:
 * advanced when the Library is turned off or on, not by subscribing or unsubscribing). An open window counts there only
 * while its own channel's live subscription has the Library enabled — the Library's gate admits an open period only
 * through that subscription — so with several channels of one connection a delivery the Library listed through one
 * channel is never pinned to another channel's open window whose Library is off; a closed window keeps its history.
 * So the Library turned off and on again stops a Library delivery, while a normally closed window, an item older than
 * the subscription, a formal channel archive and restore (a new channel revision) and an unsubscribe and resubscribe
 * keep the rules above.
 */
export const connectionReaderBasisSql = (connection: string, userParam: string, deliveredAt: string, mode: ConnectionBasisMode): string =>
  `COALESCE(access_connection_basis(${userParam}, ${connection}.id, ${deliveredAt}, '${mode}'), '-')`;
export type ConnectionBasisMode = "item" | "consent" | "library";

/** The body of `access_connection_basis` for one mode, on a connection row. */
export function connectionReaderBasisRuleSql(connection: string, userParam: string, deliveredAt: string, mode: ConnectionBasisMode): string {
  const library = mode === "library";
  // The reader's subscription on a window's or live row's channel, by its Library revision (migration 0048): what the
  // Library's gate reads of it beyond its status. Only in Library mode.
  const libraryOf = (alias: string) => library ? ` || '#lib' || COALESCE((SELECT basis_library.library_revision::text
      FROM source_channel_user_subscriptions basis_library WHERE basis_library.space_id=${alias}.space_id
       AND basis_library.source_channel_id=${alias}.source_channel_id AND basis_library.user_id=${alias}.user_id), '-')` : "";
  const channelOf = (alias: string) => `JOIN source_channels ${alias}_channel ON ${alias}_channel.id=${alias}.source_channel_id
      AND ${alias}_channel.space_id=${alias}.space_id AND ${alias}_channel.status <> 'archived'
    WHERE ${alias}.space_id=${connection}.space_id AND ${alias}_channel.source_connection_id=${connection}.id AND ${alias}.user_id=${userParam}`;
  // The reader's grant on a `selected_users` connection, by row and revision; another visibility reads no grant.
  const acl = `(CASE WHEN ${connection}.visibility = 'selected_users' THEN '|acl:' || ${grantGenerationRuleSql(userParam, `${connection}.space_id`, "'source_connection'", `${connection}.id`)} ELSE '' END)`;
  return `(CASE WHEN ${connection}.id IS NULL THEN '-'
    ${library ? "" : `WHEN ${connection}.owner_user_id = ${userParam} THEN 'owner'`}
    ${mode === "consent" ? `WHEN ${connection}.consent_json->'allowed_reader_user_ids' @> to_jsonb(${userParam}::text) THEN 'consent'` : ""}
    ELSE COALESCE(
      (SELECT 'window:' || string_agg(basis_window.id || '#' || basis_window_channel.access_revision::text${libraryOf("basis_window")}, ',' ORDER BY basis_window.id)
         FROM source_channel_subscription_windows basis_window ${channelOf("basis_window")}
          AND ${deliveredAt} >= basis_window.subscribed_at
          AND (basis_window.unsubscribed_at IS NULL OR ${deliveredAt} < basis_window.unsubscribed_at)${library ? `
          AND (basis_window.unsubscribed_at IS NOT NULL OR EXISTS (SELECT 1 FROM source_channel_user_subscriptions open_library
            WHERE open_library.space_id=basis_window.space_id AND open_library.source_channel_id=basis_window.source_channel_id
              AND open_library.user_id=basis_window.user_id AND open_library.status='subscribed' AND open_library.library_enabled = true))` : ""}) || ${acl},
      (SELECT 'live:' || string_agg(basis_live.id || '@' || basis_live.access_revision::text || '#' || basis_live_channel.access_revision::text${libraryOf("basis_live")},
              ',' ORDER BY basis_live.id)
         FROM source_channel_user_subscriptions basis_live ${channelOf("basis_live")} AND basis_live.status = 'subscribed'
          ${library ? "AND basis_live.library_enabled = true" : ""}) || ${acl},
      '-') END)`;
}

/**
 * The reader's admission to a Source item through its connection, as a generation — the rule evidence carried from
 * that item is pinned by (`evidenceFormalHold`): the connection's revision and the authority that admits the reader to
 * what it delivered when the item was first seen (`connectionReaderBasisSql`: its owner, the subscription window
 * covering that delivery with its channel's revision, else the live subscriptions at theirs, and a `selected_users`
 * connection's grant). A Source item read on its own (`sources.items.list`/`get`) is pinned by it too, so a channel
 * archived and restored, an unsubscribe and resubscribe or a member removed and added back stops the delivery the same
 * way, while an ordinary unsubscribe that closes the window covering it does not. With `library`, the admission the
 * Library's listing gate reads instead (no owner branch, a live subscription only with the Library enabled, each
 * subscription at its Library revision). With `consent`, the admission the Reader's document gate reads
 * (`sourceItemReaderBodyReadClause`): its owner, else a consent-listed reader as such, else the subscriptions as above,
 * with the delivery read to the millisecond as there. `$3` is the reader.
 */
export const sourceItemAdmissionSql = (item: string, mode: "item" | "library" | "consent" = "item") => `COALESCE((
    SELECT item_connection.access_revision::text || '/' || ${connectionReaderBasisSql("item_connection", "$3",
      mode === "consent" ? `date_trunc('milliseconds', ${item}.first_seen_at)` : `${item}.first_seen_at`, mode)}
      FROM source_connections item_connection
     WHERE item_connection.space_id=${item}.space_id AND item_connection.id=${item}.connection_id), '-')`;

/**
 * A Source item's grant generation (`source_items.access_revision`, migration 0044) with the reader's (`$3`) grant and
 * their admission through its connection (`sourceItemAdmissionSql`: the rule evidence from the item is pinned by, the
 * channel's revision included), by the gate it was read through (`mode`).
 */
export const itemGenerationSql = (alias: string, mode: "item" | "library" | "consent" = "item") =>
  `${alias}.access_revision::text || '|' || ${grantGenerationSql(alias, "source_item")} || '|' || ${sourceItemAdmissionSql(alias, mode)}`;
