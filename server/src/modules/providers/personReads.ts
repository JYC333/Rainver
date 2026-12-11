import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { personReadEntry, pointerAt } from "../systemActions/personReadEntry.js";
import { providerCommandStoreIn } from "./commands/store.js";
import { listProviderPresets } from "./presets/index.js";
import { listProviderVendors } from "./vendors.js";

/**
 * The server-owned Provider setup catalogs every signed-in member reads: the vendor registry and the preset
 * catalog. Both are constants of this server (no Space data, no credential, no Source content); each row is
 * attributed by its own id.
 */
export const providerCatalogPersonReads = {
  /** The server owns the vendor registry and serves it. Do not keep a second copy in the client. */
  vendors: personReadEntry({
    id: "providers.vendors", resource: "provider_vendor", url: "/api/v1/providers/vendors", deps: () => null,
    read: async () => listProviderVendors().map((vendor) => ({
      id: vendor.id,
      display_name: vendor.displayName,
      protocol: vendor.protocol,
      supports_chat: vendor.supportsChat,
      supports_structured_output: vendor.supportsStructuredOutput,
      supports_embedding: vendor.supportsEmbedding,
      supports_rerank: vendor.supportsRerank,
      default_base_url: vendor.defaultBaseUrl,
      api_key_required: vendor.apiKeyRequired,
      subscription_only: vendor.subscriptionOnly,
      self_hostable: vendor.selfHostable,
    })),
  }),
  presets: personReadEntry({
    id: "providers.presets", resource: "provider_preset", url: "/api/v1/providers/presets", deps: () => null,
    read: async () => listProviderPresets(),
  }),
};

/** The Space a task policy belongs to, beside each row for its pointer alone: neither the browser nor the model receives it. */
const POLICY_SPACE = "policy_space_id";
const withoutSpace = (row: unknown) => {
  const { [POLICY_SPACE]: _space, ...policy } = (row ?? {}) as Record<string, unknown>;
  return policy;
};

/**
 * The Space's provider task policies (`GET /api/v1/providers/task-policies`), which every member reads: for each
 * server task, whether its policy is enabled and the fallback chain of Providers (by id) and models it tries — a
 * setting of the Space, no credential and no Source content. Each row is attributed to the Space.
 */
export const providerTaskPoliciesPersonRead = personReadEntry({
  id: "providers.task_policies", resource: "space", url: "/api/v1/providers/task-policies",
  deps: (db: Queryable, config?: ServerConfig) => ({ db, config }),
  pointers: row => [pointerAt("space", row, POLICY_SPACE)],
  browserBody: body => Array.isArray(body) ? body.map(withoutSpace) : body,
  modelRow: withoutSpace,
  read: async ({ db, config }, identity) => {
    if (!config) throw new Error("providers.task_policies needs the running server's configuration");
    const policies = await providerCommandStoreIn(config, db).listTaskPolicies(identity.spaceId);
    return policies.map(policy => ({ ...(policy as Record<string, unknown>), [POLICY_SPACE]: identity.spaceId }));
  },
});
