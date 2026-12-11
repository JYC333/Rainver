import { parsePage } from "../routeUtils/common.js";
import { personReadEntry } from "../systemActions/personReadEntry.js";
import { CalendarService } from "./service.js";

const collection = "/api/v1/calendar/events";
const cacheControl = "private, no-store";
const deps = (db: ConstructorParameters<typeof CalendarService>[0]) => new CalendarService(db);

export const calendarPersonReads = {
  list: personReadEntry({
    id: "calendar.events.list", resource: "calendar_event", url: collection, cacheControl, limitQuery: true, deps,
    read: (service, identity, { query: q }) => service.list(identity, {
      start_date: q.start_date, end_date: q.end_date, time_zone: q.time_zone, cursor: q.cursor, ...parsePage(q),
    }),
  }),
  get: personReadEntry({
    id: "calendar.events.get", resource: "calendar_event", url: `${collection}/:eventId`, cacheControl, deps,
    read: (service, identity, { params }) => service.get(identity, params.eventId ?? ""),
  }),
};
