import {sql} from 'drizzle-orm';
import {boolean, check, date, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, unique, uniqueIndex} from 'drizzle-orm/pg-core';

/**
 * Plugin-owned tables of the PhD Application package (schema
 * `plugin_phd_application`). Every row is keyed by Space, owning person and the
 * host-authorized Project. Child records retain the parent's storage owner.
 * Funding and contact links can point to an application owned by a different
 * member of the same Project. Core objects (Projects, Tasks, Artifacts) are
 * referenced by id only: the plugin role cannot reference core tables, and
 * disabling or unbinding the package never deletes either side.
 */
const schema = pgSchema('plugin_phd_application');
const owner = {
  spaceId: text('space_id').notNull(),
  userId: text('user_id').notNull(),
  projectId: text('project_id').notNull(),
};
const stamps = {
  createdAt: timestamp('created_at', {withTimezone: true}).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', {withTimezone: true}).notNull().defaultNow(),
};

export const applications = schema.table('applications', {
  ...owner,
  id: text('id').notNull(),
  track: text('track').notNull(),
  institution: text('institution').notNull(),
  program: text('program').notNull(),
  department: text('department'),
  intake: text('intake'),
  status: text('status').notNull(),
  /** Funding track only: `separate` (own submission) or `automatic` (considered with the program application); null for a program application. */
  submission: text('submission'),
  /**
   * First applied submission timestamp for new decisions. Legacy backfills use the last
   * known update as a guard timestamp, including cases where submission is inferred.
   */
  submissionInferredAt: timestamp('submission_inferred_at', {withTimezone: true}),
  submissionRecordedAt: timestamp('submission_recorded_at', {withTimezone: true}),
  resultNote: text('result_note'),
  notes: text('notes'),
  sourceLabel: text('source_label'),
  sourceUrl: text('source_url'),
  opportunityId: text('opportunity_id'),
  opportunitySnapshot: jsonb('opportunity_snapshot'),
  outreachTaskId: text('outreach_task_id'),
  revision: integer('revision').notNull().default(1),
  archivedAt: timestamp('archived_at', {withTimezone: true}),
  projectShared: boolean('project_shared').notNull().default(false),
  // Keep previous snapshot values out of later journal entries after a sensitive-source write.
  historyPreviousValuesPrivate: boolean('history_previous_values_private').notNull().default(false),
  /**
   * When the current status became true: the person's change (now) or, for a Gmail application
   * update, the message's receipt time. An older message never changes a newer status (ADR 0034).
   * A new record's initial status is no observed fact and carries the epoch.
   */
  statusChangedAt: timestamp('status_changed_at', {withTimezone: true}).notNull().defaultNow(),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  unique('applications_project_id_key').on(t.spaceId, t.projectId, t.id),
  unique('applications_opportunity_key').on(t.spaceId, t.projectId, t.opportunityId),
  foreignKey({name: 'applications_opportunity_fk', columns: [t.spaceId, t.projectId, t.opportunityId], foreignColumns: [opportunities.spaceId, opportunities.projectId, opportunities.id]}),
  check('applications_outreach_link', sql`(
    ${t.opportunityId} IS NULL AND ${t.opportunitySnapshot} IS NULL AND ${t.outreachTaskId} IS NULL
  ) OR (
    ${t.opportunityId} IS NOT NULL AND ${t.opportunitySnapshot} IS NOT NULL AND ${t.outreachTaskId} IS NOT NULL
    AND ${t.projectShared} AND ${t.track} = 'phd'
  )`),
  check('applications_submitted_not_automatic', sql`${t.submissionRecordedAt} IS NULL OR ${t.submission} IS DISTINCT FROM 'automatic'`),
]);

/**
 * A funding record (track `funding`) applying to a program application (track
 * `phd`) of the same Project. One funding record may apply to several
 * program applications and one application may have several funding records; the
 * funding page and the application detail read the same rows. Removing a link never
 * changes either record.
 */
export const fundingLinks = schema.table('application_funding_links', {
  ...owner,
  fundingId: text('funding_id').notNull(),
  applicationId: text('application_id').notNull(),
  createdAt: timestamp('created_at', {withTimezone: true}).notNull().defaultNow(),
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.fundingId, t.applicationId]}),
  foreignKey({name: 'application_funding_links_funding_fk', columns: [t.spaceId, t.userId, t.projectId, t.fundingId], foreignColumns: [applications.spaceId, applications.userId, applications.projectId, applications.id]}).onDelete('cascade'),
  foreignKey({name: 'application_funding_links_program_fk', columns: [t.spaceId, t.projectId, t.applicationId], foreignColumns: [applications.spaceId, applications.projectId, applications.id]}).onDelete('cascade'),
  index('application_funding_links_program_idx').on(t.spaceId, t.projectId, t.applicationId),
]);

export const applicationItems = schema.table('application_items', {
  ...owner,
  id: text('id').notNull(),
  applicationId: text('application_id').notNull(),
  kind: text('kind').notNull(),
  label: text('label'),
  dueOn: date('due_on'),
  state: text('state').notNull().default('action'),
  identityKey: text('identity_key'),
  evidence: text('evidence'),
  sourceKind: text('source_kind').notNull().default('manual'),
  revision: integer('revision').notNull().default(1),
  materialId: text('material_id'),
  duplicateOf: text('duplicate_of'),
  priorTaskId: text('prior_task_id'),
  reviewReason: text('review_reason'),
  taskId: text('task_id'),
  /** When the date (or kind) was last set: the person's edit (now) or the receipt time of the Gmail message that set it. */
  dateChangedAt: timestamp('date_changed_at', {withTimezone: true}).notNull().defaultNow(),
  officialTaskAt: timestamp('official_task_at', {withTimezone: true}),
  settledTaskAt: timestamp('settled_task_at', {withTimezone: true}),
  mailProgressAt: timestamp('mail_progress_at', {withTimezone: true}),
  mailTaskAt: timestamp('mail_task_at', {withTimezone: true}),
  autoCancelledAt: timestamp('auto_cancelled_at', {withTimezone: true}),
  attended: boolean('attended').notNull().default(false),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  foreignKey({name: 'application_items_application_fk', columns: [t.spaceId, t.userId, t.projectId, t.applicationId], foreignColumns: [applications.spaceId, applications.userId, applications.projectId, applications.id]}).onDelete('cascade'),
  index('application_items_application_idx').on(t.spaceId, t.userId, t.projectId, t.applicationId),
  uniqueIndex('application_items_identity_key').on(t.spaceId, t.projectId, t.applicationId, t.identityKey),
  uniqueIndex('application_items_task_key').on(t.spaceId, t.projectId, t.taskId),
  check('application_items_state_check', sql`${t.state} IN ('action','waiting','event','done','cancelled','review')`),
]);

export const reminderPreferences = schema.table('reminder_preferences', {
  ...owner,
  enabled: boolean('enabled').notNull().default(true),
  zone: text('zone').notNull().default('UTC'),
  snoozeUntil: timestamp('snooze_until', {withTimezone: true}),
  itemSnoozes: jsonb('item_snoozes').notNull().default({}),
  pendingOfficial: jsonb('pending_official').notNull().default({}),
  ...stamps,
}, t => [primaryKey({columns: [t.spaceId, t.userId, t.projectId]})]);

export const materials = schema.table('application_materials', {
  ...owner,
  id: text('id').notNull(),
  applicationId: text('application_id').notNull(),
  kind: text('kind').notNull(),
  label: text('label'),
  required: boolean('required').notNull().default(true),
  status: text('status').notNull(),
  position: integer('position').notNull(),
  refType: text('ref_type'),
  refId: text('ref_id'),
  /** The Note holding this material's text (a core Note id; Notes keeps its body and history). */
  noteId: text('note_id'),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  foreignKey({name: 'application_materials_application_fk', columns: [t.spaceId, t.userId, t.projectId, t.applicationId], foreignColumns: [applications.spaceId, applications.userId, applications.projectId, applications.id]}).onDelete('cascade'),
  index('application_materials_application_idx').on(t.spaceId, t.userId, t.projectId, t.applicationId),
]);

/**
 * Append-only record of the Note versions the person confirmed for a material.
 * A Note revision is immutable, so a pinned (note, version) keeps pointing at
 * exactly the text that was reviewed after later edits, regenerations or a
 * relink of the material to another Note.
 */
export const materialReviews = schema.table('application_material_reviews', {
  ...owner,
  id: text('id').notNull(),
  materialId: text('material_id').notNull(),
  noteId: text('note_id').notNull(),
  noteVersion: integer('note_version').notNull(),
  reviewedAt: timestamp('reviewed_at', {withTimezone: true}).notNull().defaultNow(),
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  foreignKey({name: 'application_material_reviews_material_fk', columns: [t.spaceId, t.userId, t.projectId, t.materialId], foreignColumns: [materials.spaceId, materials.userId, materials.projectId, materials.id]}).onDelete('cascade'),
  index('application_material_reviews_material_idx').on(t.spaceId, t.userId, t.projectId, t.materialId),
]);

/** Source Notes (master CV, experience notes, supervisor facts) a material draws on, each pinned to the version used. */
export const materialSources = schema.table('application_material_sources', {
  ...owner,
  id: text('id').notNull(),
  materialId: text('material_id').notNull(),
  noteId: text('note_id').notNull(),
  noteVersion: integer('note_version').notNull(),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  foreignKey({name: 'application_material_sources_material_fk', columns: [t.spaceId, t.userId, t.projectId, t.materialId], foreignColumns: [materials.spaceId, materials.userId, materials.projectId, materials.id]}).onDelete('cascade'),
  unique('application_material_sources_note_key').on(t.spaceId, t.userId, t.projectId, t.materialId, t.noteId),
]);

/**
 * A generated draft the person started from a material: their requirements for this
 * application, the Note the material linked then (and its version, which a later apply
 * must still find), and the private host Run that holds the draft. The draft text and
 * its pinned input revisions live on that Run (`notes.draft`), never here. `applied_*`
 * records the one Note version the draft was written to.
 */
export const materialGenerations = schema.table('application_material_generations', {
  ...owner,
  id: text('id').notNull(),
  materialId: text('material_id').notNull(),
  runId: text('run_id').notNull(),
  /** Legacy rows use the material's storage owner as the requester. */
  requestedByUserId: text('requested_by_user_id'),
  requirements: text('requirements').notNull(),
  lengthWords: integer('length_words'),
  emphasis: text('emphasis'),
  baseNoteId: text('base_note_id'),
  baseVersion: integer('base_version'),
  appliedNoteId: text('applied_note_id'),
  appliedVersion: integer('applied_version'),
  appliedAt: timestamp('applied_at', {withTimezone: true}),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  foreignKey({name: 'application_material_generations_material_fk', columns: [t.spaceId, t.userId, t.projectId, t.materialId], foreignColumns: [materials.spaceId, materials.userId, materials.projectId, materials.id]}).onDelete('cascade'),
  index('application_material_generations_material_idx').on(t.spaceId, t.userId, t.projectId, t.materialId),
  unique('application_material_generations_run_key').on(t.spaceId, t.runId),
]);

/**
 * The person's reusable material Notes (master CV, experience notes) in this Project:
 * a Note id with a kind and label. The Note keeps its text, history and access rules;
 * an application's tailored material pins a version of it as a source.
 */
export const libraryItems = schema.table('application_library_items', {
  ...owner,
  id: text('id').notNull(),
  noteId: text('note_id').notNull(),
  kind: text('kind').notNull(),
  label: text('label'),
  projectShared: boolean('project_shared').notNull().default(false),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  unique('application_library_items_note_key').on(t.spaceId, t.userId, t.projectId, t.noteId),
]);

export const contacts = schema.table('application_contacts', {
  ...owner,
  id: text('id').notNull(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  email: text('email'),
  affiliation: text('affiliation'),
  note: text('note'),
  projectShared: boolean('project_shared').notNull().default(false),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  index('application_contacts_owner_idx').on(t.spaceId, t.userId, t.projectId),
]);

/** The applications (any track) a contact is involved in; none is a Project-level contact. */
export const contactLinks = schema.table('application_contact_links', {
  ...owner,
  contactId: text('contact_id').notNull(),
  applicationId: text('application_id').notNull(),
  createdAt: timestamp('created_at', {withTimezone: true}).notNull().defaultNow(),
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.contactId, t.applicationId]}),
  foreignKey({name: 'application_contact_links_contact_fk', columns: [t.spaceId, t.userId, t.projectId, t.contactId], foreignColumns: [contacts.spaceId, contacts.userId, contacts.projectId, contacts.id]}).onDelete('cascade'),
  foreignKey({name: 'application_contact_links_program_fk', columns: [t.spaceId, t.projectId, t.applicationId], foreignColumns: [applications.spaceId, applications.projectId, applications.id]}).onDelete('cascade'),
  index('application_contact_links_project_application_idx').on(t.spaceId, t.projectId, t.applicationId),
]);

export const contactEvents = schema.table('application_contact_events', {
  ...owner,
  id: text('id').notNull(),
  contactId: text('contact_id').notNull(),
  occurredOn: date('occurred_on').notNull(),
  channel: text('channel').notNull(),
  direction: text('direction').notNull(),
  summary: text('summary').notNull(),
  response: text('response').notNull(),
  nextStep: text('next_step'),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  foreignKey({name: 'application_contact_events_contact_fk', columns: [t.spaceId, t.userId, t.projectId, t.contactId], foreignColumns: [contacts.spaceId, contacts.userId, contacts.projectId, contacts.id]}).onDelete('cascade'),
  index('application_contact_events_contact_idx').on(t.spaceId, t.userId, t.projectId, t.contactId),
]);

/**
 * What a Gmail application update did (ADR 0034, ADR 0040 §3): one row per Project, mailbox, message,
 * effect and application. `source_mailbox_id` is the host's stable mailbox identity (the connection
 * row, unchanged across a same-account reconnect), so several mailboxes of one person, several Projects of one mailbox and several rules of one
 * Project never collide, and a retry, an overlapping read, another rule or another operator returns
 * the first outcome instead of writing twice. Ids, values and fixed codes only; never mail text.
 */
export const mailFacts = schema.table('application_mail_facts', {
  ...owner,
  id: text('id').notNull(),
  applicationId: text('application_id').notNull(),
  sourceMailboxId: text('source_mailbox_id').notNull(),
  sourceMessageId: text('source_message_id').notNull(),
  sourceReceivedAt: timestamp('source_received_at', {withTimezone: true}).notNull(),
  /** `status`, `submission` or `deadline:<kind>`: one outcome per message for each. */
  effectKey: text('effect_key').notNull(),
  effect: text('effect').notNull(),
  outcome: text('outcome').notNull(),
  reason: text('reason'),
  beforeValue: text('before_value'),
  afterValue: text('after_value'),
  deadlineId: text('deadline_id'),
  createdAt: timestamp('created_at', {withTimezone: true}).notNull().defaultNow(),
}, t => [
  primaryKey({columns: [t.spaceId, t.userId, t.projectId, t.id]}),
  unique('application_mail_facts_source_key').on(t.spaceId, t.projectId, t.sourceMailboxId, t.sourceMessageId, t.effectKey, t.applicationId),
  foreignKey({name: 'application_mail_facts_application_fk', columns: [t.spaceId, t.projectId, t.applicationId], foreignColumns: [applications.spaceId, applications.projectId, applications.id]}).onDelete('cascade'),
  index('application_mail_facts_recent_idx').on(t.spaceId, t.userId, t.projectId, t.createdAt),
  check('application_mail_facts_outcome', sql`${t.outcome} IN ('recorded', 'unchanged', 'conflict')`),
  check('application_mail_facts_message_id', sql`${t.sourceMessageId} ~ '^[0-9a-f]{1,64}$'`),
]);

/** Public-source evidence intentionally shared with the Project audience. */
export const opportunities = schema.table('opportunities', {
  ...owner,
  id: text('id').notNull(),
  identity: text('identity').notNull(),
  projectShared: boolean('project_shared').notNull().default(true),
  evidence: jsonb('evidence').notNull(),
  ...stamps,
}, t => [
  primaryKey({columns: [t.spaceId, t.projectId, t.id]}),
  unique('opportunities_round_key').on(t.spaceId, t.projectId, t.identity),
  check('opportunities_shared', sql`${t.projectShared}`),
]);

/** A search keeps the evidence observed in that batch even after a later search. */
export const opportunitySearches = schema.table('opportunity_searches', {
  ...owner,
  id: text('id').notNull(),
  projectShared: boolean('project_shared').notNull().default(true),
  evidence: jsonb('evidence').notNull(),
  createdAt: timestamp('created_at', {withTimezone: true}).notNull().defaultNow(),
}, t => [
  primaryKey({columns: [t.spaceId, t.projectId, t.id]}),
  index('opportunity_searches_recent').on(t.spaceId, t.projectId, t.createdAt),
  check('opportunity_searches_shared', sql`${t.projectShared}`),
]);

export const applicationHistory = schema.table('application_history', {
  ...owner,
  id: text('id').notNull(),
  applicationId: text('application_id').notNull(),
  projectShared: boolean('project_shared').notNull(),
  privateTo: text('private_to'),
  actorKind: text('actor_kind').notNull(),
  actorId: text('actor_id').notNull(),
  source: text('source').notNull(),
  operation: text('operation').notNull(),
  changes: jsonb('changes').notNull(),
  occurredAt: timestamp('occurred_at', {withTimezone: true}).notNull().default(sql`clock_timestamp()`),
}, t => [
  primaryKey({columns: [t.spaceId, t.projectId, t.id]}),
  foreignKey({name: 'application_history_application_fk',
    columns: [t.spaceId, t.userId, t.projectId, t.applicationId],
    foreignColumns: [applications.spaceId, applications.userId, applications.projectId, applications.id]}).onDelete('cascade'),
  index('application_history_recent_idx').on(t.spaceId, t.projectId, t.occurredAt.desc(), t.id.desc()),
  index('application_history_record_idx').on(t.spaceId, t.projectId, t.applicationId, t.occurredAt.desc(), t.id.desc()),
]);

/** Shared admissibility and public deadline fallback for item consumers. */
export const applicationItemSchedule = schema.view('application_item_schedule', {
  spaceId: text('space_id'), projectId: text('project_id'), userId: text('user_id'),
  applicationId: text('application_id'), id: text('id'), effectiveState: text('effective_state'),
  officialAt: timestamp('official_at', {withTimezone: true}), officialSource: text('official_source'),
  canReopen: boolean('can_reopen'), availableOfficialAt: timestamp('available_official_at', {withTimezone: true}),
  officialDay: text('official_day'), settlementAt: timestamp('settlement_at', {withTimezone: true}),
}).as(sql`
  SELECT i.space_id,i.project_id,i.user_id,i.application_id,i.id,
    CASE
      WHEN a.archived_at IS NOT NULL THEN 'cancelled'
      WHEN i.state IN ('done','cancelled','review') THEN i.state
      WHEN i.attended THEN 'done'
      WHEN facts.submitted THEN 'done'
      WHEN i.kind='offer_reply' AND a.status IN ('accepted','declined') THEN 'done'
      WHEN a.status IN ('declined','withdrawn','rejected') THEN 'cancelled'
      WHEN i.kind='offer_reply' AND a.status<>'offer' THEN 'waiting'
      WHEN i.kind='funding' AND a.submission='automatic' THEN 'waiting'
      WHEN i.identity_key='submission' AND o.evidence #>> '{verification,status,state}'='closed' THEN 'cancelled'
      ELSE i.state
    END AS effective_state,
    verified.at AS official_at,
    CASE WHEN verified.at IS NOT NULL THEN o.evidence #>> '{verification,deadline,evidence,url}' END AS official_source,
    CASE WHEN verified.at IS NOT NULL THEN left(o.evidence #>> '{verification,deadline,at}',10) END AS official_day,
    CASE WHEN facts.submitted THEN coalesce(a.submission_recorded_at,a.submission_inferred_at,a.created_at)
      WHEN i.kind='offer_reply' AND a.status IN ('accepted','declined') OR a.status IN ('declined','withdrawn','rejected')
      THEN a.status_changed_at END AS settlement_at,
    candidate.at AS available_official_at,
    (a.archived_at IS NULL AND a.status NOT IN ('declined','withdrawn','rejected')
      AND (i.kind<>CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END OR
        (NOT facts.submitted AND a.submission IS DISTINCT FROM 'automatic'
         AND (o.evidence #>> '{verification,status,state}') IS DISTINCT FROM 'closed'))
      AND (i.kind<>'offer_reply' OR a.status='offer')) AS can_reopen
  FROM plugin_phd_application.application_items i
  JOIN plugin_phd_application.applications a ON (a.space_id,a.project_id,a.user_id,a.id)=(i.space_id,i.project_id,i.user_id,i.application_id)
  LEFT JOIN plugin_phd_application.opportunities o ON (o.space_id,o.project_id,o.id)=(a.space_id,a.project_id,a.opportunity_id) AND o.project_shared
  CROSS JOIN LATERAL (
    SELECT i.kind=CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END AND a.submission IS DISTINCT FROM 'automatic'
      AND (a.submission_recorded_at IS NOT NULL OR a.status IN ('submitted','under_review','waitlisted','interview','offer','accepted')) AS submitted
  ) facts
  LEFT JOIN LATERAL (
    SELECT CASE WHEN i.identity_key='submission'
      AND o.evidence->>'fit'<>'ineligible' AND o.evidence #>> '{verification,status,state}'='open'
      AND o.evidence #>> '{verification,deadline,kind}'='fixed'
      AND o.evidence #> '{verification,conflicts}'='[]'::jsonb
      THEN (o.evidence #>> '{verification,deadline,at}')::timestamptz END AS at
  ) candidate ON true
  CROSS JOIN LATERAL (
    SELECT CASE WHEN i.due_on IS NULL AND (i.date_changed_at=i.created_at OR i.source_kind='official')
      THEN candidate.at END AS at
  ) verified
`);
