import type { ServerConfig } from "../../config.js";
import {
  decryptModelProviderApiKeySecretRefV1,
  encryptModelProviderApiKeySecretRefV1,
  loadOrCreateModelProviderApiKeyMasterKey,
} from "../providers/secretRefCrypto.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { SETTINGS_KEYS } from "./keys.js";
import { defineScopedSetting, ScopedSettingsStore, settingsRecord } from "./scopedSettings.js";

import { defaultVoiceProvider, getVoiceProvider, voiceProviderCatalog } from "../providers/voiceTranscription.js";

import { listVoiceCleanupProviders, resolveVoiceCleanupBinding, type VoiceCleanupBinding } from "./voiceCleanupBinding.js";

interface VoiceTranscriptionPolicy {
  cleanup_binding: VoiceCleanupBinding | null;
  provider: string;
  model: string;
  enabled: boolean;
  cleanup_enabled: boolean;
  secret_ref: string | null;
}

const defaultVoiceModel = getVoiceProvider(defaultVoiceProvider)!.models[0]!.id;
const scope = "instance";
const descriptor = defineScopedSetting<VoiceTranscriptionPolicy>({
  key: SETTINGS_KEYS.instanceVoiceTranscription,
  scopeType: "instance",
  defaults: { enabled: false, cleanup_enabled: false, cleanup_binding: null, secret_ref: null, provider: defaultVoiceProvider, model: defaultVoiceModel },
  parse(value) {
    const record = settingsRecord(value);
    const secretRef = typeof record.secret_ref === "string" ? record.secret_ref : null;
    const provider = typeof record.provider === "string" ? record.provider : defaultVoiceProvider;
    const adapter = getVoiceProvider(provider);
    const model = typeof record.model === "string" ? record.model : adapter?.models[0]?.id ?? defaultVoiceModel;
    const binding = settingsRecord(record.cleanup_binding);
    const cleanupBinding = typeof binding.provider_id === "string" && typeof binding.model === "string" && typeof binding.owner_user_id === "string"
      ? { provider_id: binding.provider_id, model: binding.model, owner_user_id: binding.owner_user_id } : null;
    return {
      cleanup_binding: cleanupBinding,
      provider, model, secret_ref: secretRef, cleanup_enabled: Boolean(cleanupBinding) && record.cleanup_enabled === true,
      enabled: record.enabled === true && Boolean(secretRef) && Boolean(adapter?.models.some(item => item.id === model)),
    };
  },
});

export async function readVoiceTranscriptionPolicy(db: Queryable) {
  return (await new ScopedSettingsStore(db).get(descriptor, scope)).value;
}

export async function readVoiceTranscriptionSettings(db: Queryable, adminUserId?: string) {
  const policy = await readVoiceTranscriptionPolicy(db);
  const binding = policy.cleanup_binding;
  const cleanupProviders = adminUserId ? await listVoiceCleanupProviders(db, adminUserId) : undefined;
  return {
    cleanup_selection: binding ? { provider_id: binding.provider_id, model: binding.model } : null,
    ...(cleanupProviders ? { cleanup_providers: cleanupProviders.map(({ id, name, space_name, models }) => ({ id, name, space_name, models })) } : {}),
    enabled: policy.enabled, cleanup_enabled: policy.cleanup_enabled, has_api_key: Boolean(policy.secret_ref), provider: policy.provider, model: policy.model, providers: voiceProviderCatalog };
}

/** Called inside the instance settings operation's transaction. */
export async function updateVoiceTranscriptionSettings(
  db: Queryable, config: ServerConfig, userId: string, patch: { enabled?: boolean; cleanupEnabled?: boolean; cleanupSelection?: Omit<VoiceCleanupBinding, "owner_user_id"> | null; apiKey?: string; provider?: string; model?: string },
) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [descriptor.key]);
  const current = await readVoiceTranscriptionPolicy(db);
  const provider = patch.provider ?? current.provider;
  const adapter = getVoiceProvider(provider);
  if (!adapter) throw new HttpError(422, "Unsupported voice transcription provider.");
  const model = patch.model ?? (provider === current.provider ? current.model : adapter.models[0]?.id);
  if (!model || !adapter.models.some(item => item.id === model)) {
    throw new HttpError(422, "Unsupported model for this voice transcription provider.");
  }
  const enabled = patch.enabled ?? current.enabled;
  const secretRef = patch.apiKey
    ? encryptModelProviderApiKeySecretRefV1(JSON.stringify({ purpose: descriptor.key, provider, key: patch.apiKey }),
        await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome))
    : provider === current.provider ? current.secret_ref : null;
  if (enabled && !secretRef) throw new HttpError(422, "Enter a provider API key before enabling voice transcription.");
  const cleanupBinding = patch.cleanupSelection === undefined ? current.cleanup_binding
    : patch.cleanupSelection ? { ...patch.cleanupSelection, owner_user_id: userId } : null;
  if (patch.cleanupSelection && (!cleanupBinding || !await resolveVoiceCleanupBinding(db, config, cleanupBinding))) {
    throw new HttpError(422, "Choose an API model you own in your personal Space.");
  }
  if (patch.cleanupEnabled === true && !cleanupBinding) {
    throw new HttpError(422, "Choose a cleanup model before enabling cleanup.");
  }
  await new ScopedSettingsStore(db).upsert(descriptor, scope, { enabled, cleanup_enabled: Boolean(cleanupBinding) && (patch.cleanupEnabled ?? current.cleanup_enabled), cleanup_binding: cleanupBinding, provider, model, secret_ref: secretRef }, { updatedByUserId: userId });
}

export async function resolveVoiceTranscriptionTarget(db: Queryable, config: ServerConfig) {
  const policy = await readVoiceTranscriptionPolicy(db);
  if (!policy.enabled || !policy.secret_ref) return null;
  try {
    const masterKey = await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome);
    const stored = JSON.parse(decryptModelProviderApiKeySecretRefV1(policy.secret_ref, masterKey));
    if (stored?.purpose !== descriptor.key || typeof stored.key !== "string" || !stored.key) throw new Error();
    const credentialProvider = stored.provider === undefined ? defaultVoiceProvider : stored.provider;
    if (credentialProvider !== policy.provider) throw new Error("Voice credential provider mismatch");
    return { provider: policy.provider, model: policy.model, cleanupEnabled: policy.cleanup_enabled, key: stored.key as string };
  } catch {
    throw new HttpError(502, "voice_key_unavailable");
  }
}
