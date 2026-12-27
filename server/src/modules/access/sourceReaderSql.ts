type ContentPredicate = (
  resourceType: "source_item" | "source_connection",
  alias: string,
  userExpr: string,
  options?: { includeOversight?: boolean },
) => string;

/** Compose Source consent and subscription predicates with the shared content ACL. */
export function createSourceReaderSql(contentReadSql: ContentPredicate, contentFullReadSql: ContentPredicate) {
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
  function sourceItemFullContentReadClause(itemAlias: string, userParam: string): string {
    return `(
      ${contentFullReadSql("source_item", itemAlias, userParam, { includeOversight: false })}
      AND ${sourceItemConnectionGateClause(itemAlias, userParam, false)}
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
  function sourceItemConnectionGateClause(itemAlias: string, userParam: string, libraryOnly: boolean): string {
    return `(${itemAlias}.connection_id IS NULL
      OR EXISTS (SELECT 1 FROM access_item_connection(${userParam}, ${itemAlias}.space_id, ${itemAlias}.connection_id, ${itemAlias}.first_seen_at, ${libraryOnly})))`;
  }

  /** The condition of `access_item_connection` on a connection row: the gate above, `libraryOnly` being an expression. */
  function sourceItemConnectionRuleSql(connectionAlias: string, userParam: string, deliveredAtExpr: string, libraryOnly: string): string {
    return `(${sourceConnectionSubscribedOrDelivered(connectionAlias, userParam, deliveredAtExpr, libraryOnly)}
      OR (NOT ${libraryOnly} AND ${sourceConnectionOwnerClause(connectionAlias, userParam)}))`;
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
  function sourceItemHistoricalEligibilityClause(itemAlias: string, userParam: string): string {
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
  function connectionAdmitsReaderClause(connectionAlias: string, userParam: string): string {
    return `(
      ${connectionAlias}.deleted_at IS NULL
      AND ${connectionAlias}.status <> 'archived'
      AND ${contentReadSql("source_connection", connectionAlias, userParam, { includeOversight: false })}
    )`;
  }

  /** The reader subscribes right now to a live channel of this connection, which still admits them. */
  function sourceConnectionLiveSubscriberClause(connectionAlias: string, userParam: string): string {
    return `(${liveSubscriptionExists(connectionAlias, userParam)} AND ${connectionAdmitsReaderClause(connectionAlias, userParam)})`;
  }

  function liveSubscriptionExists(connectionAlias: string, userParam: string, libraryOnly = "false"): string {
    return `EXISTS (SELECT 1 FROM access_subscribed_connections(${userParam}) subscribed
      WHERE subscribed.space_id = ${connectionAlias}.space_id AND subscribed.connection_id = ${connectionAlias}.id${libraryOnly === "false" ? "" : ` AND (subscribed.library_enabled OR NOT ${libraryOnly})`})`;
  }

  /**
   * The reader received this connection's items when one delivered at
   * `deliveredAtExpr` arrived: a closed subscription window of one of its live
   * channels covers that moment, and the connection still admits the reader.
   * Each subscription period is its own window, so leaving and rejoining keeps
   * every earlier period readable.
   */
  function sourceConnectionDeliveredToReaderClause(connectionAlias: string, userParam: string, deliveredAtExpr: string): string {
    return `(${deliveredWindowExists(connectionAlias, userParam, deliveredAtExpr)} AND ${connectionAdmitsReaderClause(connectionAlias, userParam)})`;
  }

  function sourceConnectionSubscribedOrDelivered(connectionAlias: string, userParam: string, deliveredAtExpr: string, libraryOnly = "false"): string {
    return `(${connectionAdmitsReaderClause(connectionAlias, userParam)} AND (
      ${liveSubscriptionExists(connectionAlias, userParam, libraryOnly)} OR ${deliveredWindowExists(connectionAlias, userParam, deliveredAtExpr)}
    ))`;
  }

  function deliveredWindowExists(connectionAlias: string, userParam: string, deliveredAtExpr: string): string {
    return `EXISTS (SELECT 1 FROM access_past_subscriptions(${userParam}) past
      WHERE past.space_id = ${connectionAlias}.space_id AND past.connection_id = ${connectionAlias}.id
        AND ${deliveredAtExpr} >= past.subscribed_at AND ${deliveredAtExpr} < past.unsubscribed_at)`;
  }

  /**
   * SQL form of the Reader connection-consent gate for Source-derived content
   * delivered at `deliveredAtExpr`: the connection's owner or a named reader, a
   * live subscriber, a reader it was delivered to inside a subscription window,
   * or a Space owner/admin when the consent allows them. The owner is the
   * connection's own column: the copy inside the stored consent can be old, and
   * reading the consent replaces it (`normalizeConsent`).
   */
  function sourceConnectionReaderConsentClause(connectionAlias: string, userParam: string, deliveredAtExpr: string, options?: { includeOversight?: boolean }): string {
    return `EXISTS (SELECT 1 FROM access_consented_connection(${userParam}, ${connectionAlias}.space_id, ${connectionAlias}.id, ${deliveredAtExpr}, ${options?.includeOversight !== false}))`;
  }

  /** The condition of `access_consented_connection` on a connection row: the gate above, `oversight` being an expression. */
  function sourceConnectionConsentRuleSql(connectionAlias: string, userParam: string, deliveredAtExpr: string, oversight: string): string {
    // A withdrawn connection (archived or soft-deleted) admits nobody through
    // any of the branches below, its owner and consent-listed readers included.
    return `(
      ${connectionAlias}.deleted_at IS NULL
      AND ${connectionAlias}.status <> 'archived'
      AND (
      ${connectionAlias}.owner_user_id = ${userParam}
      OR ${connectionAlias}.consent_json->'allowed_reader_user_ids' @> to_jsonb(${userParam}::text)
      OR ${sourceConnectionSubscribedOrDelivered(connectionAlias, userParam, deliveredAtExpr)}
      OR (
        ${oversight}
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

  return {
    sourceItemFullContentReadClause,
    sourceItemConnectionGateClause,
    sourceItemHistoricalEligibilityClause,
    connectionAdmitsReaderClause,
    sourceConnectionLiveSubscriberClause,
    sourceConnectionDeliveredToReaderClause,
    sourceConnectionReaderConsentClause,
    sourceItemConnectionRuleSql,
    sourceConnectionConsentRuleSql
  };
}
