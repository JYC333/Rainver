import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { registerOperationAdapters, type OperationAdapterRoute } from "../systemActions/operations/routeAdapter.js";
import { networkProfilePersonReads } from "./personReads.js";

/** Retained write URLs bound to `network_profile.*` (`operations.ts`). */
export const NETWORK_PROFILE_OPERATION_ROUTES: readonly OperationAdapterRoute[] = [
  { method: "POST", url: "/api/v1/network-profiles", operation: "network_profile.create" },
  { method: "PATCH", url: "/api/v1/network-profiles/:profileId", operation: "network_profile.update", params: { profileId: "profile_id" } },
  { method: "DELETE", url: "/api/v1/network-profiles/:profileId", operation: "network_profile.delete", params: { profileId: "profile_id" } },
];

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerOperationAdapters(app, context.config, NETWORK_PROFILE_OPERATION_ROUTES);
  // The settings page and the personal Assistant share one read (`networkProfilePersonReads`).
  for (const entry of [networkProfilePersonReads.list, networkProfilePersonReads.get]) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply),
      () => entry.deps(dbPool(context.config)));
  }
}
