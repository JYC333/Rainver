import {z} from 'zod';
import {MonitoringCategorySchema} from './monitoringStatus.js';
import {ScheduleSpecSchema} from './schedules.js';

/**
 * Agent schedule control (`.agent/architecture/SYSTEM_ACTIONS.md`, "Schedule control"): the writes that go with
 * `monitoring.status.list`. One target is a status item (`category` + `id` copied from that read); each category is
 * changed through its owning domain's own write path, authorization, budget and delivery. Only the person's own direct
 * turn may use them; a scheduled, delegated or Automation Run never can, so a schedule cannot raise its own authority.
 * Where others read the conversation only what every Project reader may already see can be addressed.
 */
const id=z.string().min(1).max(320);
const iso=z.string().datetime({offset:true});
export const ScheduleTargetSchema=z.object({
  category:MonitoringCategorySchema.describe('The item category from monitoring.status.list'),
  id:id.describe('The item id from monitoring.status.list; never composed'),
}).strict();

export const SchedulePreviewInputSchema=z.object({
  schedule:ScheduleSpecSchema,
  count:z.number().int().min(1).max(10).optional().describe('How many upcoming runs to list; default 5'),
}).strict();
/**
 * A Source processing rule runs with an Agent, and whoever changes or resumes a Project's rule becomes the person it runs
 * for (ADR 0039 §1), so that Agent must be one they may use. Omitted: the rule keeps its Agent when they may use it, else
 * the system Source processing Agent takes over and the result says so; another person's private Agent is never used,
 * named or kept. Only for that category, and never for a pause, which hands nothing over.
 */
const takeoverAgent=id.nullable().optional().describe("source_processing_rule only, when changing or resuming it: the Agent it runs with from now on, one this person may use (for example this conversation's Agent); null for the system Source processing Agent. Omitted: it keeps its Agent when this person may use it, otherwise the system Source processing Agent takes over and the result says so");
export const ScheduleUpdateInputSchema=ScheduleTargetSchema.extend({
  schedule:ScheduleSpecSchema.describe('The new time rule. It replaces the old one in place; nothing is paused, and scope, permissions, history and running work stay.'),
  agent_id:takeoverAgent,
}).strict();
export const ScheduleSetStatusInputSchema=ScheduleTargetSchema.extend({
  status:z.enum(['active','paused']).describe('paused stops future runs; active resumes at the next slot of its rule'),
  agent_id:takeoverAgent,
}).strict();
export const ScheduleRunNowInputSchema=ScheduleTargetSchema.extend({
  instruction:z.string().min(1).max(4000).optional().describe('Automation only: a one-off instruction for this run instead of its configured prompt'),
}).strict();
export const ScheduleCreateAutomationInputSchema=z.object({
  name:z.string().min(1).max(256),
  prompt:z.string().min(1).max(20_000).optional().describe('What the Agent does on each run (an Agent task). Give this or workflow, not both'),
  workflow:z.object({
    asset_key:z.string().trim().min(1).max(128).describe('The Workflow template key, or its exact display name'),
    input:z.record(z.unknown()).optional().describe('The Workflow input for each run'),
  }).strict().optional().describe('Run an approved Workflow the person may use instead of an Agent prompt; its approved version is pinned'),
  schedule:ScheduleSpecSchema.nullable().describe('When it runs; null for an Automation that runs only when started'),
  agent_id:z.string().min(1).max(64).optional().describe('The Agent that runs it; default this Agent'),
  in_project:z.boolean().optional().describe("Bind it to this conversation's Project (default true when there is one; required where others read)"),
}).strict();

export const ScheduleControlResultSchema=z.object({
  ok:z.literal(true),
  category:MonitoringCategorySchema,id,
  title:z.string().max(300).nullable(),
  status:z.string().max(40),
  /** Plain-language rule as stored, or how the kind is triggered when it has no clock of its own. */
  schedule_description:z.string().max(400).nullable(),
  next_run_at:iso.nullable(),
  upcoming:z.array(iso).max(10),
  run_request:z.object({job_id:z.string().max(64).nullable(),status:z.string().max(40)}).strict().nullable(),
  /**
   * A kind whose schedule only its owner's card changes (Gmail application updates, ADR 0034 §1a): the drafted owner-only
   * card. Nothing has changed yet; the current rule keeps running until the owner accepts.
   */
  confirmation:z.object({proposal_id:id,status:z.string().max(40)}).strict().nullable().optional(),
  /**
   * The change is beyond the resource owner's live Project offer (ADR 0039 §2, a Source offer): their private request
   * card, frozen at the target as it stands now. Nothing has changed yet; their approval applies it once, as this person;
   * declined or expired, nothing does.
   */
  owner_request:z.object({request_id:id,status:z.literal('pending')}).strict().nullable().optional(),
  explanation:z.string().max(1200),
}).strict();
export const SchedulePreviewResultSchema=z.object({
  ok:z.literal(true),
  schedule:ScheduleSpecSchema,
  schedule_description:z.string().max(400),
  upcoming:z.array(iso).max(10),
}).strict();
export type ScheduleControlResult=z.infer<typeof ScheduleControlResultSchema>;

/**
 * Where others read the conversation (a Project's mainline or a Room), the person's own items are never named to the
 * Agent. `schedule.request_own` drafts a request with the time rule instead: an owner-only card under the reply on
 * which that person alone chooses which of their own items it applies to and confirms it (`schedule.request.options`,
 * `schedule.request.choose`, then the card's accept). The Agent reads back only the request's state
 * (`schedule.request_status`), never which item.
 */
export const SCHEDULE_REQUEST_ACTIONS=['update','set_status','run_now'] as const;
export const ScheduleRequestOwnInputSchema=z.object({
  action:z.enum(SCHEDULE_REQUEST_ACTIONS).describe('update: give it this time rule; set_status: pause or resume it; run_now: run it once now'),
  schedule:ScheduleSpecSchema.optional().describe('For update: the new time rule'),
  status:z.enum(['active','paused']).optional().describe('For set_status'),
  kind:MonitoringCategorySchema.optional().describe('The kind of item the person named, if they did (for example gmail_digest for their Gmail summary); narrows the choice on their card'),
  request_text:z.string().trim().min(1).max(300).describe("The person's request in their words, shown on their card"),
}).strict();
export const SCHEDULE_REQUEST_STATES=['pending','applied','declined','expired'] as const;
export const ScheduleRequestResultSchema=z.object({
  ok:z.literal(true),
  request_id:id,
  state:z.enum(SCHEDULE_REQUEST_STATES),
  /** The requested rule only (what the person said here), never the chosen item's. */
  schedule_description:z.string().max(400).nullable(),
  upcoming:z.array(iso).max(10),
  explanation:z.string().max(1200),
}).strict();
export const ScheduleRequestStatusInputSchema=z.object({request_id:id.describe('The request_id schedule.request_own returned')}).strict();
export type ScheduleRequestResult=z.infer<typeof ScheduleRequestResultSchema>;

/** The `schedule_request` owner-only proposal payload. `choice` is set on the card by its owner, never by the Agent. */
export const ScheduleRequestProposalPayloadSchema=z.object({
  proposal_type:z.literal('schedule_request'),action_id:z.literal('schedule.request_own'),
  action:z.enum(SCHEDULE_REQUEST_ACTIONS),
  schedule:ScheduleSpecSchema.nullable(),
  status:z.enum(['active','paused']).nullable(),
  kind:MonitoringCategorySchema.nullable(),
  request_text:z.string().max(300),
  project_id:id,
  session_id:id.nullable(),
  choice:ScheduleTargetSchema.nullable(),
}).strict();
export type ScheduleRequestProposalPayload=z.infer<typeof ScheduleRequestProposalPayloadSchema>;

export const ScheduleRequestOptionsInputSchema=z.object({proposal_id:id}).strict();
export const ScheduleRequestChooseInputSchema=z.object({proposal_id:id,category:MonitoringCategorySchema,id}).strict();
/** What the card's owner chooses among: their own items of the kinds that take the request, read live, only for them. */
export const ScheduleRequestOptionsSchema=z.object({
  proposal_id:id,
  /** Still pending and decidable on the card. */
  applies:z.boolean(),
  action:z.enum(SCHEDULE_REQUEST_ACTIONS),
  schedule_description:z.string().max(400).nullable(),
  choices:z.array(z.object({
    category:MonitoringCategorySchema,id,
    title:z.string().max(300).nullable(),
    state:z.string().max(40),
    cadence:z.string().max(400).nullable(),
    next_run_at:iso.nullable(),
    selected:z.boolean(),
  }).strict()).max(100),
  /** Some of their items could not be read now, or more exist than are listed. */
  incomplete:z.boolean(),
  summary:z.string().max(2000).nullable(),
  card_revision:z.string().max(200).nullable(),
}).strict();
export type ScheduleRequestOptions=z.infer<typeof ScheduleRequestOptionsSchema>;
/** The owner's saved choice; the card is redrawn and accepting names this revision. */
export const ScheduleRequestChosenSchema=z.object({
  proposal_id:id,choice:ScheduleTargetSchema,
  summary:z.string().max(2000).nullable(),
  card_revision:z.string().max(200),
}).strict();
export type ScheduleRequestChosen=z.infer<typeof ScheduleRequestChosenSchema>;

export const SCHEDULE_REQUEST_OPERATION_SCHEMAS={
  'schedule.request_own':{input:ScheduleRequestOwnInputSchema,output:ScheduleRequestResultSchema},
  'schedule.request_status':{input:ScheduleRequestStatusInputSchema,output:ScheduleRequestResultSchema},
  'schedule.request.options':{input:ScheduleRequestOptionsInputSchema,output:ScheduleRequestOptionsSchema},
  'schedule.request.choose':{input:ScheduleRequestChooseInputSchema,output:ScheduleRequestChosenSchema},
} as const;
export type ScheduleRequestOperationId=keyof typeof SCHEDULE_REQUEST_OPERATION_SCHEMAS;

export const SCHEDULE_OPERATION_SCHEMAS={
  'schedule.preview':{input:SchedulePreviewInputSchema,output:SchedulePreviewResultSchema},
  'schedule.update':{input:ScheduleUpdateInputSchema,output:ScheduleControlResultSchema},
  'schedule.set_status':{input:ScheduleSetStatusInputSchema,output:ScheduleControlResultSchema},
  'schedule.run_now':{input:ScheduleRunNowInputSchema,output:ScheduleControlResultSchema},
  'schedule.create_automation':{input:ScheduleCreateAutomationInputSchema,output:ScheduleControlResultSchema},
} as const;
export type ScheduleOperationId=keyof typeof SCHEDULE_OPERATION_SCHEMAS;

/**
 * `work.center.control` (HTTP, the signed-in person): the automation center's one control for any listed item — the same
 * domain adapters and the same work decision as `schedule.*` (ADR 0040), so a page and a conversation act alike. Copy
 * `category` and `id` from `monitoring.status.mine`.
 */
export const WorkCenterControlInputSchema=z.object({
  category:MonitoringCategorySchema,id,
  operation:z.enum(['reschedule','pause','resume','check_now']),
  schedule:ScheduleSpecSchema.optional().describe('For reschedule: the new time rule, replacing the old one in place.'),
}).strict().superRefine((value,ctx)=>{
  if(value.operation==='reschedule'&&!value.schedule)ctx.addIssue({code:'custom',path:['schedule'],message:'reschedule needs schedule'});
  if(value.operation!=='reschedule'&&value.schedule)ctx.addIssue({code:'custom',path:['schedule'],message:'schedule only goes with reschedule'});
});
export type WorkCenterControlInput=z.infer<typeof WorkCenterControlInputSchema>;
export const WORK_CENTER_OPERATION_SCHEMAS={
  'work.center.control':{input:WorkCenterControlInputSchema,output:ScheduleControlResultSchema},
} as const;
