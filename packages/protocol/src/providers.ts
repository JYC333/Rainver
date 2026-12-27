/**
 * Provider and model-provider credential-channel contracts.
 *
 * These schemas mirror the public provider API and make the credential boundary
 * explicit. They are contracts only: no provider
 * client, no secret storage, no credential release, no transport, no authority.
 */

import { z } from "zod";
import { IdSchema, ISODateTimeSchema, SecretResponseGuards } from "./common.js";

export const PROVIDER_TYPE_VALUES = [
  "openai",
  "openai_codex",
  "anthropic",
  "minimax",
  "openrouter",
  "deepseek",
  "ollama",
  "zeroentropy",
  "cohere",
  "openai_compatible",
] as const;
export type ProviderTypeValue = (typeof PROVIDER_TYPE_VALUES)[number];
export function isProviderType(value: string): value is ProviderTypeValue {
  return (PROVIDER_TYPE_VALUES as readonly string[]).includes(value);
}

export const CREDENTIAL_CHANNEL_VALUES = [
  "model_provider_api_key",
  "managed_subscription_oauth",
  "cli_login_state",
] as const;
export type CredentialChannelValue = (typeof CREDENTIAL_CHANNEL_VALUES)[number];
export function isCredentialChannel(value: string): value is CredentialChannelValue {
  return (CREDENTIAL_CHANNEL_VALUES as readonly string[]).includes(value);
}

/** Model provider response DTO; response-only and secret-free. */
/**
 * How the Provider is deployed, as its owner declared it. `trusted_local`
 * is a Space owner/admin's statement that a self-hosted service performs
 * inference where it runs; together with an instance-network endpoint and a
 * non-cloud model it makes the Provider a local egress destination.
 */
export const ProviderDeploymentSchema = z.enum(["cloud", "trusted_local"]);
export type ProviderDeployment = z.infer<typeof ProviderDeploymentSchema>;

export const ModelProviderDTOSchema = z
  .object({
    id: IdSchema,
    /** Effective active space for this response. */
    space_id: IdSchema,
    /** Home/creation space of the provider row. */
    home_space_id: IdSchema.nullish(),
    owner_user_id: IdSchema.nullish(),
    grant_id: IdSchema.nullish(),
    name: z.string(),
    provider_type: z.string(),
    base_url: z.string(),
    deployment: ProviderDeploymentSchema,
    network_profile_id: IdSchema.nullish(),
    claude_compatible_base_url: z.string().nullish(),
    openai_compatible_base_url: z.string().nullish(),
    default_model: z.string().nullish(),
    available_models: z.array(z.string()),
    enabled: z.boolean(),
    is_default: z.boolean(),
    has_api_key: z.boolean(),
    has_subscription: z.boolean().optional(),
    /** Set for every managed subscription Provider, connected or not; `has_subscription` says whether it is connected. */
    subscription_type: z.enum(["anthropic", "openai_codex"]).nullish(),
    subscription_quota: z.object({
      available: z.boolean(),
      session_pct: z.number().nullish(),
      session_resets: z.string().nullish(),
      week_pct: z.number().nullish(),
      week_resets: z.string().nullish(),
      checked_at: z.string().nullish(),
      error: z.string().nullish(),
    }).nullish().optional(),
    manageable: z.boolean().optional(),
    grant_enabled: z.boolean().optional(),
    created_at: ISODateTimeSchema,
    updated_at: ISODateTimeSchema,
    ...SecretResponseGuards,
  })
  .passthrough();
export type ModelProviderDTO = z.infer<typeof ModelProviderDTOSchema>;

/**
 * Request body for creating or replacing a ModelProvider. `api_key` is
 * request-only secret material and must never appear in `ModelProviderDTO`.
 */
export const ModelProviderCreateRequestSchema = z.object({
  name: z.string().min(1),
  provider_type: z.string().min(1),
  base_url: z.string().min(1),
  deployment: ProviderDeploymentSchema.optional(),
  network_profile_id: IdSchema.nullish(),
  claude_compatible_base_url: z.string().nullish(),
  openai_compatible_base_url: z.string().nullish(),
  api_key: z.string().nullish(),
  default_model: z.string().nullish(),
  available_models: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  is_default: z.boolean().optional(),
});

/** Request body for patching a ModelProvider. All fields are optional. */
export const ModelProviderUpdateRequestSchema = z.object({
  name: z.string().min(1).optional(),
  provider_type: z.string().min(1).optional(),
  base_url: z.string().min(1).optional(),
  deployment: ProviderDeploymentSchema.optional(),
  network_profile_id: IdSchema.nullish(),
  claude_compatible_base_url: z.string().nullish(),
  openai_compatible_base_url: z.string().nullish(),
  api_key: z.string().nullish(),
  default_model: z.string().nullish(),
  available_models: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  is_default: z.boolean().optional(),
});

export const ModelProviderSpaceGrantRequestSchema = z.object({
  space_id: IdSchema,
  enabled: z.boolean().optional(),
  is_default: z.boolean().optional(),
  network_profile_id: IdSchema.nullish(),
});

export const ModelProviderSpaceGrantDTOSchema = z
  .object({
    id: IdSchema,
    provider_id: IdSchema,
    space_id: IdSchema,
    owner_user_id: IdSchema.nullish(),
    granted_by_user_id: IdSchema.nullish(),
    enabled: z.boolean(),
    is_default: z.boolean(),
    network_profile_id: IdSchema.nullish(),
    created_at: ISODateTimeSchema,
    updated_at: ISODateTimeSchema,
    ...SecretResponseGuards,
  })
  .passthrough();

export const ModelProviderModelsResponseSchema = z.object({
  models: z.array(z.string()),
  source: z.union([z.literal("configured"), z.literal("live")]),
});

/**
 * `GET /providers/vendors`: the server-owned vendor registry, secret-free.
 *
 * These are facts rainver owns about a vendor — identity, wire protocol,
 * what it can be asked to do, where it publishes its API, and how it is
 * credentialed. The client reads them. Do not keep a second copy. The two
 * would diverge.
 */
export const ProviderVendorDTOSchema = z
  .object({
    id: z.string().min(1),
    display_name: z.string().min(1),
    protocol: z.string().min(1),
    supports_chat: z.boolean(),
    supports_structured_output: z.boolean(),
    supports_embedding: z.boolean(),
    supports_rerank: z.boolean(),
    default_base_url: z.string().nullable(),
    api_key_required: z.boolean(),
    subscription_only: z.boolean(),
    self_hostable: z.boolean(),
    ...SecretResponseGuards,
  })
  .strict();
export type ProviderVendorDTO = z.infer<typeof ProviderVendorDTOSchema>;

export const ProviderVendorListResponseSchema = z.array(ProviderVendorDTOSchema);

export const ProviderPresetModeSchema = z.enum(["chat", "embedding", "rerank"]);
export type ProviderPresetMode = z.infer<typeof ProviderPresetModeSchema>;

export const ProviderPresetDTOSchema = z
  .object({
    id: z.string().min(1),
    mode: ProviderPresetModeSchema,
    label: z.string().min(1),
    description: z.string().nullish(),
    name: z.string().min(1),
    provider_type: z.enum(PROVIDER_TYPE_VALUES),
    base_url: z.string().min(1),
    claude_compatible_base_url: z.string().nullish(),
    openai_compatible_base_url: z.string().nullish(),
    default_model: z.string().nullish(),
    available_models: z.array(z.string()),
    embedding_dimensions: z.number().int().positive().nullish(),
    embedding_dimension_options: z.array(z.number().int().positive()).optional(),
    api_key_required: z.boolean(),
    task: z.string().nullish(),
    ...SecretResponseGuards,
  })
  .passthrough();
export type ProviderPresetDTO = z.infer<typeof ProviderPresetDTOSchema>;

export const ProviderPresetListResponseSchema = z.array(ProviderPresetDTOSchema);

export const ProviderFromPresetCreateRequestSchema = z.object({
  preset_id: z.string().min(1),
  api_key: z.string().nullish(),
  name: z.string().min(1).optional(),
  network_profile_id: IdSchema.nullish(),
  default_model: z.string().nullish(),
  available_models: z.array(z.string()).optional(),
  embedding_dimensions: z.number().int().min(64).max(4096).optional(),
  is_default: z.boolean().optional(),
});
export type ProviderFromPresetCreateRequest = z.infer<
  typeof ProviderFromPresetCreateRequestSchema
>;

export const ProviderFromPresetCreateResponseSchema = z.object({
  provider: ModelProviderDTOSchema,
});
export type ProviderFromPresetCreateResponse = z.infer<
  typeof ProviderFromPresetCreateResponseSchema
>;

export const ProviderConnectionTestResultSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  model: z.string().nullish(),
});

export const ManagedSubscriptionTypeSchema = z.enum(["anthropic", "openai_codex"]);
export type ManagedSubscriptionType = z.infer<typeof ManagedSubscriptionTypeSchema>;

export const ManagedSubscriptionLoginInputSchema = z.object({
  input: z.string().min(1),
});

export const ManagedSubscriptionQuotaSchema = z.object({
  available: z.boolean(),
  session_pct: z.number().nullish(),
  session_resets: z.string().nullish(),
  week_pct: z.number().nullish(),
  week_resets: z.string().nullish(),
  checked_at: z.string().nullish(),
  error: z.string().nullish(),
});

export const ProviderChatMessageSchema = z.object({
  role: z.string().min(1),
  content: z.string(),
});

/**
 * Public credential-channel metadata. This is not a secret carrier and does not
 * model the encrypted `Credential.secret_ref` value.
 */
export const CredentialChannelMetadataSchema = z.discriminatedUnion("channel", [
  z.object({
    channel: z.literal("model_provider_api_key"),
    pooled: z.boolean(),
    rotated: z.boolean(),
  }),
  z.object({
    channel: z.literal("managed_subscription_oauth"),
    pooled: z.literal(false),
    rotated: z.literal(false),
    owner_bound: z.literal(true),
  }),
  z.object({
    channel: z.literal("cli_login_state"),
    pooled: z.literal(false),
    rotated: z.literal(false),
  }),
]);

/** Owner-only API subscription meters; separate from Rainver's token/cost ledger. */
export const ApiPlanUsageWindowSchema = z.object({
  id: z.string(), label: z.string(), used_pct: z.number().min(0).max(100), resets_at: ISODateTimeSchema.nullable(),
}).strict();
export type ApiPlanUsageWindow = z.infer<typeof ApiPlanUsageWindowSchema>;
export const ApiPlanUsageProviderSchema = z.object({
  provider_id: IdSchema, name: z.string(), vendor: z.enum(["minimax", "kimi", "zai"]),
}).strict();
export type ApiPlanUsageProvider = z.infer<typeof ApiPlanUsageProviderSchema>;
/**
 * `source_revision`: the opaque revision of the connection the reading was
 * taken with (`ConversationPlanSource.revision`); derived from row revisions,
 * never from a key. Absent from older servers.
 */
export const ApiPlanUsageSnapshotSchema = z.object({
  provider_id: IdSchema, checked_at: ISODateTimeSchema, windows: z.array(ApiPlanUsageWindowSchema),
  source_revision: z.string().min(1).max(80).optional(),
}).strict();
export type ApiPlanUsageSnapshot = z.infer<typeof ApiPlanUsageSnapshotSchema>;
/** Plan vendors a CLI copy can be linked to as its billing source. */
export const API_PLAN_USAGE_LINK_VENDORS = ["minimax"] as const;
/**
 * One CLI copy (Host + runtime + installation) the viewer manages, with the API
 * plan connection they chose as its billing source in this Space. `linked`
 * names a connection listed in `items`; `unavailable` means the chosen
 * connection is no longer the viewer's usable plan connection here (its id is
 * withheld); `unlinked` means no source was chosen. A link only records the
 * person's choice; it never identifies the CLI's own login.
 */
export const ApiPlanUsageCliCopySchema = z.object({
  host_id: IdSchema, host_name: z.string(), runtime_key: z.string(), runtime_name: z.string(), installation: z.string(),
  /** The name of an added CLI account (`nativeAccounts.ts`); absent for the copy's own login. */
  account_label: z.string().optional(),
  state: z.enum(["linked", "unlinked", "unavailable"]),
  provider_id: IdSchema.nullable(),
}).strict();
export type ApiPlanUsageCliCopy = z.infer<typeof ApiPlanUsageCliCopySchema>;
/** `GET /api/v1/providers/plan-usage`. */
export const ApiPlanUsageListSchema = z.object({
  items: z.array(ApiPlanUsageProviderSchema),
  /** Absent from older control planes. */
  cli_copies: z.array(ApiPlanUsageCliCopySchema).optional(),
}).strict();
export type ApiPlanUsageList = z.infer<typeof ApiPlanUsageListSchema>;
