import {calendarRangeSchema} from '@rainver/protocol';
import {withTransaction} from '../../db/tx.js';
import {readPhdCalendarTasks} from '../plugins/phdCalendar.js';
import {CalendarService} from './service.js';
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, HttpError, parseBody, resolveIdentity } from "../routeUtils/common.js";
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

  app.get('/api/v1/calendar/application-tasks', async (request, reply) => {
    const identity = await resolveIdentity(config, request, reply);
    if (!identity) return;
    const range = parseBody(calendarRangeSchema, {...request.query as Record<string, unknown>, limit: 200, offset: 0});
    if (Date.parse(range.end_date) - Date.parse(range.start_date) > 62 * 86_400_000) throw new HttpError(422, 'Calendar range exceeds 62 days');
    const items = await withTransaction(dbPool(config), async db => {
      await new CalendarService(db).access(db, identity);
      return readPhdCalendarTasks(db, config, identity, range);
    });
    return reply.header('Cache-Control', 'private, no-store').send({items});
  });

  for (const entry of [calendarPersonReads.list, calendarPersonReads.get]) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(config, request, reply), () => entry.deps(dbPool(config)));
  }
}
