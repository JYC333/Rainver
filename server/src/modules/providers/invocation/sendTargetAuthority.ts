import { lockResolvedNetworkProfile, networkProfileDigest, networkProfileRoute } from "../../networkProfiles/index.js";
import type { Queryable } from "../../routeUtils/common.js";
import { providerRouteDestination, type ProviderSendTarget, type RetrievalEgressDestination } from "../../retrieval/egress/egressPolicy.js";
import type { ProviderInfo } from "../commands/types.js";

/** Check the locked Provider grant and profile against the route this request actually uses. */
export async function lockedProviderSendDestination(
  db: Queryable, spaceId: string, provider: ProviderInfo, target: ProviderSendTarget,
): Promise<RetrievalEgressDestination | null> {
  if (provider.id !== target.provider_id
    || provider.home_space_id !== target.home_space_id
    || provider.provider_type !== target.provider_type
    || provider.base_url !== target.base_url
    || provider.deployment !== target.deployment
    || provider.network_profile_id !== target.network_profile_id) return null;
  const profile = await lockResolvedNetworkProfile(db, spaceId, provider.network_profile_id);
  const route = networkProfileRoute(profile, target.endpoint);
  if (route !== target.route || networkProfileDigest(profile) !== target.network_profile_digest) return null;
  return providerRouteDestination({
    ...provider, space_id: provider.home_space_id, base_url: target.endpoint, model: target.model,
  }, spaceId, route);
}
