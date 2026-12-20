import { createHash } from "node:crypto";
import type { ApiPlanUsageList, ApiPlanUsageProvider, ApiPlanUsageSnapshot } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { dbPool, HttpError, type Queryable } from "../../routeUtils/common.js";
import { fetchWithNetworkProfile, resolveNetworkProfileRepository } from "../../networkProfiles/index.js";
import { resolveProviderCommandStore } from "../commands/store.js";
import { collectPlanUsage, planUsageSource, type PlanUsageSource } from "./collectors.js";
import { readCliPlanLinksIn } from "./links.js";

let planUsageFetchForTests: typeof fetch | null = null;
export function __setPlanUsageFetchForTests(fetcher: typeof fetch | null): void {
  planUsageFetchForTests = fetcher;
}

type Provider = { id: string; name: string; base_url: string; home_space_id: string; credential_id: string; credential_revision: string; provider_revision: string; network_profile_id: string | null; network_profile_revision: string | null; grant_revision: string };
async function ownedProviders(config: ServerConfig, spaceId: string, userId: string): Promise<Provider[]> {
  return ownedProvidersIn(dbPool(config), spaceId, userId);
}
async function ownedProvidersIn(db: Queryable, spaceId: string, userId: string): Promise<Provider[]> {
  const result = await db.query<Provider>(
    `SELECT p.id, p.name, p.base_url, p.space_id AS home_space_id, p.credential_id, c.updated_at::text AS credential_revision, p.updated_at::text AS provider_revision,
            COALESCE(g.network_profile_id, p.network_profile_id) AS network_profile_id,
            np.updated_at::text AS network_profile_revision, g.updated_at::text AS grant_revision
       FROM model_providers p
       JOIN model_provider_space_grants g ON g.provider_id = p.id AND g.space_id = $1
       LEFT JOIN network_profiles np ON np.id = COALESCE(g.network_profile_id, p.network_profile_id) AND np.space_id = $1
       JOIN credentials c ON c.id = p.credential_id AND c.space_id = p.space_id AND c.owner_user_id = p.owner_user_id
       JOIN space_memberships sm ON sm.space_id = g.space_id AND sm.user_id = $2 AND sm.status = 'active'
      WHERE p.owner_user_id = $2 AND p.enabled = true AND g.enabled = true
        AND c.credential_type = 'api_key'
      ORDER BY p.created_at, p.id`, [spaceId, userId],
  );
  return result.rows;
}

/**
 * The plan-usage authority of `provider.plan_usage.refresh`, read through the
 * caller's transaction: the person's own enabled API-key Provider in this
 * Space; whether its endpoint is supported is answered for admission to refuse. Rechecked at admission, before the
 * vendor read, before the snapshot is released and at every status read.
 */
export async function assertPlanUsageProviderIn(db: Queryable, spaceId: string, userId: string, providerId: string): Promise<{ supported: boolean }> {
  const provider = (await ownedProvidersIn(db, spaceId, userId)).find(p => p.id === providerId);
  if (!provider) throw new HttpError(404, "API plan provider not found");
  return { supported: planUsageSource(provider.base_url) !== null };
}

/**
 * The opaque revision of a plan connection as this person uses it here: every
 * row a reading depends on (endpoint, key row, Provider, grant, network
 * profile). Changing the key, revoking and restoring the grant or editing the
 * profile moves it. Built from ids and row timestamps only, never a key.
 */
function planSourceRevision(p: Provider): string {
  const value = JSON.stringify([p.id, p.base_url, p.credential_id, p.credential_revision, p.provider_revision, p.grant_revision, p.network_profile_id, p.network_profile_revision]);
  return `rev:${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
}

/** `listApiPlanUsageProvidersIn` with each connection's `planSourceRevision`, for the conversation's sources. */
export async function listApiPlanUsageSourcesIn(db: Queryable, spaceId: string, userId: string): Promise<Array<ApiPlanUsageProvider & { revision: string }>> {
  return (await ownedProvidersIn(db, spaceId, userId)).flatMap(p => {
    const source = planUsageSource(p.base_url);
    return source ? [{ provider_id: p.id, name: p.name, vendor: source.vendor, revision: planSourceRevision(p) }] : [];
  });
}

export async function listApiPlanUsageProviders(config: ServerConfig, spaceId: string, userId: string): Promise<ApiPlanUsageProvider[]> {
  return listApiPlanUsageProvidersIn(dbPool(config), spaceId, userId);
}
export async function listApiPlanUsageProvidersIn(db: Queryable, spaceId: string, userId: string): Promise<ApiPlanUsageProvider[]> {
  return (await listApiPlanUsageSourcesIn(db, spaceId, userId)).map(({ revision: _revision, ...provider }) => provider);
}

/** The Usage page's API plan list: the person's plan connections and the CLI copies they chose them for. Never contacts a vendor. */
export async function listApiPlanUsage(config: ServerConfig, spaceId: string, userId: string): Promise<Required<ApiPlanUsageList>> {
  const db = dbPool(config);
  const items = await listApiPlanUsageProvidersIn(db, spaceId, userId);
  return { items, cli_copies: await readCliPlanLinksIn(db, config, spaceId, userId, items) };
}

/**
 * Concurrent queries for the same person, Space and connection revision
 * (`planSourceRevision`: endpoint, key row, Provider, grant, network profile)
 * share one vendor request: a remount or a second click while the first is on
 * the wire must not spend the vendor's rate limit twice. The key includes
 * every input to authorization, so no caller joins a request it could not
 * have made (a grant revoked and restored is another revision), and each
 * caller has already been authorized before joining.
 * The person's session is not in the key: the route authorizes each caller's
 * own session again after the shared wait (`routes.ts`).
 */
const inFlightQueries = new Map<string, Promise<ApiPlanUsageSnapshot>>();

export async function refreshApiPlanUsage(config: ServerConfig, spaceId: string, userId: string, providerId: string): Promise<ApiPlanUsageSnapshot> {
  const provider = (await ownedProviders(config, spaceId, userId)).find(p => p.id === providerId);
  if (!provider) throw new HttpError(404, "API plan provider not found");
  const source = planUsageSource(provider.base_url);
  if (!source) throw new HttpError(422, "This provider has no supported plan usage endpoint");
  const key = JSON.stringify([spaceId, userId, planSourceRevision(provider)]);
  const existing = inFlightQueries.get(key);
  if (existing) return existing;
  const query = queryPlanUsage(config, spaceId, userId, provider, source)
    .finally(() => { if (inFlightQueries.get(key) === query) inFlightQueries.delete(key); });
  inFlightQueries.set(key, query);
  return query;
}

/**
 * The connection moved (or lost its authority) while the vendor read was on
 * the wire. Still the 409 refusal it always was; its own code
 * (`plan_source_changed`) lets a caller that joined this query for a newer
 * revision ask once more (`systemCommandHandlers.ts`).
 */
export class PlanSourceChangedError extends HttpError {
  constructor() { super(409, "Provider changed during the query. Refresh again."); }
}

async function queryPlanUsage(config: ServerConfig, spaceId: string, userId: string, provider: Provider, source: PlanUsageSource): Promise<ApiPlanUsageSnapshot> {
  const providerId = provider.id;
  // Resolve exactly the primary key, not a rotated/fallback key from a different account.
  try {
    const apiKey = await resolveProviderCommandStore(config).resolveCredentialApiKey(provider.home_space_id, provider.credential_id);
    const profile = await resolveNetworkProfileRepository(config).resolve(spaceId, provider.network_profile_id);
    const windows = await collectPlanUsage(source, apiKey, planUsageFetchForTests ?? fetchWithNetworkProfile(profile));
    // Reauthorize after the network wait with the same revision the reading is
    // released under: a revoked grant (even one restored meanwhile), another
    // key or an edited profile must not release this snapshot.
    const revision = planSourceRevision(provider);
    const current = (await ownedProviders(config, spaceId, userId)).find(p => p.id === providerId);
    if (!current || planSourceRevision(current) !== revision) throw new PlanSourceChangedError();
    return { provider_id: providerId, checked_at: new Date().toISOString(), windows, source_revision: revision };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "Plan usage query failed. Check the subscription key, plan status and network, then retry.");
  }
}
