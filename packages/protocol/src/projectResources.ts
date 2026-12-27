import { z } from "zod";
import { GmailApplicationFallbackCheckSchema, GmailApplicationUpdateEffectSchema } from "./gmail.js";

/**
 * Project resource grants (ADR 0039 §2): a person's explicit offer of one of their own connected resources to a
 * Project, with its scope. Within the scope any Project writer it covers sets up tasks on it without asking the owner
 * again; outside it the original request is sent to the owner, and continues once they approve.
 */
const id = z.string().trim().min(1).max(36);

export const PROJECT_RESOURCE_KINDS = ["gmail_mailbox", "source_connection"] as const;
export const ProjectResourceKindSchema = z.enum(PROJECT_RESOURCE_KINDS);
export type ProjectResourceKind = z.infer<typeof ProjectResourceKindSchema>;

export const PROJECT_RESOURCE_PURPOSES = ["application_update", "project_topic", "project_monitoring", "processing_rule"] as const;
export const ProjectResourcePurposeSchema = z.enum(PROJECT_RESOURCE_PURPOSES);
export type ProjectResourcePurpose = z.infer<typeof ProjectResourcePurposeSchema>;

/**
 * What each kind can be offered for. A Source offered to its Project serves Project topics (`project_topic`), Project
 * information monitoring (`project_monitoring`) and processing rules (`processing_rule`): each purpose is offered
 * explicitly — an offer for topics covers no monitoring or rule, and nothing adds a purpose but its owner's change.
 */
export const PROJECT_RESOURCE_KIND_PURPOSES: Record<ProjectResourceKind, readonly ProjectResourcePurpose[]> = {
  gmail_mailbox: ["application_update"],
  source_connection: ["project_topic", "project_monitoring", "processing_rule"],
};
/** The purposes a new offer of each kind defaults to when none are named (the UI's preselection). */
export const PROJECT_RESOURCE_DEFAULT_PURPOSES: Record<ProjectResourceKind, readonly ProjectResourcePurpose[]> = {
  gmail_mailbox: ["application_update"],
  source_connection: ["project_topic"],
};
export const PROJECT_TOPIC_OUTPUTS = ["project_items"] as const;
/** A monitoring's output: its candidates assessed and recommended to the Project (and the Project digest). */
export const PROJECT_MONITORING_OUTPUTS = ["project_recommendations"] as const;
/** A processing rule's outputs: the actions it may take on the Source's items (`actions_json`). */
export const PROCESSING_RULE_OUTPUTS = ["batch_digest", "per_item_summary", "extract_evidence", "create_proposals", "mark_items"] as const;
/** Every output a Source offer can be limited to, by purpose. */
export const PROJECT_SOURCE_PURPOSE_OUTPUTS: Record<"project_topic" | "project_monitoring" | "processing_rule", readonly string[]> = {
  project_topic: PROJECT_TOPIC_OUTPUTS, project_monitoring: PROJECT_MONITORING_OUTPUTS, processing_rule: PROCESSING_RULE_OUTPUTS,
};
export const PROJECT_SOURCE_OUTPUTS: readonly string[] = [...PROJECT_TOPIC_OUTPUTS, ...PROJECT_MONITORING_OUTPUTS, ...PROCESSING_RULE_OUTPUTS];

/** `current`: the Project's writers now (listed); `future`: every current and later writer; `selected`: only the people named. */
export const ProjectResourceMemberScopeSchema = z.enum(["current", "future", "selected"]);
export type ProjectResourceMemberScope = z.infer<typeof ProjectResourceMemberScopeSchema>;

export const ProjectResourceReadScopeSchema = z.object({
  mail: z.enum(["inbox", "inbox_and_sent"]).optional().describe("Gmail: which mail its tasks cover (default inbox and sent)."),
  source_channel_ids: z.array(id).min(1).max(50).optional().describe("Source: only these collections of the Source (default all)."),
}).strict();
export type ProjectResourceReadScope = z.infer<typeof ProjectResourceReadScopeSchema>;

const outputName = z.string().trim().regex(/^[a-z_]{1,32}$/);
export const ProjectResourceGrantLimitsSchema = z.object({
  purposes: z.array(ProjectResourcePurposeSchema).min(1).max(4),
  member_scope: ProjectResourceMemberScopeSchema.default("current"),
  member_user_ids: z.array(id).min(1).max(200).optional().describe("Only with member_scope selected: the Project writers it covers."),
  task_ids: z.array(id).min(1).max(50).nullable().optional().describe("Only for these Project board Tasks; omit for any of the Project's work."),
  read_scope: ProjectResourceReadScopeSchema.default({}),
  outputs: z.array(outputName).min(1).max(16).nullable().optional().describe("Gmail: the application facts its tasks may record; omit for the standard ones. Source: what its tasks may produce (project_items for topics, project_recommendations for monitoring, a processing rule's actions batch_digest, per_item_summary, extract_evidence, create_proposals, mark_items); omit for all of its purposes' outputs."),
  max_tasks: z.number().int().min(1).max(100).nullable().optional(),
  max_runs_per_day: z.number().int().min(1).max(1000).nullable().optional(),
  expires_at: z.string().datetime({ offset: true }).nullable().optional(),
}).strict();
export type ProjectResourceGrantLimits = z.infer<typeof ProjectResourceGrantLimitsSchema>;

export const ProjectResourceGrantStatusSchema = z.enum(["active", "revoked", "expired", "ended"]);

/** A grant as the Project reads it: never an address, credential, query or mail. The owner also sees the resource label. */
export const ProjectResourceGrantSchema = z.object({
  grant_id: id, project_id: id, owner_user_id: id, owner_name: z.string().max(200).nullable(), mine: z.boolean(),
  resource_kind: ProjectResourceKindSchema, resource_id: id, resource_label: z.string().max(200),
  purposes: z.array(ProjectResourcePurposeSchema), member_scope: ProjectResourceMemberScopeSchema,
  /** Only the Tasks the reader reads; `hidden_task_count` more are named that they cannot see (never their ids or titles). */
  member_user_ids: z.array(id).nullable(), task_ids: z.array(id).nullable(), hidden_task_count: z.number().int().min(0), read_scope: ProjectResourceReadScopeSchema,
  outputs: z.array(z.string()).nullable(), max_tasks: z.number().int().nullable(), max_runs_per_day: z.number().int().nullable(),
  expires_at: z.string().nullable(), status: ProjectResourceGrantStatusSchema, end_reason: z.string().nullable(),
  revision: z.number().int(), created_at: z.string(), updated_at: z.string(),
  /** Whether the reader may use it now (a writer it covers), and why not. */
  can_use: z.boolean(), unavailable_reason: z.string().nullable(),
  tasks_in_use: z.number().int(), runs_last_day: z.number().int(),
  execution_label: z.string().max(400).nullable(),
  /** Gmail: the Agent the owner allowed to process the original mail (every task on the offer runs only with it). */
  execution_agent_id: id.nullable().optional(),
}).strict();
export type ProjectResourceGrant = z.infer<typeof ProjectResourceGrantSchema>;

export const ProjectResourceGrantEventSchema = z.object({
  event: z.string(), code: z.string().nullable(), actor_user_id: z.string().nullable(), actor_name: z.string().nullable(),
  grant_id: z.string().nullable(), use_id: z.string().nullable(), created_at: z.string(),
}).strict();

/** One resource the caller owns and may offer to the Project (the owner's own list only). */
export const ProjectResourceOptionSchema = z.object({
  resource_kind: ProjectResourceKindSchema, resource_id: id, label: z.string().max(200), purposes: z.array(ProjectResourcePurposeSchema),
  available: z.boolean(), reason: z.string().nullable(), granted_grant_id: id.nullable(),
  channels: z.array(z.object({ id, label: z.string().max(200) })).max(50),
  /**
   * Gmail: the owner's Agents (of this Project, or its Assistant) that can process the original mail of tasks on this offer
   * now, each with the model it would run; an offer may name one (`execution_agent_id`), else the first is used.
   */
  execution_choices: z.array(z.object({ agent_id: id, label: z.string().max(400) }).strict()).max(50).optional(),
}).strict();
export type ProjectResourceOption = z.infer<typeof ProjectResourceOptionSchema>;

/** A request beyond a grant, as its requester and the resource owner read it (never another person's). */
export const ProjectResourceRequestSchema = z.object({
  request_id: id, resource_kind: ProjectResourceKindSchema, owner_user_id: id, owner_name: z.string().max(200).nullable(),
  requested_by_user_id: id, requester_name: z.string().max(200).nullable(), to_me: z.boolean(),
  exceeded: z.array(z.string()), status: z.enum(["pending", "approved", "declined", "expired"]), created_at: z.string(),
  /** Approved: the Gmail application automation it set up. */
  digest_id: id.nullable(),
  /** A Project topic's request: the requester's topic (approved or not; every Project reader reads the topic itself). */
  goal_id: id.nullable(),
  /** Approved: the monitoring or processing rule it set up (null otherwise). */
  monitoring_id: id.nullable().optional(), rule_id: id.nullable().optional(),
}).strict();
export type ProjectResourceRequest = z.infer<typeof ProjectResourceRequestSchema>;

export const ProjectResourceGrantListInputSchema = z.object({ project_id: id, include_options: z.boolean().optional(), include_ended: z.boolean().optional() }).strict();
export const ProjectResourceGrantListOutputSchema = z.object({
  /** Content-free routing help for the direct Agent turn only. A read delegation cannot start an automation. */
  project_gmail: z.object({
    project_id: id, delegated_read: z.boolean(), shared_updates: z.boolean(), push_configured: z.boolean(), has_offer: z.boolean(), next_step: z.string().max(1000),
  }).strict().optional(),
  grants: z.array(ProjectResourceGrantSchema), options: z.array(ProjectResourceOptionSchema),
  events: z.array(ProjectResourceGrantEventSchema), requests: z.array(ProjectResourceRequestSchema), can_write: z.boolean(),
  /** With `include_options`: the Project's other writers now, whom an offer can name (`member_scope` selected). */
  writers: z.array(z.object({ user_id: id, name: z.string().max(200) }).strict()).max(200),
  /** With `include_options`: the Project's board Tasks the reader reads (newest first), which an offer can be limited to. */
  tasks: z.array(z.object({ task_id: id, title: z.string().max(300), status: z.string().max(32) }).strict()).max(200),
}).strict();
export type ProjectResourceGrantList = z.infer<typeof ProjectResourceGrantListOutputSchema>;

export const ProjectResourceGrantSaveInputSchema = ProjectResourceGrantLimitsSchema.extend({
  project_id: id, resource_kind: ProjectResourceKindSchema, resource_id: id,
  /** An edit of the live grant names it and the revision it was drafted against. */
  grant_id: id.optional(), expected_revision: z.number().int().min(0).optional(),
  /**
   * Gmail: the one Agent (from the option's `execution_choices`) allowed to process the original mail, with the model it
   * runs now. Omitted: a new offer uses the first available; an edit keeps the Agent and model it has.
   */
  execution_agent_id: id.optional(),
}).strict();
export const ProjectResourceGrantSaveOutputSchema = z.object({ grant: ProjectResourceGrantSchema, created: z.boolean() }).strict();
export const ProjectResourceGrantRevokeInputSchema = z.object({ project_id: id, grant_id: id }).strict();
export const ProjectResourceGrantRevokeOutputSchema = z.object({ grant_id: id, status: ProjectResourceGrantStatusSchema, tasks_ended: z.number().int() }).strict();

/** The Agent's draft of the owner's card (owner's own turn in a conversation of the Project). */
export const ProjectResourceGrantProposeInputSchema = ProjectResourceGrantLimitsSchema.extend({
  resource_kind: ProjectResourceKindSchema,
  resource_id: id.optional().describe("The resource to offer; omit when the person has exactly one of that kind (their Gmail mailbox, or one Source of this Project)."),
}).strict();
export const ProjectResourceGrantProposeOutputSchema = z.object({
  ok: z.literal(true), state: z.enum(["pending", "already_granted"]), proposal_id: id.nullable(), explanation: z.string().max(1200),
}).strict();
export const ProjectResourceGrantProposalPayloadSchema = ProjectResourceGrantLimitsSchema.extend({
  proposal_type: z.literal("project_resource_grant"), action_id: z.literal("project.resource_grant.propose"),
  project_id: id, resource_kind: ProjectResourceKindSchema, resource_id: id, resource_generation: z.number().int().min(0),
  replaces_grant_id: id.nullable(), replaces_revision: z.number().int().min(0).nullable(),
}).strict();
export type ProjectResourceGrantProposalPayload = z.infer<typeof ProjectResourceGrantProposalPayloadSchema>;

/**
 * The Agent's draft of the owner's card revoking their own offer (owner's own turn in a conversation of the Project).
 * Only the resource owner can stop offering it; the card is theirs alone and nothing ends until they accept it.
 */
export const ProjectResourceGrantProposeRevokeInputSchema = z.object({
  grant_id: id.optional().describe("The person's own offer to stop (project.resource_grant.list, mine); omit when they have exactly one in this Project (of resource_kind, when given)."),
  resource_kind: ProjectResourceKindSchema.optional(),
}).strict();
export const ProjectResourceGrantProposeRevokeOutputSchema = z.object({
  ok: z.literal(true), state: z.enum(["pending", "not_granted"]), proposal_id: id.nullable(), explanation: z.string().max(1200),
}).strict();
export const ProjectResourceGrantRevokeProposalPayloadSchema = z.object({
  proposal_type: z.literal("project_resource_grant_revoke"), action_id: z.literal("project.resource_grant.propose_revoke"),
  project_id: id, grant_id: id, resource_kind: ProjectResourceKindSchema,
}).strict();
export type ProjectResourceGrantRevokeProposalPayload = z.infer<typeof ProjectResourceGrantRevokeProposalPayloadSchema>;

/** Why a request was outside the grant's scope (fixed codes; the owner's card names each). */
export const PROJECT_RESOURCE_EXCEEDED = ["no_grant", "member", "task", "purpose", "output", "read_scope", "max_tasks", "expired"] as const;
export const ProjectResourceExceededSchema = z.enum(PROJECT_RESOURCE_EXCEEDED);
export type ProjectResourceExceeded = z.infer<typeof ProjectResourceExceededSchema>;

/** The frozen original operation an out-of-scope request carries to the resource owner. */
export const ProjectResourceOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("gmail_application_update.create"),
    effects: z.array(GmailApplicationUpdateEffectSchema).min(1).max(9),
    fallback_check: GmailApplicationFallbackCheckSchema.nullable(),
    /** Where its structured results are posted; null: nowhere (results are recorded in the Project all the same). */
    notice_session_id: id.nullable(),
    include_sent: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("gmail_application_update.change"),
    /**
     * An editor's change of one Project rule beyond its offer (ADR 0040 §6): exactly these facts and sent-mail coverage,
     * applied once, only to the rule version it was asked about (`expected_version`): a later change wins and nothing is applied.
     */
    digest_id: id, expected_version: id,
    effects: z.array(GmailApplicationUpdateEffectSchema).min(1).max(9),
    include_sent: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("project_monitoring.propose"),
    /** The requester's frozen `project.monitoring.propose` input; on approval it is drafted as theirs, for the Project owner's own approval. */
    input: z.record(z.unknown()),
    source_channel_id: id,
  }).strict(),
  z.object({
    kind: z.literal("source_processing_rule.create"),
    /** The requester's frozen rule; on approval it is created as theirs on this collection. */
    rule: z.record(z.unknown()),
    source_channel_id: id,
  }).strict(),
  z.object({
    kind: z.literal("project_monitoring.details"),
    /** The requester's in-place retime of one monitoring (`project.monitoring.details.update`), frozen at its active version. */
    monitoring_id: id, expected_version_id: id, input: z.record(z.unknown()), source_channel_id: id,
  }).strict(),
  z.object({
    kind: z.literal("project_monitoring.resume"),
    /** Turning one paused monitoring back on, at the active version it was asked for; it then runs as the requester. */
    monitoring_id: id, expected_version_id: id, source_channel_id: id,
  }).strict(),
  z.object({
    kind: z.literal("source_processing_rule.update"),
    /** The requester's change (or resume) of one rule, frozen at its configuration then (`expected_config_sha256`). */
    rule_id: id, expected_config_sha256: z.string().trim().min(1).max(128), changes: z.record(z.unknown()), source_channel_id: id,
  }).strict(),
  z.object({
    kind: z.literal("source_goal.bind"),
    /** The requester's own Project topic and the exact plan version they confirmed following. */
    goal_id: id, version_id: id,
    /** Their follow confirmation the approval continues (its idempotency key): a later confirmation is not continued. */
    follow_key: z.string().trim().min(1).max(200),
    /** The collections of the Source that plan binds. */
    source_channel_ids: z.array(id).min(1).max(50),
  }).strict(),
]);
export type ProjectResourceOperation = z.infer<typeof ProjectResourceOperationSchema>;

export const ProjectResourceRequestProposalPayloadSchema = z.object({
  proposal_type: z.literal("project_resource_request"), action_id: z.string().max(128),
  project_id: id, resource_kind: ProjectResourceKindSchema, resource_id: id, resource_generation: z.number().int().min(0),
  purpose: ProjectResourcePurposeSchema, grant_id: id.nullable(), requested_by_user_id: id, board_task_id: id.nullable(),
  exceeded: z.array(ProjectResourceExceededSchema).min(1), operation: ProjectResourceOperationSchema,
  /**
   * The offer's revision when the request was made (`grant_id` set): an approval lands only on that same offer as it was —
   * revoked, expired, narrowed or otherwise changed since, nothing is applied and the requester asks again. Required for
   * a Gmail mailbox with `grant_id` (one without is never created, listed as waiting or approved); a Source request does
   * not record it, since narrowing a live Source offer leaves an approved request approved (ADR 0039 §2).
   */
  grant_revision: z.number().int().min(0).optional(),
}).strict();
export type ProjectResourceRequestProposalPayload = z.infer<typeof ProjectResourceRequestProposalPayloadSchema>;

// ---------------------------------------------------------------------------
// Gmail application updates set up by a Project writer under the mailbox owner's grant
// ---------------------------------------------------------------------------

export const GmailProjectApplicationCreateInputSchema = z.object({
  project_id: id,
  grant_id: id.optional().describe("The mailbox owner's grant to this Project (project.resource_grant.list); omit when exactly one Gmail grant covers you."),
  effects: z.array(GmailApplicationUpdateEffectSchema).min(1).max(9).optional().describe("Which facts it records; omit for what the grant allows."),
  fallback_check: GmailApplicationFallbackCheckSchema.optional(),
  include_sent: z.boolean().optional().describe("Also cover sent mail (the grant must allow it). Default: whatever the grant allows."),
  task_id: id.optional().describe("The Project board Task this serves, required when the grant is limited to Tasks."),
  notice_session_id: id.optional().describe("A Room or the mainline of this Project where its results are posted (default the Project mainline)."),
}).strict();
export const GmailProjectApplicationCreateOutputSchema = z.object({
  state: z.enum(["created", "requested"]), project_id: id, digest_id: id.nullable(), request_id: id.nullable(),
  exceeded: z.array(ProjectResourceExceededSchema), explanation: z.string().max(1200),
}).strict();
export type GmailProjectApplicationCreateOutput = z.infer<typeof GmailProjectApplicationCreateOutputSchema>;

/**
 * An editor changes which facts one Project rule records, or whether it also covers sent mail (ADR 0040 §6). Within the
 * offer it stands on, the rule's new version applies at once; beyond it, only the difference goes to the mailbox owner and
 * the current version keeps running until they approve. Schedule, pause and stop have their own commands.
 */
export const GmailProjectApplicationChangeInputSchema = z.object({
  project_id: id, digest_id: id,
  effects: z.array(GmailApplicationUpdateEffectSchema).min(1).max(9).optional().describe("Which facts it records from now on; omit to keep them."),
  include_sent: z.boolean().optional().describe("Also cover sent mail from now on (the offer must allow it to apply at once); omit to keep it."),
}).strict();
export const GmailProjectApplicationChangeOutputSchema = z.object({
  state: z.enum(["changed", "unchanged", "requested"]), project_id: id, digest_id: id, request_id: id.nullable(),
  exceeded: z.array(ProjectResourceExceededSchema), explanation: z.string().max(1200),
}).strict();
export type GmailProjectApplicationChangeOutput = z.infer<typeof GmailProjectApplicationChangeOutputSchema>;

export const PROJECT_RESOURCE_OPERATION_SCHEMAS = {
  "project.resource_grant.list": { input: ProjectResourceGrantListInputSchema, output: ProjectResourceGrantListOutputSchema },
  "project.resource_grant.save": { input: ProjectResourceGrantSaveInputSchema, output: ProjectResourceGrantSaveOutputSchema },
  "project.resource_grant.revoke": { input: ProjectResourceGrantRevokeInputSchema, output: ProjectResourceGrantRevokeOutputSchema },
  "project.resource_grant.propose": { input: ProjectResourceGrantProposeInputSchema, output: ProjectResourceGrantProposeOutputSchema },
  "project.resource_grant.propose_revoke": { input: ProjectResourceGrantProposeRevokeInputSchema, output: ProjectResourceGrantProposeRevokeOutputSchema },
  "source.gmail.application_updates.project_create": { input: GmailProjectApplicationCreateInputSchema, output: GmailProjectApplicationCreateOutputSchema },
  "source.gmail.application_updates.project_change": { input: GmailProjectApplicationChangeInputSchema, output: GmailProjectApplicationChangeOutputSchema },
} as const;
