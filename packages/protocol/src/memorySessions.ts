/**
 * Memory + sessions contracts.
 *
 * Schemas only. These contracts describe public wire shapes. They do not create
 * route handlers or move authority.
 */

import { z } from "zod";
import { ConversationAccountModelsSchema } from "./conversationAccounts.js";
import { ConversationGitSnapshotSchema } from "./conversationExecution.js";
import { IdSchema, ISODateTimeSchema, SecretResponseGuards } from "./common.js";
import { RuntimeSessionConfigOptionSchema, RuntimeSessionConfigSelectionSchema } from "./hosts.js";
import { TraceSafeJsonSchema } from "./runOrchestration.js";
import {
  ConversationInputPartSchema,
  ConversationInputPartsSchema,
} from "./conversationInput.js";
import { ConversationInputResourceMessagePartSchema } from "./conversationInputResources.js";
import { RoomDiscussionNoticeSchema } from "./roomDiscussions.js";
import { SensitiveReadProvenanceSchema, SourceFactsProvenanceSchema } from "./threadReferences.js";
import { TurnOutputRefSchema } from "./turnParts.js";

const JsonObjectSchema = z.record(z.unknown());
const TraceSafeObjectSchema = TraceSafeJsonSchema.refine(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value),
  "Expected trace-safe object",
);

export const SessionOutSchema = z
  .object({
    id: IdSchema,
    space_id: IdSchema,
    user_id: IdSchema.nullish(),
    project_folder_id: IdSchema.nullish(),
    project_id: IdSchema.nullish(),
    room_id: IdSchema.nullish(),
    notebook_chat: z.literal(true).optional(),
    /** Direct-conversation list only: the Agent that conversation is held with, if any. */
    agent_id: IdSchema.nullish(),
    title: z.string().nullish(),
    status: z.string(),
    created_at: ISODateTimeSchema,
    updated_at: ISODateTimeSchema,
    ...SecretResponseGuards,
  })
  .passthrough();
export type SessionOut = z.infer<typeof SessionOutSchema>;

/**
 * What a message carries besides its text.
 *
 * `room_display` is the discriminator: it says what kind of thing the row is
 * in a transcript, and each kind carries its own fields. A row without it is
 * ordinary conversation — a person speaking or an Agent replying.
 *
 * The Run a message belongs to is NOT here: it is `messages.run_id`, a column
 * with a foreign key. `run_ids` below is the different, plural case — one
 * dispatched Room message that fanned out to several Agents, each with its
 * own Run.
 */

export const ActionPreviewSchema = z.object({
  action_id: z.string(),
  tool_call_id: z.string().nullish(),
  status: z.enum(["proposed", "auto_applied", "completed", "failed", "rejected"]),
  proposal_id: IdSchema.nullish(),
  proposal_type: z.string().nullish(),
  title: z.string().nullish(),
  summary: z.string().nullish(),
  risk_level: z.string().nullish(),
  scope: JsonObjectSchema.nullish(),
  /**
   * Set when exactly one person may decide this, by identity rather than by
   * role — an Agent's persona, which only its owner decides
   * ([ADR 0003](../../../.agent/decisions/0003-memory-proposal-flow.md) §5).
   * The card is rendered for that person and for nobody else: a member who
   * asked for the change cannot accept it, and buttons that refuse are worse
   * than no card.
   */
  decidable_by_user_id: IdSchema.nullish(),
}).strict();
export type MessageActionPreview = z.infer<typeof ActionPreviewSchema>;

/** Fields any message may carry, whatever its display kind. */
const CommonMessageMetadata = {
  /** The Room this conversation belongs to, denormalized for the client. */
  room_id: IdSchema.nullish(),
  /** Inside a discussion: the wave this message belongs to (the person's message is 0). */
  wave: z.number().int().nonnegative().nullish(),
  /** The Manager's closing turn of a discussion, and its reply. */
  discussion_closing: z.boolean().nullish(),
  /** The Task group a dispatch created. */
  task_group_id: IdSchema.nullish(),
  /** One dispatch, several recipient Agents, one Run each. */
  run_ids: z.array(IdSchema).nullish(),
  /** Additional Runs created by an explicit retry of this message. */
  retry_run_ids: z.array(IdSchema).nullish(),
  /** Earlier Runs replaced by an explicit retry and no longer shown on the dispatching message. */
  retry_superseded_run_ids: z.array(IdSchema).nullish(),
  /** An Agent reply replaced by retry; retained for audit but hidden from the human transcript. */
  retry_superseded: z.boolean().nullish(),
  /** The replacement Runs that caused this reply to leave the visible transcript. */
  retry_replacement_run_ids: z.array(IdSchema).nullish(),
  /** Runs a Manager delegated while answering this message, shown live as their own turns. */
  delegated_run_ids: z.array(IdSchema).nullish(),
  recipient_run_ids: z.array(IdSchema).nullish(),
  /** The producing Run's terminal status, for an Agent reply. */
  status: z.string().nullish(),
  /**
   * An Agent reply's producing launch, as the opaque `output_ref` a turn's
   * text carries (never the launch nonce): its `/__run_output__/` links name
   * that launch's files. Absent on replies saved before it was recorded.
   */
  output_ref: TurnOutputRefSchema.nullish(),
  error_code: z.string().nullish(),
  /** Why a paused turn needs a person: a decision, or an authorization. */
  attention_kind: z.enum(["run_decision", "authorization"]).nullish(),
  /**
   * An Agent reply that is a question for the person: the runtime asked one
   * of its own mid-turn and the turn ended on it. The turn is complete; the answer is the person's next message.
   */
  awaiting_answer: z.boolean().nullish(),
  authorization_request_id: IdSchema.nullish(),
  artifact_refs: z.array(IdSchema).nullish(),
  action_previews: z.array(ActionPreviewSchema).nullish(),
  assistant_message_id: IdSchema.nullish(),
  /** Notebook chat: the reply reports a failed Run rather than an answer. */
  error: z.boolean().nullish(),
  /** Notebook chat: the note this reply edited, and whether it conflicted. */
  notebook_review: z.literal(true).optional(),
  notebook_edit: z.object({
    note_id: IdSchema,
    version: z.number().int(),
    conflict: z.boolean(),
  }).nullish(),
};

/** A person speaking, or an Agent replying. The default. */
export const ConversationMessageMetadataSchema = z.object({
  /** The server's own record of a failed turn, not a reply (RUN_NOTICE_KEY in runNotices.ts). */
  run_notice: z.literal("failed").optional(),
  /** An answer an Agent gave before its turn was over; the Run's own reply is a later message. */
  interim_run_id: IdSchema.optional(),
  gmail_result: z.literal(true).optional(),
  gmail_digest: z.object({ digest_id: IdSchema, delivery_id: IdSchema, kind: z.enum(["daily", "rule", "application"]) }).strict().optional(),
  shared_from: z.enum(["private_gmail_summary", "private_assistant_excerpt"]).optional(),
  /** Shared Gmail text: the source Project and the source Run's sensitive reads, which this conversation's later Runs inherit. */
  source_project_id: IdSchema.optional(),
  sensitive_reads: SensitiveReadProvenanceSchema.optional(),
  /** `2`: `sensitive_reads` lists every read with its real owner; shared text without it cannot be verified. */
  sensitive_reads_version: z.literal(2).optional(),
  /** Shared Gmail text: its source conversation's other source facts, which this conversation's later Runs inherit too. */
  source_facts: SourceFactsProvenanceSchema.optional(),
  /**
   * `2`: `source_facts` is complete; shared text with `1` or without it also counts its sender's private content.
   * These provenance keys are the server's inheritance record: stored with the text, never returned by a message read.
   */
  source_facts_version: z.union([z.literal(1), z.literal(2)]).optional(),
  source_goal_message_key:z.string().max(128).nullish(),
  source_goal_dispatch_pending:z.boolean().nullish(),
  source_goal_paused_request:z.boolean().nullish(),
  source_goal_search_path:z.enum(['agent','api']).optional(),
  source_goal_session_config:z.array(RuntimeSessionConfigSelectionSchema).max(32).nullish(),
  source_goal_cycle:z.number().int().nonnegative().nullish(),
  source_goal_dispatch_failed:z.boolean().nullish(),
  source_goal_dispatch_error:z.string().regex(/^source_goal_[a-z_]+$/).nullish(),
  room_display: z.literal("conversation").nullish(),
  /** A person's choice when another discussion was active; never inferred from timing. */
  discussion_intent: z.enum(["join", "separate"]).nullish(),
  /**
   * How a person's message was routed: directly to the Agents it addressed,
   * or to the manager to arrange — with the Agents it referred to as
   * `coordination_target_agent_ids`. A retry routes it the same way.
   */
  routing_mode: z.enum(["direct", "agent_coordination"]).nullish(),
  coordination_target_agent_ids: z.array(IdSchema).nullish(),
  ...CommonMessageMetadata,
}).strict();

/**
 * An instruction written into the transcript for the Agent to act on, hidden
 * from the person reading it. Continuations are the main producer: a Proposal
 * decision or a domain event that the conversation should carry on from.
 */
export const InternalMessageMetadataSchema = z.object({
  room_display: z.literal("internal"),
  continuation: z.boolean().nullish(),
  continuation_requested_by_user_id: IdSchema.nullish(),
  continuation_proposal_id: IdSchema.nullish(),
  continuation_proposal_status: z.string().nullish(),
  continuation_proposal_type: z.string().nullish(),
  continuation_event_kind: z.string().nullish(),
  continuation_event_key: z.string().nullish(),
  /** The Run a domain-event continuation reports on, recorded for audit. */
  continuation_cause_run_id: IdSchema.nullish(),
  /** Whether the turn stayed inside its cause's budget, so its authority is its cause's. */
  continuation_within_budget: z.boolean().nullish(),
  continuation_directive: z.string().nullish(),
  continuation_context: JsonObjectSchema.nullish(),
  /** The coordinator's Run that passed this instruction on to a delegated Agent at work. */
  relayed_by_run_id: IdSchema.optional(),
  ...CommonMessageMetadata,
}).strict();

/**
 * Something the system did, shown in the transcript. `execution_event` plus
 * `execution_event_key` make a retried mutation idempotent: the key is the
 * client-stable identity of the change, so the same one is written once.
 */
export const SystemNoticeMessageMetadataSchema = z.object({
  room_display: z.literal("system_notice"),
  execution_event: z.string().nullish(),
  execution_event_key: z.string().nullish(),
  execution_details: JsonObjectSchema.nullish(),
  host_thread_id: IdSchema.nullish(),
  host_thread_event: z.string().nullish(),
  host_thread_reset_reason: z.string().nullish(),
  /** The Run whose outcome proved a `session_reset`; one notice per such Run. */
  host_thread_run_id: IdSchema.nullish(),
  discussion_notice: RoomDiscussionNoticeSchema.nullish(),
  ...CommonMessageMetadata,
}).strict();

/**
 * Content copied in from outside this conversation. `reference.trust` decides
 * how far the Agent may act on it; `external_untrusted` marks a conversation
 * as having held content from outside Rainver.
 */
export const ReferenceMessageMetadataSchema = z.object({
  room_display: z.literal("reference"),
  reference: JsonObjectSchema,
  ...CommonMessageMetadata,
}).strict();

export type InternalMessageMetadata = z.infer<typeof InternalMessageMetadataSchema>;
export type SystemNoticeMessageMetadata = z.infer<typeof SystemNoticeMessageMetadataSchema>;
export type ReferenceMessageMetadata = z.infer<typeof ReferenceMessageMetadataSchema>;
export type ConversationMessageMetadata = z.infer<typeof ConversationMessageMetadataSchema>;

export const MessageMetadataSchema = z.union([
  InternalMessageMetadataSchema,
  SystemNoticeMessageMetadataSchema,
  ReferenceMessageMetadataSchema,
  ConversationMessageMetadataSchema,
]);
export type MessageMetadata = z.infer<typeof MessageMetadataSchema>;

/** Message read models include the frozen resource metadata, while create
 * requests use the source-admission shapes from conversationInput.ts. */
export const ConversationMessageInputPartSchema = z.union([
  ConversationInputPartSchema,
  ConversationInputResourceMessagePartSchema,
]);
export const ConversationMessageInputPartsSchema = z.array(ConversationMessageInputPartSchema);

export const MessageOutSchema = z
  .object({
    id: IdSchema,
    session_id: IdSchema,
    space_id: IdSchema,
    user_id: IdSchema.nullish(),
    sender_agent_id: IdSchema.nullish(),
    role: z.string(),
    content: z.string(),
    metadata_json: MessageMetadataSchema.nullish(),
    /** The message this one replies to; null only for a session's first. */
    parent_message_id: IdSchema.nullish(),
    /** The Run that produced this message, or that this message started. */
    run_id: IdSchema.nullish(),
    /** The Room discussion this message belongs to, when it is part of one. */
    discussion_id: IdSchema.nullish(),
    input_parts: ConversationMessageInputPartsSchema.optional(),
    created_at: ISODateTimeSchema,
    ...SecretResponseGuards,
  })
  .passthrough();
export type MessageOut = z.infer<typeof MessageOutSchema>;

export const SessionPageSchema = z
  .object({
    items: z.array(SessionOutSchema),
    total: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    /** Digest of the whole list this page was cut from, read in one snapshot with `total`; pages join only under one version. Null only for an empty list. */
    list_version: z.string().nullable().optional(),
    ...SecretResponseGuards,
  })
  .passthrough();
export type SessionPage = z.infer<typeof SessionPageSchema>;

export const SessionCreateRequestSchema = z
  .object({
    space_id: IdSchema.nullish(),
    user_id: IdSchema.nullish(),
    project_folder_id: IdSchema.nullish(),
    project_id: IdSchema.nullish(),
    title: z.string().nullish(),
    metadata: JsonObjectSchema.nullish(),
  })
  .passthrough();

export const MessageCreateRequestSchema = z
  .object({
    content: z.string().trim().max(8000).default(""),
    input_parts: ConversationInputPartsSchema.default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.content && value.input_parts.length === 0) {
      ctx.addIssue({ code: "custom", path: ["content"], message: "content or an input part is required" });
    }
  });

export const ChatTurnRequestSchema = z
  .object({
    message: z.string().trim().max(8000).default(""),
    input_parts: ConversationInputPartsSchema.default([]),
    session_id: IdSchema.nullish(),
    project_id: IdSchema.nullish(),
    restore_workspace: z.boolean().default(false),
    backend: z.object({ runtime_profile_id: IdSchema }).strict().optional(),
    session_config: z.array(RuntimeSessionConfigSelectionSchema).max(32).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.message && value.input_parts.length === 0) {
      ctx.addIssue({ code: "custom", path: ["message"], message: "message or an input part is required" });
    }
  });
export type ChatTurnRequest = z.infer<typeof ChatTurnRequestSchema>;

export const ConversationRetryRequestSchema = z.object({
  run_id: IdSchema,
}).strict();
export type ConversationRetryRequest = z.infer<typeof ConversationRetryRequestSchema>;

export const ConversationRetryResponseSchema = z.object({
  schema_version: z.literal("conversation_retry.v1"),
  session_id: IdSchema,
  run_id: IdSchema,
  run_ids: z.array(IdSchema).min(1),
  retry_of_run_id: IdSchema,
  user_message_id: IdSchema,
  status: z.literal("queued"),
  event_stream_url: z.string().trim().min(1),
  reused: z.boolean(),
}).strict();
export type ConversationRetryResponse = z.infer<typeof ConversationRetryResponseSchema>;

export const ConversationBackendBindingSchema = z.object({
  runtime_profile_id: IdSchema,
  runtime_key: z.string().trim().min(1),
}).strict();
export type ConversationBackendBinding = z.infer<
  typeof ConversationBackendBindingSchema
>;

const ConversationModelChoiceSchema = z.object({
  value: z.string().trim().min(1),
  name: z.string().trim().min(1),
}).strict();

/**
 * The two model sources an OpenCode conversation can show side by side.
 * `service` is the authorized model service. `native_free` is the installation's
 * probed list intersected with the models that copy's own model list prices at
 * zero, not every native-account model. `prices_unverified` means the Host did
 * not report that list (an older daemon, or the copy could not answer), so no
 * model is offered as free.
 */
export const ConversationModelSourcesSchema = z.object({
  current: z.enum(["service", "native_free"]),
  service: z.object({
    /** The service shown beside this conversation. Confirmation must send this id back. */
    provider_id: IdSchema.nullable(),
    provider_name: z.string().nullable(),
    models: z.array(ConversationModelChoiceSchema),
    unavailable: z.enum(["provider_unavailable"]).nullable(),
  }).strict().nullable(),
  native_free: z.object({
    models: z.array(ConversationModelChoiceSchema),
    unavailable: z.enum(["none_listed", "prices_unverified"]).nullable(),
  }).strict().nullable(),
}).strict();
export type ConversationModelSources = z.infer<typeof ConversationModelSourcesSchema>;

/**
 * A person's confirmed move of this conversation between those two sources.
 * A service confirmation names the provider that was shown. A later profile
 * edit does not retarget that confirmation.
 */
export const ConversationModelSourceSwitchSchema = z.object({
  source: z.enum(["native_free", "service"]),
  model: z.string().trim().min(1).max(200),
  provider_id: IdSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.source === "service" && !value.provider_id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Confirm the model service that was shown", path: ["provider_id"] });
  }
  if (value.source === "native_free" && value.provider_id !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A free-model confirmation does not name a model service", path: ["provider_id"] });
  }
});
export type ConversationModelSourceSwitch = z.infer<typeof ConversationModelSourceSwitchSchema>;

export const ConversationBackendOptionSchema = z.object({
  runtime_profile_id: IdSchema,
  name: z.string().trim().min(1),
  runtime_key: z.string().trim().min(1),
  model_name: z.string().nullish(),
  is_default: z.boolean().optional(),
  runtime_name: z.string().optional(),
  runtime_installation: z.string().nullish().optional(),
  /** The name of an added CLI account (`nativeAccounts.ts`); absent for the copy's own login. */
  account_label: z.string().optional(),
  workspace_name: z.string().nullish().optional(),
  usable: z.boolean().optional(),
  reason: z.string().nullish().optional(),
  host_bound: z.boolean().optional(),
  host_id: IdSchema.nullish().optional(),
  workspace_mode: z.enum(["location", "managed"]).nullish().optional(),
  project_folder_id: IdSchema.nullish().optional(),
  workspace_location_id: IdSchema.nullish().optional(),
  git: ConversationGitSnapshotSchema.nullable().optional(),
  host_name: z.string().nullish().optional(),
  host_online: z.boolean().nullish().optional(),
  host_owner_is_me: z.boolean().nullish().optional(),
  session_config_options: z.array(RuntimeSessionConfigOptionSchema).optional(),
  /**
   * Present only for an OpenCode conversation that is on a model service, or
   * that this person moved to OpenCode's free models. The service select stays
   * in `session_config_options`; free models are not appended to it.
   */
  model_sources: ConversationModelSourcesSchema.optional(),
  /** Present only where the accounts this person may use here list different models. */
  account_models: ConversationAccountModelsSchema.optional(),
  prompt_capabilities: z.object({
    image: z.boolean().nullable(),
    embedded_context: z.boolean().nullable(),
    resource_link: z.boolean().nullable(),
  }).strict().nullable().optional(),
}).strict();
export type ConversationBackendOption = z.infer<
  typeof ConversationBackendOptionSchema
>;

/** A model backend by identity: whose account or Provider answers, and with which model. */
const ConversationBackendIdentitySchema = z.object({
  backend_mode: z.enum(["runtime_native", "model_provider"]),
  model_provider_id: IdSchema.nullable(),
  model_name: z.string().nullable(),
}).strict();
export type ConversationBackendIdentity = z.infer<typeof ConversationBackendIdentitySchema>;

/** The model, and optionally effort, an Agent's own clones use. Every other option stays the Agent's. */
export const ConversationCloneConfigSchema = z.array(RuntimeSessionConfigSelectionSchema).min(1).max(2)
  .refine(items => items.filter(item => item.category === "model").length === 1
    && items.every(item => item.category === "model" || item.category === "thought_level"),
  { message: "Clone settings hold one model and optionally its effort" });

export const ConversationSessionConfigSaveSchema = z.object({
  allow_quota_model_switch: z.boolean().optional(),
  session_id: IdSchema,
  runtime_profile_id: IdSchema,
  session_config: z.array(RuntimeSessionConfigSelectionSchema).max(32),
  /**
   * Switch this conversation to the backend the Agent's Profile names now. The
   * value is the one the person confirmed; a Profile edited since is refused.
   */
  adopt_backend: ConversationBackendIdentitySchema.optional(),
  /** Move this conversation between its model service and OpenCode's free models. */
  model_source: ConversationModelSourceSwitchSchema.optional(),
}).strict();

/**
 * A started conversation keeps the backend it froze when the Agent's Profile is
 * edited. This names both, so a person can switch it on purpose.
 */
export const ConversationBackendChangeSchema = z.object({
  pinned: ConversationBackendIdentitySchema.extend({ provider_name: z.string().nullable() }).strict(),
  current: ConversationBackendIdentitySchema.extend({ provider_name: z.string().nullable() }).strict(),
  /** Why the switch is not offered now, or null. */
  blocked: z.enum(["provider_unavailable", "runtime_unavailable"]).nullable(),
}).strict();
export type ConversationBackendChange = z.infer<typeof ConversationBackendChangeSchema>;

export const ConversationBackendCatalogSchema = z.object({
  backend_change: ConversationBackendChangeSchema.optional(),
  allow_quota_model_switch: z.boolean().optional(),
  allow_quota_auto_continue: z.boolean().optional(),
  project_draft: z.literal(true).optional(),
  options: z.array(ConversationBackendOptionSchema),
  binding: ConversationBackendBindingSchema.nullable(),
  session_config: z.array(RuntimeSessionConfigSelectionSchema).optional(),
  /** What this Agent's clones use here; null follows the Agent. Absent where clones cannot run. */
  clone_config: ConversationCloneConfigSchema.nullable().optional(),
}).strict();
export type ConversationBackendCatalog = z.infer<
  typeof ConversationBackendCatalogSchema
>;

export const AssistantMessageSchema = z
  .object({
    schema_version: z.literal("assistant_message.v1"),
    id: IdSchema,
    session_id: IdSchema,
    run_id: IdSchema,
    content: z.string(),
    artifact_refs: z.array(IdSchema).default([]),
    tool_call_refs: z.array(z.string().min(1)).default([]),
    gmail_result: z.literal(true).optional(),
    output_ref: TurnOutputRefSchema.optional(),
    created_at: ISODateTimeSchema,
    ...SecretResponseGuards,
  })
  .strict();
export type AssistantMessage = z.infer<typeof AssistantMessageSchema>;

export const ChatTurnAcceptedSchema = z
  .object({
    schema_version: z.literal("chat_turn_accepted.v1"),
    session_id: IdSchema,
    run_id: IdSchema,
    user_message_id: IdSchema,
    status: z.literal("queued"),
    event_stream_url: z.string().min(1),
    backend: ConversationBackendBindingSchema,
    ...SecretResponseGuards,
  })
  .strict();
export type ChatTurnAccepted = z.infer<typeof ChatTurnAcceptedSchema>;

export const ChatTurnCompletionSchema = z
  .object({
    schema_version: z.literal("chat_turn_completion.v1"),
    session_id: IdSchema,
    run_id: IdSchema,
    ok: z.boolean(),
    reply: z.string().nullish(),
    error: z.string().nullish(),
    error_code: z.string().nullish(),
    assistant_message: AssistantMessageSchema.nullish(),
    // The named schema, not a second copy of it. A second copy drifts, and
    // `.parse()` then strips a field the sender emits.
    action_previews: z.array(ActionPreviewSchema).optional(),
    ...SecretResponseGuards,
  })
  .strict();
export type ChatTurnCompletion = z.infer<typeof ChatTurnCompletionSchema>;

export const ChatTurnPrepareRunRequestSchema = z.object({
  agent_id: IdSchema,
  space_id: IdSchema,
  user_id: IdSchema,
  session_id: IdSchema,
  message: z.string().min(1).max(8000),
});

export const ChatTurnPrepareRunResultSchema = z
  .object({
    session_id: IdSchema,
    run_id: IdSchema,
    ...SecretResponseGuards,
  })
  .passthrough();

/**
 * Where a Memory entry lives. `agent` is the Agent's own
 * ([ADR 0003](../../../.agent/decisions/0003-memory-proposal-flow.md) §4):
 * what it has learned about itself and about a Room, owned by `agent_id` with
 * `owner_user_id` naming the person who archives, restores and reviews it.
 */
export const MemoryScopeSchema = z.enum(["user", "project", "agent"]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryOutSchema = z
  .object({
    id: IdSchema,
    space_id: IdSchema,
    subject_user_id: IdSchema.nullish(),
    owner_user_id: IdSchema.nullish(),
    scope: MemoryScopeSchema,
    namespace: z.string().nullish(),
    type: z.string(),
    title: z.string().nullish(),
    content: z.string().nullish(),
    status: z.string(),
    visibility: z.string(),
    access_level: z.string(),
    sensitivity_level: z.string(),
    last_confirmed_at: ISODateTimeSchema.nullish(),
    confidence: z.number(),
    importance: z.number(),
    created_by: IdSchema.nullish(),
    created_at: ISODateTimeSchema,
    updated_at: ISODateTimeSchema,
    deleted_at: ISODateTimeSchema.nullish(),
    version: z.number().int(),
    tags: z.array(z.unknown()).nullish(),
    memory_layer: z.string().nullish(),
    source_trust: z.string().nullish(),
    created_from_proposal_id: IdSchema.nullish(),
    root_memory_id: IdSchema.nullish(),
    supersedes_memory_id: IdSchema.nullish(),
    project_id: IdSchema.nullish(),
    /** The Agent an `agent`-scope entry belongs to; producing provenance elsewhere. */
    agent_id: IdSchema.nullish(),
    /** The Room an `agent`-scope note was learned in; null for a persona and outside the scope. */
    origin_room_id: IdSchema.nullish(),
    /** Who accepted the write; null when nobody approved it (an automatic write). */
    approved_by: z.string().nullish(),
    /** Read statistics, for the owner only; null for anyone else. */
    access_count: z.number().int().nonnegative().nullish(),
    last_accessed_at: ISODateTimeSchema.nullish(),
    ...SecretResponseGuards,
  })
  .passthrough();
export type MemoryOut = z.infer<typeof MemoryOutSchema>;

export const MemoryProposalOperationSchema = z.enum([
  "create",
  "update",
  "archive",
]);

const MemoryCreateFieldsSchema = z.object({
  title: z.string(),
  content: z.string(),
  type: z.string(),
  scope: MemoryScopeSchema.default("user"),
  namespace: z.string().default("user.default"),
  visibility: z.string().nullish(),
  access_level: z.string().default("full"),
  sensitivity_level: z.string().default("normal"),
  confidence: z.number().default(1),
  importance: z.number().default(0.5),
  tags: z.array(z.string()).nullish(),
  source_id: IdSchema.nullish(),
  space_id: IdSchema.nullish(),
  subject_user_id: IdSchema.nullish(),
  owner_user_id: IdSchema.nullish(),
  last_confirmed_at: ISODateTimeSchema.nullish(),
  project_id: IdSchema.nullish(),
  memory_layer: z.string().nullish(),
  /** `agent` scope only: the owning Agent, and the Room a note was learned in. */
  agent_id: IdSchema.nullish(),
  origin_room_id: IdSchema.nullish(),
  /** `agent` scope only: the Room conversation a note was learned in, when known. */
  origin_session_id: IdSchema.nullish(),
});

const MemoryUpdateFieldsSchema = z.object({
  title: z.string().nullish(),
  content: z.string().nullish(),
  type: z.string().nullish(),
  scope: MemoryScopeSchema.nullish(),
  namespace: z.string().nullish(),
  visibility: z.string().nullish(),
  access_level: z.string().nullish(),
  sensitivity_level: z.string().nullish(),
  confidence: z.number().nullish(),
  importance: z.number().nullish(),
  tags: z.array(z.string()).nullish(),
  subject_user_id: IdSchema.nullish(),
  owner_user_id: IdSchema.nullish(),
  project_id: IdSchema.nullish(),
  memory_layer: z.string().nullish(),
});

export const MemoryProposalCreateCommandSchema = MemoryCreateFieldsSchema.extend({
  operation: z.literal("create"),
  actor_user_id: IdSchema.nullish(),
  provenance_entries: z.array(TraceSafeObjectSchema).default([]),
});
export type MemoryProposalCreateCommand = z.infer<
  typeof MemoryProposalCreateCommandSchema
>;

export const MemoryProposalUpdateCommandSchema = MemoryUpdateFieldsSchema.extend({
  operation: z.literal("update"),
  target_memory_id: IdSchema,
  actor_user_id: IdSchema.nullish(),
  provenance_entries: z.array(TraceSafeObjectSchema).default([]),
});
export type MemoryProposalUpdateCommand = z.infer<
  typeof MemoryProposalUpdateCommandSchema
>;

export const MemoryProposalArchiveCommandSchema = z.object({
  operation: z.literal("archive"),
  target_memory_id: IdSchema,
  actor_user_id: IdSchema.nullish(),
  provenance_entries: z.array(TraceSafeObjectSchema).default([]),
});
export type MemoryProposalArchiveCommand = z.infer<
  typeof MemoryProposalArchiveCommandSchema
>;

/**
 * A person's revision of a pending maintenance update that asked for one:
 * the content they wrote, which the proposal then carries to accept.
 */
export const MemoryProposalRevisionRequestSchema = z
  .object({
    content: z.string().trim().min(1),
    title: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export type MemoryProposalRevisionRequest = z.infer<typeof MemoryProposalRevisionRequestSchema>;

export const MemoryProposalCommandSchema = z.discriminatedUnion("operation", [
  MemoryProposalCreateCommandSchema,
  MemoryProposalUpdateCommandSchema,
  MemoryProposalArchiveCommandSchema,
]);

// Memory search is identity-scoped: the surface intentionally has no space_id /
// user_id fields. The server derives both from the authenticated identity, so a
// request can never search another space or impersonate another user
// (SECURITY_AND_ACCESS_BOUNDARIES §2).
export const MemorySearchRequestSchema = z
  .object({
    query: z.string(),
    scope: z.string().nullish(),
    namespace: z.string().nullish(),
    type: z.string().nullish(),
    limit: z.number().int().nonnegative().default(10),
  })
  .passthrough();

export const MemoryReadRequestSchema = z.object({
  space_id: IdSchema,
  user_id: IdSchema.nullish(),
  agent_id: IdSchema.nullish(),
  run_id: IdSchema.nullish(),
  project_id: IdSchema.nullish(),
  memory_id: IdSchema.nullish(),
  query: z.string().nullish(),
  limit: z.number().int().nonnegative().default(50),
  offset: z.number().int().nonnegative().default(0),
  reason: z.string().nullish(),
});

export const MemoryPageSchema = z
  .object({
    items: z.array(MemoryOutSchema),
    total: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    ...SecretResponseGuards,
  })
  .passthrough();
export type MemoryPage = z.infer<typeof MemoryPageSchema>;

/**
 * One version of a memory, with what an Agent said when it wrote it.
 *
 * ADR 0003 §2 moved the reading of an Agent's memory writes after the fact,
 * so the page has to answer "why is this here" without a proposal to read:
 * the rationale, the run and the session travel with the entry.
 */
export const MemoryVersionSchema = z
  .object({
    memory: MemoryOutSchema,
    written_by_agent_id: IdSchema.nullable(),
    run_id: IdSchema.nullable(),
    session_id: IdSchema.nullable(),
    rationale: z.string().nullable(),
  })
  .strict();
export type MemoryVersion = z.infer<typeof MemoryVersionSchema>;

export const MemoryVersionsResponseSchema = z
  .object({ items: z.array(MemoryVersionSchema) })
  .strict();
export type MemoryVersionsResponse = z.infer<typeof MemoryVersionsResponseSchema>;

export const MemoryMaintenanceFindingKindSchema = z.enum([
  "duplicate",
  "stale",
  "thin",
  "source_policy_drift",
  "contradiction",
]);
export type MemoryMaintenanceFindingKind = z.infer<typeof MemoryMaintenanceFindingKindSchema>;

export const MemoryMaintenanceObjectSchema = z
  .object({
    object_type: z.literal("memory_entry"),
    object_id: IdSchema,
    title: z.string().nullable(),
  })
  .strict();
export type MemoryMaintenanceObject = z.infer<typeof MemoryMaintenanceObjectSchema>;

/**
 * What accepting a finding's packet proposes. Archiving duplicates is a change
 * in itself; an update is always a person's revision of the content, written
 * before the child proposal can be accepted. Findings that are hints (age,
 * short content) propose nothing.
 */
export const MemoryMaintenanceProposedActionSchema = z.discriminatedUnion("proposal_type", [
  z
    .object({
      proposal_type: z.literal("memory_archive"),
      target_memory_ids: z.array(IdSchema).min(1),
    })
    .strict(),
  z
    .object({
      proposal_type: z.literal("memory_update"),
      target_memory_id: IdSchema,
      maintenance_action: z.enum(["review_contradiction", "attach_or_review_external_source"]),
      related_memory_ids: z.array(IdSchema).optional(),
    })
    .strict(),
]);
export type MemoryMaintenanceProposedAction = z.infer<typeof MemoryMaintenanceProposedActionSchema>;

export const MemoryMaintenanceFindingSchema = z
  .object({
    kind: MemoryMaintenanceFindingKindSchema,
    objects: z.array(MemoryMaintenanceObjectSchema),
    reason: z.string(),
    cluster_key: z.string().trim().min(1).max(160).optional(),
    cluster_label: z.string().trim().min(1).max(240).optional(),
    confidence_tier: z.enum(["high", "medium", "low"]).optional(),
    proposed_action: MemoryMaintenanceProposedActionSchema.nullable(),
  })
  .strict();
export type MemoryMaintenanceFinding = z.infer<typeof MemoryMaintenanceFindingSchema>;

export const MemoryMaintenanceScanRequestSchema = z
  .object({
    persist_report: z.boolean().default(true),
    create_packet: z.boolean().default(false),
    limit: z.number().int().positive().max(1000).default(500),
    stale_after_days: z.number().int().positive().max(3650).default(180),
    thin_content_chars: z.number().int().positive().max(1000).default(80),
    max_findings: z.number().int().positive().max(200).default(100),
    review_scope: z.enum(["private", "space_ops"]).default("private"),
    project_id: IdSchema.nullish(),
    scan_mode: z.enum(["recent", "full"]).default("recent"),
    cursor: z.string().trim().min(1).max(256).optional(),
    job_id: IdSchema.optional(),
  })
  .strict();
export type MemoryMaintenanceScanRequest = z.infer<typeof MemoryMaintenanceScanRequestSchema>;
export type MemoryMaintenanceScanRequestInput = z.input<typeof MemoryMaintenanceScanRequestSchema>;

export const MemoryMaintenanceJobStatusSchema = z.enum(["pending", "running", "completed", "failed"]);

export const MemoryMaintenanceReportSchema = z
  .object({
    findings: z.array(MemoryMaintenanceFindingSchema),
    counts: z.record(z.number().int().nonnegative()),
    candidate_limit: z.number().int().positive(),
    candidates_examined: z.number().int().nonnegative(),
    scanned: z.number().int().nonnegative(),
    truncated: z.boolean(),
    scan_mode: z.enum(["recent", "full"]).optional(),
    next_cursor: z.string().nullable().optional(),
    job_id: IdSchema.optional(),
    job_status: MemoryMaintenanceJobStatusSchema.optional(),
    artifact_id: IdSchema.optional(),
    proposal_id: IdSchema.optional(),
    access_safety: z.record(z.unknown()).optional(),
    ...SecretResponseGuards,
  })
  .strict();
export type MemoryMaintenanceReport = z.infer<typeof MemoryMaintenanceReportSchema>;

export const MemoryMaintenanceJobCreateRequestSchema = MemoryMaintenanceScanRequestSchema.omit({
  cursor: true,
  job_id: true,
}).extend({
  scan_mode: z.literal("full").default("full"),
});
export type MemoryMaintenanceJobCreateRequest = z.infer<typeof MemoryMaintenanceJobCreateRequestSchema>;

export const MemoryMaintenanceJobSchema = z
  .object({
    id: IdSchema,
    space_id: IdSchema,
    owner_user_id: IdSchema,
    status: MemoryMaintenanceJobStatusSchema,
    review_scope: z.enum(["private", "space_ops"]),
    scan_options: z.record(z.unknown()),
    cursor: z.string().nullable(),
    total_scanned: z.number().int().nonnegative(),
    total_findings: z.number().int().nonnegative(),
    last_report_artifact_id: IdSchema.nullish(),
    last_packet_proposal_id: IdSchema.nullish(),
    error_message: z.string().nullable(),
    created_at: ISODateTimeSchema,
    updated_at: ISODateTimeSchema,
    completed_at: ISODateTimeSchema.nullish(),
    ...SecretResponseGuards,
  })
  .strict();
export type MemoryMaintenanceJob = z.infer<typeof MemoryMaintenanceJobSchema>;

export const MemoryMaintenanceJobRunResponseSchema = z
  .object({
    job: MemoryMaintenanceJobSchema,
    report: MemoryMaintenanceReportSchema.nullable(),
    ...SecretResponseGuards,
  })
  .strict();
export type MemoryMaintenanceJobRunResponse = z.infer<typeof MemoryMaintenanceJobRunResponseSchema>;
