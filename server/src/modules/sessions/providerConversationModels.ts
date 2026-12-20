import type { RuntimeSessionConfigOption } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { CredentialSpendBasis } from "../policy/credentialSpend.js";
import { resolveProviderCommandStore } from "../providers/commands/store.js";
import { listProviderModels } from "../providers/invocation/invocation.js";
import { hostInstallationFreeModels, hostInstallationOptions } from "../hosts/capabilities.js";
import { MINIMAX_CHAT_MODEL } from "../providers/miniMaxEndpoints.js";
import { OPENCODE_PROVIDER_ID, openCodeModelId } from "../runs/opencodeProviderConfig.js";
import { conversationConfigOptions } from "./sessionConfig.js";

/** Models of one bound service: its fixed binding, its configured catalog, and a live MiniMax catalog. */
export function providerConversationModels(input: {
  fixed: string | null;
  defaultModel: string | null;
  configured: readonly string[];
  live?: readonly string[];
}): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const candidate of [input.fixed, input.defaultModel, ...input.configured, ...(input.live ?? [])]) {
    const model = candidate?.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    models.push(model);
  }
  return models;
}

export function modelsFromCapabilities(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((model): model is string => typeof model === "string" && model.trim().length > 0).map((model) => model.trim());
  if (value && typeof value === "object" && Array.isArray((value as { models?: unknown }).models)) {
    return ((value as { models: unknown[] }).models)
      .filter((model): model is string => typeof model === "string" && model.trim().length > 0)
      .map((model) => model.trim());
  }
  return [];
}

/** A select of this service's models. Not passed through `conversationConfigOptions`, which would add a default sentinel. */
export function providerModelSelect(models: readonly string[], current: string | null): RuntimeSessionConfigOption {
  const currentValue = current && models.includes(current) ? current : models[0]!;
  return {
    id: "model",
    name: "Model",
    description: null,
    category: "model",
    type: "select",
    current_value: currentValue,
    options: models.map((value) => ({ value, name: value, description: null, group: null })),
  };
}

/**
 * Native CLI model choices stay for an unbound runtime. A bound service replaces them
 * with its own catalog so another service's models are not offered.
 */
export function sessionOptionsForBackend(
  native: RuntimeSessionConfigOption[],
  providerModels: readonly string[] | null,
  current: string | null,
): RuntimeSessionConfigOption[] {
  if (!providerModels) return conversationConfigOptions(native);
  const modes = conversationConfigOptions(native.filter((option) => option.category !== "model"));
  return providerModels.length ? [...modes, providerModelSelect(providerModels, current)] : modes;
}

export interface OpenCodeFreeModels {
  models: Array<{ value: string; name: string }>;
  /** False when the copy's own prices were not reported, so nothing counts as free. */
  verified: boolean;
}

/**
 * Models this OpenCode installation listed in its blank isolated probe that
 * the same copy's own model list prices at zero (`native_free_models`). Ids the
 * probe did not list, account models and unpriced models are left out. Without
 * that report (an older Host daemon, a failed read) nothing is free.
 * Duplicate probe rows collapse to the first name.
 */
export function trustedOpenCodeFreeModels(
  native: readonly RuntimeSessionConfigOption[],
  priced: readonly string[] | null,
): OpenCodeFreeModels {
  if (!priced) return { models: [], verified: false };
  const free = new Set(priced);
  const select = native.find((option) => option.category === "model" && option.type === "select");
  const seen = new Set<string>();
  const models: Array<{ value: string; name: string }> = [];
  for (const choice of select?.type === "select" ? select.options : []) {
    const value = choice.value.trim();
    if (!value || value === "default" || seen.has(value)) continue;
    seen.add(value);
    if (free.has(value)) models.push({ value, name: choice.name?.trim() || value });
  }
  return { models, verified: true };
}

/** The free models one OpenCode copy on one Host offers, from that Host's last report. */
export function installationFreeModels(capabilities: unknown, installation: string): OpenCodeFreeModels {
  return trustedOpenCodeFreeModels(
    hostInstallationOptions(capabilities, "opencode", installation),
    hostInstallationFreeModels(capabilities, "opencode", installation),
  );
}

export function conversationSelectedModel(override: unknown): string | null {
  if (!override || typeof override !== "object" || Array.isArray(override)) return null;
  const selections = (override as { acp_session_config?: unknown }).acp_session_config;
  if (!Array.isArray(selections)) return null;
  const selection = selections.find((item) => item && typeof item === "object"
    && ((item as { id?: unknown }).id === "model" || (item as { category?: unknown }).category === "model"));
  const value = selection && typeof (selection as { value?: unknown }).value === "string"
    ? (selection as { value: string }).value.trim()
    : "";
  return value || null;
}

/**
 * `default` keeps the profile model. An exact catalog id is that model.
 * Only the OpenCode provider ids a binding of this service can declare (`rainver_provider`, and the
 * built-in MiniMax id its official endpoint selects) are unwrapped, and only when the bare id is allowed.
 */
export function resolveConversationModelChoice(
  selected: string,
  allowed: ReadonlySet<string>,
  openCodeProviderIds: readonly string[] = [OPENCODE_PROVIDER_ID],
): { model: string } | { keepProfile: true } | { rejected: true } {
  const value = selected.trim();
  if (!value || value === "default") return { keepProfile: true };
  if (allowed.has(value)) return { model: value };
  const slash = value.indexOf("/");
  if (slash > 0) {
    const bare = value.slice(slash + 1);
    if (bare && !bare.includes("/") && allowed.has(bare)
      && openCodeProviderIds.some((id) => openCodeModelId(bare, id) === value)) return { model: bare };
  }
  return { rejected: true };
}

export interface LiveModelCatalog {
  models: string[];
  /** False when a MiniMax list was required and this read did not confirm it. */
  verified: boolean;
}

/** Tests substitute the live catalog. Production leaves this unset. */
let catalogReader: typeof listProviderModels | null = null;
export function __setConversationModelCatalogForTests(reader: typeof listProviderModels | null): void {
  catalogReader = reader;
}

/** Official MiniMax catalog only. A failed or non-live read confirms nothing and adds no models. */
export async function liveMiniMaxConversationModels(
  config: ServerConfig,
  input: { spaceId: string; providerId: string; providerType: string | null; spend: CredentialSpendBasis },
): Promise<LiveModelCatalog> {
  if (input.providerType !== "minimax") return { models: [], verified: true };
  try {
    const listed = await (catalogReader ?? listProviderModels)(
      resolveProviderCommandStore(config),
      input.spaceId,
      input.providerId,
      input.spend.kind === "person" ? input.spend.user_id : null,
      input.spend,
      true,
    );
    if (listed.source !== "live") return { models: [], verified: false };
    return { models: listed.models.filter((model) => MINIMAX_CHAT_MODEL.test(model)), verified: true };
  } catch {
    return { models: [], verified: false };
  }
}
