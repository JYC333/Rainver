import {z} from 'zod';

/**
 * Project work documents (`.agent/modules/project-work-docs.md`): the wire
 * contract. The documents themselves are ordinary Notes; these are the capture
 * entries, the per-Project setting, the background jobs and the commands.
 */
const id = z.string().trim().min(1).max(36);

/** What a captured change is. The first five are the continuity ledger; the rest are topics. */
export const WORK_DOC_ENTRY_KINDS = [
  'decision', 'rationale', 'rejected', 'open_question', 'continuation',
  'research', 'design', 'conclusion', 'rule', 'material', 'process', 'insight', 'lesson',
] as const;
export type WorkDocEntryKind = typeof WORK_DOC_ENTRY_KINDS[number];

/** A captured change of one of these kinds is a key change: it may start a background organisation. */
export const WORK_DOC_KEY_KINDS: readonly WorkDocEntryKind[] = ['decision', 'rejected', 'conclusion', 'continuation'];

/** `unplaced`: where it belongs, or which of two statements holds, is not settled. It keeps its words and source, waits for new evidence and holds nothing else up. */
export const WORK_DOC_ENTRY_STATUSES = ['pending', 'claimed', 'applied', 'needs_review', 'unplaced', 'discarded'] as const;
export type WorkDocEntryStatus = typeof WORK_DOC_ENTRY_STATUSES[number];

export const WORK_DOC_AUDIENCES = ['project', 'private'] as const;
export type WorkDocAudience = typeof WORK_DOC_AUDIENCES[number];

/**
 * `low_confidence` is why an entry is `unplaced` (or, from an earlier release, asks a person, as `suggestion` did). `task_state` marks a `discarded` entry that only repeated Task state,
 * closed without asking; it can still be applied. The last three are what earlier releases left for a person: such an
 * entry reads as `pending` and is organised again, and none is written any more.
 */
export const WORK_DOC_REVIEW_REASONS = ['suggestion', 'low_confidence', 'task_state', 'naming', 'target_unavailable', 'consolidation_failed'] as const;
export type WorkDocReviewReason = typeof WORK_DOC_REVIEW_REASONS[number];

/**
 * Why a private entry is not the Project's. `mail_not_shared`: it rests on a mailbox whose owner has not allowed this
 * Project its organised results. `private_source`: on somebody's other private content. `confidential`: on what a
 * person said is confidential. `source_unresolved`: on something whose owner is not known. `conversation_audience`:
 * not everyone who reads the Project reads the conversation.
 */
export const WORK_DOC_RESTRICTIONS = ['mail_not_shared', 'private_source', 'confidential', 'source_unresolved', 'conversation_audience'] as const;
export type WorkDocRestriction = typeof WORK_DOC_RESTRICTIONS[number];

export const WORK_DOC_JOB_KINDS = ['consolidate', 'backfill'] as const;
export const WORK_DOC_JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;

/** The titles the documents every Project keeps are created with. While one stands, a view may call the document by what it is for. */
export const WORK_DOC_REQUIRED_TITLES = {
  '00': '00. 顶层：项目索引与阅读协议',
  '01': '01. 背景：项目起因与目标',
  '02': '02. 边界：范围约束与不做事项',
  '90': '90. 复盘：全局复盘与教训',
} as const;

/** The second half of a title nobody described: the format asks for one, a view leaves it out. */
export const WORK_DOC_PLAIN_DESCRIPTION = '相关事实与结论';

export const WORK_DOC_DOCUMENT_STATUSES = ['active', 'deprecated'] as const;

/**
 * Agent tool: record substantive changes made in this turn of the current conversation.
 * Tasks own the changing work list and its state; an entry cites a Task and never copies it.
 */
export const WorkDocsCaptureInputSchema = z.object({
  entries: z.array(z.object({
    kind: z.enum(WORK_DOC_ENTRY_KINDS)
      .describe('decision, rationale (the reason for a decision), rejected (an option ruled out and why), open_question (still undecided), continuation (the context needed to resume: what was being worked out, what blocks it and why the next step is next; not a list of Tasks or their status), or a topic kind: research, design, conclusion, rule, material, process, insight, lesson.'),
    summary: z.string().trim().min(4).max(400).describe('One self-contained sentence a later reader understands without this conversation.'),
    detail: z.string().trim().min(1).max(2000).optional().describe('Supporting reasons, evidence or alternatives. Cite a Task as [title](/tasks/<id>) with an id a Task action returned; leave out its status, due date and owner.'),
    topic: z.string().trim().min(1).max(80).optional().describe('Short topic name, so one topic stays in one document.'),
  }).strict()).min(1).max(6),
}).strict();
export type WorkDocsCaptureInput = z.infer<typeof WorkDocsCaptureInputSchema>;

const docName = z.string().trim().min(1).max(200);
const directoryName = z.string().trim().min(1).max(40).describe('A directory of its own, by its name or id from the index. Omit for the main directory.');

/** Agent tool: read the Project's work documents back, 00 first. */
export const WorkDocsReadInputSchema = z.object({
  document_id: id.optional().describe('A document id exactly as an earlier project.work_docs.read index returned it. Omit to read 00.'),
  documents: z.array(docName).min(1).max(12).optional().describe('Several documents at once, each by its number ("11"), its title or short name, or its id. Use this for exactly the documents the person named.'),
  directory: directoryName.optional(),
  offset: z.number().int().min(0).max(1_000_000).optional().describe('Character offset to continue one long document.'),
}).strict().refine(input => !(input.document_id && input.documents), { message: 'Name the documents one way' })
  .refine(input => !input.offset || (input.documents?.length ?? 1) === 1, { message: 'Continue one document at a time' });
export type WorkDocsReadInput = z.infer<typeof WorkDocsReadInputSchema>;

/** The longest text one write takes: a long document is written whole, not in excerpts. */
export const WORK_DOC_EDIT_MAX_CHARS = 100_000;
const existingDoc = docName.describe('The document, by its number ("10"), its title or short name, or its id from the index. A number or name that fits several is refused, with the candidates.');
const newTitle = z.string().trim().min(2).max(200).describe('「短词：说明」, without a number: the number is assigned.');
const editReason = z.string().trim().min(1).max(300).optional().describe('Why, in one line, for the record.');

/** Agent tool: write or rearrange named documents because the person asked for exactly that. */
export const WorkDocsEditInputSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('write'),
    document: existingDoc.optional(),
    new_title: newTitle.optional(),
    group_number: z.number().int().min(1).max(99).optional().describe('For a new document: the group it belongs to. Omit for the present one.'),
    positioning: z.string().trim().min(1).max(300).optional().describe('For a new document: what it is for, in a sentence.'),
    usage: z.string().trim().min(1).max(300).optional().describe('For a new document: how to use it, in a sentence.'),
    directory: directoryName.optional(),
    mode: z.enum(['append', 'replace_section', 'replace']).describe('append: add under section. replace_section: that section now reads this. replace: the whole body now reads this. The earlier text stays in the document history.'),
    section: z.string().trim().min(1).max(80).optional(),
    text: z.string().trim().min(1).max(WORK_DOC_EDIT_MAX_CHARS).describe('The full text as Markdown, complete: nothing is shortened for you.'),
    based_on: z.array(docName).max(20).optional().describe('The documents this was written from, by number, name or id, to be linked as its sources.'),
    expected_version: z.number().int().min(1).optional().describe('The version read before writing. Required when replacing.'),
    reason: editReason,
  }).strict(),
  z.object({ operation: z.literal('rename'), document: existingDoc, new_title: newTitle, directory: directoryName.optional(), reason: editReason }).strict(),
  z.object({ operation: z.literal('merge'), documents: z.array(existingDoc).min(1).max(8), into: existingDoc, directory: directoryName.optional(), reason: editReason }).strict(),
  z.object({ operation: z.literal('split'), document: existingDoc, sections: z.array(z.string().trim().min(1).max(80)).min(1).max(20).describe('The headings of the sections that go to the new document.'), new_title: newTitle, directory: directoryName.optional(), reason: editReason }).strict(),
  z.object({ operation: z.literal('deprecate'), document: existingDoc, directory: directoryName.optional(), reason: editReason }).strict(),
  z.object({
    operation: z.literal('open_directory'), name: z.string().trim().min(2).max(40), goal: z.string().trim().min(4).max(400), acceptance: z.string().trim().min(4).max(400),
    documents: z.array(existingDoc).max(9).optional().describe('Documents of the main directory whose details move there; each stays where it is as an overview.'), reason: editReason,
  }).strict(),
]);
export type WorkDocsEditInput = z.infer<typeof WorkDocsEditInputSchema>;

/** Agent tool: record what the person answered about an entry whose place, or truth, was not settled. */
export const WorkDocsSettleInputSchema = z.object({
  entry_id: id.describe('The entry_id exactly as the handoff or project.work_docs.read gave it.'),
  decision: z.enum(['place', 'discard']).describe('place: write it where the person said. discard: they said it does not belong or is not so.'),
  document: existingDoc.optional().describe('Where, by number, name or id. Omit to use the suggested place.'),
  new_title: newTitle.optional(),
  group_number: z.number().int().min(1).max(99).optional(),
  directory: directoryName.optional(),
  section: z.string().trim().min(1).max(80).optional(),
  text: z.string().trim().min(1).max(4000).optional().describe('The entry in the words the answer corrects it to. Omit to keep its own.'),
}).strict();
export type WorkDocsSettleInput = z.infer<typeof WorkDocsSettleInputSchema>;

/** Agent tool: keep something the person called confidential out of the Project's records, or lift that again. */
export const WorkDocsConfidentialInputSchema = z.object({
  operation: z.enum(['mark', 'lift', 'list']),
  scope: z.enum(['conversation', 'message', 'excerpt', 'mail']).optional().describe('Exactly what the person named: this whole conversation, one message, a passage of one, or one mail. Never wider.'),
  message_id: id.optional().describe('For scope message: a message id of this conversation; omit for the message being answered.'),
  excerpt: z.string().trim().min(2).max(4000).optional().describe('For scope excerpt: the passage, word for word as it stands in the conversation.'),
  mail_id: z.string().trim().min(1).max(64).optional().describe('For scope mail: the id source.gmail.mail.read returned for it.'),
  mark_id: id.optional().describe('For lift: the mark_id from list.'),
}).strict();
export type WorkDocsConfidentialInput = z.infer<typeof WorkDocsConfidentialInputSchema>;

/** One live confidential mark, as its owner sees it. */
export interface WorkDocConfidentialMarkDto {
  id: string;
  kind: 'conversation' | 'message' | 'excerpt' | 'mail';
  session_id: string;
  /** The conversation's title, while its owner still reads it. */
  conversation_title: string | null;
  /** The first words of the marked message or passage. */
  preview: string | null;
  created_at: string;
}

/** The highest group number a stored group can have. New groups run 1–8; one an earlier release opened later (from 10 on) is still read. */
export const WORK_DOC_MAX_GROUP = 99;
const groupNumber = z.number().int().min(1).max(WORK_DOC_MAX_GROUP).refine(value => value !== 9);

/** Why a group was closed: the four conditions that all had to hold, each with what shows it. */
export const WORK_DOC_CLOSING_CONDITIONS = ['core_conclusions', 'open_questions', 'next_depends', 'lead_ready'] as const;
export const WorkDocGroupClosingSchema = z.object({
  at: z.string().datetime({ offset: true }),
  core_conclusions: z.string().max(400),
  open_questions: z.string().max(400),
  next_depends: z.string().max(400),
  lead_ready: z.string().max(400),
  entry_ids: z.array(id).max(40),
  /** These grounds rest on this person's own content: nobody else is told them. */
  held_by: id.optional(),
}).strict();
export type WorkDocGroupClosing = z.infer<typeof WorkDocGroupClosingSchema>;

/** One group: a step of the work or a kind of content. The system opens the next and closes the one it builds on; a closed group still takes supplements. */
export const WorkDocGroupSchema = z.object({
  number: groupNumber,
  title: z.string().max(80),
  status: z.enum(['open', 'closed']),
  /** When what began this group was said; absent on one that began before this was recorded. */
  started_at: z.string().datetime({ offset: true }).optional(),
  /** `process`: a step others follow from. `content`: a kind of material. A Project may mix both. */
  basis: z.enum(['process', 'content']).optional(),
  /** `expand`: the lead first, then its details. `summarise`: the details first, gathered into the lead. */
  mode: z.enum(['expand', 'summarise']).optional(),
  /** The groups whose results this one uses; empty for one that runs beside the others. Absent: the group before it. */
  depends_on: z.array(groupNumber).max(8).optional(),
  closing: WorkDocGroupClosingSchema.optional(),
  /** Its title rests on this person's own content: nobody else is told it. */
  held_by: id.optional(),
}).strict();
export type WorkDocGroup = z.infer<typeof WorkDocGroupSchema>;

/** The longest model id an Agent runtime's choice may have. */
export const WORK_DOC_AGENT_MODEL_MAX = 256;

/**
 * What organises a Project's work documents. `api`: a bounded call to the
 * chosen provider (or the Space's task policy). `agent`: one managed Run of
 * the named Agent on the named runtime Profile, with that runtime's own login
 * or provider. Never one in place of the other.
 *
 * `model` is this Project's own choice among the models that runtime offers
 * (`WorkDocAgentOptionDto.models`); absent or null follows the Agent's default.
 * It belongs to this Agent and Profile: naming another without a model starts
 * from that one's default.
 */
export const WorkDocExecutorSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('api')}).strict(),
  z.object({kind: z.literal('agent'), agent_id: id, runtime_profile_id: id, model: z.string().trim().min(1).max(WORK_DOC_AGENT_MODEL_MAX).nullable().optional()}).strict(),
]);
export type WorkDocExecutor = z.infer<typeof WorkDocExecutorSchema>;

/** Why the chosen API provider cannot be used. */
export const WORK_DOC_PROVIDER_PROBLEMS = ['provider_required', 'provider_unavailable', 'model_required'] as const;
export type WorkDocProviderProblem = typeof WORK_DOC_PROVIDER_PROBLEMS[number];
/**
 * Why the chosen Agent cannot organise for one person now.
 * - `agent_unavailable`: gone, inactive, not on the Project's Agent list, not readable by them, or its runtime Profile is off.
 * - `agent_host_owner_only`: it runs on someone else's machine; only that machine's owner starts it.
 * - `agent_offline`: its Host is offline.
 * - `agent_runtime_unavailable`: the Host lacks the runtime, or its bound provider is not usable.
 * - `agent_login_required`: a runtime on its own login has no signed-in account and nothing it can use without one.
 * - `agent_isolation_unsupported`: the Host cannot confine a Run to read-only.
 * - `agent_egress_disabled`: the Space does not allow sending content to external models.
 * - `agent_model_unavailable`: the model chosen for organising is no longer one this runtime offers, or the runtime was changed since. No other model is used.
 */
export const WORK_DOC_AGENT_PROBLEMS = [
  'agent_unavailable', 'agent_host_owner_only', 'agent_offline', 'agent_runtime_unavailable', 'agent_login_required', 'agent_isolation_unsupported', 'agent_egress_disabled', 'agent_model_unavailable',
] as const;
export type WorkDocAgentProblem = typeof WORK_DOC_AGENT_PROBLEMS[number];
/**
 * What an Agent runtime runs on, as its Host last reported it. Only `login` says an account is signed in.
 * - `provider`: the API provider bound to its Profile; the Host's login plays no part.
 * - `login`: the runtime's own signed-in account.
 * - `login_none`: no account is signed in; it can only use a session the runtime opens without one.
 * - `login_unshared`: this version keeps its accounts from Agents, which get only the models it lists without signing in.
 * - `login_unknown`: the Host did not say, or it is not the viewer's to know.
 */
export const WORK_DOC_AGENT_BILLINGS = ['provider', 'login', 'login_none', 'login_unshared', 'login_unknown'] as const;
export type WorkDocAgentBilling = typeof WORK_DOC_AGENT_BILLINGS[number];
export type WorkDocExecutorProblem = WorkDocProviderProblem | WorkDocAgentProblem;

/**
 * What the system will do by itself about records still waiting to be organised.
 * `scheduled`: it takes them up at `next_at`, on exactly the executor it was scheduled for.
 * `stopped`: nothing happens by itself until someone records a key change, asks for an organisation or changes the setting.
 * - `failed` / `incomplete`: the last organisation failed, or left records out.
 * - `unavailable`: the chosen model or Agent cannot be used now; only its availability is checked, nothing is sent.
 * - `credential_changed`: another key or account would now be used than the one the retry was for; it is never moved there by itself.
 * - `settings_changed`: automatic organisation was turned on, or what organises was changed.
 * - `execution_changed`: another payer, endpoint, model or runtime would now be used than the one the retry was for.
 * - `cancelled`: a person stopped the organisation.
 * - `attempts_exhausted`: it failed too often in a row.
 * - `not_allowed`: the person it ran for no longer writes the Project.
 */
export const WORK_DOC_RECOVERY_REASONS = ['failed', 'incomplete', 'unavailable', 'credential_changed', 'settings_changed', 'execution_changed', 'cancelled', 'attempts_exhausted', 'not_allowed'] as const;
export type WorkDocRecoveryReason = typeof WORK_DOC_RECOVERY_REASONS[number];
export interface WorkDocRecoveryDto { state: 'scheduled' | 'stopped'; reason: WorkDocRecoveryReason; next_at: string | null }

/** One Agent runtime as the viewer sees it. */
export interface WorkDocAgentRuntimeDto {
  agent_id: string;
  runtime_profile_id: string;
  agent_name: string;
  profile_name: string;
  runtime_name: string;
  /** The model of the Agent's own Profile; null when its runtime decides. Not the one chosen for organising. */
  model_name: string | null;
  host_name: string | null;
  billing: WorkDocAgentBilling;
  /** Whether it can organise for this viewer now; null when it can. */
  problem: WorkDocAgentProblem | null;
}
/** One model an Agent runtime offers: what its Host last reported, or the bound provider's own list. */
export interface WorkDocAgentModelDto { value: string; name: string; group: string | null }
/** `models` is empty when the runtime offers no choice (or it is not the viewer's to use): it then runs on the Agent's default. */
export interface WorkDocAgentOptionDto extends WorkDocAgentRuntimeDto { models: WorkDocAgentModelDto[] }
/** The Project's Agents a writer may choose from, with every runtime of each. */
export interface WorkDocAgentOptionsDto { items: WorkDocAgentOptionDto[] }

export interface WorkDocSettingsDto {
  project_id: string;
  enabled: boolean;
  structure_version: string;
  method_release: string;
  current_method_release: string;
  upstream: { name: string; body_version: string; catalog_tag: string };
  history_boundary_at: string;
  folder_id: string | null;
  consolidation_provider_id: string | null;
  consolidation_model: string | null;
  /** Whether organisation and backfill have a model to run on; they never fall back to another provider. */
  provider_configured: boolean;
  /** `project`: the provider this Project chose. `policy`: the Space's first `project_work_docs` task-policy provider. */
  provider_source: 'project' | 'policy' | null;
  /** Why nothing runs: no provider chosen and no task policy (`provider_required`), the chosen one is no longer allowed (`provider_unavailable`), or it names no model and declares no default (`model_required`). */
  provider_problem: WorkDocProviderProblem | null;
  executor: WorkDocExecutor;
  /** The chosen Agent, when the viewer reads it; null for `api` or one they cannot see. */
  executor_agent: WorkDocAgentRuntimeDto | null;
  /** Why the current choice cannot run for the viewer now, whichever kind it is; null when it can. Nothing else is used instead. */
  executor_problem: WorkDocExecutorProblem | null;
  /** What happens by itself about records that wait after a failure or while nothing can organise them; null when nothing is pending. */
  recovery: WorkDocRecoveryDto | null;
  groups: WorkDocGroup[];
  revision: number;
  initialized: boolean;
  structure_upgrade_available: boolean;
}

export interface WorkDocDocumentDto {
  note_id: string;
  title: string;
  slot_code: string;
  group_number: number | null;
  status: 'active' | 'deprecated';
  version: number;
  updated_at: string;
  /** The directory of its own it belongs to (`WorkDocDirectoryDto`); null for the Project's main documents. */
  collection_id: string | null;
  /** Another document has its place: an earlier `00`, required document or lead, kept with everything in it. */
  superseded: boolean;
}

/** A document directory of its own beside the main documents: the same structure, its own numbers and groups. */
export interface WorkDocDirectoryDto { id: string; name: string; goal: string; acceptance: string; folder_id: string | null; groups: WorkDocGroup[] }

/** What a person is asked about an entry, and what confirming it would do. */
export interface WorkDocSuggestionDto {
  note_id: string | null;
  text: string;
  /** The question or the reason, in the Project's own terms. */
  reason: string;
  /** How many existing blocks the suggestion would replace in place (0: it can only be added). */
  replaces: number;
  /** Where confirming puts the text: an existing document the viewer reads, or the title a new one would get. */
  target: { note_id: string | null; title: string; section: string | null; is_new: boolean; /** The stage it is or would be filed in. */ group_number: number | null } | null;
  /** What the replaced passage says now, to compare with `text`; null when nothing is replaced or it changed since. */
  current: string | null;
  /** Every entry this one suggestion was written from: one decision settles them all, and its text is written once. */
  entry_ids: string[];
}

export interface WorkDocEntryDto {
  id: string;
  kind: WorkDocEntryKind;
  summary: string;
  detail: string | null;
  topic: string | null;
  audience: WorkDocAudience;
  status: WorkDocEntryStatus;
  review_reason: WorkDocReviewReason | null;
  suggestion: WorkDocSuggestionDto | null;
  source: { kind: 'conversation' | 'backfill' | 'shared'; session_id: string | null; message_id: string | null; occurred_at: string };
  applied_note_id: string | null;
  applied_version: number | null;
  created_at: string;
  /** Why a private entry stayed private; null on a Project entry, and on one from before reasons were kept. */
  restriction: WorkDocRestriction | null;
  /** Only set for private entries: whether this entry may be shared to the Project documents. */
  shareable: boolean | null;
}

export interface WorkDocJobDto {
  id: string;
  kind: 'consolidate' | 'backfill';
  status: typeof WORK_DOC_JOB_STATUSES[number];
  run_id: string | null;
  entry_count: number;
  range_from: string | null;
  range_to: string | null;
  truncated_at: string | null;
  error_code: string | null;
  /** The model this job was queued on, when one was chosen for the Agent that is still the Project's choice; null otherwise. */
  agent_model: string | null;
  /** The backfill this job is one batch of. */
  backfill_id: string | null;
  created_at: string;
  finished_at: string | null;
}

/**
 * One authorised backfill: a range and a scope, read batch by batch until its end.
 * - `active`: a batch runs, or the next one starts as soon as the Project's background slot is free.
 * - `waiting`: it goes on by itself (`next_attempt_at`; null while automatic organisation is off).
 * - `stopped`: it keeps its place until the person who asked resumes it.
 */
export const WORK_DOC_BACKFILL_STATUSES = ['active', 'waiting', 'stopped', 'completed', 'cancelled'] as const;
export type WorkDocBackfillStatus = typeof WORK_DOC_BACKFILL_STATUSES[number];
/**
 * Why a backfill waits or stopped. Beside the executor's own problems:
 * - `disabled`: automatic organisation is off; it goes on once it is on again.
 * - `batch_failed`: a batch failed; it is tried again (`waiting`), or failed too often (`stopped`).
 * - `execution_changed`: another account, model or runtime would now be used than the one it was asked for.
 * - `not_writer` / `project_inactive`: the person no longer writes the Project, or it is archived.
 * - `run_cancelled`: a person stopped the batch's Run.
 */
export const WORK_DOC_BACKFILL_REASONS = [...WORK_DOC_PROVIDER_PROBLEMS, ...WORK_DOC_AGENT_PROBLEMS, 'disabled', 'batch_failed', 'execution_changed', 'not_writer', 'project_inactive', 'run_cancelled'] as const;
export type WorkDocBackfillReason = typeof WORK_DOC_BACKFILL_REASONS[number];

/** A backfill as the person who asked for it sees it; nobody else does. */
export interface WorkDocBackfillDto {
  id: string;
  scope: 'project' | 'own';
  range_from: string;
  /** Never later than when it was asked for: what is said afterwards is recorded live. */
  range_to: string;
  status: WorkDocBackfillStatus;
  reason: WorkDocBackfillReason | null;
  /** The error of the last failed batch. */
  error_code: string | null;
  /** Messages in the range at the last batch, and how many of them were read in full. */
  messages_total: number;
  messages_done: number;
  batches_done: number;
  /** How many more batches the rest needs, as far as its length tells. */
  batches_left: number;
  entries_found: number;
  /** Conversations left out because they hold what may not reach the wider audience. */
  skipped_conversations: number;
  /** When the last message read was said: where it goes on. */
  reached_at: string | null;
  current_job_id: string | null;
  next_attempt_at: string | null;
  can_cancel: boolean;
  can_resume: boolean;
  created_at: string;
  finished_at: string | null;
}

/** Where work stands and how to go on: the continuation section of `00`, as it reads now. */
export interface WorkDocCurrentDto {
  note_id: string;
  /** Markdown, without the lines that only name a source; the latest part of a long section. */
  text: string;
  truncated: boolean;
  updated_at: string;
  /** Paragraphs whose own change has been merged since they were recorded; the next organisation looks at them again. */
  outdated: Array<{ text: string; target: string; landed_at: string }>;
}

/** How far work is, read from Tasks and saved changes at the moment of asking, never from the documents. */
export interface WorkDocsProgressDto {
  tasks: { in_progress: number; waiting_for_review: number; blocked: number; items: Array<{ task_id: string; title: string; status: 'in_progress' | 'waiting_for_review' | 'blocked' }> };
  /** Changes saved but not on their target branch, one per workspace; `items` are the latest. */
  unmerged: { count: number; items: Array<{ workspace_id: string; title: string | null; state: 'saved' | 'integrating' | 'attention' }> };
  /** The latest changes that reached their target branch. */
  merged: Array<{ workspace_id: string; title: string | null; target: string; landed_at: string }>;
}

/** A held document that is not among the Project's present ones but can be brought back. */
export type WorkDocHeldAwayDto = Pick<WorkDocDocumentDto, 'note_id' | 'title' | 'slot_code' | 'superseded'>;

/** How many documents one release names at most; more are released in several. */
export const WORK_DOC_RELEASE_MAX = 200;

export interface WorkDocsStateDto {
  settings: WorkDocSettingsDto;
  can_write: boolean;
  documents: WorkDocDocumentDto[];
  directories: WorkDocDirectoryDto[];
  /** Null while nothing is recorded there, or when the viewer does not read `00` in full. */
  current: WorkDocCurrentDto | null;
  progress: WorkDocsProgressDto;
  missing_required: string[];
  entries: WorkDocEntryDto[];
  jobs: WorkDocJobDto[];
  /** The viewer's own backfills, latest first. */
  backfills: WorkDocBackfillDto[];
  /**
   * Documents only the viewer reads because they rest on the viewer's own mail or private content; others see them once
   * the viewer allows it. One deleted since is named too while a directory's or a group's name is kept back by it.
   * `restorable`: those of them in the trash or archived, which everybody reads in full once they are brought back.
   */
  held: { note_ids: string[]; restorable: WorkDocHeldAwayDto[]; mail: boolean; others_read_project: boolean };
  /** Documents of this Project the viewer does not read because someone else has not allowed what they rest on. */
  withheld_documents: number;
  /** The viewer's own live confidential marks in this Project. */
  confidential_marks: WorkDocConfidentialMarkDto[];
}

const projectInput = { project_id: id };

/** What asking for an organisation did. `deferred`: one is running; this request runs once right after it. */
export const WORK_DOC_CONSOLIDATE_OUTCOMES = ['queued', 'nothing_pending', 'already_active', 'deferred', ...WORK_DOC_PROVIDER_PROBLEMS, ...WORK_DOC_AGENT_PROBLEMS, 'disabled', 'cooling_down'] as const;
/** `already_active`: the person's own earlier backfill (`backfill_id`) or another background job of the Project is not finished. */
export const WORK_DOC_BACKFILL_OUTCOMES = ['queued', 'nothing_found', 'already_active', ...WORK_DOC_PROVIDER_PROBLEMS, ...WORK_DOC_AGENT_PROBLEMS, 'disabled'] as const;
/** `project`: conversations every Project reader read, into the Project documents. `own`: the requester's own conversations, kept as their private entries. */
export const WORK_DOC_BACKFILL_SCOPES = ['project', 'own'] as const;
/**
 * Where a person puts a confirmed text: an existing document, or a new one named `短词：说明`
 * (its number is assigned; `group_number` files it in an earlier stage). Omitted: the suggested place.
 */
export const WorkDocResolveTargetSchema = z.union([
  z.object({ note_id: id, section: z.string().trim().min(1).max(80).optional() }).strict(),
  z.object({ new_document_title: z.string().trim().min(2).max(200), group_number: groupNumber.optional() }).strict(),
]);
const isoTime = z.string().datetime({ offset: true });

export const PROJECT_WORK_DOCS_OPERATION_SCHEMAS = {
  'project.work_docs.settings.update': {
    input: z.object({
      ...projectInput,
      expected_revision: z.number().int().min(1),
      enabled: z.boolean().optional(),
      executor: WorkDocExecutorSchema.optional(),
      consolidation_provider_id: id.nullable().optional(),
      consolidation_model: z.string().trim().min(1).max(200).nullable().optional(),
      /** Closes a stage by hand. Never needed: the system closes it when the next one begins. */
      close_group: groupNumber.optional(),
    }).strict(),
    output: z.object({ id, project_id: id, space_id: id, revision: z.number().int(), enabled: z.boolean(), released_entries: z.number().int() }).strict(),
  },
  'project.work_docs.structure.ensure': {
    input: z.object(projectInput).strict(),
    output: z.object({ id, project_id: id, space_id: id, created: z.number().int(), restored: z.number().int(), folder_id: id }).strict(),
  },
  'project.work_docs.consolidate': {
    input: z.object(projectInput).strict(),
    output: z.object({ id, project_id: id, space_id: id, outcome: z.enum(WORK_DOC_CONSOLIDATE_OUTCOMES), job_id: id.nullable(), run_id: id.nullable() }).strict(),
  },
  'project.work_docs.backfill.request': {
    input: z.object({ ...projectInput, from: isoTime, to: isoTime, scope: z.enum(WORK_DOC_BACKFILL_SCOPES).optional() }).strict(),
    /** One request reads the whole range, batch by batch. `message_count` is all of it; `truncated_at` is always null. */
    output: z.object({ id, project_id: id, space_id: id, outcome: z.enum(WORK_DOC_BACKFILL_OUTCOMES), backfill_id: id.nullable(), job_id: id.nullable(), run_id: id.nullable(), message_count: z.number().int(), truncated_at: isoTime.nullable(), skipped_conversations: z.number().int() }).strict(),
  },
  'project.work_docs.backfill.cancel': {
    input: z.object({ ...projectInput, backfill_id: id }).strict(),
    output: z.object({ id, project_id: id, space_id: id, backfill_id: id, status: z.enum(WORK_DOC_BACKFILL_STATUSES) }).strict(),
  },
  /** Goes on where it stopped, on what organises the Project now: a new authorisation by the same person. */
  'project.work_docs.backfill.resume': {
    input: z.object({ ...projectInput, backfill_id: id }).strict(),
    output: z.object({ id, project_id: id, space_id: id, backfill_id: id, status: z.enum(WORK_DOC_BACKFILL_STATUSES), reason: z.enum(WORK_DOC_BACKFILL_REASONS).nullable() }).strict(),
  },
  'project.work_docs.entry.share': {
    input: z.object({ ...projectInput, entry_id: id, text: z.string().trim().min(4).max(400), confirm: z.literal(true) }).strict(),
    output: z.object({ id, project_id: id, space_id: id, entry_id: id, shared_entry_id: id, organisation: z.enum([...WORK_DOC_CONSOLIDATE_OUTCOMES, 'not_writer', 'project_inactive']) }).strict(),
  },
  'project.work_docs.entry.resolve': {
    input: z.object({ ...projectInput, entry_id: id, decision: z.enum(['apply', 'discard']), text: z.string().trim().min(1).max(4000).optional(), mode: z.enum(['append', 'replace']).optional(), target: WorkDocResolveTargetSchema.optional() }).strict(),
    /** `settled_entry_ids`: every entry this decision settled (an entry shares its suggestion with others). */
    output: z.object({ id, project_id: id, space_id: id, entry_id: id, status: z.enum(WORK_DOC_ENTRY_STATUSES), note_id: id.nullable(), note_version: z.number().int().nullable(), settled_entry_ids: z.array(id).optional() }).strict(),
  },
  'project.work_docs.document.deprecate': {
    input: z.object({ ...projectInput, note_id: id }).strict(),
    output: z.object({ id, project_id: id, space_id: id, note_id: id, slot_code: z.string(), title: z.string() }).strict(),
  },
  /** Lets every Project reader read the caller's held documents: those named, or all of them. */
  'project.work_docs.document.release': {
    input: z.object({ ...projectInput, note_ids: z.array(id).min(1).max(WORK_DOC_RELEASE_MAX).optional(), confirm: z.literal(true) }).strict(),
    output: z.object({ id, project_id: id, space_id: id, released: z.number().int() }).strict(),
  },
  'project.work_docs.confidential.lift': {
    input: z.object({ ...projectInput, mark_id: id }).strict(),
    output: z.object({ id, project_id: id, space_id: id, mark_id: id }).strict(),
  },
} as const;
export type ProjectWorkDocsOperationId = keyof typeof PROJECT_WORK_DOCS_OPERATION_SCHEMAS;

export const PROJECT_WORK_DOCS_OPERATION_TITLES: Record<ProjectWorkDocsOperationId, string> = {
  'project.work_docs.settings.update': 'Change Project work document settings',
  'project.work_docs.structure.ensure': 'Create the Project work document structure',
  'project.work_docs.consolidate': 'Organise captured changes into the Project work documents',
  'project.work_docs.backfill.request': 'Backfill Project work documents from earlier conversations',
  'project.work_docs.backfill.cancel': 'Stop a backfill of the Project work documents',
  'project.work_docs.backfill.resume': 'Resume a backfill of the Project work documents',
  'project.work_docs.entry.share': 'Share a confirmed private entry to the Project work documents',
  'project.work_docs.entry.resolve': 'Apply or discard a work document suggestion',
  'project.work_docs.document.deprecate': 'Mark a work document as deprecated',
  'project.work_docs.document.release': 'Let the Project read your held work documents',
  'project.work_docs.confidential.lift': 'Lift a confidential mark',
};

/** HTTP adapters: path params are authoritative targets. */
export const PROJECT_WORK_DOCS_ROUTES = [
  ['PATCH', '/api/v1/projects/:projectId/work-docs/settings', 'project.work_docs.settings.update'],
  ['POST', '/api/v1/projects/:projectId/work-docs/structure', 'project.work_docs.structure.ensure'],
  ['POST', '/api/v1/projects/:projectId/work-docs/consolidate', 'project.work_docs.consolidate'],
  ['POST', '/api/v1/projects/:projectId/work-docs/backfill', 'project.work_docs.backfill.request'],
  ['POST', '/api/v1/projects/:projectId/work-docs/backfills/:backfillId/cancel', 'project.work_docs.backfill.cancel'],
  ['POST', '/api/v1/projects/:projectId/work-docs/backfills/:backfillId/resume', 'project.work_docs.backfill.resume'],
  ['POST', '/api/v1/projects/:projectId/work-docs/entries/:entryId/share', 'project.work_docs.entry.share'],
  ['POST', '/api/v1/projects/:projectId/work-docs/entries/:entryId/resolve', 'project.work_docs.entry.resolve'],
  ['POST', '/api/v1/projects/:projectId/work-docs/documents/:noteId/deprecate', 'project.work_docs.document.deprecate'],
  ['POST', '/api/v1/projects/:projectId/work-docs/documents/release', 'project.work_docs.document.release'],
  ['POST', '/api/v1/projects/:projectId/work-docs/confidential/:markId/lift', 'project.work_docs.confidential.lift'],
] as const satisfies readonly (readonly [string, string, ProjectWorkDocsOperationId])[];
