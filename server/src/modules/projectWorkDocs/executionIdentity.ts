import { createHash } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { readProviderTaskChain } from "../providers/commands/store.js";
import { normalizeHostCapabilities } from "../hosts/capabilities.js";
import { nativeProfileFingerprint } from "../sources/goals/nativeRoute.js";
import { WORK_DOCS_PROVIDER_TASK, explicitModel, settingsExecutor, type WorkDocSettingsRow } from "./settings.js";

/**
 * What the Project's saved choice would run on now, whether or not it is
 * available: `route` is where the content goes and who pays (the provider or
 * runtime, its model, endpoint, Host and owners), `credential` the key or
 * account used there. Work that was asked for on one identity is never sent by
 * itself on another; an outage changes neither. Hashes only: no key, address or
 * account name is stored with a job.
 */
export interface ExecutionIdentity { route: string; credential: string }

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const sameIdentity = (a: ExecutionIdentity | null, b: ExecutionIdentity | null) => Boolean(a && b && a.route === b.route && a.credential === b.credential);

interface ProviderIdentity { route: unknown; credential: unknown }

/**
 * A provider's endpoint and owner, and the keys its calls draw from. A managed
 * subscription's token is renewed all the time, so it is known by its sign-in
 * (`login_id`); an API key by its stored secret. Health and cooldown are
 * availability, not identity.
 */
async function providerIdentity(db: Queryable, spaceId: string, providerId: string): Promise<ProviderIdentity> {
  const provider = (await db.query(
    `SELECT p.provider_type, p.base_url, p.network_profile_id, p.owner_user_id, g.network_profile_id AS grant_network_profile_id
       FROM model_providers p LEFT JOIN model_provider_space_grants g ON g.provider_id=p.id AND g.space_id=$2 WHERE p.id=$1`, [providerId, spaceId],
  )).rows[0] ?? null;
  const credentials = (await db.query<{ id: string; type: string; owner_user_id: string | null; login: string | null; secret: string }>(
    `SELECT c.id, c.credential_type AS type, c.owner_user_id, c.metadata_json->>'login_id' AS login, encode(sha256(convert_to(c.secret_ref,'UTF8')),'hex') AS secret
       FROM credentials c
      WHERE c.id=(SELECT credential_id FROM model_providers WHERE id=$1)
         OR c.id IN (SELECT m.credential_id FROM model_provider_credentials m WHERE m.provider_id=$1 AND m.enabled)
      ORDER BY c.id`, [providerId],
  )).rows;
  return { route: [providerId, provider], credential: credentials.map(row => [row.id, row.type, row.owner_user_id, row.type === "subscription_oauth" ? row.login : row.secret]) };
}

/** The identity of the Project's saved choice; null when it names nothing to run on. */
export async function executionIdentity(db: Queryable, settings: WorkDocSettingsRow): Promise<ExecutionIdentity | null> {
  const choice = settingsExecutor(settings);
  if (choice.kind === "api") {
    const chosen = settings.consolidation_provider_id
      ? { id: settings.consolidation_provider_id, model: settings.consolidation_model }
      : await readProviderTaskChain(db, settings.space_id, WORK_DOCS_PROVIDER_TASK).then(chain => chain?.[0] ? { id: chain[0].provider_id, model: chain[0].model ?? null } : null);
    if (!chosen) return null;
    const model = explicitModel(chosen.model)
      ?? explicitModel((await db.query<{ default_model: string | null }>(`SELECT default_model FROM model_providers WHERE id=$1`, [chosen.id])).rows[0]?.default_model);
    if (!model) return null;
    const provider = await providerIdentity(db, settings.space_id, chosen.id);
    return { route: digest(["api", model, provider.route]), credential: digest(provider.credential) };
  }
  const profile = (await db.query<{ backend_mode: string; model_provider_id: string | null; runtime_key: string; runtime_installation: string | null; owner_user_id: string | null; capabilities_json: unknown }>(
    `SELECT p.backend_mode, p.model_provider_id, p.runtime_key, p.runtime_installation, h.owner_user_id, h.capabilities_json
       FROM agent_runtime_profiles p LEFT JOIN hosts h ON h.id=p.execution_host_id WHERE p.space_id=$1 AND p.id=$2 AND p.agent_id=$3`,
    [settings.space_id, choice.runtime_profile_id, choice.agent_id],
  )).rows[0];
  if (!profile) return null;
  const bound = profile.backend_mode === "model_provider" && profile.model_provider_id ? await providerIdentity(db, settings.space_id, profile.model_provider_id) : null;
  // On its own login: which added account it is, and which accounts the Host lists there. Whether one is signed in right now is availability.
  const copy = bound ? null : normalizeHostCapabilities(profile.capabilities_json).installations[profile.runtime_key]?.find(item => item.id === profile.runtime_installation) ?? null;
  return {
    route: digest(["agent", choice.agent_id, choice.runtime_profile_id, await nativeProfileFingerprint(db, choice.runtime_profile_id), choice.model ?? null, settings.executor_model_binding, profile.owner_user_id, bound?.route ?? null]),
    credential: digest(bound ? bound.credential : [copy?.native_account?.id ?? null, (copy?.accounts ?? []).map(account => [account.kind, account.id]).sort()]),
  };
}
