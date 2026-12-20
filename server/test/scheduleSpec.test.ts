import { describe, expect, it } from "vitest";
import type { ScheduleSpec } from "@rainver/protocol";
import {
  calendarCronExpressions, describeScheduleSpec, InvalidScheduleError, nextScheduleSlot, normalizeScheduleSpec,
  previousScheduleSlot, scheduleSpecFromConfig, upcomingScheduleSlots,
} from "../src/modules/scheduler/scheduleSpec.js";
import { computeNextRunAt, computeNextRunAtOrNull, computePreviousRunAt } from "../src/modules/automations/schedule.js";

const at = (iso: string) => new Date(iso);
const iso = (dates: Date[]) => dates.map((d) => d.toISOString());

describe("schedule spec: interval", () => {
  it("keeps every 17 minutes across the hour boundary instead of resetting at :00", () => {
    const spec: ScheduleSpec = { kind: "interval", every_minutes: 17, anchor_at: "2026-12-17T09:50:00.000Z" };
    expect(iso(upcomingScheduleSlots(spec, at("2026-12-17T09:49:00Z"), 4))).toEqual([
      "2026-12-17T09:50:00.000Z", "2026-12-17T10:07:00.000Z", "2026-12-17T10:24:00.000Z", "2026-12-17T10:41:00.000Z",
    ]);
    // Asking mid-interval lands on the anchored phase, never "now + 17".
    expect(nextScheduleSlot(spec, at("2026-12-17T10:30:00Z"))!.toISOString()).toBe("2026-12-17T10:41:00.000Z");
    expect(previousScheduleSlot(spec, at("2026-12-17T10:30:00Z"))!.toISOString()).toBe("2026-12-17T10:24:00.000Z");
    expect(previousScheduleSlot(spec, at("2026-12-17T09:50:00Z"))).toBeNull();
  });

  it("anchors a new interval one step from now when no anchor is given", () => {
    const spec = normalizeScheduleSpec({ kind: "interval", every_minutes: 120 }, at("2026-12-17T08:00:30Z"));
    expect(spec).toMatchObject({ kind: "interval", anchor_at: "2026-12-17T10:01:00.000Z" });
  });

  it("counts elapsed time across a DST change (every 2 hours stays 2 hours)", () => {
    const spec: ScheduleSpec = { kind: "interval", every_minutes: 120, anchor_at: "2026-03-08T05:00:00.000Z", timezone: "America/New_York" };
    const slots = upcomingScheduleSlots(spec, at("2026-03-08T04:59:00Z"), 4);
    for (let i = 1; i < slots.length; i += 1) expect(slots[i]!.getTime() - slots[i - 1]!.getTime()).toBe(2 * 3_600_000);
  });

  it("respects ends_at", () => {
    const spec: ScheduleSpec = { kind: "interval", every_minutes: 30, anchor_at: "2026-12-17T09:00:00.000Z", ends_at: "2026-12-17T10:00:00.000Z" };
    expect(iso(upcomingScheduleSlots(spec, at("2026-12-17T08:00:00Z"), 10))).toEqual([
      "2026-12-17T09:00:00.000Z", "2026-12-17T09:30:00.000Z", "2026-12-17T10:00:00.000Z",
    ]);
  });
});

describe("schedule spec: calendar", () => {
  it("runs at several different times each day in the zone", () => {
    const spec: ScheduleSpec = { kind: "calendar", times: ["17:40", "08:15", "12:15"], timezone: "Asia/Shanghai" };
    expect(iso(upcomingScheduleSlots(spec, at("2026-12-17T00:00:00Z"), 4))).toEqual([
      "2026-12-17T00:15:00.000Z", "2026-12-17T04:15:00.000Z", "2026-12-17T09:40:00.000Z", "2026-12-18T00:15:00.000Z",
    ]);
  });

  it("runs only on workdays", () => {
    const spec: ScheduleSpec = { kind: "calendar", times: ["09:00"], timezone: "UTC", weekdays: [1, 2, 3, 4, 5] };
    // 2026-12-18 is a Friday; the next is Monday 21st.
    expect(iso(upcomingScheduleSlots(spec, at("2026-12-18T10:00:00Z"), 2))).toEqual(["2026-12-21T09:00:00.000Z", "2026-12-22T09:00:00.000Z"]);
    expect(describeScheduleSpec(spec)).toBe("on weekdays at 09:00 (UTC)");
  });

  it("runs on Sunday when weekday 7 is chosen", () => {
    const spec: ScheduleSpec = { kind: "calendar", times: ["10:00"], timezone: "UTC", weekdays: [7] };
    expect(nextScheduleSlot(spec, at("2026-12-17T00:00:00Z"))!.toISOString()).toBe("2026-12-20T10:00:00.000Z");
  });

  it("supports month days, the last day, and nth weekdays", () => {
    const monthly: ScheduleSpec = { kind: "calendar", times: ["09:00"], timezone: "UTC", month_days: [15, -1] };
    expect(iso(upcomingScheduleSlots(monthly, at("2027-02-01T00:00:00Z"), 3))).toEqual([
      "2027-02-15T09:00:00.000Z", "2027-02-28T09:00:00.000Z", "2027-03-15T09:00:00.000Z",
    ]);
    const firstMonday: ScheduleSpec = { kind: "calendar", times: ["09:00"], timezone: "UTC", nth_weekdays: [{ nth: 1, weekday: 1 }] };
    expect(nextScheduleSlot(firstMonday, at("2026-12-17T00:00:00Z"))!.toISOString()).toBe("2027-01-04T09:00:00.000Z");
    const lastFriday: ScheduleSpec = { kind: "calendar", times: ["18:00"], timezone: "UTC", nth_weekdays: [{ nth: -1, weekday: 5 }] };
    expect(nextScheduleSlot(lastFriday, at("2026-12-01T00:00:00Z"))!.toISOString()).toBe("2026-12-25T18:00:00.000Z");
  });

  it("skips a wall time missing on spring-forward and runs a repeated one once (DST)", () => {
    const spec: ScheduleSpec = { kind: "calendar", times: ["02:30"], timezone: "America/New_York" };
    const spring = upcomingScheduleSlots(spec, at("2026-03-07T12:00:00Z"), 2);
    // 2026-03-08 02:30 does not exist: it runs one hour later, 03:30 EDT, and is back on 02:30 the next day.
    expect(iso(spring)).toEqual(["2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]);
    const fall: ScheduleSpec = { kind: "calendar", times: ["01:30"], timezone: "America/New_York" };
    expect(iso(upcomingScheduleSlots(fall, at("2026-10-31T12:00:00Z"), 2))).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"]);
  });

  it("compiles to cron expressions grouped by minute", () => {
    expect(calendarCronExpressions({ kind: "calendar", times: ["08:15", "17:15", "09:40"], timezone: "UTC", weekdays: [6, 7] }))
      .toEqual(["15 8,17 * * 0,6", "40 9 * * 0,6"]);
  });

  it("refuses a rule that never runs, with the reason", () => {
    expect(() => normalizeScheduleSpec({ kind: "calendar", times: ["09:00"], timezone: "UTC", month_days: [30], months: [2] }, at("2026-12-17T00:00:00Z")))
      .toThrow(/no run in the next five years|invalid/i);
    expect(() => normalizeScheduleSpec({ kind: "calendar", times: ["09:00"], timezone: "UTC", weekdays: [1], month_days: [1] }))
      .toThrow(/at most one of weekdays/);
    expect(() => normalizeScheduleSpec({ kind: "calendar", times: ["25:00"], timezone: "UTC" })).toThrow(InvalidScheduleError);
    expect(() => normalizeScheduleSpec({ kind: "calendar", times: ["09:00"], timezone: "Mars/Olympus" })).toThrow(/Unknown timezone/);
  });
});

describe("schedule spec: once", () => {
  it("resolves a local time in its zone and runs only once", () => {
    const spec = normalizeScheduleSpec({ kind: "once", at: "2026-12-18T09:00", timezone: "Asia/Shanghai" }, at("2026-12-17T00:00:00Z"));
    expect(spec).toEqual({ kind: "once", at: "2026-12-18T01:00:00.000Z", timezone: "Asia/Shanghai" });
    expect(nextScheduleSlot(spec, at("2026-12-17T00:00:00Z"))!.toISOString()).toBe("2026-12-18T01:00:00.000Z");
    expect(nextScheduleSlot(spec, at("2026-12-18T01:00:00Z"))).toBeNull();
    expect(describeScheduleSpec(spec)).toBe("once at 2026-12-18 09:00 (Asia/Shanghai)");
  });

  it("refuses a time already past and a time without offset or zone form", () => {
    expect(() => normalizeScheduleSpec({ kind: "once", at: "2026-12-01T09:00:00Z" }, at("2026-12-17T00:00:00Z"))).toThrow(/already passed/);
    expect(() => normalizeScheduleSpec({ kind: "once", at: "tomorrow at nine" })).toThrow(InvalidScheduleError);
  });
});

describe("schedule spec: cron list and legacy configuration", () => {
  it("takes the earliest of several cron expressions", () => {
    const spec: ScheduleSpec = { kind: "cron", expressions: ["0 9 * * 1-5", "30 11 * * 6,0"], timezone: "UTC" };
    expect(iso(upcomingScheduleSlots(spec, at("2026-12-18T10:00:00Z"), 3))).toEqual([
      "2026-12-19T11:30:00.000Z", "2026-12-20T11:30:00.000Z", "2026-12-21T09:00:00.000Z",
    ]);
  });

  it("reads a legacy {cron,timezone} configuration unchanged and prefers schedule when present", () => {
    expect(scheduleSpecFromConfig({ cron: "0 9 * * *" })).toEqual({ kind: "cron", expressions: ["0 9 * * *"], timezone: "UTC" });
    expect(computeNextRunAt({ cron: "0 9 * * *", timezone: "Europe/London" }, at("2026-06-16T07:00:00Z")).toISOString()).toBe("2026-06-16T08:00:00.000Z");
    const config = { cron: "0 9 * * *", schedule: { kind: "interval", every_minutes: 17, anchor_at: "2026-06-16T07:10:00.000Z" } };
    expect(computeNextRunAt(config, at("2026-06-16T07:20:00Z")).toISOString()).toBe("2026-06-16T07:27:00.000Z");
    expect(computePreviousRunAt(config, at("2026-06-16T07:20:00Z")).toISOString()).toBe("2026-06-16T07:10:00.000Z");
    expect(computeNextRunAtOrNull({ schedule: { kind: "once", at: "2026-06-16T07:00:00Z" } }, at("2026-06-16T08:00:00Z"))).toBeNull();
    expect(scheduleSpecFromConfig({})).toBeNull();
  });

  it("rejects malformed cron and six-field cron", () => {
    expect(() => normalizeScheduleSpec({ kind: "cron", expressions: ["not a cron at all"], timezone: "UTC" })).toThrow(InvalidScheduleError);
    expect(() => normalizeScheduleSpec({ kind: "cron", expressions: ["0 0 9 * * *"], timezone: "UTC" })).toThrow(/5 fields/);
  });
});
