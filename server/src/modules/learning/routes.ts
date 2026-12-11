import {registerOperationAdapters} from '../systemActions/operations/routeAdapter.js';
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { learningPersonReads } from "./personReads.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerOperationAdapters(app,context.config,[{"method": "POST", "url": "/api/v1/learning/objectives", "operation": "learning.objective.create"}, {"method": "POST", "url": "/api/v1/learning/items", "operation": "learning.item.create"}, {"method": "POST", "url": "/api/v1/learning/items/:itemId/review", "operation": "learning.item.review", "params": {"itemId": "item_id"}}]);

  for (const entry of Object.values(learningPersonReads)) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply),
      () => entry.deps(dbPool(context.config)));
  }
}
