import {z} from 'zod';
import type {MonitoringCategory} from './monitoringStatus.js';
import {ScheduleSpecSchema} from './schedules.js';
import {WorkDenyReasonSchema, WorkNextStepSchema, WorkOwnershipSchema, type WorkOwnership} from './workAuthority.js';

/**
 * Every recurring kind under the one work decision (ADR 0040 stage 2): who can own it, what starts it, what a person can
 * do with it through the shared schedule path (Agent tools, owner cards and the automation center alike), and its fixed
 * limits. The server's `access/workSubjects.ts` loads each item's subject by this same category, and
 * `server/test/workKindsRegistry.test.ts` keeps both lists in step with `MONITORING_CATEGORIES`.
 */
export const WORK_TRIGGERS = ['scheduled', 'event', 'event_and_scheduled', 'derived', 'none'] as const;
export type WorkTrigger = (typeof WORK_TRIGGERS)[number];
/** Operations through the shared schedule path: `reschedule` (`schedule.update`), `pause`/`resume` (`schedule.set_status`), `check_now` (`schedule.run_now`). */
export const WORK_OPERATIONS = ['reschedule', 'pause', 'resume', 'check_now'] as const;
export const WorkOperationSchema = z.enum(WORK_OPERATIONS);
export type WorkOperation = z.infer<typeof WorkOperationSchema>;

/** Fixed limits a kind has, shown as reasons, never as a hidden button. */
export const WORK_LIMITS = [
  'event_only',            // reacts to arrivals; no clock to change or run
  'derived_schedule',      // follows other objects' dates; only pause/resume
  'serves_other_work',     // a shared resource others' work uses; changed through that work
  'created_in_domain',     // created and its content edited on its own page, not here
  'owner_approval_beyond_offer', // beyond the resource owner's offer only a request to them
  'manual_check_no_schedule_proof', // a manual check proves nothing about the schedule or push
] as const;
export type WorkLimit = (typeof WORK_LIMITS)[number];

export interface WorkKindRegistration {
  ownerships: readonly WorkOwnership[];
  trigger: WorkTrigger;
  operations: readonly WorkOperation[];
  limits: readonly WorkLimit[];
  /** The page where it is created and its content edited. */
  home: 'automations' | 'gmail' | 'project' | 'sources' | 'daily_reports' | 'plugin';
}

const FULL: readonly WorkOperation[] = ['reschedule', 'pause', 'resume', 'check_now'];

export const WORK_KIND_REGISTRY: Record<MonitoringCategory, WorkKindRegistration> = {
  automation: {ownerships: ['project', 'personal'], trigger: 'scheduled', operations: FULL, limits: ['manual_check_no_schedule_proof'], home: 'automations'},
  gmail_mailbox: {ownerships: ['personal'], trigger: 'none', operations: [], limits: ['serves_other_work', 'created_in_domain'], home: 'gmail'},
  gmail_monitor: {ownerships: ['personal'], trigger: 'event', operations: ['pause', 'resume'], limits: ['event_only', 'created_in_domain'], home: 'gmail'},
  gmail_digest: {ownerships: ['personal'], trigger: 'scheduled', operations: FULL, limits: ['created_in_domain', 'manual_check_no_schedule_proof'], home: 'gmail'},
  gmail_application_update: {ownerships: ['project', 'personal'], trigger: 'event_and_scheduled', operations: FULL,
    limits: ['created_in_domain', 'owner_approval_beyond_offer', 'manual_check_no_schedule_proof'], home: 'project'},
  project_monitoring: {ownerships: ['project'], trigger: 'scheduled', operations: FULL, limits: ['created_in_domain', 'manual_check_no_schedule_proof'], home: 'project'},
  source_goal: {ownerships: ['project', 'personal'], trigger: 'scheduled', operations: FULL, limits: ['created_in_domain', 'manual_check_no_schedule_proof'], home: 'sources'},
  source_channel: {ownerships: ['personal'], trigger: 'scheduled', operations: FULL, limits: ['created_in_domain', 'manual_check_no_schedule_proof'], home: 'sources'},
  source_processing_rule: {ownerships: ['project', 'personal'], trigger: 'event_and_scheduled', operations: FULL,
    limits: ['created_in_domain', 'owner_approval_beyond_offer', 'manual_check_no_schedule_proof'], home: 'sources'},
  daily_capture_report: {ownerships: ['personal'], trigger: 'scheduled', operations: FULL, limits: ['created_in_domain', 'manual_check_no_schedule_proof'], home: 'daily_reports'},
  phd_opportunity_search: {ownerships: ['personal'], trigger: 'scheduled', operations: FULL, limits: ['created_in_domain', 'manual_check_no_schedule_proof'], home: 'plugin'},
  phd_reminders: {ownerships: ['personal'], trigger: 'derived', operations: ['pause', 'resume'], limits: ['derived_schedule'], home: 'plugin'},
};

/**
 * One item's verification from its own recorded runs of its current configuration version (ADR 0040 stage 2, "first
 * verification"; `work_run_records`): `unverified` no run of this version finished with evidence (none ran yet, or it
 * ended without any); `running` a run of this version is under way; `failed` its latest run of this version failed;
 * `wrote` it wrote results; `checked_no_match` it checked and found nothing to write. Never inferred from a policy
 * decision, a proposal, an older version's run or the absence of a record. `verified_by` says what triggered the
 * proving run: a manual check proves that check only, never the schedule or push.
 */
export const WorkVerificationSchema = z.enum(['unverified', 'running', 'failed', 'checked_no_match', 'wrote']);
export type WorkVerification = z.infer<typeof WorkVerificationSchema>;
/** What actually started one run. */
export const WORK_RUN_TRIGGERS = ['scheduled', 'manual', 'push', 'catch_up', 'event'] as const;
export const WorkRunTriggerSchema = z.enum(WORK_RUN_TRIGGERS);
export type WorkRunTrigger = z.infer<typeof WorkRunTriggerSchema>;
/** One recorded run, content-free: when, what triggered it, what it proved, and whether it ran the current version. */
export const WorkRunHistoryEntrySchema = z.object({
  started_at: z.string().max(40),
  finished_at: z.string().max(40).nullable(),
  trigger: WorkRunTriggerSchema,
  outcome: z.enum(['running', 'wrote', 'no_match', 'failed', 'unverified']),
  failure_code: z.string().max(128).nullable(),
  current_version: z.boolean(),
}).strict();
export type WorkRunHistoryEntry = z.infer<typeof WorkRunHistoryEntrySchema>;

/** What the viewer may do with one item now, from the one decision (content-free). */
export const WorkItemAuthoritySchema = z.object({
  ownership: WorkOwnershipSchema,
  trigger: z.enum(WORK_TRIGGERS),
  can_manage: z.boolean(),
  /** The operations the viewer may use now (empty when they do not manage it or the kind has none). */
  operations: z.array(WorkOperationSchema).max(WORK_OPERATIONS.length),
  reason: WorkDenyReasonSchema.nullable(),
  next_step: WorkNextStepSchema,
  /** Whether it may run unattended now on its own basis. */
  executes: z.boolean(),
  execute_reason: WorkDenyReasonSchema.nullable(),
  limits: z.array(z.enum(WORK_LIMITS)).max(WORK_LIMITS.length),
  verification: WorkVerificationSchema,
  /** What triggered the run that proved `verification` (null: nothing proved it). */
  verified_by: WorkRunTriggerSchema.nullable(),
  /** The latest recorded runs, newest first (at most 10); only to someone who manages it (others see the verification). */
  history: z.array(WorkRunHistoryEntrySchema).max(10),
  /** Its stored time rule, when it has one the viewer may change (kept as is: interval, calendar or cron, with its zone). */
  schedule: ScheduleSpecSchema.nullable(),
  /** Whether it has a stored time rule at all, also where the rule itself is not shown (a reader): no next time with a
   * rule means its rule has no slot left (a one-time run that ran, an end that passed), never "no rule". */
  has_schedule: z.boolean().optional(),
  /** Gmail work: whether real-time push is configured (false: new mail is found only by its scheduled catch-up check). */
  push_configured: z.boolean().nullable(),
  project_id: z.string().max(128).nullable(),
}).strict();
export type WorkItemAuthority = z.infer<typeof WorkItemAuthoritySchema>;
