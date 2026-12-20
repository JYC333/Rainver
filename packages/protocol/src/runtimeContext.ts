import { z } from "zod";
import { IdSchema, ISODateTimeSchema, SecretResponseGuards } from "./common.js";
import { RuntimeKeySchema } from "./runtimeAuthority.js";
import { SkillPackageContentSchema } from "./skills.js";

const JsonObjectSchema = z.record(z.unknown());
const RefSchema = z.object({
  type: z.string().trim().min(1).max(64),
  id: z.string().trim().min(1).max(256),
  version: z.string().trim().min(1).max(128).nullable().optional(),
}).strict();

export const RuntimeContextPolicyScopeSchema = z.enum([
  "space",
  "project",
  "project_folder",
  "agent",
  "user",
]);
export type RuntimeContextPolicyScope = z.infer<typeof RuntimeContextPolicyScopeSchema>;

export const RuntimeContextAcquisitionSchema = z.enum([
  "direct",
  "explicit",
  "retrieval",
  "continuity",
  "runtime_event",
]);
export type RuntimeContextAcquisition = z.infer<typeof RuntimeContextAcquisitionSchema>;

export const RuntimeContextSelectionSchema = z.enum(["required", "pinned", "ranked"]);
export type RuntimeContextSelection = z.infer<typeof RuntimeContextSelectionSchema>;

export const RuntimeContextSemanticRoleSchema = z.enum([
  "delegated_instruction",
  "user_input",
  "reference_data",
]);
export type RuntimeContextSemanticRole = z.infer<typeof RuntimeContextSemanticRoleSchema>;

export const RuntimeContextSensitivitySchema = z.enum([
  "normal",
  "sensitive",
  "restricted",
  "highly_restricted",
]);
export type RuntimeContextSensitivity = z.infer<typeof RuntimeContextSensitivitySchema>;

export const RuntimeContextTrustSchema = z.enum([
  "system_approved",
  "user_confirmed",
  "domain_approved",
  "derived",
  "external_untrusted",
]);
export type RuntimeContextTrust = z.infer<typeof RuntimeContextTrustSchema>;

export const RuntimeContextPolicyDocumentSchema = z.object({
  constraints: z.object({
    retrieval_domains: z.array(z.string().trim().min(1).max(64)).optional(),
    retrieval_max_candidates: z.number().int().nonnegative().max(10_000).optional(),
    memory_layers: z.array(z.string().trim().min(1).max(64)).optional(),
    explicit_reference_types: z.array(z.string().trim().min(1).max(64)).optional(),
    explicit_reference_max: z.number().int().nonnegative().max(1_000).optional(),
    explicit_reference_sensitivity_ceiling: RuntimeContextSensitivitySchema.optional(),
    pinned_reference_max: z.number().int().nonnegative().max(1_000).optional(),
    pinned_reference_types: z.array(z.string().trim().min(1).max(64)).optional(),
    continuity_modes: z.array(z.enum(["none", "recent", "checkpoint", "stateful_cli"])).optional(),
    allow_project_brief: z.boolean().optional(),
    allow_project_instructions: z.boolean().optional(),
    allow_sealed_payload: z.boolean().optional(),
    sealed_payload_retention_seconds: z.number().int().nonnegative().max(31_536_000).optional(),
  }).strict().default({}),
  preferences: z.object({
    retrieval_enabled: z.boolean().optional(),
    retrieval_mode: z.enum(["exact", "hybrid", "broad"]).optional(),
    include_project_brief: z.boolean().optional(),
    include_project_instructions: z.boolean().optional(),
    continuity_strategy: z.enum(["none", "recent", "checkpoint", "stateful_cli"]).optional(),
    output_reserve_tokens: z.number().int().nonnegative().optional(),
    compaction_trigger_tokens: z.number().int().positive().optional(),
  }).strict().default({}),
}).strict();
export type RuntimeContextPolicyDocument = z.infer<typeof RuntimeContextPolicyDocumentSchema>;

export const RuntimeContextPolicyVersionSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  scope_type: RuntimeContextPolicyScopeSchema,
  scope_id: IdSchema,
  version: z.number().int().positive(),
  policy: RuntimeContextPolicyDocumentSchema,
  base_version_id: IdSchema.nullable(),
  typed_diff: JsonObjectSchema,
  reason: z.string().max(2000).nullable(),
  created_by_user_id: IdSchema,
  created_at: ISODateTimeSchema,
  ...SecretResponseGuards,
}).strict().superRefine((version, context) => {
  if (version.scope_type === "space" && version.scope_id !== version.space_id) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Space policy scope_id must equal space_id",
      path: ["scope_id"],
    });
  }
});
export type RuntimeContextPolicyVersion = z.infer<typeof RuntimeContextPolicyVersionSchema>;

export const RuntimeContextResolvedPolicySchema = z.object({
  policy: RuntimeContextPolicyDocumentSchema,
  contributing_versions: z.array(RefSchema),
  resolution_hash: z.string().min(1),
}).strict();
export type RuntimeContextResolvedPolicy = z.infer<typeof RuntimeContextResolvedPolicySchema>;

export const RuntimeContextPolicyWriteRequestSchema = z.object({
  base_version_id: IdSchema.nullable(),
  policy: RuntimeContextPolicyDocumentSchema,
  reason: z.string().trim().min(1).max(2000),
}).strict();
export type RuntimeContextPolicyWriteRequest = z.infer<typeof RuntimeContextPolicyWriteRequestSchema>;

export const RuntimeContextPolicyResolveRequestSchema = z.object({
  project_id: IdSchema.nullable().optional(),
  project_folder_id: IdSchema.nullable().optional(),
  agent_id: IdSchema.nullable().optional(),
  include_user_policy: z.boolean().default(true),
}).strict();
export type RuntimeContextPolicyResolveRequest = z.infer<typeof RuntimeContextPolicyResolveRequestSchema>;

export const RuntimeContextPolicyVersionListResponseSchema = z.object({
  items: z.array(RuntimeContextPolicyVersionSchema),
}).strict();

export const RuntimeContextActorSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), user_id: IdSchema }).strict(),
  z.object({
    type: z.literal("agent"),
    agent_id: IdSchema,
    instructed_by_user_id: IdSchema.nullable(),
  }).strict(),
  z.object({
    type: z.literal("automation"),
    automation_id: IdSchema,
    instructed_by_user_id: IdSchema.nullable(),
  }).strict(),
  z.object({
    type: z.literal("connector"),
    connector_id: IdSchema,
    instructed_by_user_id: IdSchema.nullable(),
  }).strict(),
  z.object({
    type: z.literal("service"),
    service_name: z.string().trim().min(1).max(128),
    instructed_by_user_id: IdSchema.nullable(),
  }).strict(),
  z.object({
    type: z.literal("system"),
    service_name: z.string().trim().min(1).max(128).nullable(),
    instructed_by_user_id: IdSchema.nullable(),
  }).strict(),
]);

export const ExecutionReadableScopeSchema = z.object({
  space_id: IdSchema,
  allowed_source_types: z.array(z.string().trim().min(1).max(64)),
  unrestricted_source_categories: z.array(z.enum([
    "explicit_reference",
    "pinned_reference",
    "memory",
    "retrieval",
  ])),
  explicit_reference_types: z.array(z.string().trim().min(1).max(64)),
  explicit_reference_max: z.number().int().nonnegative().max(1_000).nullable(),
  pinned_reference_types: z.array(z.string().trim().min(1).max(64)),
  pinned_reference_max: z.number().int().nonnegative().max(1_000).nullable(),
  retrieval_enabled: z.boolean(),
  retrieval_max_candidates: z.number().int().nonnegative().max(10_000).nullable(),
  explicit_reference_sensitivity_ceiling: RuntimeContextSensitivitySchema.nullable(),
  allowed_source_ids: z.array(RefSchema),
  excluded_source_ids: z.array(RefSchema),
  sensitivity_ceiling: RuntimeContextSensitivitySchema,
}).strict();

export const ExecutionEgressControlSchema = z.object({
  destination_type: z.enum(["local_runtime", "local_cli", "model_provider", "connector", "none"]),
  destination_id: IdSchema.nullable(),
  sensitivity_ceiling: RuntimeContextSensitivitySchema,
  external_egress_allowed: z.boolean(),
  allowed_provider_ids: z.array(IdSchema),
}).strict().superRefine((egress, context) => {
  if (egress.destination_type === "none"
    && (egress.destination_id !== null || egress.external_egress_allowed)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "No-egress destinations require a null destination and disabled external egress",
      path: ["destination_type"],
    });
  }
  if (egress.destination_type === "local_runtime" && egress.external_egress_allowed) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Local runtime destinations cannot enable external egress",
      path: ["external_egress_allowed"],
    });
  }
  if (egress.destination_type === "local_cli"
    && (egress.destination_id === null || !egress.external_egress_allowed)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Local CLI destinations require an adapter id and enabled external egress",
      path: ["destination_type"],
    });
  }
  if (egress.destination_type === "model_provider" && egress.destination_id === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Model provider destinations require a provider id",
      path: ["destination_id"],
    });
  }
  if (egress.destination_type === "model_provider"
    && egress.external_egress_allowed
    && !egress.allowed_provider_ids.includes(egress.destination_id!)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Enabled provider egress requires the destination in allowed_provider_ids",
      path: ["allowed_provider_ids"],
    });
  }
  if (egress.destination_type === "connector"
    && (egress.destination_id === null || !egress.external_egress_allowed)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Connector destinations require an id and enabled external egress",
      path: ["destination_id"],
    });
  }
});

export const ExecutionPersistenceControlSchema = z.object({
  event_capture_allowed: z.boolean(),
  checkpoint_allowed: z.boolean(),
  memory_proposals_allowed: z.boolean(),
  sealed_payload_retention_seconds: z.number().int().nonnegative().max(31_536_000),
}).strict();

export const ExecutionOutputControlSchema = z.object({
  schema_ref: RefSchema.nullable(),
  unstructured_output_allowed: z.boolean(),
  max_output_tokens: z.number().int().nonnegative().nullable(),
}).strict();

export const ExecutionControlSnapshotSchema = z.object({
  id: IdSchema,
  version: z.literal(2),
  space_id: IdSchema,
  actor: RuntimeContextActorSchema,
  project_id: IdSchema.nullable(),
  project_folder_id: IdSchema.nullable(),
  agent_id: IdSchema.nullable(),
  work_context_scope_id: IdSchema.nullable(),
  work_context_setup_ref: RefSchema.nullable(),
  project_brief_ref: RefSchema.nullable(),
  project_instruction_ref: RefSchema.nullable(),
  readable_scope: ExecutionReadableScopeSchema,
  egress: ExecutionEgressControlSchema,
  tool_grant_refs: z.array(RefSchema),
  credential_channel_ref: RefSchema.nullable(),
  sandbox_profile_ref: RefSchema.nullable(),
  approval_refs: z.array(RefSchema),
  persistence: ExecutionPersistenceControlSchema,
  output_contract: ExecutionOutputControlSchema,
  governing_policy_version_refs: z.array(RefSchema).min(1),
  policy_decision_refs: z.array(RefSchema),
  created_at: ISODateTimeSchema,
}).strict().superRefine((snapshot, context) => {
  if (snapshot.readable_scope.space_id !== snapshot.space_id) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "readable_scope.space_id must match the snapshot space_id",
      path: ["readable_scope", "space_id"],
    });
  }
});
export type ExecutionControlSnapshot = z.infer<typeof ExecutionControlSnapshotSchema>;

export const WorkContextScopeKindSchema = z.enum([
  "direct_session",
  "room_recipient",
  "root_task",
  "workflow_execution",
]);

export const WorkRetrievalPreferencesSchema = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(["exact", "hybrid", "broad"]).optional(),
  max_candidates: z.number().int().nonnegative().max(10_000).optional(),
  preferred_domains: z.array(z.string().trim().min(1).max(64)).optional(),
}).strict();

/** The retrieval domains a person can pick for a conversation's knowledge search. */
export const WORK_RETRIEVAL_DOMAINS = ["knowledge", "sources", "memory", "projects", "inquiry"] as const;
export const WorkRetrievalDomainSchema = z.enum(WORK_RETRIEVAL_DOMAINS);
export type WorkRetrievalDomain = z.infer<typeof WorkRetrievalDomainSchema>;

/**
 * The conversation knowledge-retrieval switch. Off by default for a new
 * conversation; kept per person and conversation as the next version of its
 * Work Context Setup. `preferred_domains`, when given, narrows what is
 * searched; omitted, the current choice is kept.
 */
export const WorkRetrievalSwitchRequestSchema = z.object({
  enabled: z.boolean(),
  preferred_domains: z.array(WorkRetrievalDomainSchema).min(1).max(WORK_RETRIEVAL_DOMAINS.length).optional(),
}).strict();
export type WorkRetrievalSwitchRequest = z.infer<typeof WorkRetrievalSwitchRequestSchema>;

/** What the conversation's switch says now. */
export const WorkRetrievalSwitchSchema = z.object({
  /**
   * Null only for a Room recipient whose Conversation scope does not exist
   * yet: reading the switch never creates it.
   */
  work_context_scope_id: IdSchema.nullable(),
  enabled: z.boolean(),
  preferred_domains: z.array(WorkRetrievalDomainSchema),
  setup_version: z.number().int().positive().nullable(),
}).strict();
export type WorkRetrievalSwitch = z.infer<typeof WorkRetrievalSwitchSchema>;

export const WorkContinuityPreferencesSchema = z.object({
  strategy: z.enum(["none", "recent", "checkpoint", "stateful_cli"]).optional(),
  continue_vendor_session: z.boolean().optional(),
  isolate_sensitive_one_offs: z.boolean().optional(),
}).strict();

export const WorkContextSetupSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  work_context_scope_id: IdSchema,
  scope_kind: WorkContextScopeKindSchema,
  version: z.number().int().positive(),
  user_id: IdSchema,
  project_id: IdSchema.nullable(),
  project_folder_id: IdSchema.nullable(),
  agent_id: IdSchema.nullable(),
  runtime_ref: RefSchema.nullable(),
  pinned_refs: z.array(RefSchema),
  excluded_refs: z.array(RefSchema),
  retrieval_preferences: WorkRetrievalPreferencesSchema,
  continuity_preferences: WorkContinuityPreferencesSchema,
  project_brief_version_id: IdSchema.nullable(),
  project_instruction_version_id: IdSchema.nullable(),
  project_instruction_enabled: z.boolean(),
  governing_policy_refs: z.array(RefSchema),
  setup_fingerprint: z.string().min(1),
  base_version: z.number().int().positive().nullable(),
  typed_diff: JsonObjectSchema,
  reason: z.string().trim().min(1).max(512),
  policy_decision_ref: RefSchema,
  created_by_user_id: IdSchema,
  created_at: ISODateTimeSchema,
}).strict();

export const WorkContextSetupWriteRequestSchema = WorkContextSetupSchema.pick({
  work_context_scope_id: true,
  scope_kind: true,
  project_id: true,
  project_folder_id: true,
  agent_id: true,
  runtime_ref: true,
  pinned_refs: true,
  excluded_refs: true,
  retrieval_preferences: true,
  continuity_preferences: true,
}).extend({
  base_version: z.number().int().positive().nullable(),
  reason: z.string().trim().min(1).max(512),
}).strict();
export type WorkContextSetupWriteRequest = z.infer<typeof WorkContextSetupWriteRequestSchema>;

/**
 * `retrieval_intent` is a search query, not the turn's instruction. Producers
 * bound their value with this constant so a long prompt is truncated into a
 * query instead of failing the whole run on schema validation.
 */
export const RETRIEVAL_INTENT_MAX_CHARS = 4_000;

export const TurnContextRequestSchema = z.object({
  work_context_scope_id: IdSchema,
  expected_setup_version: z.number().int().positive(),
  current_message_ref: RefSchema,
  one_off_refs: z.array(RefSchema).max(1_000).default([]),
  retrieval_intent: z.string().trim().max(RETRIEVAL_INTENT_MAX_CHARS).nullable().optional(),
  invocation_purpose: z.string().trim().min(1).max(128),
}).strict();
export type TurnContextRequest = z.infer<typeof TurnContextRequestSchema>;

export const ContextItemSchema = z.object({
  id: z.string().min(1),
  source_ref: RefSchema,
  acquisition: RuntimeContextAcquisitionSchema,
  selection: RuntimeContextSelectionSchema,
  rank: z.number().int().positive().nullable(),
  score: z.number().finite().nullable(),
  semantic_role: RuntimeContextSemanticRoleSchema,
  trust: RuntimeContextTrustSchema,
  sensitivity: RuntimeContextSensitivitySchema,
  visibility: z.enum(["private", "space_shared", "selected_users"]),
  owner_user_id: IdSchema.nullable(),
  space_id: IdSchema,
  egress_eligible: z.boolean(),
  token_estimate: z.number().int().nonnegative(),
  payload: JsonObjectSchema,
  revalidation: JsonObjectSchema,
  conflict_key: z.string().nullable().optional(),
}).strict().superRefine((item, context) => {
  if (item.acquisition === "retrieval" && item.semantic_role !== "reference_data") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Retrieval-produced context must remain reference_data",
      path: ["semantic_role"],
    });
  }
  if (item.acquisition === "retrieval" && (item.selection !== "ranked" || item.rank === null)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Retrieval-produced context must remain ranked with a valid rank",
      path: ["selection"],
    });
  }
  if ((item.selection === "ranked") !== (item.rank !== null)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Rank is required exactly when selection is ranked",
      path: ["rank"],
    });
  }
});
export type ContextItem = z.infer<typeof ContextItemSchema>;

export const ContextWindowDecisionSchema = z.object({
  item_id: z.string().min(1),
  decision: z.enum(["included", "trimmed", "blocked"]),
  reason: z.string().min(1),
  planned_tokens: z.number().int().nonnegative(),
}).strict();
export type ContextWindowDecision = z.infer<typeof ContextWindowDecisionSchema>;

export const DroppedContextWindowDecisionSchema = ContextWindowDecisionSchema.extend({
  decision: z.enum(["trimmed", "blocked"]),
}).strict();

export const ContextWindowAllocationsSchema = z.object({
  current_input: z.number().int().nonnegative().optional(),
  instructions: z.number().int().nonnegative().optional(),
  history: z.number().int().nonnegative().optional(),
  checkpoint_tail: z.number().int().nonnegative().optional(),
  skills: z.number().int().nonnegative().optional(),
  attachments: z.number().int().nonnegative().optional(),
  retrieval: z.number().int().nonnegative().optional(),
  tool_results: z.number().int().nonnegative().optional(),
}).strict();
export type ContextWindowAllocations = z.infer<typeof ContextWindowAllocationsSchema>;

export const ACP_RUNTIME_MANAGED_CATALOG_VERSION = "acp-runtime-managed.v1";

export const ContextWindowPlanSchema = z.object({
  model: z.string().min(1).nullable(),
  model_catalog_version: z.string().min(1),
  tokenizer_version: z.string().min(1),
  // Null means the ACP runtime, not Rainver, owns the model's unpublished limit.
  total_window_tokens: z.number().int().positive().nullable(),
  reserved_output_tokens: z.number().int().nonnegative(),
  provider_overhead_tokens: z.number().int().nonnegative(),
  planned_prompt_tokens: z.number().int().nonnegative(),
  allocations: ContextWindowAllocationsSchema,
  decisions: z.array(ContextWindowDecisionSchema),
  overflow_blockers: z.array(z.string()),
}).strict().superRefine((plan, context) => {
  if ((plan.total_window_tokens === null) !== (plan.model_catalog_version === ACP_RUNTIME_MANAGED_CATALOG_VERSION)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "An unpublished ACP window must use the runtime-managed catalog marker",
      path: ["total_window_tokens"],
    });
  }
  const decisionIds = new Set<string>();
  for (const [index, decision] of plan.decisions.entries()) {
    if (decisionIds.has(decision.item_id)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Window decisions must have unique item ids",
        path: ["decisions", index, "item_id"],
      });
    }
    decisionIds.add(decision.item_id);
  }
  const committedTokens = plan.planned_prompt_tokens
    + plan.reserved_output_tokens
    + plan.provider_overhead_tokens;
  if (plan.total_window_tokens !== null && committedTokens > plan.total_window_tokens) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "planned prompt, output reserve, and provider overhead exceed the model window",
      path: ["planned_prompt_tokens"],
    });
  }
  const plannedFromDecisions = plan.decisions
    .filter((decision) => decision.decision !== "blocked")
    .reduce((total, decision) => total + decision.planned_tokens, 0);
  if (plannedFromDecisions !== plan.planned_prompt_tokens) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "planned_prompt_tokens must equal included and trimmed decision tokens",
      path: ["planned_prompt_tokens"],
    });
  }
  const plannedFromAllocations = Object.values(plan.allocations)
    .reduce<number>((total, allocation) => total + (allocation ?? 0), 0);
  if (plannedFromAllocations !== plan.planned_prompt_tokens) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "allocation tokens must sum to planned_prompt_tokens",
      path: ["allocations"],
    });
  }
  for (const [index, decision] of plan.decisions.entries()) {
    if (decision.decision === "blocked" && decision.planned_tokens !== 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "blocked decisions cannot reserve prompt tokens",
        path: ["decisions", index, "planned_tokens"],
      });
    }
  }
});
export type ContextWindowPlan = z.infer<typeof ContextWindowPlanSchema>;

export const RuntimeContextEnvelopeSchema = z.object({
  id: IdSchema,
  execution_control_snapshot_id: IdSchema,
  setup_ref: RefSchema.nullable(),
  turn_request: TurnContextRequestSchema,
  items: z.array(ContextItemSchema),
  source_trace: z.array(RefSchema),
  window_plan: ContextWindowPlanSchema,
}).strict().superRefine((envelope, context) => {
  const itemsById = new Map(envelope.items.map((item) => [item.id, item]));
  if (itemsById.size !== envelope.items.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Context item ids must be unique",
      path: ["items"],
    });
  }
  const decisionIds = new Set<string>();
  for (const [index, decision] of envelope.window_plan.decisions.entries()) {
    if (decisionIds.has(decision.item_id)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Each context item must have exactly one window decision",
        path: ["window_plan", "decisions", index, "item_id"],
      });
    }
    decisionIds.add(decision.item_id);
    const item = itemsById.get(decision.item_id);
    if (!item) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Window decision refers to an unknown context item",
        path: ["window_plan", "decisions", index, "item_id"],
      });
    } else if (item.selection !== "ranked" && decision.decision !== "included") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Required and pinned context items must be included without trimming",
        path: ["window_plan", "decisions", index, "decision"],
      });
    } else if (item.selection !== "ranked" && decision.planned_tokens !== item.token_estimate) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Required and pinned items must reserve their full token estimate",
        path: ["window_plan", "decisions", index, "planned_tokens"],
      });
    } else if (item.selection === "ranked"
      && decision.decision === "included"
      && decision.planned_tokens !== item.token_estimate) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Included ranked items must reserve their full token estimate",
        path: ["window_plan", "decisions", index, "planned_tokens"],
      });
    } else if (item.selection === "ranked"
      && decision.decision === "trimmed"
      && decision.planned_tokens > item.token_estimate) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Trimmed ranked items cannot exceed their token estimate",
        path: ["window_plan", "decisions", index, "planned_tokens"],
      });
    }
  }
  for (const [index, item] of envelope.items.entries()) {
    if (!decisionIds.has(item.id)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Every context item requires a window decision",
        path: ["items", index, "id"],
      });
    }
  }
  const currentMessageKey = refKey(envelope.turn_request.current_message_ref);
  const currentMessage = envelope.items.find((item) =>
    refKey(item.source_ref) === currentMessageKey
    && item.acquisition === "direct"
    && item.selection === "required"
    && item.semantic_role === "user_input");
  const currentDecision = currentMessage
    ? envelope.window_plan.decisions.find((decision) => decision.item_id === currentMessage.id)
    : null;
  if (!currentMessage || currentDecision?.decision !== "included") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Current message must be a direct required user_input item with an included decision",
      path: ["turn_request", "current_message_ref"],
    });
  }
});
export type RuntimeContextEnvelope = z.infer<typeof RuntimeContextEnvelopeSchema>;

export const InvocationAuditRefsSchema = z.object({
  delivery_id: IdSchema,
  invocation_snapshot_id: IdSchema,
  execution_control_snapshot_id: IdSchema,
  usage_source_id: z.string().min(1),
}).strict();
export type InvocationAuditRefs = z.infer<typeof InvocationAuditRefsSchema>;

export const InvocationDeliverySchema = z.object({
  id: IdSchema,
  invocation_id: IdSchema,
  delivery_kind: z.enum(["agent_task", "provider_task"]),
  runtime_key: RuntimeKeySchema,
  provider_id: IdSchema.nullable(),
  model: z.string().nullable(),
  renderer_version: z.string().min(1),
  planned_items: z.array(z.object({
    item_id: z.string().min(1),
    semantic_role: RuntimeContextSemanticRoleSchema,
    required: z.boolean(),
  }).strict()).min(1),
  message_blocks: z.array(z.object({
    semantic_role: RuntimeContextSemanticRoleSchema,
    content: z.string().refine((content) => content.trim().length > 0, "content cannot be blank"),
    source_item_ids: z.array(z.string().min(1)).min(1),
  }).strict()),
  /** Up to four explicit selections plus up to four Role system Skills. */
  skill_packages: z.array(z.object({
    source_item_id: z.string().min(1), content: SkillPackageContentSchema,
  }).strict()).max(8).optional(),
  control_ref: RefSchema,
  sandbox_ref: RefSchema.nullable(),
  tool_grant_refs: z.array(RefSchema),
  output_contract_ref: RefSchema.nullable(),
  expected_prompt_tokens: z.number().int().nonnegative(),
  /** Diagnostic projection of the accepted window plan, never a second budget. */
  context_estimate: ContextWindowAllocationsSchema.optional(),
  max_output_tokens: z.number().int().nonnegative().nullable(),
  snapshot_draft_ref: RefSchema,
  audit_refs: InvocationAuditRefsSchema,
}).strict().superRefine((delivery, context) => {
  const planned = new Map(delivery.planned_items.map((item) => [item.item_id, item]));
  const packageIds = new Set<string>();
  for (const skill of delivery.skill_packages ?? []) {
    const item = planned.get(skill.source_item_id);
    if (!item || item.semantic_role !== "delegated_instruction" || !item.required
      || packageIds.has(skill.content.skill_package_id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Skill files require a distinct mandatory delegated instruction", path: ["skill_packages"] });
    }
    packageIds.add(skill.content.skill_package_id);
  }
  if (planned.size !== delivery.planned_items.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "planned item ids must be unique",
      path: ["planned_items"],
    });
  }
  const representedIds = delivery.message_blocks.flatMap((block) => block.source_item_ids);
  const represented = new Set(representedIds);
  if (represented.size !== representedIds.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Each planned item must be represented exactly once",
      path: ["message_blocks"],
    });
  }
  for (const [index, item] of delivery.planned_items.entries()) {
    if (!represented.has(item.item_id)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Every planned item must be represented in a delivery block",
        path: ["planned_items", index, "item_id"],
      });
    }
  }
  for (const [blockIndex, block] of delivery.message_blocks.entries()) {
    for (const [sourceIndex, itemId] of block.source_item_ids.entries()) {
      const plannedItem = planned.get(itemId);
      if (!plannedItem) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Delivery blocks may reference only planned context items",
          path: ["message_blocks", blockIndex, "source_item_ids", sourceIndex],
        });
      } else if (plannedItem.semantic_role !== block.semantic_role) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Delivery blocks must preserve each planned item's semantic role",
          path: ["message_blocks", blockIndex, "semantic_role"],
        });
      }
    }
  }
  if (delivery.delivery_kind === "agent_task"
    && (!delivery.planned_items.some((item) => item.required && item.semantic_role === "user_input")
      || delivery.message_blocks.length === 0)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Agent-task deliveries require planned mandatory user input",
      path: ["planned_items"],
    });
  }
  if (delivery.audit_refs.delivery_id !== delivery.id) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "audit_refs.delivery_id must match delivery id",
      path: ["audit_refs", "delivery_id"],
    });
  }
  if (delivery.audit_refs.execution_control_snapshot_id !== delivery.control_ref.id) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "audit control id must match control_ref",
      path: ["audit_refs", "execution_control_snapshot_id"],
    });
  }
  if (delivery.audit_refs.invocation_snapshot_id !== delivery.snapshot_draft_ref.id) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "audit snapshot id must match snapshot_draft_ref",
      path: ["audit_refs", "invocation_snapshot_id"],
    });
  }
});
export type InvocationDelivery = z.infer<typeof InvocationDeliverySchema>;

export const ContextCaptureStatusSchema = z.enum(["complete", "recovered", "partial"]);

export const DeliveryAcknowledgementSchema = z.object({
  status: z.enum(["accepted", "rejected", "failed"]),
  acknowledged_at: ISODateTimeSchema,
  adapter_receipt_ref: RefSchema.nullable(),
}).strict();
export type DeliveryAcknowledgement = z.infer<typeof DeliveryAcknowledgementSchema>;

export const InvocationSnapshotSafeSchema = z.object({
  id: IdSchema,
  invocation_id: IdSchema,
  delivery_id: IdSchema,
  attempt: z.number().int().positive(),
  space_id: IdSchema,
  actor: RuntimeContextActorSchema,
  project_id: IdSchema.nullable(),
  project_folder_id: IdSchema.nullable(),
  agent_id: IdSchema.nullable(),
  work_context_scope_id: IdSchema.nullable(),
  runtime_session_binding_ref: RefSchema.nullable(),
  control_ref: RefSchema,
  setup_ref: RefSchema.nullable(),
  governing_policy_version_refs: z.array(RefSchema).min(1),
  audit_refs: InvocationAuditRefsSchema,
  source_refs: z.array(RefSchema),
  included_item_hashes: z.array(z.string()),
  dropped_items: z.array(DroppedContextWindowDecisionSchema),
  budget: ContextWindowPlanSchema,
  renderer_version: z.string().min(1),
  planned_tokens: z.number().int().nonnegative(),
  actual_tokens: z.number().int().nonnegative().nullable(),
  delivered_at: ISODateTimeSchema.nullable(),
  acknowledgement: DeliveryAcknowledgementSchema.nullable(),
  checkpoint_cursor: z.number().int().nonnegative().nullable(),
  capture_status: ContextCaptureStatusSchema,
  error_code: z.string().nullable(),
  created_at: ISODateTimeSchema,
  ...SecretResponseGuards,
}).strict().superRefine((snapshot, context) => {
  if (snapshot.audit_refs.delivery_id !== snapshot.delivery_id
    || snapshot.audit_refs.invocation_snapshot_id !== snapshot.id
    || snapshot.audit_refs.execution_control_snapshot_id !== snapshot.control_ref.id) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Snapshot audit references must match snapshot authorities",
      path: ["audit_refs"],
    });
  }
  if (snapshot.planned_tokens !== snapshot.budget.planned_prompt_tokens) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "planned_tokens must match budget.planned_prompt_tokens",
      path: ["planned_tokens"],
    });
  }
  const expectedDropped = snapshot.budget.decisions
    .filter((decision) => decision.decision !== "included")
    .map(windowDecisionKey)
    .sort();
  const actualDropped = snapshot.dropped_items.map(windowDecisionKey).sort();
  if (expectedDropped.length !== actualDropped.length
    || expectedDropped.some((decision, index) => decision !== actualDropped[index])) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "dropped_items must exactly match non-included budget decisions",
      path: ["dropped_items"],
    });
  }
});
export type InvocationSnapshotSafe = z.infer<typeof InvocationSnapshotSafeSchema>;

export const SemanticCheckpointCorrectionRequestSchema = z.object({
  checkpoint_id: IdSchema,
  canonical_ref: RefSchema,
  correction: JsonObjectSchema,
}).strict();

export const ContextEventSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  work_context_scope_id: IdSchema,
  scope_sequence: z.number().int().positive(),
  event_type: z.string().trim().min(1).max(64),
  canonical_ref: RefSchema,
  actor_user_id: IdSchema.nullable(),
  agent_id: IdSchema.nullable(),
  invocation_id: IdSchema.nullable(),
  semantic_role: RuntimeContextSemanticRoleSchema.nullable(),
  trust: RuntimeContextTrustSchema,
  sensitivity: RuntimeContextSensitivitySchema,
  token_estimate: z.number().int().nonnegative(),
  confirmation_state: z.enum(["observed", "candidate", "confirmed", "corrected"]),
  source_refs: z.array(RefSchema),
  capture_status: ContextCaptureStatusSchema,
  created_at: ISODateTimeSchema,
}).strict();
export type ContextEvent = z.infer<typeof ContextEventSchema>;

/**
 * Untrusted adapter/runtime report. The gateway resolves the invocation's
 * scope and derives sequence, actor, trust, sensitivity, confirmation, and
 * capture status before persisting a ContextEvent.
 */
export const RuntimeContextEventIngressSchema = z.object({
  invocation_id: IdSchema,
  event_type: z.string().trim().min(1).max(64),
  canonical_ref: RefSchema,
  semantic_role: RuntimeContextSemanticRoleSchema.nullable(),
  token_estimate: z.number().int().nonnegative(),
}).strict();
export type RuntimeContextEventIngress = z.infer<typeof RuntimeContextEventIngressSchema>;

export const MicroCheckpointCaptureGapSchema = z.object({
  code: z.string().trim().min(1).max(64),
  after_cursor: z.number().int().nonnegative(),
  before_cursor: z.number().int().nonnegative().nullable(),
  detail: z.string().trim().max(2000).nullable(),
}).strict().superRefine((gap, context) => {
  if (gap.before_cursor !== null && gap.before_cursor <= gap.after_cursor) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "before_cursor must be greater than after_cursor",
      path: ["before_cursor"],
    });
  }
});

export const MicroCheckpointSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  work_context_scope_id: IdSchema,
  version: z.number().int().positive(),
  event_head_cursor: z.number().int().nonnegative(),
  checkpoint_cursor: z.number().int().nonnegative(),
  capture_status: ContextCaptureStatusSchema,
  message_refs: z.array(RefSchema),
  artifact_refs: z.array(RefSchema),
  tool_refs: z.array(RefSchema),
  invocation_snapshot_refs: z.array(RefSchema),
  capture_gaps: z.array(MicroCheckpointCaptureGapSchema),
  created_at: ISODateTimeSchema,
}).strict().superRefine((checkpoint, context) => {
  if (checkpoint.checkpoint_cursor > checkpoint.event_head_cursor) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "checkpoint_cursor cannot exceed event_head_cursor",
      path: ["checkpoint_cursor"],
    });
  }
  if (checkpoint.capture_status === "complete" && checkpoint.capture_gaps.length > 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "complete checkpoints cannot contain capture gaps",
      path: ["capture_gaps"],
    });
  }
  if (checkpoint.capture_status === "partial" && checkpoint.capture_gaps.length === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "partial checkpoints must identify at least one capture gap",
      path: ["capture_gaps"],
    });
  }
});
export type MicroCheckpoint = z.infer<typeof MicroCheckpointSchema>;

export const SemanticCheckpointStatementSchema = z.object({
  id: IdSchema,
  text: z.string().trim().min(1).max(10_000),
  confirmation_state: z.enum(["candidate", "confirmed", "corrected"]),
  source_refs: z.array(RefSchema).min(1),
}).strict();

export const SemanticCheckpointFactSchema = SemanticCheckpointStatementSchema.extend({
  fact_status: z.enum(["asserted", "disputed", "superseded"]),
}).strict();

export const SemanticCheckpointTaskSchema = z.object({
  id: IdSchema,
  text: z.string().trim().min(1).max(10_000),
  status: z.enum(["open", "in_progress", "blocked", "completed"]),
  source_refs: z.array(RefSchema).min(1),
}).strict();

export const SemanticCheckpointSourceSchema = z.object({
  ref: RefSchema,
  confirmation_authority: z.enum(["none", "canonical_user", "approved_domain"]),
}).strict();

const SemanticCheckpointExtractionStatementSchema = z.object({
  id: IdSchema,
  text: z.string().trim().min(1).max(10_000),
  confirmation_state: z.literal("candidate"),
  source_refs: z.array(RefSchema).min(1),
}).strict();

/**
 * Strict one-shot extractor output. It deliberately cannot claim confirmation
 * authority; the gateway resolves every cited ref against canonical records
 * before constructing a persisted SemanticCheckpoint.
 */
export const SemanticCheckpointExtractionSchema = z.object({
  goals: z.array(SemanticCheckpointExtractionStatementSchema),
  user_intent: z.array(SemanticCheckpointExtractionStatementSchema),
  decisions: z.array(SemanticCheckpointExtractionStatementSchema),
  constraints: z.array(SemanticCheckpointExtractionStatementSchema),
  facts: z.array(SemanticCheckpointExtractionStatementSchema.extend({
    fact_status: z.enum(["asserted", "disputed", "superseded"]),
  }).strict()),
  open_questions: z.array(SemanticCheckpointExtractionStatementSchema),
  tasks: z.array(z.object({
    id: IdSchema,
    text: z.string().trim().min(1).max(10_000),
    status: z.enum(["open", "in_progress", "blocked", "completed"]),
    source_refs: z.array(RefSchema).min(1),
  }).strict()),
  artifact_refs: z.array(RefSchema),
  tool_refs: z.array(RefSchema),
  correction_refs: z.array(RefSchema),
}).strict();
export type SemanticCheckpointExtraction = z.infer<typeof SemanticCheckpointExtractionSchema>;

/** Server-enriched persisted projection; never parse extractor output with this schema. */
export const SemanticCheckpointSchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  work_context_scope_id: IdSchema,
  version: z.number().int().positive(),
  covered_cursor: z.number().int().nonnegative(),
  goals: z.array(SemanticCheckpointStatementSchema),
  user_intent: z.array(SemanticCheckpointStatementSchema),
  decisions: z.array(SemanticCheckpointStatementSchema),
  constraints: z.array(SemanticCheckpointStatementSchema),
  facts: z.array(SemanticCheckpointFactSchema),
  open_questions: z.array(SemanticCheckpointStatementSchema),
  tasks: z.array(SemanticCheckpointTaskSchema),
  artifact_refs: z.array(RefSchema),
  tool_refs: z.array(RefSchema),
  correction_refs: z.array(RefSchema),
  source_refs: z.array(SemanticCheckpointSourceSchema),
  extractor_ref: RefSchema,
  created_at: ISODateTimeSchema,
}).strict().superRefine((checkpoint, context) => {
  const sourcesByRef = new Map(checkpoint.source_refs.map((source) => [refKey(source.ref), source]));
  const citedRefs = [
    ...checkpoint.goals,
    ...checkpoint.user_intent,
    ...checkpoint.decisions,
    ...checkpoint.constraints,
    ...checkpoint.facts,
    ...checkpoint.open_questions,
    ...checkpoint.tasks,
  ].flatMap((entry) => entry.source_refs);
  for (const cited of citedRefs) {
    if (!sourcesByRef.has(refKey(cited))) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Checkpoint entry cites a ref absent from source_refs",
        path: ["source_refs"],
      });
    }
  }
  const confirmedEntries = [
    ...checkpoint.goals,
    ...checkpoint.user_intent,
    ...checkpoint.decisions,
    ...checkpoint.constraints,
    ...checkpoint.facts,
    ...checkpoint.open_questions,
  ].filter((entry) => entry.confirmation_state === "confirmed");
  for (const entry of confirmedEntries) {
    const hasAuthority = entry.source_refs.some((cited) => {
      const source = sourcesByRef.get(refKey(cited));
      return source?.confirmation_authority === "canonical_user"
        || source?.confirmation_authority === "approved_domain";
    });
    if (!hasAuthority) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Confirmed checkpoint entry requires canonical user or approved domain evidence",
        path: ["source_refs"],
      });
    }
  }
});
export type SemanticCheckpoint = z.infer<typeof SemanticCheckpointSchema>;

function refKey(ref: z.infer<typeof RefSchema>): string {
  return `${ref.type}\u0000${ref.id}\u0000${ref.version ?? ""}`;
}

function windowDecisionKey(decision: z.infer<typeof ContextWindowDecisionSchema>): string {
  return JSON.stringify([
    decision.item_id,
    decision.decision,
    decision.reason,
    decision.planned_tokens,
  ]);
}

export const RUN_CONTEXT_TRACE_LIMITS = {
  maxPlannedItems: 64,
  maxRetrievalOmitted: 20,
  maxNoteRecallCandidates: 10,
  maxNoteRecallExcerpts: 3,
  maxAcpSections: 24,
  maxAttempts: 20,
} as const;

export const ContextTraceStageSchema = z.enum([
  "not_planned",
  "planned",
  "failed_before_dispatch",
  "adapter_prepared",
  "launch_bound",
  "dispatched_to_host",
  "acp_session_ready",
  "acp_prompt_sent",
  "acp_turn_completed",
  "adapter_acknowledged",
  "adapter_failed",
  "legacy_unrecorded",
]);
export type ContextTraceStage = z.infer<typeof ContextTraceStageSchema>;

export const ContextTraceProjectItemSchema = z.object({
  status: z.enum(["included", "omitted"]),
  reason: z.string().trim().min(1).max(96),
  ref: RefSchema.nullable(),
}).strict();
export type ContextTraceProjectItem = z.infer<typeof ContextTraceProjectItemSchema>;

export const ContextTraceRetrievalOmittedSchema = z.object({
  source_ref: RefSchema,
  rank: z.number().int().positive(),
  reason: z.enum([
    "excluded_or_outside_ref_scope",
    "egress_or_version_ineligible",
    "truncated_by_max_results",
  ]),
}).strict();
export type ContextTraceRetrievalOmitted = z.infer<typeof ContextTraceRetrievalOmittedSchema>;

export const ContextTracePlannedItemSchema = z.object({
  item_id: z.string().trim().min(1).max(128),
  source_ref: RefSchema,
  acquisition: RuntimeContextAcquisitionSchema,
  selection: RuntimeContextSelectionSchema,
  semantic_role: RuntimeContextSemanticRoleSchema,
  decision: z.enum(["included", "trimmed", "blocked"]),
  reason: z.string().trim().min(1).max(96),
  original_tokens: z.number().int().nonnegative(),
  planned_tokens: z.number().int().nonnegative(),
  original_chars: z.number().int().nonnegative(),
  delivered_chars: z.number().int().nonnegative(),
  trimmed: z.boolean(),
  trim_side: z.enum(["head", "tail"]).nullable(),
}).strict();
export type ContextTracePlannedItem = z.infer<typeof ContextTracePlannedItemSchema>;

export const ContextTracePlannedSchema = z.object({
  recorded_at: ISODateTimeSchema,
  project_context: z.object({
    project_id: IdSchema.nullable(),
    standing_mode: z.enum(["sent", "held_in_resumed_session", "not_applicable"]),
    project_instruction: ContextTraceProjectItemSchema,
    project_brief: ContextTraceProjectItemSchema,
    agent_instruction: ContextTraceProjectItemSchema,
    room_identity: z.object({
      status: z.enum(["included", "omitted"]),
      reason: z.string().trim().min(1).max(96),
    }).strict(),
  }).strict(),
  continuity: z.object({
    status: z.enum(["included", "skipped", "empty"]),
    reason: z.string().trim().min(1).max(96),
  }).strict(),
  retrieval: z.object({
    status: z.enum(["executed", "skipped"]),
    reason: z.string().trim().min(1).max(96),
    mode: z.enum(["exact", "hybrid", "broad"]).nullable(),
    object_types: z.array(z.string().trim().min(1).max(64)).max(16),
    max_results: z.number().int().nonnegative().nullable(),
    isolated_project_id: IdSchema.nullable(),
    authorized_candidates_found: z.number().int().nonnegative(),
    selected_count: z.number().int().nonnegative(),
    omitted_candidates: z.array(ContextTraceRetrievalOmittedSchema).max(RUN_CONTEXT_TRACE_LIMITS.maxRetrievalOmitted),
  }).strict(),
  explicit_references: z.object({
    pinned_requested_count: z.number().int().nonnegative(),
    one_off_requested_count: z.number().int().nonnegative(),
    included_count: z.number().int().nonnegative(),
    omitted_excluded_or_duplicate_count: z.number().int().nonnegative(),
    omitted_unavailable_count: z.number().int().nonnegative(),
  }).strict(),
  window_budget: z.object({
    model: z.string().min(1).max(256).nullable(),
    model_catalog_version: z.string().min(1).max(64),
    total_window_tokens: z.number().int().positive().nullable(),
    reserved_output_tokens: z.number().int().nonnegative(),
    provider_overhead_tokens: z.number().int().nonnegative(),
    planned_prompt_tokens: z.number().int().nonnegative(),
    allocations: ContextWindowAllocationsSchema,
  }).strict(),
  items: z.array(ContextTracePlannedItemSchema).max(RUN_CONTEXT_TRACE_LIMITS.maxPlannedItems),
  items_truncated: z.boolean(),
}).strict();
export type ContextTracePlanned = z.infer<typeof ContextTracePlannedSchema>;

export const ContextTraceNoteRecallCandidateSchema = z.object({
  note_id: IdSchema,
  version: z.string().trim().min(1).max(64).nullable(),
  rank: z.number().int().positive(),
  decision: z.enum(["selected", "omitted"]),
  reason: z.enum([
    "selected",
    "delivery_withheld",
    "audience_or_release_withheld",
    "term_not_in_extracted_passage",
    "serialized_passage_exceeds_limit",
    "prompt_char_limit_exceeded",
    "note_inputs_missing",
    "scoped_proof_unavailable",
    "not_selected_single_note_limit",
  ]),
  original_text_chars: z.number().int().nonnegative().nullable(),
  extracted_text_chars: z.number().int().nonnegative().nullable(),
  text_offset: z.number().int().nonnegative().nullable(),
  text_end: z.number().int().nonnegative().nullable(),
  truncated: z.boolean().nullable(),
  serialized_chars: z.number().int().nonnegative().nullable(),
}).strict();
export type ContextTraceNoteRecallCandidate = z.infer<typeof ContextTraceNoteRecallCandidateSchema>;

export const ContextTraceSelectedNoteSchema = z.object({
  note_id: IdSchema,
  version: z.string().trim().min(1).max(64).nullable(),
  original_text_chars: z.number().int().nonnegative(),
  extracted_text_chars: z.number().int().nonnegative(),
  text_offset: z.number().int().nonnegative(),
  text_end: z.number().int().nonnegative(),
  text_limit: z.number().int().positive(),
  truncated: z.boolean(),
  serialized_chars: z.number().int().nonnegative(),
  serialized_char_limit: z.number().int().positive(),
  blocks_included: z.number().int().nonnegative(),
  blocks_total: z.number().int().nonnegative(),
  blocks_truncated: z.boolean(),
  /**
   * The exact delivered ranges, in reading order, when recall chose excerpts
   * (absent on records written before excerpts). `text_offset`/`text_end` then
   * bound them and `extracted_text_chars` is their total length.
   */
  excerpts: z.array(z.object({
    text_offset: z.number().int().nonnegative(),
    text_end: z.number().int().nonnegative(),
  }).strict()).min(1).max(RUN_CONTEXT_TRACE_LIMITS.maxNoteRecallExcerpts).optional(),
}).strict();
export type ContextTraceSelectedNote = z.infer<typeof ContextTraceSelectedNoteSchema>;

export const ContextTraceNoteRecallSchema = z.object({
  status: z.enum(["selected", "no_match", "all_candidates_omitted", "skipped", "not_run"]),
  reason: z.string().trim().min(1).max(96),
  scope_kind: z.enum(["project", "personal_grant"]).nullable(),
  project_id: IdSchema.nullable(),
  term_count: z.number().int().nonnegative(),
  authorized_candidates_found: z.number().int().nonnegative(),
  injected_into_acp_prompt: z.boolean(),
  selected_note: ContextTraceSelectedNoteSchema.nullable(),
  candidates: z.array(ContextTraceNoteRecallCandidateSchema).max(RUN_CONTEXT_TRACE_LIMITS.maxNoteRecallCandidates),
}).strict();
export type ContextTraceNoteRecall = z.infer<typeof ContextTraceNoteRecallSchema>;

export const ContextTraceAcpSectionSchema = z.object({
  kind: z.enum([
    "channel_notice",
    "authoritative_instructions",
    "reference_data",
    "related_note_reference",
    "prior_user_context",
    "current_user_input",
    "run_control",
    "attachments_notice",
    "verbatim_user_input",
    "raw_prompt",
  ]),
  chars: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type ContextTraceAcpSection = z.infer<typeof ContextTraceAcpSectionSchema>;

export const ContextTraceAcpDispatchSchema = z.object({
  frame_sent_to_host: z.boolean(),
  acp_prompt_sent: z.boolean(),
  acp_prompt_count: z.number().int().nonnegative(),
  acp_turn_completed: z.boolean(),
  acp_last_phase: z.string().trim().min(1).max(64).nullable(),
  only_current_input_verbatim: z.boolean(),
  prompt_turn_count: z.number().int().nonnegative(),
  total_blocks: z.number().int().nonnegative(),
  text_block_count: z.number().int().nonnegative(),
  attachment_block_count: z.number().int().nonnegative(),
  skill_link_count: z.number().int().nonnegative(),
  total_text_chars: z.number().int().nonnegative(),
  max_prompt_chars: z.number().int().positive().nullable(),
  exceeded_prompt_char_limit: z.boolean(),
  run_control_sources: z.array(z.enum(["execution_workspace", "work_surface", "ordinary_tools"])).max(8),
  sections: z.array(ContextTraceAcpSectionSchema).max(RUN_CONTEXT_TRACE_LIMITS.maxAcpSections),
}).strict();
export type ContextTraceAcpDispatch = z.infer<typeof ContextTraceAcpDispatchSchema>;

export const ContextTraceActualSchema = z.object({
  recorded_at: ISODateTimeSchema,
  adapter_kind: z.string().trim().min(1).max(64),
  runtime_key: z.string().trim().min(1).max(64).nullable(),
  delivery_status: z.enum(["pending", "accepted", "rejected", "failed"]),
  last_confirmed_stage: ContextTraceStageSchema,
  failure_code: z.string().trim().min(1).max(128).nullable(),
  session_mode: z.enum(["fresh", "resumed", "resume_failed", "not_applicable"]),
  standing_items_sent: z.boolean().nullable(),
  note_recall: ContextTraceNoteRecallSchema,
  staged_scoped_prompt: z.object({
    present: z.boolean(),
    expanded: z.boolean(),
    withheld_present: z.boolean(),
  }).strict(),
  acp_dispatch: ContextTraceAcpDispatchSchema.nullable(),
}).strict();
export type ContextTraceActual = z.infer<typeof ContextTraceActualSchema>;

export const ContextTraceUnobservableSchema = z.object({
  code: z.enum([
    "vendor_internal_prompt_handling",
    "model_attention_and_usage",
    "resumed_session_retention",
    "legacy_run_unrecorded",
    "summary_access_withheld",
  ]),
  note: z.string().trim().min(1).max(320),
}).strict();
export type ContextTraceUnobservable = z.infer<typeof ContextTraceUnobservableSchema>;

export const RunContextTraceAttemptSchema = z.object({
  attempt: z.number().int().positive(),
  delivery_id: IdSchema,
  invocation_snapshot_id: IdSchema.nullable(),
  snapshot_status: z.string().trim().min(1).max(32).nullable(),
  recorded: z.boolean(),
  last_confirmed_stage: ContextTraceStageSchema,
  planned: ContextTracePlannedSchema.nullable(),
  actual: ContextTraceActualSchema.nullable(),
  unobservable: z.array(ContextTraceUnobservableSchema).max(8),
}).strict();
export type RunContextTraceAttempt = z.infer<typeof RunContextTraceAttemptSchema>;

export const RunContextTraceSchema = z.object({
  schema_version: z.literal("run_context_trace.v1"),
  run_id: IdSchema,
  withheld: z.boolean(),
  withheld_reason: z.enum(["summary_access_only"]).nullable(),
  last_confirmed_stage: ContextTraceStageSchema.nullable(),
  attempts: z.array(RunContextTraceAttemptSchema).max(RUN_CONTEXT_TRACE_LIMITS.maxAttempts),
  attempts_truncated: z.boolean(),
  unobservable: z.array(ContextTraceUnobservableSchema).max(8),
  ...SecretResponseGuards,
}).strict();
export type RunContextTrace = z.infer<typeof RunContextTraceSchema>;
