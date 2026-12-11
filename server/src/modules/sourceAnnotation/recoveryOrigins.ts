import type { Queryable } from "../routeUtils/common.js";

/** The operational alert kind of a Source annotation recovery notice (`SourceAnnotationRecoveryNotifier`). */
export const RECOVERY_ALERT_KIND = "source_annotation_recovery";
/** The dedupe key prefix the recovery notifier gives each notice: `source_annotation:<person>:<episode>:<reason>`. */
export const RECOVERY_DEDUPE_PREFIX = "source_annotation:";
/** The same prefix as stored (`aggregateKey` in `operationalAlerts.ts` puts `operational_alert:` before every key). */
const STORED_PREFIX = `operational_alert:${RECOVERY_DEDUPE_PREFIX}`;

/**
 * What the recovery notifier records beside the connections it names (`payload_json.attribution`): how many of the
 * counted items have no connection, so `connection_ids` names no Source of theirs. Bookkeeping, not what the notice
 * says: a change of it alone does not bring a read notice back (`OperationalAlertService.emit`).
 */
export const recoveryAttribution = (unconnectedCount: number) => ({ unconnected_items: unconnectedCount });

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();

/**
 * The Source connections each Source annotation recovery notice among `activityIds` was written from, by id; Activities
 * that are not such notices are absent. A notice counts one person's items of one failure episode and says why they
 * wait — the reason and count drawn from those items' connections — so its text carries every connection its writer
 * named (`connection_ids`). It is attributed only by what that writer alone records: an operational alert of the
 * internal system (no person or Agent can write one), of this kind, under the notifier's key for the person it is
 * addressed to, naming at least one connection, each a connection of this Space, and recording that no counted item
 * lacks one (`attribution.unconnected_items` 0). `null` for one that cannot be so attributed — a notice written before
 * that record, one counting an item no connection names, a connection list missing, malformed or naming a connection
 * that is gone — whose Source therefore cannot be verified.
 */
export async function annotationRecoveryOrigins(
  db: Queryable, spaceId: string, activityIds: readonly string[],
): Promise<Map<string, { connectionIds: string[] } | null>> {
  const out = new Map<string, { connectionIds: string[] } | null>();
  if (!activityIds.length) return out;
  // Either mark makes it a recovery notice: one that carries only one of them is one no writer of the kind wrote.
  const { rows } = await db.query<{
    id: string; activity_type: string; source_trust: string | null; user_id: string | null; aggregate_key: string | null; payload_json: unknown;
  }>(
    `SELECT id, activity_type, source_trust, user_id, aggregate_key, payload_json FROM activity_records
      WHERE space_id=$1 AND id=ANY($2::varchar[])
        AND (payload_json->>'alert_kind'=$3 OR starts_with(aggregate_key, $4))`,
    [spaceId, sortedUnique(activityIds), RECOVERY_ALERT_KIND, STORED_PREFIX]);
  if (!rows.length) return out;
  const parsed = rows.map(row => {
    const payload = record(row.payload_json);
    const ids = payload?.connection_ids;
    const formal = row.activity_type === "operational_alert" && row.source_trust === "internal_system"
      && payload?.pointer_type === "operational_alert" && payload.alert_kind === RECOVERY_ALERT_KIND
      && !!row.user_id && !!row.aggregate_key?.startsWith(`${STORED_PREFIX}${row.user_id}:`)
      && record(payload.attribution)?.unconnected_items === 0
      && Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === "string" && !!id);
    return { id: row.id, connections: formal ? sortedUnique(ids as string[]) : null };
  });
  const named = sortedUnique(parsed.flatMap(entry => entry.connections ?? []));
  const existing = new Set(named.length ? (await db.query<{ id: string }>(
    "SELECT id FROM source_connections WHERE space_id=$1 AND id=ANY($2::varchar[])", [spaceId, named],
  )).rows.map(row => row.id) : []);
  for (const entry of parsed) {
    out.set(entry.id, entry.connections && entry.connections.every(id => existing.has(id)) ? { connectionIds: entry.connections } : null);
  }
  return out;
}

/**
 * Which of `activityIds` an Activity read's receipt cannot vouch for unless it pinned a recovery notice with its
 * connections (`ACTIVITY_PROJECTION`): every Source annotation recovery notice among them — either mark, as
 * `annotationRecoveryOrigins` finds one, whatever its attribution says now (its writer fills that in on the same
 * record, never changing its access revision) — and every id that is no longer an Activity of this Space, which nothing
 * shows was not one.
 */
export async function recoveryNoticesOrUnknown(db: Queryable, spaceId: string, activityIds: readonly string[]): Promise<Set<string>> {
  const ids = sortedUnique(activityIds);
  if (!ids.length) return new Set();
  const known = (await db.query<{ id: string; notice: boolean }>(
    `SELECT id, (payload_json->>'alert_kind'=$3 OR starts_with(aggregate_key, $4)) IS TRUE AS notice
       FROM activity_records WHERE space_id=$1 AND id=ANY($2::varchar[])`,
    [spaceId, ids, RECOVERY_ALERT_KIND, STORED_PREFIX])).rows;
  const other = new Set(known.filter(row => !row.notice).map(row => row.id));
  return new Set(ids.filter(id => !other.has(id)));
}

/**
 * An Activity's payload as a public response gives it (`metadata_json`): a recovery notice without its writer's
 * attribution record (`recoveryAttribution`), which says what the notice was written from, not what it says; every
 * other payload, and every other field of a notice's, as stored.
 */
export function publicActivityPayload(activityType: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (activityType !== "operational_alert" || payload.alert_kind !== RECOVERY_ALERT_KIND || !("attribution" in payload)) return payload;
  const { attribution: _attribution, ...rest } = payload;
  return rest;
}
