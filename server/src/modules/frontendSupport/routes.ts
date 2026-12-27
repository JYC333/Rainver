/**
 * Frontend-support read model routes.
 *
 * These aggregation surfaces are native server/Postgres read models. `/home/*`
 * remains scoped to the active space; `/me/*` aggregates across the current
 * user's active memberships and intentionally ignores active-space query
 * parameters.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { AllSpacesListSchema, AllSpacesReadingQuerySchema } from "@rainver/protocol";
import { params, parseBody, query, resolveIdentity, resolvePerson, sendRouteError, type SpaceUserIdentity } from "../routeUtils/common.js";
import { AllSpacesLists } from "./allSpacesLists.js";
import { PgFrontendSupportService } from "./service.js";

type FrontendSupportService = Pick<
  PgFrontendSupportService,
  "homeSummary" | "meSummary" | "meTimeline" | "mePending"
>;

type ServiceFactory = (context: ModuleContext) => FrontendSupportService;

let serviceFactoryOverride: ServiceFactory | null = null;

export function __setFrontendSupportServiceFactoryForTests(
  factory: ServiceFactory | null,
): void {
  serviceFactoryOverride = factory;
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const service = (): FrontendSupportService =>
    serviceFactoryOverride?.(context) ?? PgFrontendSupportService.fromConfig(context.config);

  // One of the person's lists over every Space they belong to, each read as that Space's own list is.
  // Only the signed-in person matters: a stale, left or missing browsed Space changes nothing.
  const allSpaces = (request: FastifyRequest) => AllSpacesLists.fromConfig(context.config, ({ spaceId, list, error }) =>
    request.log.error({ space_id: spaceId, list, err: error }, "one Space of an all-Spaces list could not be read"));
  app.get("/api/v1/me/lists/:list", async (request, reply) => {
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      const list = AllSpacesListSchema.safeParse(params(request).list);
      if (!list.success) return reply.code(404).send({ detail: "Unknown list" });
      return reply.header("cache-control", "private, no-store").send(await allSpaces(request).list(person.userId, list.data, query(request)));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  app.get("/api/v1/me/reading", async (request, reply) => {
    const person = await resolvePerson(context.config, request, reply);
    if (!person) return reply;
    try {
      return reply.header("cache-control", "private, no-store")
        .send(await allSpaces(request).reading(person.userId, parseBody(AllSpacesReadingQuerySchema, query(request))));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/home/summary", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await service().homeSummary(identity, query(request)));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/me/summary", async (request, reply) => {
    const identity = await resolveAnySpaceIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await service().meSummary(identity.userId, query(request)));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/me/timeline", async (request, reply) => {
    const identity = await resolveAnySpaceIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await service().meTimeline(identity.userId, query(request)));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/me/pending", async (request, reply) => {
    const identity = await resolveAnySpaceIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await service().mePending(identity.userId, query(request)));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
}

async function resolveAnySpaceIdentity(
  context: ModuleContext,
  request: Parameters<typeof resolveIdentity>[1],
  reply: Parameters<typeof resolveIdentity>[2],
): Promise<SpaceUserIdentity | null> {
  return resolveIdentity(context.config, request, reply);
}
