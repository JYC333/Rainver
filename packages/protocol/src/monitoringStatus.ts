import {z} from 'zod';
import {WorkItemAuthoritySchema} from './workKinds.js';

/**
 * `monitoring.status.list`: one read-only, content-free view an Agent uses to answer "is my monitoring / schedule /
 * automatic follow-up working?" for every kind a person can set up (`.agent/architecture/SYSTEM_ACTIONS.md`,
 * "Monitoring and schedule status"). It reads Rainver's own state only: no mail, Source item, prompt, configuration
 * text, Run output or log, and it changes nothing.
 *
 * What it lists follows the conversation's audience, decided by the server for the person whose turn it is:
 * - `private` (only that person reads it): their own items of every kind, with times;
 * - `project_shared` (everyone who reads it reads the Project): only items every Project reader may already see —
 *   this Project's Automations, Project monitoring and Following topics, and Gmail application updates shared with it.
 *   The person's private kinds are `withheld`, never shown as empty, and never sent to the model: the turn instead
 *   offers the person an owner-only status panel in the same conversation (`owner_view`, read with
 *   `monitoring.status.mine`), shown to nobody else;
 * - anything else, or a turn that is not a person's: nothing (`own_turn_required`).
 */
export const MonitoringCategorySchema=z.enum([
  'gmail_mailbox','gmail_monitor','gmail_digest','gmail_application_update',
  'project_monitoring','automation','source_goal','source_channel','source_processing_rule',
  'daily_capture_report','phd_opportunity_search','phd_reminders',
]);
export type MonitoringCategory=z.infer<typeof MonitoringCategorySchema>;
export const MONITORING_CATEGORIES=MonitoringCategorySchema.options;

const iso=z.string().datetime({offset:true});
const code=z.string().regex(/^[a-z][a-z0-9_.:-]{0,79}$/);

/**
 * - `state`: `active` works as set up; `paused` stopped by a person; `failing` set up but its latest attempts fail and it
 *   retries; `needs_owner` stopped until its owner acts (reconnect, new card, repair); `needs_operator` stopped until the
 *   instance's operator fixes its configuration; `ended` stopped; `off` nothing is set up to run.
 * - `delivery`: `realtime` only where arrival was proven (a Gmail push that actually arrived); `scheduled` checks on a
 *   schedule; `manual` runs only when started; `delayed` should run but is late; `unknown` no evidence either way.
 * - A null time means it is not known or does not apply, never "now".
 */
export const MonitoringStatusItemSchema=z.object({
  category:MonitoringCategorySchema,
  /** Each kind's own row id (a Gmail mailbox: its connection's, never the address, which is its title). */
  id:z.string().min(1).max(320),
  title:z.string().max(300).nullable(),
  owner:z.enum(['you','other']),owner_name:z.string().max(200).nullable(),
  project_name:z.string().max(512).nullable(),
  state:z.enum(['active','paused','failing','needs_owner','needs_operator','ended','off']),
  delivery:z.enum(['realtime','scheduled','manual','delayed','unknown']),
  cadence:z.string().max(160).nullable(),
  last_run_at:iso.nullable(),last_success_at:iso.nullable(),next_run_at:iso.nullable(),retry_at:iso.nullable(),
  last_outcome:z.enum(['succeeded','failed','running','skipped','partial']).nullable(),
  last_error_code:code.nullable(),
  /** What to do now, in plain words; the person or the operator acts, never this read. */
  next_step:z.string().max(600),
  /** A narrower read that gives this kind's detail, when the run has it. */
  detail_tool:z.string().max(80).nullable(),
  /** The viewer's one work decision for it (ADR 0040), its trigger, limits and verification; absent where it could not be decided. */
  work:WorkItemAuthoritySchema.optional(),
}).strict();
export type MonitoringStatusItem=z.infer<typeof MonitoringStatusItemSchema>;

export const MONITORING_STATUS_PAGE_MAX=50;
export const MonitoringStatusListInputSchema=z.object({
  categories:z.array(MonitoringCategorySchema).min(1).max(MONITORING_CATEGORIES.length).optional()
    .describe('Only these kinds. Omit for every kind this conversation may show.'),
  limit:z.number().int().min(1).max(MONITORING_STATUS_PAGE_MAX).optional().describe('Items per page; default 25.'),
  cursor:z.string().max(600).optional().describe('next_cursor from the previous page of this same read; never composed.'),
}).strict();
export type MonitoringStatusListInput=z.infer<typeof MonitoringStatusListInputSchema>;

const listResult=z.object({
  ok:z.literal(true),checked_at:iso,
  audience:z.enum(['private','project_shared']),
  items:z.array(MonitoringStatusItemSchema).max(MONITORING_STATUS_PAGE_MAX),
  next_cursor:z.string().max(600).nullable(),
  /** Per kind: how many visible items exist (`null` when the kind was not read on this page's request). */
  counts:z.record(z.string(),z.number().int().min(0)),
  /** Kinds this conversation may not show to its readers: the person sees them in their owner-only panel here. Not "none". */
  withheld:z.array(MonitoringCategorySchema),
  /** Kinds whose own bound was reached: more exist than were read; narrow with `categories`. */
  truncated:z.array(MonitoringCategorySchema),
  /** Kinds that could not be read now (a fault on Rainver's side): unknown, not empty. */
  unavailable:z.array(MonitoringCategorySchema),
  next_step:z.string().max(2000),
}).strict();
export type MonitoringStatusListResult=z.infer<typeof listResult>;
export const MonitoringStatusListResultSchema=listResult;
export const MonitoringStatusListOutputSchema=z.object({
  modelResult:z.discriminatedUnion('ok',[listResult,
    z.object({ok:z.literal(false),error:z.enum(['monitoring_own_turn_required','monitoring_cursor_invalid']),message:z.string().max(600)}).strict()]),
  /**
   * Content-free Run evidence. `owner_view` marks a read in a conversation others read whose own kinds were withheld:
   * the conversation shows its person (only them) a status panel of their own monitoring in place.
   */
  summary:z.object({tool_name:z.literal('monitoring.status.list'),ok:z.boolean(),error:z.string().max(64).optional(),owner_view:z.literal(true).optional()}).strict(),
}).strict();

/**
 * `monitoring.status.mine` (HTTP query, signed-in person only): the owner-only panel a conversation shows its person
 * where others read. The same read as `monitoring.status.list` in a conversation only they read, of their own items
 * (with `project_id`, the Project-scoped kinds narrowed to that Project, which they must read). It goes to their
 * browser only — never to a model, a Run event or another reader.
 */
export const MonitoringStatusMineInputSchema=z.object({
  project_id:z.string().min(1).max(128).optional(),
  /** `project`: only that Project's work (the automation center's Project view); without it, `project_id` is the conversation the owner-only panel belongs to. */
  scope:z.literal('project').optional(),
  categories:z.array(MonitoringCategorySchema).min(1).max(MONITORING_CATEGORIES.length).optional(),
  limit:z.number().int().min(1).max(MONITORING_STATUS_PAGE_MAX).optional(),
  cursor:z.string().max(600).optional(),
}).strict();
export const MONITORING_STATUS_OPERATION_SCHEMAS={
  'monitoring.status.mine':{input:MonitoringStatusMineInputSchema,output:listResult},
} as const;
