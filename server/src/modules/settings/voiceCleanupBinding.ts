import type { ServerConfig } from "../../config.js";
import { providerVendor } from "../providers/vendors.js";
import { isInstanceAdminIn } from "../routeUtils/access.js";
import type { Queryable } from "../routeUtils/common.js";

export interface VoiceCleanupBinding {
  provider_id: string;
  model: string;
  owner_user_id: string;
}

export async function listVoiceCleanupProviders(db: Queryable, userId: string) {
  const { rows } = await db.query<{
    id: string; name: string; space_id: string; space_name: string; provider_type: string;
    capabilities_json: { models?: unknown } | null; default_model: string | null;
  }>(`SELECT p.id, p.name, p.space_id, s.name AS space_name, p.provider_type, p.default_model, p.capabilities_json
    FROM model_providers p
    JOIN spaces s ON s.id = p.space_id AND s.type = 'personal'
    JOIN space_memberships m ON m.space_id = s.id AND m.user_id = $1 AND m.role = 'owner' AND m.status = 'active'
    JOIN model_provider_space_grants g ON g.provider_id = p.id AND g.space_id = s.id AND g.enabled
    JOIN credentials c ON c.id = p.credential_id AND c.owner_user_id = $1 AND c.space_id = s.id AND c.credential_type = 'api_key'
    WHERE p.owner_user_id = $1 AND p.enabled
      AND (p.config_json->>'credential_channel') IS DISTINCT FROM 'managed_subscription_oauth'
    ORDER BY s.name, p.name, p.id`, [userId]);
  return rows.filter(row => {
    const vendor = providerVendor(row.provider_type);
    return vendor?.supportsChat && !vendor.subscriptionOnly;
  }).map(row => ({
    id: row.id, name: row.name, space_id: row.space_id, space_name: row.space_name,
    models: [...new Set([row.default_model, ...(Array.isArray(row.capabilities_json?.models) ? row.capabilities_json.models : [])]
      .filter((model): model is string => typeof model === "string" && Boolean(model.trim())))],
  })).filter(row => row.models.length > 0);
}

export async function resolveVoiceCleanupBinding(db: Queryable, config: ServerConfig, binding: VoiceCleanupBinding) {
  if (!await isInstanceAdminIn(db, config, binding.owner_user_id)) return null;
  return (await listVoiceCleanupProviders(db, binding.owner_user_id))
    .find(provider => provider.id === binding.provider_id && provider.models.includes(binding.model)) ?? null;
}
