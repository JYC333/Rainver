import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { planPersonReads } from "./personReads.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { PgPlanRepository } from "./repository.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const repository = () => new PgPlanRepository(dbPool(context.config), context.config);

  // The browser and the personal Assistant share these reads (`planPersonReads`).
  for (const entry of [planPersonReads.list, planPersonReads.get]) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply), repository);
  }

  // Formal adapters over the Plan owner's commands; no domain logic here.
  registerOperationAdapters(app, context.config, [
    { method: "POST", url: "/api/v1/plans/:planId/execute", operation: "plan.execute", params: { planId: "plan_id" } },
    { method: "POST", url: "/api/v1/plans/:planId/reconcile", operation: "plan.reconcile", params: { planId: "plan_id" } },
  ]);
}
