import type { Queryable } from "../../routeUtils/common.js";

/** The aggregate key prefix of the formal daily briefing Activity (`upsertDailyBriefingActivity`). */
const DAILY_BRIEFING_PREFIX = "source:briefing:";

/** The aggregate key the formal daily briefing writer gives one channel's briefing of one local date. */
export function dailyBriefingAggregateKey(sourceChannelId: string, date: string): string {
  return `${DAILY_BRIEFING_PREFIX}${sourceChannelId}:${date}`;
}

/**
 * What one formal daily briefing Activity was written from, as its writer recorded it (`payload_json`): the
 * connection of its channel (its title names the connection, its counts screen that connection's items), the Source
 * post-processing runs it counts and the model Runs that made their decisions (`agent_run_ids`), and the Artifacts it
 * points at. The text restates all of it, so its model lineage carries all of it.
 */
export interface DailyBriefingOrigin {
  connectionId: string;
  agentRunIds: string[];
  artifactIds: string[];
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const ids = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every(entry => typeof entry === "string" && !!entry) ? value as string[] : null;
const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();

/**
 * The origin of each formal daily briefing Activity among `activityIds` (an Activity whose aggregate key is the
 * briefing writer's, `dailyBriefingAggregateKey`), by id; Activities that are not briefings are absent. `null` for a
 * briefing that cannot be attributed: a payload that does not name the key's channel, run or Artifact lists that are not
 * lists of ids, a channel that is gone, or a named post-processing run that is gone or belongs to another channel.
 */
export async function dailyBriefingOrigins(
  db: Queryable, spaceId: string, activityIds: readonly string[],
): Promise<Map<string, DailyBriefingOrigin | null>> {
  const out = new Map<string, DailyBriefingOrigin | null>();
  if (!activityIds.length) return out;
  const { rows } = await db.query<{ id: string; aggregate_key: string; payload_json: unknown }>(
    `SELECT id, aggregate_key, payload_json FROM activity_records
      WHERE space_id=$1 AND id=ANY($2::varchar[]) AND starts_with(aggregate_key, $3)`,
    [spaceId, sortedUnique(activityIds), DAILY_BRIEFING_PREFIX]);
  if (!rows.length) return out;
  const parsed = rows.map(row => {
    const payload = record(row.payload_json);
    const channel = payload?.source_channel_id;
    const runs = ids(payload?.post_processing_run_ids), artifacts = ids(payload?.artifact_ids);
    const date = payload?.briefing_date;
    const formal = typeof channel === "string" && !!channel && typeof date === "string" && !!runs && !!artifacts
      && row.aggregate_key === dailyBriefingAggregateKey(channel, date);
    return { id: row.id, channel: formal ? channel as string : null, runs: runs ?? [], artifacts: artifacts ?? [] };
  });
  const channels = sortedUnique(parsed.flatMap(entry => entry.channel ? [entry.channel] : []));
  const connectionOf = new Map(channels.length ? (await db.query<{ id: string; source_connection_id: string }>(
    "SELECT id, source_connection_id FROM source_channels WHERE space_id=$1 AND id=ANY($2::varchar[])", [spaceId, channels],
  )).rows.map(row => [row.id, row.source_connection_id]) : []);
  const runIds = sortedUnique(parsed.flatMap(entry => entry.runs));
  const runs = new Map(runIds.length ? (await db.query<{ id: string; source_channel_id: string; agent_run_id: string | null }>(
    "SELECT id, source_channel_id, agent_run_id FROM source_post_processing_runs WHERE space_id=$1 AND id=ANY($2::varchar[])", [spaceId, runIds],
  )).rows.map(row => [row.id, row]) : []);
  for (const entry of parsed) {
    const connectionId = entry.channel ? connectionOf.get(entry.channel) : undefined;
    const named = entry.runs.map(id => runs.get(id));
    if (!connectionId || named.some(run => !run || run.source_channel_id !== entry.channel)) { out.set(entry.id, null); continue; }
    out.set(entry.id, {
      connectionId,
      agentRunIds: sortedUnique(named.flatMap(run => run!.agent_run_id ? [run!.agent_run_id] : [])),
      artifactIds: sortedUnique(entry.artifacts),
    });
  }
  return out;
}
