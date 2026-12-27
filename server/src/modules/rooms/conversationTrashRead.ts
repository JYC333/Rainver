export const ROOM_CONVERSATION_TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_INTERVAL_SQL = `interval '${ROOM_CONVERSATION_TRASH_RETENTION_DAYS} days'`;

/**
 * A row the bin can still restore: deleted through the bin, not purged, inside
 * the window. A decision taken under the conversation locks passes
 * `clock_timestamp()`: `now()` is the transaction's start, which can precede
 * the deadline by however long the locks took to acquire.
 */
export function restorableFromTrashSql(alias: string, clock: "now()" | "clock_timestamp()" = "now()"): string {
  return `${alias}.deleted_at IS NOT NULL AND ${alias}.purged_at IS NULL
    AND ${alias}.deleted_at > ${clock} - ${TRASH_RETENTION_INTERVAL_SQL}`;
}
