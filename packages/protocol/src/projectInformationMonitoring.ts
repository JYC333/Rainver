import { z } from 'zod';
import { ScheduleSpecSchema, type ScheduleSpec } from './schedules.js';
const id = z.string().uuid();
const bounded = (max: number) => z.number().int().min(1).max(max);
export const MonitoringLimitsSchema = z.object({
  candidates: bounded(200),
  pages: bounded(20),
  source_requests: bounded(40),
  model_runs: bounded(20)
}).strict();
const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/**
 * When a confirmed monitoring collects. Either the original daily window (`collection_time`, new dispatches until
 * `stop_time` the same local day) or `collection`: any rule (every N minutes, several times a day, weekdays, month
 * days, cron; optional start/end; or one collection at a later time) whose every slot is one collection, each open
 * until the next slot (at most one day); after its last slot nothing is due. `collection` keeps its own zone (a
 * monitoring may collect on Tokyo time while another collects on New York time); the configuration's `timezone` is the
 * Project's day boundary instead: the Project digest stays one complete local day of that zone delivered at
 * `digest_time`, independent of how often or in which zone collections run, and the daily limits bound each such day's
 * collections together. The daily window (`collection_time`, `stop_time`) is read in the configuration's `timezone`.
 */
export const MonitoringScheduleSchema = z.object({
  recent_window_candidates: bounded(10000),
  collection_time: localTime.optional(),
  stop_time: localTime.optional(),
  digest_time: localTime,
  collection: ScheduleSpecSchema.optional(),
}).strict().refine(v => v.collection
  ? v.collection_time === undefined && v.stop_time === undefined
  : v.collection_time !== undefined && v.stop_time !== undefined && v.collection_time < v.stop_time && v.digest_time < v.collection_time,
{message: 'Give either a collection rule or a daily collection time that precedes the same-day stop time'});
/** The rule a confirmed schedule collects on: its `collection`, or the daily window's collection time in the config's zone. */
export function monitoringCollectionRule(schedule: z.infer<typeof MonitoringScheduleSchema>, timezone: string): ScheduleSpec {
  return schedule.collection ?? { kind: 'calendar', times: [schedule.collection_time!], timezone };
}
export const ProjectMonitoringConfigSchema = z.object({
  objective: z.string().trim().min(1).max(2000),
  include: z.array(z.string().trim().min(1).max(200)).max(10),
  exclude: z.array(z.string().trim().min(1).max(200)).max(10),
  source_channel_id: id,
  from: z.string().datetime(),
  to: z.string().datetime(),
  total_candidates: bounded(10000),
  batch: MonitoringLimitsSchema,
  daily: MonitoringLimitsSchema,
  recommendation_count: bounded(20),
  language: z.string().trim().min(1).max(64),
  timezone: z.string().min(1).max(64).refine(value => {
    try {
      new Intl.DateTimeFormat('en', {
        timeZone: value
      });
      return true;
    } catch {
      return false;
    }
  }),
  evidence_depth: z.literal('abstract'),
  incremental_strategy: z.enum(['new_items', 'page_changes']).optional(),
  agent_id: id,
  schedule: MonitoringScheduleSchema.nullable().optional()
}).strict().refine(value => value.from < value.to, {
  message: 'from must precede to'
});
export type ProjectMonitoringConfig = z.infer<typeof ProjectMonitoringConfigSchema>;
/**
 * A Project may keep several independent monitorings (ADR 0039 §3). `monitoring_id` names the one a proposal changes
 * (its `expected_active_version_id` is that monitoring's active version, or null while its first configuration
 * waits); `create_new` (never with `monitoring_id`, with a null expected version) always drafts another one, also with the same configuration as an existing one. Naming
 * neither changes the Project's only monitoring (or drafts the first); with several it is refused with candidates.
 */
export const ProposeProjectMonitoringSchema = z.object({
  expected_active_version_id: id.nullable(),
  idempotency_key: z.string().min(1).max(128),
  monitoring_id: id.optional(),
  create_new: z.literal(true).optional(),
  config: ProjectMonitoringConfigSchema
}).strict();
/**
 * In-place changes a Project writer makes within what the Project owner approved (ADR 0039 §1): presentation, lower
 * limits, and when an already scheduled monitoring collects (`schedule`: its collection rule, in any zone of its own,
 * with the same digest time and no larger recent window). The daily limits bound a Project day's collections
 * together, so a new timing spends nothing more; turning automatic collection on, another day zone or digest time, a
 * higher limit, Source, scope or relevance still need the owner's approval (`project.monitoring.proposal.create`).
 */
export const MonitoringDetailsSchema = z.object({
  expected_version_id: id,
  recommendation_count: bounded(20).optional(),
  language: z.string().trim().min(1).max(64).optional(),
  batch: MonitoringLimitsSchema.optional(),
  daily: MonitoringLimitsSchema.optional(),
  schedule: MonitoringScheduleSchema.optional()
}).strict();
export const MonitoringRunRequestSchema = z.object({
  version_id: id,
  config_hash: z.string().length(64),
  idempotency_key: z.string().min(1).max(128),
  kind: z.enum(['initial', 'check'])
}).strict();
export const MonitoringSourceSetupSchema = z.object({
  provider_key: z.enum(['arxiv', 'rss', 'atom', 'web_page']).optional(),
  query: z.string().trim().min(1).max(2000),
  idempotency_key: z.string().min(1).max(128)
}).strict();
export const MonitoringFeedbackSchema = z.object({
  feedback: z.enum(['relevant', 'not_relevant', 'read'])
}).strict();
export interface MonitoringCandidate {
  id: string;
  title: string;
  source_uri: string | null;
  occurred_at: string | null;
  summary: string | null;
  relevance: string | null;
  reason: string | null;
  recommended: boolean;
  evidence_depth: 'title' | 'abstract';
  feedback: string | null;
  change?: { page_item_id: string; before_snapshot_id: string; after_snapshot_id: string };
  read_status: 'unread' | 'skimmed' | 'read' | 'discussed';
}
export interface MonitoringVersion {
  id: string;
  version: number;
  config: ProjectMonitoringConfig;
  config_hash: string;
  proposal_id: string | null;
  backfill_plan_id: string | null;
  rule_id: string | null;
}
export interface MonitoringOperation {
  id: string;
  status: string;
  progress: Record<string, unknown>;
}
/** One of the Project's monitorings, content-free apart from its objective (shown to Project readers). */
export interface ProjectMonitoringSummary {
  id: string;
  objective: string | null;
  status: 'active' | 'paused' | 'awaiting_confirmation';
  active_version_id: string | null;
  next_run_at: string | null;
  rule: ScheduleSpec | null;
  latest_run_status: string | null;
  created_at: string;
}
export interface ProjectMonitoringState {
  /** The monitoring every other field describes (null when the Project has none yet). */
  monitoring_id: string | null;
  /** Every monitoring of the Project, oldest first. */
  monitorings: ProjectMonitoringSummary[];
  schedule?: {
    next_run_at: string | null; blocked_reason: string | null; confirmed: boolean;
    /** The confirmed collection rule and daily digest time (null when collections run only when started). */
    rule?: ScheduleSpec | null; digest_time?: string | null;
    /** A pending owner approval that would change when it collects; the confirmed rule runs until it is accepted. */
    proposed?: { proposal_id: string; rule: ScheduleSpec | null; digest_time: string | null } | null;
  };
  available_sources: Array<{
    id: string;
    name: string;
    query: Record<string, unknown>;
    connector_key?: string;
    history_supported?: boolean;
  }>;
  active: MonitoringVersion | null;
  draft: MonitoringVersion | null;
  can_write: boolean;
  can_reconcile?: boolean;
  paused: boolean;
  dependencies: Array<{
    id: string;
    type: string;
    status: string;
  }>;
  latest_run: MonitoringOperation | null;
  /**
   * The reader's own pending request to the Source's owner about this monitoring (ADR 0039 §2): a retime, a resume or
   * a new configuration beyond their offer. Nothing has changed until they approve it.
   */
  owner_request?: { request_id: string; action: 'retime' | 'resume' | 'configure' } | null;
  candidates: MonitoringCandidate[];
  candidates_next_offset?: number | null;
}
