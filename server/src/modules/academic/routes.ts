import {registerAcademicOperationRoutes} from './operations.js';
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { resolveIdentity } from "../routeUtils/common.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { academicPersonReads } from "./personReads.js";
import { AcademicService } from "./service.js";

let serviceFactoryOverride: ((context: ModuleContext) => AcademicService) | null = null;

export function __setAcademicServiceFactoryForTests(factory: ((context: ModuleContext) => AcademicService) | null): void {
  serviceFactoryOverride = factory;
}

function service(context: ModuleContext): AcademicService {
  if (serviceFactoryOverride) return serviceFactoryOverride(context);
  return AcademicService.fromConfig(context.config);
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerAcademicOperationRoutes(app,context);

  // The five reads are shared with the personal Assistant (`personReads.ts`): one body each, the route's seam kept.
  for (const entry of Object.values(academicPersonReads)) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply), () => service(context));
  }
}
