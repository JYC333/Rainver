import {registerProjectManagementOperationRoutes} from '../projects/managementOperationRoutes.js';
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { DecisionCaseService } from "./caseService.js";
import { decisionPersonReads } from "./personReads.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerProjectManagementOperationRoutes(app,context,'decisions');
  const cases = () => new DecisionCaseService(dbPool(context.config));
  const identity = (request: Parameters<typeof resolveIdentity>[1], reply: Parameters<typeof resolveIdentity>[2]) => resolveIdentity(context.config, request, reply);
  // Shared with the personal Assistant (`decisions.cases.list`, `decisions.cases.get`): the same read, body and refusals.
  registerPersonReadRoute(app, decisionPersonReads.cases, identity, cases);
  registerPersonReadRoute(app, decisionPersonReads.case, identity, cases);
}
