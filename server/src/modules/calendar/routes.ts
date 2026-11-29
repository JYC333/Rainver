import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  dbPool, params, parsePage, query, resolveIdentity, sendRouteError, type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { CalendarService } from "./service.js";

const collection = "/api/v1/calendar/events";
const item = `${collection}/:eventId`;

export function registerRoutes(app: FastifyInstance, { config }: ModuleContext): void {
  registerOperationAdapters(app, config, [
    { method: "POST", url: collection, operation: "calendar.event.create" },
    { method: "PATCH", url: item, operation: "calendar.event.update", params: { eventId: "event_id" } },
    { method: "DELETE", url: item, operation: "calendar.event.delete", params: { eventId: "event_id" } },
  ]);

  async function read(
    request: FastifyRequest, reply: FastifyReply,
    run: (service: CalendarService, identity: SpaceUserIdentity) => Promise<unknown>,
  ) {
    reply.header("cache-control", "private, no-store");
    const identity = await resolveIdentity(config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await run(new CalendarService(dbPool(config)), identity));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  }

  app.get(collection, (request, reply) => read(request, reply, (service, identity) => {
    const q = query(request);
    return service.list(identity, {
      start_date: q.start_date, end_date: q.end_date, time_zone: q.time_zone, ...parsePage(q),
    });
  }));
  app.get(item, (request, reply) => read(request, reply, (service, identity) =>
    service.get(identity, params(request).eventId ?? "")));
}
