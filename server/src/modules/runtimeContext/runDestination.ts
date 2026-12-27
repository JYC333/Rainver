import { HttpError, type Queryable } from "../routeUtils/common.js";
import {
  runtimeProviderEgressDestination,
  runtimeProviderEndpoint,
  type ProviderEgressSubject,
  type RetrievalEgressDestination,
} from "../retrieval/egress/egressPolicy.js";
import { providerNetworkRoute } from "../networkProfiles/repository.js";
import { availableModels } from "../providers/dbReader.js";
import { providerRouteHoldOf, withProviderRouteHold } from "../providers/routeHold.js";
import { getRuntimeAdapterSpec, isVendorCliAdapter } from "../runtimeAdapters/specs.js";
import { effectiveRunProviderModel } from "../runs/remoteProviderBinding.js";

export interface RunDestinationSubject {
  runtime_key?: string | null;
  model_provider_id?: string | null;
  model_override_json?: unknown;
  runtime_profile_snapshot_json?: unknown;
  contract_snapshot_json?: unknown;
}

export interface RunDestinationProvider {
  space_id: string;
  provider_type: string;
  base_url: string | null;
  config_json: unknown;
  default_model: string | null;
  capabilities_json: unknown;
}

/**
 * Where a Run's model call actually goes, from the Run's own persisted
 * binding (its adapter and ModelProvider) — never from the live, editable
 * runtime Profile it was routed from. A vendor CLI with no ModelProvider is
 * an external destination (its account is the runtime owner's); a
 * ModelProvider is classified by the endpoint the adapter will reach. This
 * is the destination the Delivery's egress authority checks
 * (`gateway.ts`, `authorizeEgress`).
 */
export function classifyRunDestination(
  run: RunDestinationSubject,
  provider: RunDestinationProvider | null,
  spaceId: string,
): RetrievalEgressDestination {
  if (run.model_provider_id) {
    if (!provider) throw new HttpError(409, "The Run's ModelProvider grant is no longer active");
    return runtimeProviderEgressDestination(
      run.runtime_key,
      { ...provider, model: effectiveRunProviderModel(run as never, { ...provider, available_models: availableModels(provider.capabilities_json) }) },
      spaceId,
    );
  }
  // A runtime this server does not know cannot be shown to stay in process: it is judged external.
  if (!getRuntimeAdapterSpec(run.runtime_key)) return "external_provider";
  return isVendorCliAdapter(run.runtime_key) ? "external_provider" : "internal_process";
}

/**
 * `runtimeProviderEgressDestination` held to the route the send actually takes: a destination judged
 * local holds only while the network profile the Provider's grant in `bindingSpaceId` names reaches its
 * endpoint (`runtimeProviderEndpoint`) directly (`providerNetworkRoute`, the binding a launch's lease is
 * minted on and the Provider proxy and send gates compare). Proxied, it is external whatever the Provider
 * declares: the proxy connects from its own network. With `lock`, the profile row is held `FOR SHARE`,
 * after the caller's Provider and grant locks (the send gates' order).
 */
export async function routedRuntimeProviderDestination(
  db: Queryable,
  runtimeKey: string | null | undefined,
  provider: ProviderEgressSubject,
  binding: { providerId: string; spaceId: string },
  usingSpaceId: string,
  options: { lock?: boolean } = {},
): Promise<RetrievalEgressDestination> {
  const destination = runtimeProviderEgressDestination(runtimeKey, provider, usingSpaceId);
  if (destination !== "local_provider") return destination;
  const route = await providerNetworkRoute(db, binding.spaceId, binding.providerId, runtimeProviderEndpoint(runtimeKey, provider) ?? "", options);
  return route === "direct" ? destination : "external_provider";
}

/**
 * `classifyRunDestination` held to the Run's actual network route (`routedRuntimeProviderDestination`):
 * the judgement the Delivery's egress authority, a Run's admission and its context preparation make before
 * any lease exists, so none of them calls a proxied send local.
 */
export async function classifyRoutedRunDestination(
  db: Queryable,
  run: RunDestinationSubject & { space_id: string },
  provider: RunDestinationProvider | null,
  spaceId: string,
  options: { lock?: boolean } = {},
): Promise<RetrievalEgressDestination> {
  const destination = classifyRunDestination(run, provider, spaceId);
  if (destination !== "local_provider" || !run.model_provider_id || !provider) return destination;
  const route = await providerNetworkRoute(db, run.space_id, run.model_provider_id,
    runtimeProviderEndpoint(run.runtime_key, provider) ?? "", options);
  return route === "direct" ? destination : "external_provider";
}

/**
 * The granted, enabled ModelProvider of a Run, as the Delivery reads it (`FOR SHARE` when locking). Inside a phased
 * Provider route hold (`withProviderRouteHold`) a locked read records the rows it judged and is held with the rest.
 */
export async function loadRunProvider(
  db: Queryable,
  spaceId: string,
  providerId: string,
  options: { lock?: boolean } = {},
): Promise<RunDestinationProvider | null> {
  const deferred = options.lock ? providerRouteHoldOf(db) : null;
  if (deferred) await deferred.route(db, spaceId, providerId);
  else if (options.lock) {
    // The Provider row, then its grant, each by its own statement (`lockGrantedProviderInfo`'s order): a
    // `FOR SHARE OF` on the join would lock them in the plan's row-mark order instead.
    await db.query("SELECT id FROM model_providers WHERE id=$1 FOR SHARE", [providerId]);
    await db.query("SELECT id FROM model_provider_space_grants WHERE space_id=$1 AND provider_id=$2 FOR SHARE", [spaceId, providerId]);
  }
  return (await db.query<RunDestinationProvider>(
    `SELECT provider.space_id,provider.provider_type,provider.base_url,provider.config_json,provider.default_model,provider.capabilities_json
       FROM model_provider_space_grants provider_grant
       JOIN model_providers provider ON provider.id=provider_grant.provider_id
      WHERE provider_grant.space_id=$1 AND provider_grant.provider_id=$2
        AND provider_grant.enabled=TRUE AND provider.enabled=TRUE`,
    [spaceId, providerId],
  )).rows[0] ?? null;
}

/**
 * Holds, for a caller that commits on a judgement of where other Runs' model calls go (the personal Assistant's release
 * pinning an upstream reading Run through its domain gate), each named ModelProvider `FOR SHARE` with its grant in
 * `spaceId` and the network profile that grant names (`providerNetworkRoute`), in the global phased order
 * (`withProviderRouteHold`: every Provider row, then every grant, then every profile, each in id order) — inside the
 * caller's open hold together with the receiving Run's Provider and those of every other Space, else on their own. A
 * revocation, grant change or route change committed after a REPEATABLE READ caller's snapshot fails it with 40001; one
 * arriving later waits for its commit.
 */
export async function holdProviderRoutes(db: Queryable, spaceId: string, providerIds: readonly string[]): Promise<void> {
  if (!providerIds.length) return;
  await withProviderRouteHold(db, async () => {
    for (const id of [...new Set(providerIds)].sort()) {
      await loadRunProvider(db, spaceId, id, { lock: true });
      await providerNetworkRoute(db, spaceId, id, "", { lock: true });
    }
  });
}

/**
 * The Run's actual destination. Read without locks for planning, which the
 * Delivery re-checks under its locks; `lock` holds the ModelProvider grant
 * `FOR SHARE` for a release that commits on this decision.
 */
export async function runDestination(
  db: Queryable, spaceId: string, run: RunDestinationSubject, options: { lock?: boolean } = {},
): Promise<RetrievalEgressDestination> {
  const provider = run.model_provider_id ? await loadRunProvider(db, spaceId, run.model_provider_id, options) : null;
  return classifyRoutedRunDestination(db, { ...run, space_id: spaceId }, provider, spaceId, options);
}
