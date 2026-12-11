import {registerRelationOperationRoutes} from './operationRoutes.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute, type PersonReadEntry } from "../systemActions/personReadEntry.js";
import { relationPersonReads } from "./personReads.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerRelationOperationRoutes(app,context);
  // People, organizations, their identities, notes, source links and affiliations, and the name search: one read for the browser and the Web personal
  // Assistant (`relationPersonReads`), each building its own dependencies as the Assistant's dispatcher does.
  const resolve = (request: FastifyRequest, reply: FastifyReply) => resolveIdentity(context.config, request, reply);
  for (const entry of Object.values(relationPersonReads) as PersonReadEntry<unknown>[]) {
    registerPersonReadRoute(app, entry, resolve, () => entry.deps(dbPool(context.config), context.config));
  }
}
