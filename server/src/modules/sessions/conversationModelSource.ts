import { randomUUID } from "node:crypto";
import type { ConversationModelSources, RuntimeSessionConfigOption, RuntimeSessionConfigSelection } from "@rainver/protocol";
import { ConversationSessionConfigError } from "./sessionConfig.js";
import type { ServerConfig } from "../../config.js";
import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import { isProviderEligibleForUser, loadProviderEligibility } from "../providers/eligibility.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { PgSessionRepository } from "./repository.js";
import { PgConversationExecutionContextRepository } from "./executionContextRepository.js";
import { profileForConversationWorkspace, runtimeAvailability } from "./executionRuntimeAvailability.js";
import {
  conversationSelectedModel,
  liveMiniMaxConversationModels,
  modelsFromCapabilities,
  providerConversationModels,
  installationFreeModels,
} from "./providerConversationModels.js";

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

export const EXPLICIT_FREE_MODEL_UNAVAILABLE =
  "This conversation's free model is no longer offered by this OpenCode copy. Choose another free model in Conversation settings, or switch back to the model service.";

function isModelSelection(item: RuntimeSessionConfigSelection): boolean {
  return item.id === "model" || item.category === "model";
}

function modelValue(selections: readonly RuntimeSessionConfigSelection[]): string | null {
  const value = selections.find(isModelSelection)?.value;
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * The free models a conversation may keep after the person explicitly moved
 * it there. Null for a service binding and for a conversation that started on
 * the CLI account without that switch.
 */
export async function explicitFreeOffer(
  db: Queryable,
  input: { spaceId: string; sessionId: string; agentId: string },
): Promise<{ models: string[] } | null> {
  const row = (await db.query<{
    backend_mode: string;
    model_provider_id: string | null;
    runtime_key: string;
    runtime_installation: string | null;
    capabilities_json: unknown;
  }>(
    `SELECT binding.backend_mode_snapshot AS backend_mode,
            binding.model_provider_id_snapshot AS model_provider_id,
            binding.runtime_key_snapshot AS runtime_key,
            COALESCE(thread.runtime_installation, profile.runtime_installation) AS runtime_installation,
            host.capabilities_json
       FROM session_conversation_backends binding
       JOIN agent_runtime_profiles profile
         ON profile.id = binding.runtime_profile_id
        AND profile.space_id = binding.space_id
        AND profile.agent_id = binding.agent_id
       JOIN conversation_execution_contexts context
         ON context.space_id = binding.space_id AND context.session_id = binding.session_id
       JOIN sessions session_row
         ON session_row.id = binding.session_id AND session_row.space_id = binding.space_id
       LEFT JOIN LATERAL (
         SELECT thread.runtime_installation, thread.execution_host_id
           FROM host_threads thread
          WHERE thread.agent_id = binding.agent_id
            AND thread.status IN ('active', 'session_reset')
            AND (
              (session_row.room_id IS NOT NULL
                AND thread.container_kind = 'conversation'
                AND thread.space_id = binding.space_id
                AND thread.session_id = binding.session_id)
              OR (session_row.room_id IS NULL AND (
                (thread.container_kind = 'conversation'
                  AND thread.space_id = binding.space_id
                  AND thread.session_id = binding.session_id)
                OR (thread.container_kind = 'direct' AND thread.container_user_id = session_row.user_id)
              ))
            )
          ORDER BY CASE WHEN thread.session_id = binding.session_id THEN 0 ELSE 1 END
          LIMIT 1
       ) thread ON true
       LEFT JOIN hosts host ON host.id = COALESCE(thread.execution_host_id, context.execution_host_id)
      WHERE binding.space_id = $1 AND binding.session_id = $2 AND binding.agent_id = $3`,
    [input.spaceId, input.sessionId, input.agentId],
  )).rows[0];
  if (!row || row.runtime_key !== "opencode" || row.backend_mode !== "runtime_native" || row.model_provider_id) return null;
  const event = await latestConversationModelSource(db, input);
  if (event?.source !== "native_free") return null;
  if (!row.runtime_installation) return { models: [] };
  return { models: installationFreeModels(row.capabilities_json, row.runtime_installation).models.map((model) => model.value) };
}

/**
 * An ordinary save after the explicit free switch may change mode and may
 * choose another free model. It may not drop the explicit model or name one
 * this copy is not offering.
 */
export function retainExplicitFreeModel(
  requested: RuntimeSessionConfigSelection[],
  stored: RuntimeSessionConfigSelection[],
  offered: readonly string[],
): RuntimeSessionConfigSelection[] {
  const allowed = new Set(offered);
  const requestedModel = requested.find(isModelSelection);
  if (requestedModel) {
    if (typeof requestedModel.value !== "string" || !allowed.has(requestedModel.value)) {
      throw new ConversationSessionConfigError("That model is not one of the free models this OpenCode copy is offering. Choose another free model, or switch back to the model service.", 422);
    }
    return requested;
  }
  const storedModel = stored.find(isModelSelection);
  if (!storedModel || typeof storedModel.value !== "string" || !allowed.has(storedModel.value)) {
    throw new ConversationSessionConfigError(`${EXPLICIT_FREE_MODEL_UNAVAILABLE} This conversation was not changed.`, 422);
  }
  return [...requested.filter((item) => !isModelSelection(item)), storedModel];
}

/** A turn on the explicit free path starts only while its model is still offered. */
export async function assertExplicitFreeSelection(
  db: Queryable,
  input: { spaceId: string; sessionId: string; agentId: string },
  selections: readonly RuntimeSessionConfigSelection[],
): Promise<void> {
  const offer = await explicitFreeOffer(db, input);
  if (!offer) return;
  const model = modelValue(selections);
  if (!model || !offer.models.includes(model)) {
    throw new ConversationSessionConfigError(EXPLICIT_FREE_MODEL_UNAVAILABLE, 409);
  }
}

function withModel(config: unknown, model: string): RuntimeSessionConfigSelection[] {
  const kept = (Array.isArray(config) ? config : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as RuntimeSessionConfigSelection;
    if (record.id === "model" || record.category === "model") return [];
    return [record];
  });
  return [...kept, { id: "model", type: "select", category: "model", value: model }];
}

/**
 * Move one Agent in one conversation between its model service and OpenCode's
 * free models. The Agent's profile is not edited. A running turn is left as it
 * was. Crossing sources resets only this Agent's vendor session.
 */
export async function switchConversationModelSource(
  db: Queryable,
  config: ServerConfig | null,
  input: {
    spaceId: string; userId: string; sessionId: string; agentId: string; profileId: string;
    source: "native_free" | "service"; model: string; providerId?: string;
  },
): Promise<void> {
  const model = input.model.trim();
  await withQueryableTransaction(db, async (tx) => {
    const repository = new PgConversationExecutionContextRepository(tx);
    const existingContext = await repository.getContext(input.spaceId, input.sessionId);
    if (existingContext?.state !== "initialized") throw new HttpError(409, "This conversation has not started");
    const binding = await repository.getBinding(input.spaceId, input.sessionId, input.agentId);
    if (!binding || binding.runtime_profile_id !== input.profileId) {
      throw new HttpError(409, "The Agent runtime of this conversation changed. Refresh and try again");
    }
    await tx.query("SELECT id FROM agent_runtime_profiles WHERE id = $1 AND space_id = $2 AND agent_id = $3 FOR SHARE", [binding.runtime_profile_id, input.spaceId, input.agentId]);
    const profile = await repository.getRuntimeProfile(input.spaceId, input.agentId, binding.runtime_profile_id);
    if (!profile?.enabled || profile.runtime_key !== "opencode" || !profile.runtime_installation) {
      throw new HttpError(409, "This conversation is not using OpenCode");
    }
    const snapshot = (await tx.query<{
      backend_mode: "runtime_native" | "model_provider";
      model_provider_id: string | null;
      model_name: string | null;
      session_config_json: unknown;
      runtime_key: string;
    }>(
      `SELECT backend_mode_snapshot AS backend_mode, model_provider_id_snapshot AS model_provider_id,
              model_name_snapshot AS model_name, session_config_json, runtime_key_snapshot AS runtime_key
         FROM session_conversation_backends
        WHERE space_id = $1 AND session_id = $2 AND agent_id = $3
        FOR UPDATE`,
      [input.spaceId, input.sessionId, input.agentId],
    )).rows[0];
    if (!snapshot || snapshot.runtime_key !== "opencode") throw new HttpError(409, "This conversation is not using OpenCode");
    const selected = conversationSelectedModel({ acp_session_config: snapshot.session_config_json });
    const onNative = snapshot.backend_mode === "runtime_native";
    const boundProviderId = snapshot.backend_mode === "model_provider" ? snapshot.model_provider_id : null;
    const profileProviderId = profile.backend_mode === "model_provider" ? profile.model_provider_id : null;

    const hostRow = (await tx.query<{ capabilities_json: unknown }>(
      "SELECT capabilities_json FROM hosts WHERE id = $1",
      [existingContext.execution_host_id],
    )).rows[0];
    const free = installationFreeModels(hostRow?.capabilities_json, profile.runtime_installation).models;
    if (input.source === "native_free" && !free.some((item) => item.value === model)) {
      throw new HttpError(422, "That model is not one of the free models this OpenCode copy is offering");
    }

    // The service a confirmation may bill is the one it names. A conversation
    // already on a service stays on that service; the profile's current
    // service is used only when leaving the free path.
    let serviceProviderId: string | null = null;
    let serviceModelName: string | null = null;
    if (input.source === "service") {
      const confirmed = input.providerId?.trim() ?? "";
      serviceProviderId = boundProviderId ?? profileProviderId;
      if (!confirmed || !serviceProviderId || confirmed !== serviceProviderId) {
        throw new HttpError(409, "This model service changed. Refresh and try again");
      }
      if (!profile.model_name?.trim() && !snapshot.model_name?.trim()) {
        throw new HttpError(409, "This Agent is not using a model service. Refresh and try again");
      }
      const eligibility = await loadProviderEligibility(tx, input.spaceId, serviceProviderId);
      if (!eligibility || !isProviderEligibleForUser(eligibility, input.userId)) {
        throw new HttpError(409, "You cannot use this model service in this Space now. This conversation stays on its current source");
      }
      const provider = (await tx.query<{ provider_type: string; default_model: string | null; capabilities_json: unknown }>(
        "SELECT provider_type, default_model, capabilities_json FROM model_providers WHERE id = $1",
        [serviceProviderId],
      )).rows[0];
      serviceModelName = profileProviderId === serviceProviderId ? profile.model_name : snapshot.model_name;
      if (!serviceModelName?.trim()) throw new HttpError(409, "This model service changed. Refresh and try again");
      const live = config
        ? await liveMiniMaxConversationModels(config, {
          spaceId: input.spaceId, providerId: serviceProviderId, providerType: provider?.provider_type ?? null,
          spend: { kind: "person", user_id: input.userId },
        })
        : { models: [] as string[], verified: provider?.provider_type !== "minimax" };
      const staticModels = providerConversationModels({
        fixed: serviceModelName, defaultModel: provider?.default_model ?? null, configured: modelsFromCapabilities(provider?.capabilities_json),
      });
      const allowed = new Set(providerConversationModels({
        fixed: serviceModelName, defaultModel: provider?.default_model ?? null,
        configured: modelsFromCapabilities(provider?.capabilities_json), live: live.models,
      }));
      if (!allowed.has(model)) {
        if (!live.verified && !staticModels.includes(model)) {
          throw new HttpError(409, "Could not verify that model because this service's list is unavailable. The conversation was not switched");
        }
        throw new HttpError(422, "That model is not offered by this model service. The conversation was not switched");
      }
      if (boundProviderId === serviceProviderId && selected === model) return;
    }
    if (input.source === "native_free" && onNative && selected === model) return;
    const sameSource = (input.source === "native_free" && onNative) || (input.source === "service" && boundProviderId === serviceProviderId);

    const selections = withModel(snapshot.session_config_json, model);
    if (sameSource) {
      await tx.query(
        `UPDATE session_conversation_backends SET session_config_json = $4::jsonb, updated_at = now()
          WHERE space_id = $1 AND session_id = $2 AND agent_id = $3`,
        [input.spaceId, input.sessionId, input.agentId, JSON.stringify(selections)],
      );
      return;
    }

    const threads = new PgHostThreadRepository(tx);
    const own = await threads.getForConversationAgent(input.spaceId, input.sessionId, input.agentId);
    const thread = own ?? await threads.getForDirect(input.agentId, input.userId);
    if (!thread) throw new HttpError(409, "This conversation no longer has a runtime to switch");
    await tx.query("SELECT id FROM host_threads WHERE id = $1 FOR UPDATE", [thread.id]);
    const session = await repository.getVisibleSession({ spaceId: input.spaceId, userId: input.userId }, input.sessionId, { forUpdate: true });
    if (!session || !await repository.canAgentParticipate(session, input.agentId, input.userId)) throw new HttpError(403, "Conversation Agent is unavailable");
    const context = await repository.lockDraft(session);
    const pinnedProfile = profileForConversationWorkspace(profile, thread, context);
    if (!pinnedProfile) throw new HttpError(409, "Model source changes must keep this conversation's Host and workspace");
    const host = (await repository.listHosts(input.userId)).find((candidate) => candidate.id === context.execution_host_id) ?? null;
    const location = context.primary_workspace_location_id
      ? (await repository.listProjectLocations(input.spaceId, session.project_id)).find((candidate) => candidate.id === context.primary_workspace_location_id) ?? null
      : null;
    const availability = runtimeAvailability(
      input.source === "native_free"
        ? { ...pinnedProfile, backend_mode: "runtime_native", model_provider_id: null, model_name: null }
        : pinnedProfile,
      host, location, { allowStaleLocation: true },
    );
    if (!availability.usable) throw new HttpError(409, availability.reason ?? "This runtime is not available");
    const active = await tx.query(
      `SELECT 1 FROM runs WHERE (host_task_thread_id = $1 OR (space_id = $2 AND session_id = $3 AND agent_id = $4))
         AND status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency') LIMIT 1`,
      [thread.id, input.spaceId, input.sessionId, input.agentId],
    );
    if (thread.dispatch_lock_id || context.dispatch_lock_id || active.rowCount) {
      throw new HttpError(409, "The current run must settle before switching this conversation's model source");
    }
    if (!own && thread.vendor_session_id && thread.last_session_id !== input.sessionId) {
      throw new HttpError(409, "Another direct conversation is still using this Agent's CLI session. Switch after that conversation settles, or start a new one");
    }
    if (input.source === "native_free") {
      await tx.query(
        `UPDATE session_conversation_backends
            SET backend_mode_snapshot = 'runtime_native', model_provider_id_snapshot = NULL, model_name_snapshot = NULL,
                session_config_json = $4::jsonb, updated_at = now()
          WHERE space_id = $1 AND session_id = $2 AND agent_id = $3`,
        [input.spaceId, input.sessionId, input.agentId, JSON.stringify(selections)],
      );
    } else {
      await tx.query(
        `UPDATE session_conversation_backends
            SET backend_mode_snapshot = 'model_provider', model_provider_id_snapshot = $4, model_name_snapshot = $5,
                session_config_json = $6::jsonb, updated_at = now()
          WHERE space_id = $1 AND session_id = $2 AND agent_id = $3`,
        [input.spaceId, input.sessionId, input.agentId, serviceProviderId, serviceModelName, JSON.stringify(selections)],
      );
    }
    if (own) {
      if (!await threads.resetConversationAgent(thread.id)) throw new HttpError(409, "The current run must settle before switching this conversation's model source");
    } else await threads.resetDirectAgent(input.agentId, input.userId);
    const providerName = input.source === "service" && serviceProviderId
      ? (await tx.query<{ name: string }>("SELECT name FROM model_providers WHERE id = $1", [serviceProviderId])).rows[0]?.name ?? "the model service"
      : null;
    const content = input.source === "native_free"
      ? `Agent ${profile.agent_name} in this conversation will use OpenCode's free model ${model} from the next message. The Agent's default is unchanged. A new CLI session starts; the model service's key and the previous CLI session are not used. Mode, history and files stay.`
      : `Agent ${profile.agent_name} in this conversation will use ${providerName} · ${model} from the next message. The Agent's default is unchanged. A new CLI session starts and usage is billed to that service. The free-model session is not reused. Mode, history and files stay.`;
    await new PgSessionRepository(tx).addExecutionSystemEvent(input.spaceId, input.userId, input.sessionId, {
      event: "execution_model_source_changed",
      eventKey: `model-source:${randomUUID()}`,
      content,
      details: {
        agent_id: input.agentId,
        runtime_profile_id: profile.id,
        source: input.source,
        model,
        return_provider_id: input.source === "native_free" ? snapshot.model_provider_id : serviceProviderId,
        return_model_name: input.source === "native_free" ? snapshot.model_name : serviceModelName,
      },
    });
  });
}
