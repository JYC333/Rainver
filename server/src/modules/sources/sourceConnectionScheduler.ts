import { randomUUID } from "node:crypto";
import { SourceGoalBudgetSchema } from "@rainver/protocol";
import { contentReadSql } from "../access/contentAccessSql.js";
import { PgSchedulerTaskStore, type SchedulerTaskRow } from "../scheduler/taskStore.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { computeNextCheckAt } from "./sourceScanCadence.js";

/**
 * Channel collection timing has one owner: the Source Goal scheduler (`source_goal_tick`).
 *
 * - A Channel collected on a rule (`fetch_frequency` other than `manual`) and not bound by a confirmed Following plan
 *   is a **channel topic**: a `source_goals` row with `legacy_channel_id`, no active version and
 *   `compatibility_json.scheduler_owner` `legacy` (the value predates this module; it now means "collected by the
 *   Channel's own connector"). Its due time is that topic's `source_goal_tick`; each due tick queues one
 *   `connection_scan` through the shared scan admission (`PgSourcesRepository.scanChannel`), so the built-in, recipe
 *   and Custom Source connectors keep running the scan. No Agent is bound to a channel topic.
 * - The `source_channel_scan` scheduler row is only the connector's cursor/watermark/last-run state. It is never due
 *   (`archived`, no `next_run_at`) and no scheduler reads it.
 * - A Channel bound by a confirmed Following plan has no channel topic schedule: the plan's activation set it to
 *   `manual` and owns its collection.
 */

/** A timestamp read from PostgreSQL (a Date, or a string) as ISO text, keeping its milliseconds. */
export function timestampIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

export const SOURCE_CHANNEL_SCAN_TASK_TYPE = "source_channel_scan";
export const CHANNEL_TOPIC_TICK = "source_goal_tick";

/** SQL over a `source_goals` alias: a topic collected by its Channel's connector (see the module comment). */
export function channelTopicSql(goal: string): string {
  return `(${goal}.legacy_channel_id IS NOT NULL AND ${goal}.active_version_id IS NULL AND ${goal}.compatibility_json->>'scheduler_owner' = 'legacy')`;
}

/** True for a topic whose collection is its Channel's connector scan, scheduled by the goal scheduler. */
export function isChannelTopic(goal: { legacy_channel_id?: string | null; compatibility_json?: Record<string, unknown> | null; active_version_id?: string | null }): boolean {
  return !!goal.legacy_channel_id && !goal.active_version_id && goal.compatibility_json?.scheduler_owner === "legacy";
}

/** Channels with a due collection the person reads, for the "due Sources" count. Reads the topics' ticks. */
export async function countDueSourceConnections(db: Queryable, identity: SpaceUserIdentity): Promise<number> {
  const result = await db.query<{ count: number }>(
    `SELECT count(DISTINCT sc.id)::int AS count
       FROM source_goals g
       JOIN scheduler_tasks st ON st.task_type = '${CHANNEL_TOPIC_TICK}' AND st.task_key = g.id AND st.space_id = g.space_id
       JOIN source_channels ch ON ch.id = g.legacy_channel_id AND ch.space_id = g.space_id
       JOIN source_connections sc ON sc.id = ch.source_connection_id AND sc.space_id = ch.space_id
      WHERE g.space_id = $1 AND g.status NOT IN ('paused','deleted') AND ${channelTopicSql("g")}
        AND st.status = 'active' AND st.next_run_at <= now()
        AND ch.status = 'active' AND ch.fetch_frequency <> 'manual'
        AND sc.status = 'active' AND sc.deleted_at IS NULL
        AND ${contentReadSql("source_connection", "sc", "$2")}`,
    [identity.spaceId, identity.userId],
  );
  return result.rows[0]?.count ?? 0;
}

/** The connector's scan state (cursor, watermark, last run) of a Channel. */
export async function getSourceChannelScanTask(db: Queryable, channelId: string): Promise<SchedulerTaskRow | null> {
  return new PgSchedulerTaskStore(db).get(SOURCE_CHANNEL_SCAN_TASK_TYPE, channelId);
}

/** The Channel's collection tick (its channel topic's `source_goal_tick`), where its next due time is kept. */
export async function getChannelCollectionTask(db: Queryable, channelId: string): Promise<SchedulerTaskRow | null> {
  const topic = (await db.query<{ id: string }>(
    `SELECT g.id FROM source_goals g JOIN source_channels ch ON ch.id = g.legacy_channel_id AND ch.space_id = g.space_id
      WHERE g.legacy_channel_id = $1 AND ${channelTopicSql("g")}`, [channelId])).rows[0];
  return topic ? new PgSchedulerTaskStore(db).get(CHANNEL_TOPIC_TICK, topic.id) : null;
}

/**
 * Records a connector scan's state for a Channel: cursor, watermark and last run. Never schedules anything: the row is
 * archived with no due time (the Channel's collection timing is its topic's tick).
 */
export async function recordChannelScanState(
  db: Queryable,
  input: {
    channel: { id: string; space_id: string; owner_user_id: string };
    lastRunAt?: string | null;
    cursor?: Record<string, unknown>;
    watermark?: Record<string, unknown>;
    /** When an ordinary scan last succeeded; a failed scan moves `lastRunAt` only (`channelScanSucceededSql`). */
    succeededAt?: string;
    updatedAt?: string;
  },
): Promise<void> {
  const store = new PgSchedulerTaskStore(db);
  const existing = await store.get(SOURCE_CHANNEL_SCAN_TASK_TYPE, input.channel.id);
  const metadata = { ...(existing?.metadata_json ?? {}) };
  if (input.cursor !== undefined) metadata.cursor = input.cursor;
  if (input.succeededAt !== undefined) metadata.succeeded_at = input.succeededAt;
  if (input.watermark !== undefined) metadata.watermark = input.watermark;
  await store.upsert({
    taskType: SOURCE_CHANNEL_SCAN_TASK_TYPE,
    taskKey: input.channel.id,
    scopeType: "space",
    scopeId: input.channel.space_id,
    spaceId: input.channel.space_id,
    userId: input.channel.owner_user_id,
    status: "archived",
    nextRunAt: null,
    lastRunAt: input.lastRunAt ?? (existing?.last_run_at ? timestampIso(existing.last_run_at) : null),
    stateJson: existing?.state_json ?? {},
    metadataJson: metadata,
    updatedAt: input.updatedAt,
  });
}

/**
 * Whether the Channel has completed an ordinary scan successfully: its baseline is behind it. A failed scan records its
 * run time (`last_run_at`) but never this, so the first successful scan after one is still the baseline.
 */
export const channelScanSucceededSql = (channelIdParam: string) =>
  `EXISTS (SELECT 1 FROM scheduler_tasks WHERE task_type='${SOURCE_CHANNEL_SCAN_TASK_TYPE}' AND task_key=${channelIdParam} AND metadata_json ? 'succeeded_at')`;

/** Records the end of a scan (its last run). The next collection is the topic tick's, set when it was admitted. */
export async function recordChannelScanCompletion(db: Queryable, input: { channelId: string; completedAt: string }): Promise<void> {
  const channel = (await db.query<{ id: string; space_id: string; owner_user_id: string }>(
    `SELECT ch.id, ch.space_id, sc.owner_user_id
       FROM source_channels ch JOIN source_connections sc ON sc.id = ch.source_connection_id AND sc.space_id = ch.space_id
      WHERE ch.id = $1`,
    [input.channelId],
  )).rows[0];
  if (!channel) return;
  await recordChannelScanState(db, { channel, lastRunAt: input.completedAt, updatedAt: input.completedAt });
}

export interface ChannelScheduleRow {
  id: string;
  space_id: string;
  name: string;
  status: string;
  fetch_frequency: string;
  schedule_rule_json: unknown;
  source_connection_id: string;
  owner_user_id: string;
  project_id: string | null;
  source_name: string;
  connection_status: string;
  repair_status: string | null;
  connection_deleted: boolean;
  native_draft: boolean;
  plan_owned: boolean;
}

export async function channelScheduleRow(db: Queryable, channelId: string): Promise<ChannelScheduleRow | null> {
  return (await db.query<ChannelScheduleRow>(
    `SELECT ch.id, ch.space_id, ch.name, ch.status, ch.fetch_frequency, ch.schedule_rule_json, ch.source_connection_id,
            sc.owner_user_id, sc.project_id, sc.name AS source_name, sc.status AS connection_status, sc.repair_status,
            sc.deleted_at IS NOT NULL AS connection_deleted,
            COALESCE(sc.config_json @> '{"native_draft":true}'::jsonb, false) AS native_draft,
            EXISTS(SELECT 1 FROM source_goals g JOIN source_goal_bindings b ON b.goal_id = g.id AND b.space_id = g.space_id
                    WHERE g.space_id = ch.space_id AND b.spec_json->>'source_channel_id' = ch.id
                      AND g.active_version_id IS NOT NULL AND g.status <> 'deleted') AS plan_owned
       FROM source_channels ch JOIN source_connections sc ON sc.id = ch.source_connection_id AND sc.space_id = ch.space_id
      WHERE ch.id = $1`,
    [channelId],
  )).rows[0] ?? null;
}

/** Whether a Channel's connector may be scheduled now: collected on a rule, active, on a live active connection. */
export function channelCollectsOnRule(channel: Pick<ChannelScheduleRow, "fetch_frequency" | "status" | "connection_status" | "connection_deleted" | "plan_owned" | "native_draft">): boolean {
  return channel.fetch_frequency !== "manual" && channel.status === "active" && channel.connection_status === "active"
    && !channel.connection_deleted && !channel.plan_owned && !channel.native_draft;
}

/** The next due time of a Channel's own rule from `from`, or null when it is not collected on a rule. */
export function nextChannelCollection(channel: { fetch_frequency: string; schedule_rule_json: unknown }, from: Date | string = new Date()): string | null {
  return computeNextCheckAt(channel.fetch_frequency, from, { scheduleRule: channel.schedule_rule_json });
}

export interface ChannelScheduleSync {
  /** The due time to set (null: nothing due); computed from the Channel's rule when absent. */
  nextRunAt?: string | null;
  /** Keep an existing active tick's due time. */
  keepNextRunAt?: boolean;
}

/**
 * Puts a Channel's collection timing on its channel topic's goal tick: creates the topic when the Channel is collected
 * on a rule and has none, mirrors the Channel's pause/resume, and leaves a Channel bound by a confirmed plan, a native
 * search draft, or one whose topic its owner stopped (deleted) alone. Runs inside the caller's transaction after the
 * caller locked the Channel. Takes no goal row lock before the scheduler task; the scheduler, which holds goal locks,
 * takes the Channel with NOWAIT, so the two never wait on each other in a cycle.
 */
export async function syncChannelCollectionSchedule(db: Queryable, channelId: string, options: ChannelScheduleSync = {}): Promise<string | null> {
  const channel = await channelScheduleRow(db, channelId);
  if (!channel || channel.plan_owned || channel.native_draft) return null;
  const onRule = channel.fetch_frequency !== "manual" && channel.status !== "archived" && !channel.connection_deleted;
  const select = () => db.query<{ id: string; status: string; active_version_id: string | null; compatibility_json: Record<string, unknown> | null }>(
    `SELECT id, status, active_version_id, compatibility_json FROM source_goals WHERE space_id = $1 AND legacy_channel_id = $2`, [channel.space_id, channel.id]);
  let topic = (await select()).rows[0];
  if (!topic && !onRule) return null;
  // The Source and Monitor names the owner gave; the topic's title until a plan names it.
  const label = `${channel.source_name} — ${channel.name}`.slice(0, 200);
  // The tick follows the Channel; an inactive connection is checked when a collection is due (as a skipped slot), so
  // resuming the connection needs no schedule write.
  const channelRunning = onRule && channel.status === "active";
  if (topic?.status === "deleted" && channelRunning) {
    // A deleted topic (or a deleted Following that had taken this Channel over) stays deleted; the Channel, made active
    // again by its owner, gets a fresh topic. The old row keeps a record of the Channel it released.
    await db.query(
      `UPDATE source_goals SET legacy_channel_id = NULL,
              compatibility_json = COALESCE(compatibility_json, '{}'::jsonb) || jsonb_build_object('released_channel_id', $3::text, 'released_at', now()),
              updated_at = now()
        WHERE id = $1 AND space_id = $2 AND status = 'deleted'`,
      [topic.id, channel.space_id, channel.id],
    );
    topic = (await select()).rows[0];
  }
  if (topic && (topic.status === "deleted" || topic.active_version_id || topic.compatibility_json?.scheduler_owner === "goal")) return topic.id;
  // A Channel not collecting yet (a draft awaiting activation) gets its topic when it is activated.
  if (!topic && !channelRunning) return null;
  const now = new Date().toISOString();
  const running = channelRunning;
  if (!topic) {
    await db.query(
      `INSERT INTO source_goals(id, space_id, owner_user_id, project_id, agent_id, runtime_profile_id, intent_json, budget_json, status, legacy_channel_id, compatibility_json)
       VALUES ($1, $2, $3, $4, NULL, NULL, $5, $6, $7, $8, $9)
       ON CONFLICT (space_id, legacy_channel_id) DO NOTHING`,
      [randomUUID(), channel.space_id, channel.owner_user_id, channel.project_id,
        { intent: label, includes: [], excludes: [] },
        SourceGoalBudgetSchema.parse({}), running ? "running" : "paused", channel.id,
        { scheduler_owner: "legacy", collector: "channel", channel_label: label, original_intent_known: false, created_at: now }],
    );
    topic = (await select()).rows[0];
    if (!topic || topic.status === "deleted") return topic?.id ?? null;
  } else {
    // Only a settled channel topic mirrors the Channel; one in setup keeps its setup status.
    await db.query(
      `UPDATE source_goals SET status = CASE WHEN status IN ('running','paused') THEN $3 ELSE status END,
              compatibility_json = COALESCE(compatibility_json, '{}'::jsonb) || jsonb_build_object('collector', 'channel', 'channel_label', $4::text),
              updated_at = now()
        WHERE id = $1 AND space_id = $2`,
      [topic.id, channel.space_id, running ? "running" : "paused", label],
    );
  }
  const store = new PgSchedulerTaskStore(db);
  const existing = await store.get(CHANNEL_TOPIC_TICK, topic.id);
  const nextRunAt = !running ? null
    : options.keepNextRunAt && existing?.status === "active" && existing.next_run_at ? timestampIso(existing.next_run_at)
      : options.nextRunAt !== undefined ? options.nextRunAt : nextChannelCollection(channel);
  await store.upsert({
    taskType: CHANNEL_TOPIC_TICK, taskKey: topic.id, scopeType: "space", scopeId: channel.space_id, spaceId: channel.space_id,
    userId: channel.owner_user_id, status: running ? "active" : "paused", nextRunAt,
    lastRunAt: existing?.last_run_at ? timestampIso(existing.last_run_at) : null,
    metadataJson: { ...(existing?.metadata_json ?? {}), source_channel_id: channel.id },
  });
  return topic.id;
}
