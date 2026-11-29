import type { ServerConfig } from "../../config.js";
import { assertBackendModeBinding } from "../agents/runtimeProfileAdmission.js";
import { providersDbPortIn } from "../providers/dbReader.js";
import { isProviderEligibleForUser, providerCredentialEligibilitySql, type ProviderEligibilityRow } from "../providers/eligibility.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { hostProviderProxyBaseUrl } from "../runs/hostProviderProxyAddress.js";
import { providerLeaseTarget, RemoteProviderBindingError } from "../runs/remoteProviderBinding.js";

export async function wechatProviderOption(db: Queryable, config: ServerConfig, userId: string, spaceId: string,
  target: { providerId: string; runtimeKey: string; modelName: string | null; hostId: string }) {
  const { providerId } = target;
  const host = (await db.query<{ kind: string; provider_proxy_base_url: string | null }>(
    "SELECT kind,provider_proxy_base_url FROM hosts WHERE id=$1", [target.hostId],
  )).rows[0];
  if (!host) return null;
  const eligibility = (await db.query<ProviderEligibilityRow>(`SELECT p.provider_type,p.enabled AS provider_enabled,
        g.enabled AS provider_grant_enabled,p.owner_user_id AS provider_owner_user_id,
        c.credential_type AS provider_credential_type,
        ${providerCredentialEligibilitySql("p.id", "p.credential_id", "c")} AS provider_has_eligible_credential
      FROM model_providers p JOIN model_provider_space_grants g ON g.provider_id=p.id AND g.space_id=$1
      LEFT JOIN credentials c ON c.id=p.credential_id WHERE p.id=$2`, [spaceId, providerId])).rows[0];
  if (!eligibility || !isProviderEligibleForUser(eligibility, userId)) return null;
  const provider = await providersDbPortIn(db).getProvider(spaceId, null, providerId) as Record<string, unknown> | null;
  try {
    assertBackendModeBinding(target.runtimeKey, "model_provider", providerId, target.modelName);
    const lease = providerLeaseTarget(target.runtimeKey, provider, { model: target.modelName });
    if (!lease.model || !hostProviderProxyBaseUrl(host, config)) return null;
    return { models: [{ id: lease.model, name: lease.model }] };
  } catch (error) {
    if (error instanceof RemoteProviderBindingError || error instanceof HttpError) return null;
    throw error;
  }
}
