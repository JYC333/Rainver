import { monitoringCollectionRule, type ProjectMonitoringConfig, type ScheduleSpec } from '@rainver/protocol';
import type { Queryable, SpaceUserIdentity } from '../../routeUtils/common.js';
import { PgSchedulerTaskStore } from '../../scheduler/taskStore.js';
import { describeScheduleSpec, nextScheduleSlot } from '../../scheduler/scheduleSpec.js';
import { computeNextRunAt } from '../../automations/schedule.js';
export const MONITORING_TASK = 'project_information_monitoring';
const DAY_MS = 86_400_000;

/** The collection rule of a confirmed schedule (`collection`, or the daily window's time in the config's zone); null when manual only. */
export function monitoringRule(cfg: ProjectMonitoringConfig): ScheduleSpec | null {
  return cfg.schedule ? monitoringCollectionRule(cfg.schedule, cfg.timezone) : null;
}
/** The next collection slot strictly after `after` through the shared slot engine; null when manual or the rule has ended. */
export function nextMonitoringSlot(cfg: ProjectMonitoringConfig, after: Date): Date | null {
  const rule = monitoringRule(cfg);
  return rule ? nextScheduleSlot(rule, after) : null;
}
/**
 * Until when a scheduled collection may dispatch new Source requests. The daily window keeps its same-day stop time.
 * A rule's slot owns the time until its next slot (at most one day), so collections never overlap and the next one
 * continues from the cursor this one reached; the daily limits still bound each local day as a whole.
 */
export function monitoringDispatchUntil(cfg: ProjectMonitoringConfig, slot: Date): Date | null {
  const schedule = cfg.schedule;
  if (!schedule) return null;
  if (!schedule.collection) {
    const [hour, minute] = schedule.stop_time!.split(':');
    return computeNextRunAt({ cron: `${Number(minute)} ${Number(hour)} * * *`, timezone: cfg.timezone }, new Date(slot.getTime() - 1));
  }
  const next = nextScheduleSlot(schedule.collection, slot);
  return new Date(Math.min(next?.getTime() ?? Infinity, slot.getTime() + DAY_MS));
}
/** Idempotency of one scheduled collection: the daily window's local day (as before), or the rule's slot instant. */
export function monitoringSlotKey(cfg: ProjectMonitoringConfig, slot: Date, localDate: string): string {
  return cfg.schedule?.collection ? `slot:${slot.toISOString()}` : `daily:${localDate}`;
}
/** Content-free English description for tool receipts, status reads and the owner's approval card. */
export function describeMonitoringSchedule(cfg: ProjectMonitoringConfig): string {
  const rule = monitoringRule(cfg);
  if (!rule || !cfg.schedule) return 'collects only when started (no confirmed schedule)';
  const window = cfg.schedule.collection ? '' : ` until ${cfg.schedule.stop_time}`;
  return `collects ${describeScheduleSpec(rule)}${window}; the Project digest recommends from each complete local day at ${cfg.schedule.digest_time} (${cfg.timezone})`;
}
/**
 * Sources owns acquisition due state, independent of the manual Channel scan task: one row per monitoring (task key =
 * the monitoring id, ADR 0039 §3), so each monitoring of a Project is due, paused and run on its own. A paused
 * monitoring stays paused.
 */
export async function configureMonitoringSchedule(db: Queryable, identity: SpaceUserIdentity, projectId: string, monitoringId: string, versionId: string, cfg: ProjectMonitoringConfig, options: { paused?: boolean } = {}) {
  const store = new PgSchedulerTaskStore(db);
  const previous = await store.get(MONITORING_TASK, monitoringId);
  const next = nextMonitoringSlot(cfg, new Date());
  await store.upsert({
    taskType: MONITORING_TASK,
    taskKey: monitoringId,
    scopeType: 'space',
    scopeId: identity.spaceId,
    spaceId: identity.spaceId,
    userId: identity.userId,
    status: cfg.schedule && !options.paused ? 'active' : 'paused',
    nextRunAt: next ? next.toISOString() : null,
    stateJson: previous?.state_json ?? {},
    metadataJson: {
      project_id: projectId,
      version_id: versionId,
      blocked_reason: null
    }
  });
}
