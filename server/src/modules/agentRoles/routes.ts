import type { FastifyInstance } from "fastify";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { agentRolePersonReads } from "./personReads.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  // Formal adapter: the core resolves Personal/Project placement and creates through the Agent writer.
  registerOperationAdapters(app, context.config, [{ method: "POST", url: "/api/v1/agent-roles/:roleId/agents", operation: "agent.role.instantiate", params: { roleId: "role_id" } }]);
  // The Role library, a Role and its release are person reads shared with the personal Assistant (`personReads.ts`).
  for (const entry of Object.values(agentRolePersonReads)) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply),
      () => entry.deps(dbPool(context.config), context.config));
  }
}
