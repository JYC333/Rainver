import { decodeKeyset, encodeKeyset } from "../routeUtils/keyset.js";
import { randomUUID } from "node:crypto";
import {
  CALENDAR_OPERATION_SCHEMAS, calendarEventSchema, calendarRangeSchema,
  type CalendarEvent, type CalendarList, type OperationInput,
} from "@rainver/protocol";
import {
  HttpError, parseBody, withQueryableTransaction, type Queryable, type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { isKnownSpaceRole } from "../access/roles.js";
import { lockSpaceRole } from "../spaces/writers.js";

type Schedule = CalendarEvent["schedule"];
type CalendarScope = OperationInput<"calendar.event.create">["calendar_scope"];
type EventRow = Omit<CalendarEvent, "schedule" | "created_at" | "updated_at"> & {
  start_date: string | null;
  end_date: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
  time_zone: string | null;
  created_at: Date;
  updated_at: Date;
};

const eventColumns = `e.id, e.space_id, e.created_by_user_id, e.title, e.description,
  to_char(e.start_date::timestamp, 'YYYY-MM-DD') AS start_date,
  to_char(e.end_date::timestamp, 'YYYY-MM-DD') AS end_date,
  e.starts_at, e.ends_at, e.time_zone, e.created_at, e.updated_at`;

function toEvent(row: EventRow): CalendarEvent {
  const { start_date, end_date, starts_at, ends_at, time_zone, created_at, updated_at, ...fields } = row;
  return {
    ...fields,
    created_at: created_at.toISOString(),
    updated_at: updated_at.toISOString(),
    schedule: start_date !== null
      ? { kind: "all_day", start_date, end_date: end_date! }
      : { kind: "timed", starts_at: starts_at!.toISOString(), ends_at: ends_at!.toISOString(), time_zone: time_zone! },
  };
}

function scheduleValues(schedule: Schedule | undefined) {
  return schedule?.kind === "all_day"
    ? [schedule.start_date, schedule.end_date, null, null, null]
    : [null, null, schedule?.starts_at ?? null, schedule?.ends_at ?? null, schedule?.time_zone ?? null];
}

function missingEvent(): HttpError {
  return new HttpError(404, "Calendar event not found");
}

export class CalendarService {
  constructor(private readonly db: Queryable) {}

  // A service caller supplies a verified person and Space. Standing is checked
  // again in the same transaction as every read, write and receipt release.
  private async access(db: Queryable, identity: SpaceUserIdentity, write = false, scope?: CalendarScope): Promise<void> {
    const role = await lockSpaceRole(db, identity.spaceId, identity.userId);
    const space = (await db.query<{ type: string }>("SELECT type FROM spaces WHERE id = $1", [identity.spaceId])).rows[0];
    if (!isKnownSpaceRole(role) || !space
      || (space.type !== "personal" && space.type !== "household")
      || (scope !== undefined && space.type !== scope)
      || (space.type === "personal" && role !== "owner")
      || (write && role === "guest")) {
      throw new HttpError(404, "Calendar not found");
    }
  }

  async list(identity: SpaceUserIdentity, input: unknown): Promise<CalendarList> {
    const range = parseBody(calendarRangeSchema, input);
    const zone = new Intl.DateTimeFormat("en", { timeZone: range.time_zone }).resolvedOptions().timeZone;
    return withQueryableTransaction(this.db, async db => {
      await this.access(db, identity);
      const after = range.cursor ? decodeKeyset(range.cursor, 2) : null;
      if (after && (!/^-?\d{1,12}(?:\.\d{1,6})?$/.test(after[0]!)
        || !calendarEventSchema.shape.id.safeParse(after[1]).success)) throw new HttpError(422, "Invalid cursor");
      const sortKey = "COALESCE(e.starts_at, e.start_date::timestamp AT TIME ZONE $4)";
      const sortEpoch = `EXTRACT(EPOCH FROM ${sortKey})`;
      type PageRow = EventRow & { sort_at: string };
      let rows: PageRow[];
      try {
        ({ rows } = await db.query<PageRow>(
          // PostgreSQL can choose the later occurrence of an ambiguous midnight.
          // Try the earlier offset and keep it only if it maps back to midnight.
          `WITH midnights AS (
             SELECT local_midnight, local_midnight AT TIME ZONE $4 AS resolved
             FROM (VALUES ($2::date::timestamp), ($3::date::timestamp)) AS dates(local_midnight)
           ), boundaries AS (
             SELECT local_midnight,
                    CASE WHEN (candidate AT TIME ZONE $4) = local_midnight
                         THEN LEAST(candidate, resolved) ELSE resolved END AS instant
             FROM midnights
             CROSS JOIN LATERAL (SELECT resolved - interval '24 hours' AS probe) AS prior
             CROSS JOIN LATERAL (
               SELECT (local_midnight - ((probe AT TIME ZONE $4) - (probe AT TIME ZONE 'UTC')))
                      AT TIME ZONE 'UTC' AS candidate
             ) AS earlier
           ), bounds AS (
             SELECT min(instant) FILTER (WHERE local_midnight = $2::date) AS starts_at,
                    min(instant) FILTER (WHERE local_midnight = $3::date) AS ends_at
             FROM boundaries
           )
           SELECT ${eventColumns}, ${sortEpoch}::text AS sort_at FROM calendar_events e CROSS JOIN bounds b
           WHERE e.space_id = $1 AND (
             (e.start_date < $3::date AND e.end_date > $2::date)
             OR (b.starts_at < b.ends_at AND e.starts_at < b.ends_at AND e.ends_at > b.starts_at)
           )
           AND ($7::numeric IS NULL OR (${sortEpoch}, e.id) > ($7::numeric, $8::varchar))
           ORDER BY ${sortKey}, e.id
           LIMIT $5 OFFSET $6`,
          [identity.spaceId, range.start_date, range.end_date, zone, range.limit + 1, range.offset,
            after?.[0] ?? null, after?.[1] ?? null],
        ));
      } catch (error) {
        if ((error as { code?: string }).code === "22023") throw new HttpError(422, "Unsupported query time zone");
        throw error;
      }
      const last = rows.length > range.limit ? rows[range.limit - 1] : undefined;
      return {
        items: rows.slice(0, range.limit).map(({ sort_at, ...event }) => toEvent(event)),
        ...(range.cursor === undefined ? {} : { next_cursor: last ? encodeKeyset([last.sort_at, last.id]) : null }),
        next_offset: range.cursor === undefined && last ? range.offset + range.limit : null,
      };
    });
  }

  async get(identity: SpaceUserIdentity, eventId: string): Promise<CalendarEvent> {
    const { event_id } = parseBody(CALENDAR_OPERATION_SCHEMAS["calendar.event.delete"].input, { event_id: eventId });
    return withQueryableTransaction(this.db, async db => {
      await this.access(db, identity);
      const row = (await db.query<EventRow>(
        `SELECT ${eventColumns} FROM calendar_events e WHERE e.space_id = $1 AND e.id = $2`, [identity.spaceId, event_id],
      )).rows[0];
      if (!row) throw missingEvent();
      return toEvent(row);
    });
  }

  async create(identity: SpaceUserIdentity, raw: OperationInput<"calendar.event.create">) {
    const input = parseBody(CALENDAR_OPERATION_SCHEMAS["calendar.event.create"].input, raw);
    return withQueryableTransaction(this.db, async db => {
      await this.access(db, identity, true, input.calendar_scope);
      const id = randomUUID();
      await db.query(
        `INSERT INTO calendar_events
           (id, space_id, created_by_user_id, title, description, start_date, end_date, starts_at, ends_at, time_zone)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, identity.spaceId, identity.userId, input.title, input.description ?? null, ...scheduleValues(input.schedule)],
      );
      return { event_id: id, space_id: identity.spaceId };
    });
  }

  async update(identity: SpaceUserIdentity, raw: OperationInput<"calendar.event.update">) {
    const input = parseBody(CALENDAR_OPERATION_SCHEMAS["calendar.event.update"].input, raw);
    return withQueryableTransaction(this.db, async db => {
      await this.access(db, identity, true);
      const result = await db.query(
        `UPDATE calendar_events SET
           title = COALESCE($3, title),
           description = CASE WHEN $4 THEN $5 ELSE description END,
           start_date = CASE WHEN $6 THEN $7 ELSE start_date END,
           end_date = CASE WHEN $6 THEN $8 ELSE end_date END,
           starts_at = CASE WHEN $6 THEN $9 ELSE starts_at END,
           ends_at = CASE WHEN $6 THEN $10 ELSE ends_at END,
           time_zone = CASE WHEN $6 THEN $11 ELSE time_zone END,
           updated_at = now()
         WHERE space_id = $1 AND id = $2`,
        [identity.spaceId, input.event_id, input.title ?? null, input.description !== undefined,
          input.description ?? null, input.schedule !== undefined, ...scheduleValues(input.schedule)],
      );
      if (!result.rowCount) throw missingEvent();
      return { event_id: input.event_id, space_id: identity.spaceId };
    });
  }

  async delete(identity: SpaceUserIdentity, raw: OperationInput<"calendar.event.delete">) {
    const input = parseBody(CALENDAR_OPERATION_SCHEMAS["calendar.event.delete"].input, raw);
    return withQueryableTransaction(this.db, async db => {
      await this.access(db, identity, true);
      const result = await db.query(
        "DELETE FROM calendar_events WHERE space_id = $1 AND id = $2", [identity.spaceId, input.event_id],
      );
      if (!result.rowCount) throw missingEvent();
      return { event_id: input.event_id, space_id: identity.spaceId };
    });
  }

  async authorizeWrite(identity: SpaceUserIdentity, eventId?: string, scope?: CalendarScope): Promise<void> {
    await withQueryableTransaction(this.db, async db => {
      await this.access(db, identity, true, scope);
      if (eventId && !(await db.query(
        "SELECT id FROM calendar_events WHERE space_id = $1 AND id = $2", [identity.spaceId, eventId],
      )).rows.length) throw missingEvent();
    });
  }
}
