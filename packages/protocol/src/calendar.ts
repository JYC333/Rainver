import { z } from "zod";

const date = z.string().date().refine(value => !value.startsWith("0000-"), "Year must be positive");
const instant = z.string().datetime({ offset: true })
  .refine(value => /(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value), "Use Z or a valid ±HH:MM offset")
  .refine(value => !value.startsWith("0000-") && Number.isFinite(Date.parse(value))
    && /^\d{4}-/.test(new Date(value).toISOString()) && !new Date(value).toISOString().startsWith("0000-"),
  "Instant must fall within years 0001–9999")
  .refine(value => !/\.\d{4,}/.test(value), "Use at most millisecond precision");

const timeZone = z.string().max(100).regex(/^[A-Za-z_]+[A-Za-z_0-9+\-/]*$/)
  .refine(value => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "Use an IANA time zone");

const scheduleShape = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all_day"), start_date: date, end_date: date }).strict(),
  z.object({ kind: z.literal("timed"), starts_at: instant, ends_at: instant, time_zone: timeZone }).strict(),
]);

export const calendarScheduleSchema = scheduleShape.refine(schedule =>
  schedule.kind === "all_day"
    ? schedule.start_date < schedule.end_date
    : Date.parse(schedule.starts_at) < Date.parse(schedule.ends_at),
"End must be after start");

const noNul = /^[^\u0000]*$/;
const eventFields = {
  title: z.string().trim().min(1).max(256).regex(noNul, "Title cannot contain a null character"),
  description: z.string().max(10000).regex(noNul, "Description cannot contain a null character").nullable(),
  schedule: calendarScheduleSchema,
};

export const calendarEventSchema = z.object({
  id: z.string().uuid(),
  space_id: z.string().max(36),
  created_by_user_id: z.string().max(36).nullable(),
  created_at: instant,
  updated_at: instant,
  ...eventFields,
}).strict();

export const calendarRangeSchema = z.object({
  start_date: date,
  end_date: date,
  time_zone: timeZone,
  limit: z.number().int().min(1).max(200),
  cursor: z.string().max(1024).optional(),
  offset: z.number().int().min(0).max(2147483647),
}).strict().refine(range => range.cursor === undefined || range.offset === 0, "Use cursor or offset")
  .refine(range => range.start_date < range.end_date, "End date must be after start date");

export const calendarListSchema = z.object({
  items: z.array(calendarEventSchema),
  next_cursor: z.string().nullable().optional(),
  next_offset: z.number().int().nullable(),
}).strict();

const eventId = z.object({ event_id: z.string().uuid() }).strict();
const result = eventId.extend({ space_id: z.string().max(36) });

export const CALENDAR_OPERATION_SCHEMAS = {
  "calendar.event.create": {
    input: z.object({
      ...eventFields,
      description: eventFields.description.optional(),
      calendar_scope: z.enum(["personal", "household"]).optional().describe(
        "Required for an Agent. Match the person's confirmed calendar to the current Run Space. This does not switch Spaces.",
      ),
    }).strict(),
    output: result,
  },
  "calendar.event.update": {
    input: eventId.extend({
      title: eventFields.title.optional(),
      description: eventFields.description.optional(),
      schedule: eventFields.schedule.optional(),
    }).refine(input => input.title !== undefined || input.description !== undefined || input.schedule !== undefined,
      "Provide at least one event field"),
    output: result,
  },
  "calendar.event.delete": { input: eventId, output: result },
} as const;

export type CalendarEvent = z.infer<typeof calendarEventSchema>;
export type CalendarRange = z.infer<typeof calendarRangeSchema>;
export type CalendarList = z.infer<typeof calendarListSchema>;

/** A linked Project Task or application date shown on the signed-in calendar. */
export interface PhdCalendarTask {
  id: string;
  project_id: string;
  title: string;
  due_at: string;
  due_date_only: boolean;
  application_id?: string;
}
