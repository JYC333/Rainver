import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, resolveIdentity } from "../routeUtils/common.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { calendarPersonReads } from "./personReads.js";

const collection = "/api/v1/calendar/events";
const item = `${collection}/:eventId`;

export function registerRoutes(app: FastifyInstance, { config }: ModuleContext): void {
  registerOperationAdapters(app, config, [
    { method: "POST", url: collection, operation: "calendar.event.create" },
    { method: "PATCH", url: item, operation: "calendar.event.update", params: { eventId: "event_id" } },
    { method: "DELETE", url: item, operation: "calendar.event.delete", params: { eventId: "event_id" } },
  ]);

  for (const entry of [calendarPersonReads.list, calendarPersonReads.get]) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(config, request, reply), () => entry.deps(dbPool(config)));
  }
}
