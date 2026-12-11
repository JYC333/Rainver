import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { runRouteDecisionPersonRead } from "./personReads.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerPersonReadRoute(app, runRouteDecisionPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => runRouteDecisionPersonRead.deps(dbPool(context.config)));
}
