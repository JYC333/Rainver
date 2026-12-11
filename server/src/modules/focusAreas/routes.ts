import {registerOperationAdapters} from '../systemActions/operations/routeAdapter.js';
import {registerProjectManagementOperationRoutes} from '../projects/managementOperationRoutes.js';
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute, type PersonReadEntry } from "../systemActions/personReadEntry.js";
import { focusAreaPersonReads } from "./personReads.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerProjectManagementOperationRoutes(app,context,'focusAreas');
  registerOperationAdapters(app,context.config,[{"method": "POST", "url": "/api/v1/focus-areas", "operation": "focus_area.create"}, {"method": "PATCH", "url": "/api/v1/focus-areas/:focusAreaId", "operation": "focus_area.update", "params": {"focusAreaId": "focus_area_id"}}, {"method": "PUT", "url": "/api/v1/space-objects/:objectId/focus-area", "operation": "focus_area.object.set", "params": {"objectId": "object_id"}}]);
  for (const entry of Object.values(focusAreaPersonReads) as PersonReadEntry<unknown>[]) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply),
      () => entry.deps(dbPool(context.config), context.config));
  }
}
