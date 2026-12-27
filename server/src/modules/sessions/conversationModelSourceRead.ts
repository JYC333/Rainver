import type { ConversationModelSources, RuntimeSessionConfigOption } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { isProviderEligibleForUser, loadProviderEligibility } from "../providers/eligibility.js";
import { liveMiniMaxConversationModels, modelsFromCapabilities, providerConversationModels, installationFreeModels } from "./providerConversationModels.js";

export interface ConversationModelSourceEvent {
  source: "native_free" | "service";
  model: string;
  return_provider_id: string | null;
  return_model_name: string | null;
}

/** The latest confirmed source switch for this Agent in this conversation. */
export async function latestConversationModelSource(
  db: Queryable,
  input: { spaceId: string; sessionId: string; agentId: string },
): Promise<ConversationModelSourceEvent | null> {
  const row = (await db.query<{ details: unknown }>(
    `SELECT metadata_json->'execution_details' AS details
       FROM messages
      WHERE space_id = $1 AND session_id = $2 AND role = 'system'
        AND metadata_json->>'execution_event' = 'execution_model_source_changed'
        AND metadata_json->'execution_details'->>'agent_id' = $3
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [input.spaceId, input.sessionId, input.agentId],
  )).rows[0]?.details;
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const details = row as Record<string, unknown>;
  const source = details.source === "native_free" || details.source === "service" ? details.source : null;
  const model = typeof details.model === "string" ? details.model : "";
  if (!source || !model) return null;
  return {
    source,
    model,
    return_provider_id: typeof details.return_provider_id === "string" ? details.return_provider_id : null,
    return_model_name: typeof details.return_model_name === "string" ? details.return_model_name : null,
  };
}

interface SourceProfile {
  runtime_key: string;
  runtime_installation: string | null;
  host_capabilities_json: unknown;
  model_provider_id: string | null;
  model_name: string | null;
  provider_type: string | null;
  provider_name: string | null;
  provider_default_model: string | null;
  provider_capabilities_json: unknown;
  profile_backend_mode: "runtime_native" | "model_provider";
  profile_model_provider_id: string | null;
  profile_model_name: string | null;
}

/**
 * Attach the two sources beside an OpenCode conversation that is on a service,
 * or that was explicitly moved to the free path. A conversation that started
 * native keeps the installation's full catalog and gets no second source.
 * The service select is never given the free ids.
 */
export async function decorateOpenCodeModelSources(
  db: Queryable,
  config: ServerConfig | null,
  input: {
    spaceId: string;
    userId: string;
    sessionId: string;
    agentId: string;
    profile: SourceProfile;
    options: RuntimeSessionConfigOption[];
    providerAvailable: boolean;
    snapshotKnown: boolean;
  },
): Promise<{ options: RuntimeSessionConfigOption[]; model_sources: ConversationModelSources } | null> {
  if (!input.snapshotKnown || input.profile.runtime_key !== "opencode" || !input.profile.runtime_installation) return null;
  const onService = input.profile.model_provider_id !== null;
  const event = onService ? null : await latestConversationModelSource(db, input);
  const onFree = !onService && event?.source === "native_free";
  if (!onService && !onFree) return null;
  const { models: free, verified } = installationFreeModels(input.profile.host_capabilities_json, input.profile.runtime_installation);
  const service = onService
    ? serviceFromSelect(input)
    : await profileService(db, config, input);
  const nativeFree = {
    models: free,
    unavailable: free.length ? null : verified ? "none_listed" as const : "prices_unverified" as const,
  };
  const options = onFree ? replaceModelSelect(input.options, free) : input.options;
  return {
    options,
    model_sources: { current: onFree ? "native_free" : "service", service, native_free: nativeFree },
  };
}

function serviceFromSelect(input: {
  profile: SourceProfile;
  options: RuntimeSessionConfigOption[];
  providerAvailable: boolean;
}): ConversationModelSources["service"] {
  if (!input.providerAvailable) return { provider_id: input.profile.model_provider_id, provider_name: null, models: [], unavailable: "provider_unavailable" };
  const select = input.options.find((option) => option.category === "model" && option.type === "select");
  const models = select?.type === "select"
    ? select.options.filter((choice) => choice.value !== "default").map((choice) => ({ value: choice.value, name: choice.name?.trim() || choice.value }))
    : [];
  return { provider_id: input.profile.model_provider_id, provider_name: input.profile.provider_name, models, unavailable: null };
}

async function profileService(
  db: Queryable,
  config: ServerConfig | null,
  input: { spaceId: string; userId: string; profile: SourceProfile },
): Promise<ConversationModelSources["service"]> {
  const providerId = input.profile.profile_backend_mode === "model_provider" ? input.profile.profile_model_provider_id : null;
  if (!providerId) return null;
  const eligibility = await loadProviderEligibility(db, input.spaceId, providerId);
  if (!eligibility || !isProviderEligibleForUser(eligibility, input.userId)) {
    return { provider_id: null, provider_name: null, models: [], unavailable: "provider_unavailable" };
  }
  const row = (await db.query<{ name: string; provider_type: string; default_model: string | null; capabilities_json: unknown }>(
    `SELECT name, provider_type, default_model, capabilities_json FROM model_providers WHERE id = $1`,
    [providerId],
  )).rows[0];
  if (!row) return { provider_id: null, provider_name: null, models: [], unavailable: "provider_unavailable" };
  const live = config
    ? await liveMiniMaxConversationModels(config, {
      spaceId: input.spaceId, providerId, providerType: row.provider_type, spend: { kind: "person", user_id: input.userId },
    })
    : { models: [], verified: row.provider_type !== "minimax" };
  const models = providerConversationModels({
    fixed: input.profile.profile_model_name,
    defaultModel: row.default_model,
    configured: modelsFromCapabilities(row.capabilities_json),
    live: live.verified ? live.models : [],
  }).map((value) => ({ value, name: value }));
  return { provider_id: providerId, provider_name: row.name, models, unavailable: null };
}

function replaceModelSelect(options: RuntimeSessionConfigOption[], free: Array<{ value: string; name: string }>): RuntimeSessionConfigOption[] {
  const rest = options.filter((option) => option.category !== "model");
  if (!free.length) return rest;
  return [...rest, {
    id: "model",
    name: "Model",
    description: null,
    category: "model",
    type: "select",
    current_value: free[0]!.value,
    options: free.map((model) => ({ value: model.value, name: model.name, description: null, group: null })),
  }];
}
