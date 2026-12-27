import type { ReadGeneratedVersion } from "./assetAccess.js";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  dbPool,
  optionalString,
  query,
  resolveIdentity,
  requireParam,
  sendRouteError,
} from "../routeUtils/common.js";
import { EvolvableAssetRepository } from "./assetRepository.js";
import { EvolvableAssetEvaluationRepository } from "./assetEvaluationRepository.js";
import { EvaluationHarnessService } from "./evaluationHarnessService.js";

let repositoryFactoryOverride: ((context: ModuleContext) => EvolvableAssetRepository) | null = null;
let evaluationRepositoryFactoryOverride: ((context: ModuleContext) => EvolvableAssetEvaluationRepository) | null = null;

export function __setEvolvableAssetRepositoryFactoryForTests(
  factory: ((context: ModuleContext) => EvolvableAssetRepository) | null,
): void {
  repositoryFactoryOverride = factory;
}

export function __setEvolvableAssetEvaluationRepositoryFactoryForTests(
  factory: ((context: ModuleContext) => EvolvableAssetEvaluationRepository) | null,
): void {
  evaluationRepositoryFactoryOverride = factory;
}

function repository(context: ModuleContext, readGeneratedVersion: ReadGeneratedVersion): EvolvableAssetRepository {
  if (repositoryFactoryOverride) return repositoryFactoryOverride(context);
  return new EvolvableAssetRepository(dbPool(context.config), readGeneratedVersion);
}

function evaluationRepository(context: ModuleContext): EvolvableAssetEvaluationRepository {
  if (evaluationRepositoryFactoryOverride) return evaluationRepositoryFactoryOverride(context);
  return new EvolvableAssetEvaluationRepository(dbPool(context.config));
}

function evaluationHarness(context: ModuleContext): EvaluationHarnessService {
  return new EvaluationHarnessService(dbPool(context.config));
}

export function registerEvolvableAssetRoutes(app: FastifyInstance, context: ModuleContext, readGeneratedVersion: ReadGeneratedVersion): void {
  const base = "/api/v1/evolution/assets";

  app.get(base, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const q = query(request);
      return reply.send(await repository(context, readGeneratedVersion).listAssets(identity, { assetType: optionalString(q.asset_type) }));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });


  app.get(`${base}/:assetId`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await repository(context, readGeneratedVersion).getAsset(identity, requireParam(request, "assetId")));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get(`${base}/:assetId/versions`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await repository(context, readGeneratedVersion).listVersions(identity, requireParam(request, "assetId")));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });




  app.get(`${base}/:assetId/pins`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await repository(context, readGeneratedVersion).listPins(identity, requireParam(request, "assetId")));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });




  app.get(`${base}/:assetId/evaluation-runs`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await evaluationRepository(context).listEvaluationRuns(identity, requireParam(request, "assetId")));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get(`${base}/:assetId/evaluation-cases`, async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await evaluationHarness(context).listCases(identity, requireParam(request, "assetId")));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });





}
