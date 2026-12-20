import { resolveChannelSchedule } from "../src/modules/sources/channels/sourceChannelService.js";
import { describe, expect, it } from "vitest";
import {
  computeNextRunAtFromScheduleRule,
  parseSourceScheduleRule,
  resolveRequestedSourceSchedule,
} from "../src/modules/sources/sourceScheduleInput.js";
import { computeNextCheckAt } from "../src/modules/sources/sourceScanCadence.js";

describe("resolveRequestedSourceSchedule", () => {
  const now = new Date("2026-07-03T10:20:00.000Z");

  it("requires a schedule_rule for active scheduled sources", () => {
    expect(() => resolveRequestedSourceSchedule({
      body: {},
      status: "active",
      fetchFrequency: "daily",
      now,
    })).toThrow(/schedule_rule is required/);

    expect(resolveRequestedSourceSchedule({
      body: { schedule_rule: { frequency: "daily", hour: 9, minute: 30 } },
      status: "active",
      fetchFrequency: "daily",
      now,
    })).toEqual({
      nextRunAt: "2026-07-04T09:30:00.000Z",
      scheduleRule: { frequency: "daily", hour: 9, minute: 30 },
    });
  });

  it("supports hourly minute, daily hour/minute, and weekly weekday/hour/minute", () => {
    expect(computeNextRunAtFromScheduleRule({ frequency: "hourly", minute: 15 }, now))
      .toBe("2026-07-03T11:15:00.000Z");
    expect(computeNextRunAtFromScheduleRule({ frequency: "daily", hour: 11, minute: 0 }, now))
      .toBe("2026-07-03T11:00:00.000Z");
    expect(computeNextRunAtFromScheduleRule({ frequency: "weekly", weekday: 5, hour: 10, minute: 30 }, now))
      .toBe("2026-07-03T10:30:00.000Z");
    expect(computeNextRunAtFromScheduleRule({ frequency: "weekly", weekday: 5, hour: 10, minute: 10 }, now))
      .toBe("2026-07-10T10:10:00.000Z");
  });

  it("preserves explicit schedules for paused sources without making them due", () => {
    expect(resolveRequestedSourceSchedule({
      body: { schedule_rule: { frequency: "weekly", weekday: 1, hour: 9, minute: 0 } },
      status: "paused",
      fetchFrequency: "weekly",
      now,
    })).toEqual({
      nextRunAt: "2026-07-06T09:00:00.000Z",
      scheduleRule: { frequency: "weekly", weekday: 1, hour: 9, minute: 0 },
    });

    expect(resolveRequestedSourceSchedule({
      body: {},
      status: "paused",
      fetchFrequency: "weekly",
      now,
    })).toEqual({ nextRunAt: null, scheduleRule: null });
  });

  it("ignores schedule_rule for manual sources", () => {
    expect(resolveRequestedSourceSchedule({
      body: { schedule_rule: { frequency: "hourly", minute: 15 } },
      status: "active",
      fetchFrequency: "manual",
      now,
    })).toEqual({ nextRunAt: null, scheduleRule: null });
  });
});

describe("resolveChannelSchedule", () => {
  const daily = { frequency: "daily", hour: 9, minute: 30 };

  it("selects the new frequency's default when the saved rule has a different frequency", () => {
    expect(resolveChannelSchedule({}, "weekly", "paused", daily)).toEqual({
      nextRunAt: null,
      rule: { frequency: "weekly", weekday: 1, hour: 3, minute: 0 },
    });
  });

  it("keeps matching saved rules and rejects an explicitly mismatched rule", () => {
    expect(resolveChannelSchedule({}, "daily", "paused", daily).rule).toEqual(daily);
    expect(() => resolveChannelSchedule({ schedule_rule: daily }, "weekly", "paused", daily))
      .toThrow("schedule_rule.frequency must match fetch_frequency");
  });
});

describe("a one-time or ended Source rule", () => {
  it("stays readable after its last slot and leaves nothing due, never the label's interval", () => {
    const stored = { frequency: "weekly", schedule: { kind: "once", at: "2020-01-01T09:00:00.000Z", timezone: "UTC" } };
    const parsed = parseSourceScheduleRule(stored);
    expect(parsed).toEqual(stored);
    expect(computeNextRunAtFromScheduleRule(parsed!, new Date("2026-07-03T10:20:00.000Z"))).toBeNull();
    expect(computeNextCheckAt("weekly", "2026-07-03T10:20:00.000Z", { scheduleRule: stored })).toBeNull();
    // A status change keeps it as it is (never re-validated as a new request).
    expect(resolveChannelSchedule({}, "weekly", "active", stored)).toEqual({ nextRunAt: null, rule: stored });
    // As a new request, a time already passed is refused with its reason; a later one is taken.
    expect(() => resolveChannelSchedule({ schedule_rule: stored }, "weekly", "active")).toThrow(/already passed/);
    const first = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 86_400_000);
    const ending = { kind: "interval", every_minutes: 30, anchor_at: first.toISOString(), ends_at: new Date(first.getTime() + 7_200_000).toISOString() };
    expect(resolveChannelSchedule({ schedule_rule: { frequency: "hourly", schedule: ending } }, "hourly", "active").nextRunAt).toBe(first.toISOString());
    expect(computeNextRunAtFromScheduleRule({ frequency: "hourly", schedule: ending as never }, new Date(first.getTime() + 7_200_000))).toBeNull();
  });
});
