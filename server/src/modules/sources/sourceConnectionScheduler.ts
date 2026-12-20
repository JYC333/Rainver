import { randomUUID } from "node:crypto";
import { SourceGoalBudgetSchema } from "@rainver/protocol";
import { contentReadSql } from "../access/contentAccessSql.js";
import { PgSchedulerTaskStore, type SchedulerTaskRow } from "../scheduler/taskStore.js";
import { withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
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
 * Records a connector scan's state for a Channel: cursor, watermark and last run. Never schedules anything: a new row
 * is archived with no due time, and an existing row keeps its status and due time, so a row the stock migration has
 * not reached yet still carries its due time to the Channel's topic (`retireLegacyChannelSchedules`).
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
    status: existing?.status ?? "archived",
    nextRunAt: existing?.next_run_at ? timestampIso(existing.next_run_at) : null,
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
  /** Recorded on the topic by the stock migration. */
  migratedFrom?: Record<string, unknown>;
  /**
   * The caller's own action made the Channel active (its owner resumed it, or approved an activation): a topic held
   * paused while its Channel was active (`schedule_hold`) follows the Channel again. Without it a held topic stays
   * paused, so no edit, sync or migration pass ever starts a collection its owner had stopped.
   */
  resume?: boolean;
  /** The stock migration found the retired schedule stopped while its Channel was active: hold the topic paused. */
  hold?: string;
}

/** Why a channel topic stays paused although its Channel is active; cleared by `resume` or by pausing the Channel. */
export type ChannelTopicHold = { reason: string; at: string };
export function channelTopicHold(topic: { compatibility_json?: Record<string, unknown> | null }): ChannelTopicHold | null {
  const hold = topic.compatibility_json?.schedule_hold as Partial<ChannelTopicHold> | undefined;
  return hold && typeof hold.reason === "string" ? { reason: hold.reason, at: String(hold.at ?? "") } : null;
}

/**
 * Puts a Channel's collection timing on its channel topic's goal tick: creates the topic when the Channel is collected
 * on a rule and has none, mirrors the Channel's pause/resume, and leaves a Channel bound by a confirmed plan, a native
 * search draft, or one whose topic its owner stopped (deleted) alone. A topic the stock migration finds paused on an
 * active Channel, or whose retired schedule was stopped there, is held paused with its reason (`schedule_hold`) until an
 * explicit `resume`; pausing the Channel clears the hold, since the two agree again. Runs inside the caller's transaction after the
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
  if (!topic && !channelRunning && !options.migratedFrom) return null;
  const now = new Date().toISOString();
  const previousHold = topic ? channelTopicHold(topic) : null;
  // The migration holds a topic it finds paused on an active Channel (no current writer leaves that state); afterwards
  // only an explicit resume or pausing the Channel releases it. A topic paused because its Channel went manual is not held.
  const hold: ChannelTopicHold | null = channel.status !== "active" || options.resume ? null
    : previousHold ?? (options.hold ? { reason: options.hold, at: now }
      : options.migratedFrom && topic?.status === "paused" && channelRunning ? { reason: "topic_paused", at: now } : null);
  const running = channelRunning && !hold;
  if (!topic) {
    await db.query(
      `INSERT INTO source_goals(id, space_id, owner_user_id, project_id, agent_id, runtime_profile_id, intent_json, budget_json, status, legacy_channel_id, compatibility_json)
       VALUES ($1, $2, $3, $4, NULL, NULL, $5, $6, $7, $8, $9)
       ON CONFLICT (space_id, legacy_channel_id) DO NOTHING`,
      [randomUUID(), channel.space_id, channel.owner_user_id, channel.project_id,
        { intent: label, includes: [], excludes: [] },
        SourceGoalBudgetSchema.parse({}), running ? "running" : "paused", channel.id,
        { scheduler_owner: "legacy", collector: "channel", channel_label: label, original_intent_known: false, created_at: now,
          ...(options.migratedFrom ? { migrated_schedule: options.migratedFrom } : {}), ...(hold ? { schedule_hold: hold } : {}) }],
    );
    topic = (await select()).rows[0];
    if (!topic || topic.status === "deleted") return topic?.id ?? null;
  } else {
    // Only a settled channel topic mirrors the Channel; one in setup keeps its setup status.
    await db.query(
      `UPDATE source_goals SET status = CASE WHEN status IN ('running','paused') THEN $3 ELSE status END,
              compatibility_json = (COALESCE(compatibility_json, '{}'::jsonb) - 'schedule_hold') || jsonb_build_object('collector', 'channel', 'channel_label', $5::text)
                || CASE WHEN $4::jsonb IS NULL OR compatibility_json ? 'migrated_schedule' THEN '{}'::jsonb ELSE jsonb_build_object('migrated_schedule', $4::jsonb) END
                || CASE WHEN $6::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('schedule_hold', $6::jsonb) END,
              updated_at = now()
        WHERE id = $1 AND space_id = $2`,
      [topic.id, channel.space_id, running ? "running" : "paused", options.migratedFrom ? JSON.stringify(options.migratedFrom) : null, label, hold ? JSON.stringify(hold) : null],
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
    metadataJson: { ...(existing?.metadata_json ?? {}), source_channel_id: channel.id, hold_reason: hold?.reason ?? null },
  });
  return topic.id;
}

/**
 * Stock migration from the retired per-Channel scan scheduler; idempotent and bounded. Each `source_channel_scan` row
 * that could still be due becomes its Channel topic's tick with the due time it had (a paused Channel stays paused
 * with nothing due; a manual one gets no topic; a row stopped while its Channel was active, or a topic already paused
 * on an active Channel, is held paused with its reason, never started), and the row is kept as cursor state only. A Channel bound by a
 * confirmed plan is left exactly as that plan's takeover recorded it: its rows are part of the takeover snapshot.
 * Locks the connection, then the Channel with NOWAIT (a busy Channel waits for a later pass), one transaction each.
 */
export async function retireLegacyChannelSchedules(db: Queryable, limit = 25): Promise<number> {
  const candidates = await db.query<{ id: string; task_key: string; space_id: string }>(
    `SELECT st.id, st.task_key, st.space_id
       FROM scheduler_tasks st
      WHERE st.task_type = $1 AND (st.status <> 'archived' OR st.next_run_at IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM source_goals g JOIN source_goal_bindings b ON b.goal_id = g.id AND b.space_id = g.space_id
                        WHERE g.space_id = st.space_id AND b.spec_json->>'source_channel_id' = st.task_key
                          AND g.active_version_id IS NOT NULL AND g.status <> 'deleted')
      ORDER BY st.id LIMIT $2`,
    [SOURCE_CHANNEL_SCAN_TASK_TYPE, limit],
  );
  let migrated = 0;
  for (const row of candidates.rows) {
    const done = await withQueryableTransaction(db, async (tx) => {
      const parent = (await tx.query<{ source_connection_id: string }>(
        `SELECT source_connection_id FROM source_channels WHERE id = $1 AND space_id = $2`, [row.task_key, row.space_id])).rows[0];
      if (parent) {
        await tx.query(`SELECT id FROM source_connections WHERE id = $1 AND space_id = $2 FOR SHARE`, [parent.source_connection_id, row.space_id]);
        await tx.query("SAVEPOINT retire_channel_lock");
        const locked = await tx.query(`SELECT id FROM source_channels WHERE id = $1 AND space_id = $2 FOR UPDATE NOWAIT`, [row.task_key, row.space_id])
          .then(() => true, async (error: { code?: string }) => {
            if (error.code !== "55P03") throw error;
            await tx.query("ROLLBACK TO SAVEPOINT retire_channel_lock");
            return false;
          });
        if (!locked) return false;
      }
      const task = (await tx.query<SchedulerTaskRow>(
        `SELECT * FROM scheduler_tasks WHERE id = $1 AND (status <> 'archived' OR next_run_at IS NOT NULL) FOR UPDATE`, [row.id])).rows[0];
      if (!task) return false;
      const channel = parent ? await channelScheduleRow(tx, row.task_key) : null;
      if (channel?.plan_owned) return false;
      const nextRunAt = task.status === "active" && task.next_run_at ? timestampIso(task.next_run_at) : null;
      const lastRunAt = task.last_run_at ? timestampIso(task.last_run_at) : null;
      const topicId = channel ? await syncChannelCollectionSchedule(tx, channel.id, {
        // An active row's due time is kept as it was (none: its rule has no slot left); otherwise the rule decides.
        nextRunAt: task.status === "active" ? nextRunAt : undefined,
        // The retired scheduler collected only an active row: one stopped on an active Channel stays stopped.
        hold: task.status !== "active" ? "legacy_schedule_paused" : undefined,
        migratedFrom: { status: task.status, next_run_at: nextRunAt, last_run_at: lastRunAt, migrated_at: new Date().toISOString() },
      }) : null;
      if (topicId && lastRunAt) {
        await tx.query(`UPDATE scheduler_tasks SET last_run_at = COALESCE(last_run_at, $3::timestamptz) WHERE task_type = $1 AND task_key = $2`, [CHANNEL_TOPIC_TICK, topicId, lastRunAt]);
      }
      await tx.query(
        `UPDATE scheduler_tasks SET status = 'archived', next_run_at = NULL,
                metadata_json = metadata_json || jsonb_build_object('retired_schedule', jsonb_build_object('status', status, 'next_run_at', next_run_at, 'topic_id', $2::text, 'retired_at', now())),
                updated_at = now()
          WHERE id = $1`,
        [row.id, topicId],
      );
      return true;
    });
    if (done) migrated += 1;
  }
  return migrated;
}
