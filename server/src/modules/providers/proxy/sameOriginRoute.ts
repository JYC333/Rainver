import type { FastifyInstance } from "fastify";
import type { ServerConfig } from "../../../config.js";
import { SAME_ORIGIN_PROVIDER_PROXY_PATH } from "../../runs/hostProviderProxyAddress.js";
import { providerProxyLeases, type ProviderProxyLeaseRegistry } from "./lease.js";
import { handleProviderProxyRequest, settleProviderProxyFailure } from "./server.js";
import type { ProviderCommandStore } from "../commands/store.js";
import type { UsageAttribution, UsageObservation } from "../../usage/index.js";

const MAX_PROXY_REQUEST_BYTES = 32 * 1024 * 1024;

/** Test doubles. Production leaves this unset, so the route uses the process lease registry and stores. */
let testDeps: {
  leaseRegistry?: ProviderProxyLeaseRegistry;
  fetch?: typeof fetch;
  commandStore?: Pick<ProviderCommandStore, "resolveProviderApiKey">;
  resolveUsageAttribution?: (observation: UsageObservation) => Promise<UsageAttribution>;
  recordUsageObservation?: (observation: UsageObservation, attribution: UsageAttribution) => Promise<void>;
} | null = null;

export function __setSameOriginProviderProxyDepsForTests(deps: typeof testDeps): void {
  testDeps = deps;
}

/**
 * The provider proxy on the API origin a paired host already uses.
 * The lease token authorizes the call. No user session and no second port.
 */
export function registerSameOriginProviderProxy(app: FastifyInstance, config: ServerConfig): void {
  app.all(`${SAME_ORIGIN_PROVIDER_PROXY_PATH}/*`, { bodyLimit: MAX_PROXY_REQUEST_BYTES }, async (request, reply) => {
    reply.hijack();
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    try {
      await handleProviderProxyRequest(config, request.raw, reply.raw, {
        leaseRegistry: testDeps?.leaseRegistry ?? providerProxyLeases,
        fetch: testDeps?.fetch,
        commandStore: testDeps?.commandStore,
        resolveUsageAttribution: testDeps?.resolveUsageAttribution,
        recordUsageObservation: testDeps?.recordUsageObservation,
        mountPrefix: SAME_ORIGIN_PROVIDER_PROXY_PATH,
        isolateSameOrigin: true,
        body,
      });
    } catch {
      // Hijack already told Fastify the response was sent, so its own catch never writes.
      settleProviderProxyFailure(reply.raw);
    }
  });
}
