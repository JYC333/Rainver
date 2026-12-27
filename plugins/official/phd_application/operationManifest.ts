import {phdSearchDirection, phdSearchPreset} from './searchPreset.js';
import {batchSchema, linkedOpportunitySchema, opportunitySchema, searchSchema, searchOutcome} from './discovery.js';
import {z} from 'zod';
import type {PluginOperationManifest} from '@rainver/protocol';
import {APPLICATION_ITEM_STATES, APPLICATION_TRACKS, CONTACT_CHANNELS, CONTACT_DIRECTIONS, CONTACT_LINKS_MAX, CONTACT_RESPONSES, CONTACT_ROLES, DEADLINE_KINDS, DECISION_STATUSES, EXTERNAL_RESULT_STATUSES, FUNDING_LINKS_MAX, FUNDING_SUBMISSIONS, LIBRARY_KINDS, MAIL_FACT_CONFLICTS, MAIL_FACT_OUTCOMES, MATERIAL_KINDS, MATERIAL_STATUSES, PROGRESS_STATUSES} from './domain.js';

/**
 * PhD Application (`phd_application`, formerly `applications`): the first bundled
 * Project-level operation package (PhD application is its first track, funding its second). Browser-safe declaration shared by the
 * server runtime and the bundled views; see OFFICIAL_OPTIONAL_MODULES
 * "PhD Application package".
 */
export const PLUGIN_ID = 'phd_application';
const id = z.string().trim().min(1).max(64);
const project = {project_id: id};
const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
/** A calendar day; the record is about a date, not an instant. */
export const DaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Invalid date');
/** Only web links: a stored source is rendered as a link and must never carry a script URL. */
export const SourceUrlSchema = z.string().trim().max(2000).url().refine(v => /^https?:\/\//i.test(v), 'Only http(s) links');
const SourceSchema = z.object({label: optionalText(200), url: SourceUrlSchema.nullable().optional()}).strict();
const DatedItemInput = z.object({kind: z.enum(DEADLINE_KINDS), label: optionalText(200), due_on: DaySchema}).strict();
const ReferenceInput = z.object({type: z.enum(['artifact', 'task']), id}).strict();

const Day = z.string();
const Stamp = z.string();
const HistoryValue = z.union([z.string(), z.boolean()]).nullable();
export const HistoryEntry = z.object({
  id, application_id: id, track: z.string(), institution: z.string(), program: z.string(), occurred_at: Stamp,
  actor_kind: z.string(), actor_id: z.string(), source: z.enum(['user', 'assistant', 'proposal', 'automatic']), operation: z.string(),
  changes: z.array(z.object({area: z.string(), field: z.string(), before: HistoryValue, after: HistoryValue}).strict()),
}).strict();
export type HistoryEntry = z.infer<typeof HistoryEntry>;
const SourceOut = z.object({label: z.string().nullable(), url: z.string().nullable()}).strict();
const UpcomingDeadline = z.object({kind: z.string(), label: z.string().nullable(), due_on: Day, official_at: Stamp.optional(), source_kind: z.string().optional()}).strict();
const ItemState = z.enum(APPLICATION_ITEM_STATES);
const ItemOut = z.object({
  id, kind: z.string(), label: z.string().nullable(), due_on: Day.nullable(), official_at: Stamp.optional(),
  task_id: id.nullable(), state: ItemState, revision: z.number().int().positive(), material_id: id.nullable(),
  source_kind: z.string(), evidence: z.string().nullable(), review_reason: z.string().nullable(),
  attended: z.boolean(), duplicate_of: id.nullable(),
  can_reopen: z.boolean().optional(), available_official_at: Stamp.optional(),
  task_unavailable: z.boolean().optional(), task_open: z.boolean().optional(), settlement_pending: z.boolean().optional(), official_task_changed: z.boolean().optional(),
}).strict();
export type Item = z.infer<typeof ItemOut>;
const Version = z.number().int().positive();
const GenerationRowOut = z.object({
  id: z.string(), requirements: z.string(), created_at: z.string(),
  applied: z.object({note_id: z.string(), note_version: Version, applied_at: z.string()}).strict().nullable(),
}).strict();
/** A Note as a material shows it: title and current version only when every reader may still read it in this Project. */
const NoteRefOut = {note_id: z.string(), title: z.string().nullable(), current_version: Version.nullable(), available: z.boolean()};
const MaterialOut = z.object({
  id: z.string(), kind: z.string(), label: z.string().nullable(), required: z.boolean(), status: z.string(), position: z.number().int(),
  reference: z.object({type: z.string(), id: z.string(), title: z.string().nullable(), available: z.boolean()}).strict().nullable(),
  note: z.object(NoteRefOut).strict().nullable(),
  /** Confirmed versions, newest first; each keeps pointing at the immutable revision that was reviewed. */
  reviews: z.array(z.object({id: z.string(), note_id: z.string(), note_version: Version, reviewed_at: Stamp}).strict()),
  /** Source Notes with the version used; `updated` when the Note has a newer version since. */
  sources: z.array(z.object({id: z.string(), ...NoteRefOut, note_version: Version, updated: z.boolean()}).strict()),
  /** Drafts generated from this material, newest first (at most five); text is read with material.get_generation. */
  generations: z.array(GenerationRowOut),
}).strict();
const NoteRevisionOut = z.object({
  note_id: z.string(), title: z.string().nullable(), current_version: Version, version: Version, content_hash: z.string(), created_at: Stamp,
  text: z.string().nullable(), truncated: z.boolean(),
}).strict();
const ApplicationRow = z.object({
  id: z.string(), track: z.string(), institution: z.string(), program: z.string(), department: z.string().nullable(), intake: z.string().nullable(),
  /** Funding track: `separate` or `automatic`; null for a program application. */
  submission: z.string().nullable(),
  status: z.string(), result_note: z.string().nullable(), source: SourceOut.nullable(), archived: z.boolean(), revision: z.number().int(), updated_at: Stamp,
  next_deadline: UpcomingDeadline.nullable(),
  deadline_count: z.number().int(), materials: z.object({done: z.number().int(), total: z.number().int()}).strict(),
  /** A program application's funding records (ids). */
  funding_ids: z.array(z.string()),
  owned_by_caller: z.boolean().optional(),
  /** A funding record's program applications (ids); empty for funding not tied to one yet. */
  applies_to: z.array(z.string()),
}).strict();
const ContactOut = z.object({
  /** Every application (any track) the contact is involved in; empty for a Project-level contact. */
  id: z.string(), application_ids: z.array(z.string()), name: z.string(), role: z.string(), email: z.string().nullable(), affiliation: z.string().nullable(), note: z.string().nullable(),
  events: z.number().int(), last_event: z.object({occurred_on: Day, channel: z.string(), direction: z.string(), response: z.string(), next_step: z.string().nullable()}).strict().nullable(),
}).strict();
const EventOut = z.object({id: z.string(), occurred_on: Day, channel: z.string(), direction: z.string(), summary: z.string(), response: z.string(), next_step: z.string().nullable(), created_at: Stamp, automatic_reply: z.boolean().optional()}).strict();
const Ref = (key: string) => z.object({[key]: z.string()}).strict();
const LibraryUseOut = z.object({
  material_id: z.string(), application_id: z.string(), track: z.string(), institution: z.string(), program: z.string(), archived: z.boolean(),
  material_kind: z.string(), material_label: z.string().nullable(),
  /** `source`: the material pins this Note at `note_version`; `linked`: the material's own text is this Note, `note_version` its newest reviewed version (null when none). */
  relation: z.enum(['source', 'linked']), note_version: Version.nullable(),
  /** The Note has a newer version than pinned (source) or than the newest review (linked). */
  updated: z.boolean(),
}).strict();
const LibraryItemOut = z.object({
  id: z.string(), kind: z.string(), label: z.string().nullable(), created_at: Stamp, note: z.object(NoteRefOut).strict(),
  uses: z.array(LibraryUseOut),
}).strict();
const FundingLinkInput = z.object({...project, funding_id: id, application_id: id}).strict();
/**
 * One application fact from a Gmail message (ADR 0034). The host admits it only from the owner's
 * application-update automation Run, for a message frozen for that Run, released to it and
 * received at exactly `received_at`, and for an effect the owner's rule allows.
 */
const MailFactEffect = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('status'), status: z.enum(EXTERNAL_RESULT_STATUSES)}).strict(),
  z.object({kind: z.literal('item_progress'), subject: z.enum(['supervisor','portal','references','transcript','proposal','supplement']),
    stage: z.enum(['requested','sent','confirmed']), due_on: DaySchema.optional()}).strict(),
  z.object({kind: z.literal('submission_received')}).strict(),
  z.object({kind: z.literal('deadline'), deadline_kind: z.enum(DEADLINE_KINDS), due_on: DaySchema, label: optionalText(200)}).strict(),
  z.object({kind: z.literal('contact'), direction: z.enum(CONTACT_DIRECTIONS), email: z.string().trim().email().max(320),
    name: optionalText(200), role: z.enum(CONTACT_ROLES).optional(),
    progress: z.object({
      topics: z.array(z.enum(['formal_application_requested','documents_requested','documents_sent','documents_received',
        'reference_received','reference_pending','proposal_requirements','proposal_sent','interview_invitation',
        'funding_unavailable','funding_guidance','supervision_available','supervision_unavailable'])).min(1).max(8),
      proposal_max_pages: z.number().int().min(1).max(999).optional(),
      next_step: z.enum(['apply','send_documents','check_references','revise_proposal','await_confirmation',
        'confirm_interview','check_funding','notify_after_submission']).optional(),
    }).strict().or(z.literal('correspondence_only')).optional().describe('Required on progress-enabled cards except automatic replies. Use correspondence_only for a simple exchange without further progress. Never include email text.'),
    automatic_reply: z.literal(true).optional()
      .describe('An inbound automatic reply from the application contact, such as an out-of-office reply.')}).strict(),
]);
const MailFactSource = z.object({
  kind: z.literal('gmail'),
  message_id: z.string().regex(/^[0-9a-f]{1,64}$/),
  /** The message's `internal_date` exactly as the automation's read returned it. */
  received_at: z.string().datetime({offset: true}),
}).strict();
const MailFactOut = z.object({
  id: z.string(), application_id: z.string(), effect: z.string(), outcome: z.enum(MAIL_FACT_OUTCOMES), reason: z.enum(MAIL_FACT_CONFLICTS).nullable(),
  before: z.string().nullable(), after: z.string().nullable(), item_id: z.string().nullable(),
  source_message_id: z.string(), source_received_at: Stamp, recorded_at: Stamp,
}).strict();
const ContactLinks = z.array(id).max(CONTACT_LINKS_MAX);

const frequency = z.enum(['daily', 'weekly']);
const timezone = z.string().trim().min(1).max(100);
const reminder = z.object({enabled:z.boolean(), zone:timezone, snooze_until:Stamp.nullable(), item_snoozes:z.record(z.string(),Stamp)}).strict();
const scheduleReadiness = z.enum(['ready', 'agent_unavailable', 'runtime_unavailable', 'scheduler_disabled', 'instance_updating']);
const watchUrls = z.array(z.string().url().max(2000)).min(1).max(5).optional();
/** Which of the person's searches here: one by id, or a new one even when an identical one exists (ADR 0039 §3). */
const searchTarget = {
  search_id: id.optional().describe('One of your searches in this Project, from opportunity_schedule.list; never composed'),
  create_new: z.boolean().optional().describe('Start another independent search even when one with the same criteria exists'),
};
const scheduleView = z.object({
  search_id: id,
  batch_id: id.nullable(), frequency, timezone, watch_urls:watchUrls,
  revision: id.optional(), schedule: z.record(z.string(), z.unknown()).optional(), schedule_description: z.string().max(400).optional(), scope_kind: z.enum(['specific', 'exploratory']).nullable().optional(),
  source_preset: z.literal(phdSearchPreset.id).nullable().optional(), immediate_pending: z.boolean().optional(),
  failure_reason: z.enum(['enqueue_failed', 'round_ended_without_batch', 'search_limited', 'previous_round_stalled', 'authority_lost', 'runtime_unavailable']).nullable().optional(),
  criteria: z.array(z.string()),
  last_success: z.object({at: z.string().nullable(), batch_id: id, new_count: z.number().int().nullable(), coverage_gaps: z.number().int().nullable()}).strict().nullable(),
  consecutive_failures: z.number().int(), auto_paused: z.boolean(),
  status: z.enum(['active', 'paused', 'archived']),
  next_run_at: z.string().nullable(), outcome: z.enum(['queued', 'saved', 'failed', 'unavailable']).nullable(),
}).strict().nullable();

export const inputs = {
  'opportunity.list': z.object({...project, unstarted_only: z.boolean().optional()}).strict(),
  'opportunity.prepare_outreach': z.object({
    ...project, opportunity_id: id, batch_id: id.optional(), batch_result_index: z.number().int().min(0).max(29).optional(), task_language: z.enum(['en', 'zh-CN']).optional(),
  }).strict(),
  'opportunity_search.list': z.object({...project, include_observations: z.boolean().optional()}).strict(),
  'opportunity_search.get': z.object({...project, batch_id: id}).strict(),
  'opportunity_search.save': searchSchema.extend(project),
  'opportunity_schedule.draft': phdSearchDirection.extend(project),
  'reminder.get': z.object(project).strict(),
  'reminder.update': z.object({...project, enabled:z.boolean().optional(), zone:timezone.optional(), item_id:id.optional(),
    snooze_hours:z.union([z.literal(0),z.literal(24)])}).strict(),
  'opportunity_schedule.get': z.object({...project, search_id: searchTarget.search_id}).strict(),
  'opportunity_schedule.list': z.object(project).strict(),
  'opportunity_schedule.readiness': z.object(project).strict(),
  'opportunity_schedule.configure': z.object({...project, ...searchTarget, schedule: z.object({batch_id: id, frequency, timezone}).strict().nullable()}).strict(),
  'opportunity_schedule.preset': z.object(project).strict(),
  'opportunity_schedule.confirm': z.object({
    ...project, ...searchTarget, expected_revision: id.nullable(), ...phdSearchDirection.shape, watch_urls:watchUrls, source_preset: z.literal(phdSearchPreset.id), frequency, timezone,
  }).strict(),
  'opportunity_schedule.control': z.object({
    ...project, search_id: searchTarget.search_id, expected_revision: id, action: z.enum(['pause', 'resume', 'run_now']),
  }).strict(),
  'application.list': z.object({...project, include_archived: z.boolean().optional(), track: z.enum(APPLICATION_TRACKS).optional()}).strict(),
  'application.get': z.object({...project, application_id: id}).strict(),
  'application.share': z.object({...project, application_ids: z.array(id).min(1).max(100)}).strict(),
  'application.summary': z.object({...project, include_overview: z.boolean().optional()}).strict(),
  'application.create': z.object({
    ...project, track: z.enum(APPLICATION_TRACKS).default('phd'), institution: text(200), program: text(200), department: optionalText(200), intake: optionalText(100), notes: optionalText(4000),
    source: SourceSchema.nullable().optional(), items: z.array(DatedItemInput).max(20).optional(), create_tasks: z.boolean().optional(), checklist: z.enum(['track_default', 'empty']).default('track_default'),
    /** Funding track only (required there): its own submission or considered automatically with the program application. */
    submission: z.enum(FUNDING_SUBMISSIONS).describe('Required for funding: separate application or automatic consideration').optional(),
    /** Funding track only: active program applications of this Project it applies to. */
    applies_to: z.array(id).max(FUNDING_LINKS_MAX).optional(),
  }).strict(),
  'application.update': z.object({
    ...project, application_id: id, revision: z.number().int().positive(), institution: text(240).optional(), program: text(300).optional(), department: optionalText(200), intake: optionalText(120),
    notes: optionalText(4000), source: SourceSchema.extend({label: optionalText(300)}).nullable().optional(), archived: z.boolean().optional(),
    /** Funding track only; `automatic` needs an empty checklist. */
    submission: z.enum(FUNDING_SUBMISSIONS).optional(),
  }).strict(),
  'funding.link': FundingLinkInput,
  'funding.unlink': FundingLinkInput,
  'application.update_status': z.object({...project, application_id: id, status: z.enum(PROGRESS_STATUSES), result_note: optionalText(1000)}).strict(),
  'application.record_submission': z.object({...project, application_id: id, evidence: text(1000),
    from_item: z.object({item_id:id, item_revision:z.number().int().positive(), application_revision:z.number().int().positive()}).strict().optional(),
  }).strict(),
  'application.propose_status': z.object({...project, application_id: id, status: z.enum(DECISION_STATUSES), result_note: optionalText(1000)}).strict(),
  'item.create': z.object({...project, application_id: id, expected_revision:z.number().int().positive().optional(), kind: z.enum(DEADLINE_KINDS),
    label: optionalText(200), due_on: DaySchema.nullable().optional(), evidence: text(1000).optional(), create_task: z.boolean().optional(),
    material_id: id.optional(), waiting: z.boolean().optional(),
  }).strict(),
  'item.update': z.object({...project, application_id: id, item_id: id, expected_revision: z.number().int().positive(),
    due_on: DaySchema.nullable().optional(), label: optionalText(200), evidence: text(1000).optional(),
    kind: z.enum(DEADLINE_KINDS).optional(), link_task: z.boolean().optional(),
    transition: z.enum(['sent', 'confirmed', 'complete', 'cancel', 'reopen', 'settle_task', 'sync_official_date', 'follow_official_date']).optional(),
  }).strict(),
  'item.confirm_attendance': z.object({...project, application_id: id, item_id: id, expected_revision: Version, due_on: DaySchema}).strict(),
  'material.add': z.object({...project, application_id: id, kind: z.enum(MATERIAL_KINDS), label: optionalText(200), required: z.boolean().optional()}).strict(),
  'material.update': z.object({...project, material_id: id, label: optionalText(200), required: z.boolean().optional(), status: z.enum(MATERIAL_STATUSES).optional(), reference: ReferenceInput.nullable().optional()}).strict(),
  'material.remove': z.object({...project, material_id: id}).strict(),
  'material.link_note': z.object({...project, material_id: id, note_id: id.nullable()}).strict(),
  'material.add_source': z.object({...project, material_id: id, note_id: id, note_version: Version.optional()}).strict(),
  'material.remove_source': z.object({...project, source_id: id}).strict(),
  /** The Note and version the person saw and confirms; both must still be the material's linked Note. */
  'material.mark_reviewed': z.object({...project, material_id: id, note_id: id, note_version: Version}).strict(),
  'material.read_note': z.object({...project, material_id: id, note_id: id, version: Version.optional()}).strict(),
  'material.generate': z.object({
    ...project, material_id: id, requirements: text(4000), length_words: z.number().int().min(50).max(3000).nullable().optional(), emphasis: optionalText(1000),
    /** Which of the material's pinned sources to use (default: all). */
    source_ids: z.array(id).min(1).max(20).optional(),
    /** Also give the model the linked Note's current version to revise (default: when one is linked). */
    include_linked: z.boolean().optional(),
    model_provider_id: id.nullable().optional(), model: z.string().trim().min(1).max(200).nullable().optional(),
  }).strict(),
  'material.get_generation': z.object({...project, generation_id: id}).strict(),
  'material.apply_generation': z.object({...project, generation_id: id, target: z.enum(['linked', 'new']), title: text(300).optional()}).strict(),
  'library.list': z.object({...project}).strict(),
  'library.add': z.object({...project, note_id: id, kind: z.enum(LIBRARY_KINDS), label: optionalText(200)}).strict(),
  'library.update': z.object({...project, item_id: id, kind: z.enum(LIBRARY_KINDS).optional(), label: optionalText(200)}).strict(),
  'library.remove': z.object({...project, item_id: id}).strict(),
  'contact.list': z.object({...project, application_id: id.optional()}).strict(),
  'contact.list_events': z.object({...project, contact_id: id}).strict(),
  'contact.create': z.object({...project, application_ids: ContactLinks.optional(), name: text(200), role: z.enum(CONTACT_ROLES), email: z.string().trim().max(320).email().nullable().optional(), affiliation: optionalText(200), note: optionalText(2000)}).strict(),
  'contact.update': z.object({...project, contact_id: id, application_ids: ContactLinks.optional(), name: text(200).optional(), role: z.enum(CONTACT_ROLES).optional(), email: z.string().trim().max(320).email().nullable().optional(), affiliation: optionalText(200), note: optionalText(2000)}).strict(),
  'contact.merge': z.object({...project, contact_id: id, target_contact_id: id}).strict(),
  'contact.delete': z.object({...project, contact_id: id}).strict(),
  'contact.log_event': z.object({...project, contact_id: id, occurred_on: DaySchema, channel: z.enum(CONTACT_CHANNELS), direction: z.enum(CONTACT_DIRECTIONS), summary: text(2000), response: z.enum(CONTACT_RESPONSES), next_step: optionalText(500)}).strict(),
  'mail_fact.apply': z.object({...project, application_id: id, expected_revision: z.number().int().positive(), source: MailFactSource, effect: MailFactEffect}).strict(),
  'mail_fact.list': z.object({...project, application_id: id.optional(), limit: z.number().int().min(1).max(50).optional()}).strict(),
} as const;
export type ApplicationsOperation = keyof typeof inputs;

export const outputs = {
  'opportunity.list': z.object({items: z.array(linkedOpportunitySchema)}).strict(),
  'opportunity.prepare_outreach': z.object({application_id: id, created: z.boolean()}).strict(),
  'opportunity_search.list': z.object({items: z.array(batchSchema.omit({results: true}).extend({result_count: z.number().int(),
    observations: z.array(z.object({id, title: z.string()})).optional()}))}).strict(),
  'opportunity_search.get': batchSchema,
  'opportunity_schedule.draft': z.object({href: z.string()}).strict(),
  'reminder.get': reminder,
  'reminder.update': reminder,
  'opportunity_schedule.get': scheduleView,
  'opportunity_schedule.list': z.object({items: z.array(scheduleView.unwrap())}).strict(),
  'opportunity_schedule.readiness': scheduleReadiness,
  'opportunity_schedule.configure': scheduleView,
  'opportunity_search.save': z.object({batch_id: id, href: z.string(), created: z.number().int(), existing: z.number().int(), outcome: searchOutcome.optional(), coverage_gaps: z.number().int().optional()}).strict(),
  'opportunity_schedule.preset': z.object({id: z.literal(phdSearchPreset.id), sources: z.array(z.string())}).strict(),
  'opportunity_schedule.confirm': scheduleView,
  'opportunity_schedule.control': scheduleView,
  'application.list': z.object({items: z.array(ApplicationRow)}).strict(),
  'application.get': z.object({
    application: ApplicationRow.extend({notes: z.string().nullable(), created_at: Stamp}).strict(), items: z.array(ItemOut), materials: z.array(MaterialOut),
    history: z.array(HistoryEntry),
    outreach: z.object({
      opportunity: opportunitySchema,
      current_opportunity: opportunitySchema.nullable(),
      task: z.object({id, title: z.string().nullable(), status: z.string()}).strict().nullable(),
    }).strict().optional(),
    /** The same funding records the funding page lists, for a program application; empty for funding. */
    funding: z.array(ApplicationRow),
    /** The program applications a funding record applies to; empty for a program application. */
    applies_to: z.array(ApplicationRow),
  }).strict(),
  'application.summary': z.object({
    /** Program applications (track `phd`). */
    total: z.number().int(), open: z.number().int(), by_status: z.record(z.string(), z.number().int()),
    materials: z.object({done: z.number().int(), total: z.number().int()}).strict(),
    /** Funding records (track `funding`), not archived. */
    funding: z.object({total: z.number().int(), open: z.number().int()}).strict(),
    recent_changes: z.array(HistoryEntry),
    overview: z.object({
      records: z.array(z.object({
        id, revision: z.number().int(), track: z.string(), institution: z.string(), program: z.string(), status: z.string(),
        submission: z.string().nullable(), archived: z.boolean(), opportunity_closed: z.boolean(), pending_materials: z.number().int().nonnegative(),
        items: z.array(ItemOut),
      }).strict()),
    }).strict().optional(),
    upcoming: z.array(z.object({application_id: z.string(), track: z.string(), institution: z.string(), program: z.string(), kind: z.string(), label: z.string().nullable(), due_on: Day, official_at: Stamp.optional(), source_kind: z.string().optional()}).strict()),
  }).strict(),
  'application.create': z.object({application_id: z.string(), revision: z.number().int(), task_ids: z.array(z.string())}).strict(),
  'application.share': z.object({application_ids: z.array(id)}).strict(),
  'application.update': z.object({application_id: z.string(), revision: z.number().int()}).strict(),
  'application.update_status': z.object({application_id: z.string(), status: z.string(), revision: z.number().int()}).strict(),
  'application.record_submission': z.object({application_id: z.string(), status: z.string(), revision: z.number().int()}).strict(),
  'application.propose_status': z.object({application_id: z.string(), status: z.string(), revision: z.number().int()}).strict(),
  'funding.link': z.object({funding_id: z.string(), application_id: z.string()}).strict(),
  'funding.unlink': z.object({funding_id: z.string(), application_id: z.string()}).strict(),
  'item.create': z.object({item_id: id, task_id: id.nullable(), created: z.boolean(), revision: z.number().int()}).strict(),
  'item.update': z.object({item_id: id, revision: z.number().int()}).strict(),
  'item.confirm_attendance': z.object({item_id: id, revision: Version}).strict(),
  'material.add': Ref('material_id'),
  'material.update': Ref('material_id'),
  'material.remove': Ref('material_id'),
  'material.link_note': z.object({material_id: z.string(), note_id: z.string().nullable(), current_version: Version.nullable()}).strict(),
  'material.add_source': z.object({source_id: z.string(), note_id: z.string(), note_version: Version}).strict(),
  'material.remove_source': Ref('source_id'),
  'material.mark_reviewed': z.object({review_id: z.string(), note_id: z.string(), note_version: Version}).strict(),
  'material.read_note': NoteRevisionOut,
  'material.generate': z.object({generation_id: z.string(), run_id: z.string()}).strict(),
  'material.get_generation': z.object({
    generation_id: z.string(), material_id: z.string(), requirements: z.string(), length_words: z.number().int().nullable(), emphasis: z.string().nullable(), created_at: Stamp,
    /** The private Run's status; `succeeded` carries the draft. */
    status: z.string(), error_code: z.string().nullable(), draft: z.string().nullable(),
    /** Statements to check before using the text. */
    verify: z.array(z.string()),
    /** Every pinned input with the version used; `used` when the model reports drawing on it, `updated` when the Note has a newer version since. */
    sources: z.array(z.object({...NoteRefOut, note_version: Version, used: z.boolean(), updated: z.boolean()}).strict()),
    /** The Note the material linked at generation and its version then; `changed` when it has been edited since (applying to it would be refused). */
    base: z.object({...NoteRefOut, note_version: Version, changed: z.boolean()}).strict().nullable(),
    applied: z.object({note_id: z.string(), note_version: Version, applied_at: Stamp}).strict().nullable(),
    /** Whether `target: 'new'` can create a Note here: only where the ordinary creation rule keeps a new private Note in this Space (a Personal Space). */
    save_new: z.boolean(),
  }).strict(),
  'material.apply_generation': z.object({generation_id: z.string(), note_id: z.string(), note_version: Version}).strict(),
  'library.list': z.object({items: z.array(LibraryItemOut)}).strict(),
  'library.add': z.object({item_id: z.string(), note_id: z.string(), current_version: Version}).strict(),
  'library.update': Ref('item_id'),
  'library.remove': Ref('item_id'),
  'contact.list': z.object({items: z.array(ContactOut)}).strict(),
  'contact.list_events': z.object({items: z.array(EventOut)}).strict(),
  'contact.create': Ref('contact_id'),
  'contact.update': Ref('contact_id'),
  'contact.merge': Ref('contact_id'),
  'contact.delete': Ref('contact_id'),
  'contact.log_event': Ref('event_id'),
  /** The application's revision after the call (unchanged unless recorded); `replayed` when this message, effect and application already had an outcome. */
  // `project_shared`, `institution` and `program` let the host post a recorded fact on an application the Project
  // reads into the shared conversation the owner enabled the automation from (ADR 0035 §1); nothing else is shared.
  'mail_fact.apply': MailFactOut.extend({revision: z.number().int(), replayed: z.boolean(), deadline_kind: z.enum(DEADLINE_KINDS).nullable(), project_shared: z.boolean(), institution: z.string(), program: z.string()}).strict(),
  'mail_fact.list': z.object({items: z.array(MailFactOut.extend({institution: z.string(), program: z.string()}).strict())}).strict(),
} as const;

export const STATUS_PROPOSAL_TYPE = `plugin.${PLUGIN_ID}.application.decide`;
type Spec = {title: string; description: string; kind?: 'query'; proposal?: true; data_class?: 'personal'; person_only?: true};
const specs: Record<ApplicationsOperation, Spec> = {
  'opportunity.list': {kind: 'query', title: 'List PhD opportunities', description: 'List saved Project opportunities with public-source evidence and match ranking'},
  'opportunity.prepare_outreach': {person_only: true, title: 'Prepare PhD outreach', description: 'Open or create the application and its undated Project Task for a saved opportunity'},
  'opportunity_search.list': {kind: 'query', title: 'List PhD opportunity searches', description: 'List recent saved search batches, actual public search criteria and sources used'},
  'opportunity_search.get': {kind: 'query', title: 'Read a PhD opportunity search', description: 'Read a search returned by the batch list and preview its original results and evidence'},
  'opportunity_schedule.readiness': {kind: 'query', person_only: true, title: 'Check PhD search readiness', description: 'Check the scheduler and eligible unattended execution profile'},
  'opportunity_schedule.draft': {kind: 'query', title: 'Preview a PhD search plan', description: 'Return a review link for public search criteria that are safe for everyone in this conversation. Use after discussing a recurring search direction. The person confirms on Opportunities. This does not save or start a plan.'},
  'reminder.get': {kind:'query',person_only:true,title:'My application reminders',description:'Read my reminder preference for this Project'},
  'reminder.update': {person_only:true,title:'Change my application reminders',description:'Set my local time zone, mute or snooze reminders in this Project'},
  'opportunity_schedule.get': {kind: 'query', person_only: true, title: 'Read your PhD search schedule', description: 'Read one of your confirmed recurring searches for this Project (by search_id when you keep several)'},
  'opportunity_schedule.list': {kind: 'query', person_only: true, title: 'List your PhD searches', description: 'List your recurring searches for this Project with their ids, criteria and status'},
  'opportunity_schedule.configure': {person_only: true, title: 'Confirm or pause recurring PhD search', description: 'Freeze the chosen batch criteria and schedule, or pause with a null schedule'},
  'opportunity_schedule.preset': {kind: 'query', person_only: true, title: 'Read the PhD source preset', description: 'Public discovery entry points, with the United Kingdom first and Europe supplementary'},
  'opportunity_schedule.confirm': {person_only: true, title: 'Confirm managed PhD search', description: 'Confirm public search criteria and cadence, and request the first round'},
  'opportunity_schedule.control': {person_only: true, title: 'Control managed PhD search', description: 'Pause, resume, or request an immediate PhD search round'},
  'opportunity_search.save': {title: 'Save a PhD opportunity search', description: 'Save a search round with actual criteria, sources and evidence safe to share in this Project. Keep the canonical institution, position reference and recruitment round for repeat results. Include only candidates with a known round. Pass the original evidence references returned by project.reading.read for checked pages and each excerpt. Zero matches require original coverage; report limitations honestly. Do not include identities, private eligibility facts, private sources, or email.'},
  'application.list': {kind: 'query', title: 'List applications', description: 'List program applications (track phd) and funding records (track funding) visible in this Project with next deadline, checklist progress and funding links; filter by track'},
  'application.get': {kind: 'query', title: 'Read an application', description: 'Read one program application or funding record with its deadlines, meetings, history, materials and linked records. For a request to check a meeting, interview or reschedule, read this Project record first, even if Gmail access is unavailable. Project readers can read shared facts without owning the mailbox. A recorded date alone does not confirm the latest invitation, time or time zone.'},
  'application.summary': {kind: 'query', title: 'Summarize applications', description: 'Program application counts by status and checklist completion, funding counts and the next upcoming deadlines'},
  'application.create': {title: 'Create an application', description: 'Create a program application (institution, program) or a funding record (track funding: funder as institution, name as program, required submission separate or automatic, optional program applications it applies to) with deadlines, source and the track checklist; due dates become Project Tasks only when asked per deadline. When the request identifies a supervisor or other contact for the application, look up and link the matching contact using this application ID.'},
  'application.share': {person_only: true, title: 'Share existing applications with the Project', description: 'Make the specified applications owned by the caller readable by Project members'},
  'application.update': {title: 'Edit an application', description: 'Edit application or funding facts (and a funding record\'s submission mode) or archive/restore it; requires the current revision. When the request supplies an identifiable supervisor or contact, maintain that link through the contact tools as part of the same task.'},
  'application.update_status': {title: 'Record application progress', description: 'Record reversible progress or an external result (preparing, interview, offer, rejected, ...)'},
  'application.record_submission': {title: 'Record a confirmed submission', description: 'Record an application already submitted externally using verified evidence, such as a portal receipt. This does not submit anything'},
  'application.propose_status': {proposal: true, title: 'Propose an application decision', description: 'Propose a consequential status (submitted, accepted, declined, withdrawn); it takes effect only after the person approves it'},
  'funding.link': {title: 'Link funding to an application', description: 'Record that a funding record applies to a program application of this Project; both must be active'},
  'funding.unlink': {title: 'Unlink funding from an application', description: 'Remove a funding link; neither record is changed'},
  'item.create': {title: 'Record an application item', description: 'Add a dated item with due_on and optional create_task. Only a person may supply evidence, link materials, set waiting or add undated work.'},
  'item.update': {title: 'Update an application item', description: 'Read application.get for item_id and current revision. Edit kind, label or date, or use transition cancel. Only a person may change linked Task dates, supply evidence or perform other transitions.'},
  'item.confirm_attendance': {person_only: true, title: 'Confirm meeting attendance', description: 'Record that you attended the interview or meeting on the shown date'},
  'material.add': {title: 'Add a material item', description: 'Add a required or optional material to the checklist'},
  'material.update': {title: 'Update a material item', description: 'Change a material status or label, or reference an existing Project Artifact or Task'},
  'material.remove': {title: 'Remove a material item', description: 'Remove a checklist item with its review record and source list; referenced core objects and Notes are not changed'},
  'material.link_note': {title: 'Link a material to its Note', description: 'Link the Note that holds this material\'s text (a Note of this Project or a Project-free personal Note you can read), or unlink it with null; recorded reviews are kept'},
  'material.add_source': {title: 'Add a source Note', description: 'Record a Note this material draws on (master CV, experience, supervisor facts), pinned to its current or a given version; adding it again re-pins the version'},
  'material.remove_source': {title: 'Remove a source Note', description: 'Remove a source reference from a material; the Note itself is not changed'},
  'material.mark_reviewed': {person_only: true, title: 'Record a reviewed version', description: 'Record that you reviewed and confirmed a version of the material\'s linked Note; only the person can record it, and earlier reviewed versions are kept'},
  'material.generate': {title: 'Generate a material draft', description: 'Generate a private draft for this material from its pinned source Note versions and your requirements for this application; preview the draft or save it after checking it'},
  'material.get_generation': {kind: 'query', title: 'Preview a material draft', description: 'Read a generated draft with the sources it used and the statements to check'},
  'material.apply_generation': {title: 'Save a material draft to Notes', description: 'Write a previewed draft once as a new version of the material\'s private Note (refused if the Note changed since) or as a new private Note linked to the material'},
  'material.read_note': {kind: 'query', title: 'Read a material Note version', description: 'Read the text of the material\'s linked, reviewed or source Note at its current or a given version, through the Note\'s own access rules'},
  'library.list': {kind: 'query', title: 'List library materials', description: 'List reusable material Notes visible in this Project with their current version and the materials that use them, including stale pinned versions'},
  'library.add': {title: 'Add a library material', description: 'Register an existing Note you can read (a Note of this Project or a Project-free personal Note) as a reusable material; the Note is not changed'},
  'library.update': {title: 'Edit a library material', description: 'Change a library material\'s kind or label'},
  'library.remove': {title: 'Remove a library material', description: 'Remove a Note from the library; the Note and the materials that pin it are not changed'},
  'contact.list': {kind: 'query', data_class: 'personal', title: 'List contacts', description: 'List supervisors, referees and other contacts visible in this Project with their linked applications and latest non-automatic contact event'},
  'contact.list_events': {kind: 'query', data_class: 'personal', title: 'List contact events', description: 'List the recorded contact history with one contact, including shared correspondence summaries accessible to Project readers. Use it alongside the application record to check replies and rescheduling. These are recorded facts, not the original email or invitation.'},
  'contact.create': {data_class: 'personal', title: 'Add a contact', description: 'Add a supervisor, referee or other contact. First look up contacts and active applications in this Project, reuse a unique matching contact with contact.update, and include application_ids for all clearly identified links. Leave ambiguous matches for the person to resolve.'},
  'contact.update': {data_class: 'personal', title: 'Edit a contact', description: 'Edit a contact or replace its links. To add a link, first read the existing links and pass their union with the clearly matched application IDs; remove existing links only when requested.'},
  'contact.merge': {person_only: true, data_class: 'personal', title: 'Merge duplicate contacts', description: 'Keep the chosen contact and move the duplicate’s application links, notes and contact history into it'},
  'contact.delete': {person_only: true, data_class: 'personal', title: 'Delete an unused contact', description: 'Delete a contact with no application links or contact history'},
  'contact.log_event': {data_class: 'personal', title: 'Log a contact event', description: 'Record correspondence that already happened with its response and next step. Reuse the matching Project contact, link a clearly identified application if needed, then log the event. Nothing is sent.'},
  'mail_fact.apply': {title: 'Record an application fact from Gmail', description: 'In the owner\'s automatic application-update Run, record one fact for an application from an authorized Gmail message. Use contact for actual email correspondence, with its direction and the other person\'s address. Include progress on the first contact call when authorized. An institutional result, receipt or deadline requires an incoming message. The server checks the source, card, current revision and prior outcomes.'},
  'mail_fact.list': {kind: 'query', title: 'List facts recorded from Gmail', description: 'List the requesting mailbox owner’s private Gmail automation audit, with the recorded changes and Gmail message IDs. For shared application and meeting facts use application.get and contact.list_events regardless of mailbox ownership. This audit does not determine whether a member can read Gmail under a separate delegation.'},
};

const manifest: PluginOperationManifest = {
  id: PLUGIN_ID,
  version: '2.0.0',
  hostApi: 1,
  scope: 'space',
  name: 'PhD Application',
  description: 'Track applications in a Project: program applications grouped by institution, funding, a reusable material library, contacts, deadlines, materials, progress, results and opportunity sources. PhD application is the first track, funding the second.',
  requires: [],
  permissions: {agent: true},
  data_access: 'caller_owned',
  project_binding: 'required',
  entities: [
    {name: 'application'},
    {name: 'opportunity', exemption: 'Opportunity records are written atomically with opportunity_search.save'},
    {name: 'opportunity_search'},
    {name:'reminder', exemption:'Personal settings read by reminder.get'},
    {name: 'opportunity_schedule', exemption: 'Independent recurring searches per person and Project, read with opportunity_schedule.list / get'},
    {name: 'funding', exemption: 'Funding records are applications of track funding, read with application.list / get'},
    {name: 'library'},
    {name: 'item', exemption: 'Application items are released through the parent application get and summary queries'},
    {name: 'material', exemption: 'Material items are read with their application (application.get); a linked Note version through material.read_note'},
    // Contact details and history are personal (ADR 0030). Writes return only IDs and use Project write authority.
    {name: 'contact', data_class: 'personal'},
    // External facts the owner's Gmail application updates recorded (ADR 0034): the owner's own rows, read with mail_fact.list.
    {name: 'mail_fact'},
  ],
  migrations: ['0000_phd_application_baseline', '0001_opportunity_discovery', '0002_outreach_preparation', '0003_application_history', '0004_application_history_privacy', '0005_meeting_attendance', '0006_application_items_and_follow_up', '0007_application_fact_mailbox'],
  core_ports: ['tasks.create', 'tasks.edit', 'references.resolve', 'notes.read', 'notes.draft'],
  proposalTypes: [{id: STATUS_PROPOSAL_TYPE, operation: `plugin.${PLUGIN_ID}.application.propose_status`, payload_schema: inputs['application.propose_status']}],
  web: {entries: [
    {id: 'opportunities', title: 'Opportunities', icon: 'graduation-cap', placements: ['project.area']},
    {id: 'board', project_documents: 'notes', title: 'Applications', icon: 'graduation-cap', placements: ['project.area']},
    {id: 'materials', project_documents: 'materials', title: 'Materials', icon: 'graduation-cap', placements: ['project.area']},
    {id: 'contacts', title: 'Contacts', icon: 'graduation-cap', placements: ['project.area']},
    {id: 'summary', title: 'PhD Application', icon: 'graduation-cap', placements: ['project.overview.card']},
  ]},
  operations: (Object.keys(specs) as ApplicationsOperation[]).map(key => {
    const spec = specs[key];
    const query = spec.kind === 'query';
    return {
      id: `plugin.${PLUGIN_ID}.${key}`,
      version: ['application.create', 'application.list', 'application.get', 'application.summary',
        'item.create', 'item.update', 'mail_fact.apply', 'mail_fact.list'].includes(key) ? 2 : 1,
      title: spec.title,
      description: spec.description,
      kind: query ? 'query' as const : 'command' as const,
      side_effects: query ? 'none' as const : spec.proposal ? 'proposal' as const : 'durable' as const,
      data_class: spec.data_class ?? 'non_sensitive' as const,
      input_schema: inputs[key],
      output_schema: outputs[key],
      gate_class: spec.proposal ? 'direction' as const : null,
      ...(spec.proposal ? {proposal_type: STATUS_PROPOSAL_TYPE} : {}),
      ...(spec.person_only ? {actors: ['user'] as ['user']} : {}),
    };
  }),
};
export default manifest;
