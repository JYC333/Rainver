import { expect, it } from "vitest";
import { calendarRangeSchema, calendarScheduleSchema, CALENDAR_OPERATION_SCHEMAS } from "../src/calendar.js";

it("validates real civil dates and strictly ordered half-open ranges", () => {
  const schedule = { kind: "all_day", start_date: "2028-02-29", end_date: "2028-03-01" };
  expect(calendarScheduleSchema.parse(schedule)).toEqual(schedule);
  expect(calendarScheduleSchema.safeParse({ ...schedule, start_date: "2027-02-29" }).success).toBe(false);
  expect(calendarScheduleSchema.safeParse({ ...schedule, end_date: schedule.start_date }).success).toBe(false);
  expect(calendarScheduleSchema.safeParse({ ...schedule, time_zone: "UTC" }).success).toBe(false);
  expect(calendarRangeSchema.safeParse({
    start_date: schedule.end_date, end_date: schedule.start_date, time_zone: "UTC", limit: 50, offset: 0,
  }).success).toBe(false);
});

it("orders timed intervals on the instant timeline across a DST fold", () => {
  const schedule = {
    kind: "timed", starts_at: "2026-10-25T01:45:00+01:00", ends_at: "2026-10-25T01:15:00+00:00",
    time_zone: "Europe/London",
  };
  expect(calendarScheduleSchema.parse(schedule)).toEqual(schedule);
  for (const change of [
    { time_zone: "Invalid/Zone" },
    { ends_at: "2026-10-25T01:15:00" },
    { ends_at: "2026-10-25T01:15:00+00:99" },
    { ends_at: "2026-10-25T01:15:00.0001Z" },
    { ends_at: schedule.starts_at },
  ]) {
    expect(calendarScheduleSchema.safeParse({ ...schedule, ...change }).success).toBe(false);
  }
});

it("requires a changed field and a complete replacement schedule", () => {
  const schema = CALENDAR_OPERATION_SCHEMAS["calendar.event.update"].input;
  const event_id = "a2de8695-8de7-4bad-bd48-a63cb1171003";
  expect(schema.safeParse({ event_id }).success).toBe(false);
  expect(schema.safeParse({ event_id, description: null }).success).toBe(true);
  expect(schema.safeParse({ event_id, schedule: { start_date: "2026-11-27" } }).success).toBe(false);
  expect(schema.safeParse({ event_id, title: "Event", space_id: event_id }).success).toBe(false);
});
