/**
 * Slot computation for a stored configuration, shared by Automations and every domain that keeps a schedule in a
 * configuration record. A configuration carries either a `schedule` (`ScheduleSpec`: once, any interval, calendar
 * times, cron list) or the legacy `{cron, timezone}` pair; both are computed by the one engine in
 * `scheduler/scheduleSpec.ts`.
 */
import type { ScheduleSpec } from "@rainver/protocol";
import {
  describeScheduleSpec, InvalidScheduleError, nextScheduleSlot, normalizeScheduleSpec, previousScheduleSlot, scheduleSpecFromConfig,
} from "../scheduler/scheduleSpec.js";

export { InvalidScheduleError };

/** The configuration's schedule; refuses a configuration that names none. */
export function parseSchedule(configJson: Record<string, unknown> | null): ScheduleSpec {
  const spec = scheduleSpecFromConfig(configJson);
  if (!spec) throw new InvalidScheduleError("schedule automation requires config_json.schedule or config_json.cron");
  return spec;
}

/** The next slot strictly after `after`, or null when the schedule has no further run (a single run already due). */
export function computeNextRunAtOrNull(configJson: Record<string, unknown> | null, after = new Date()): Date | null {
  return nextScheduleSlot(parseSchedule(configJson), after);
}

/** The next slot; a schedule with no further run is an error here (recurring callers). */
export function computeNextRunAt(configJson: Record<string, unknown> | null, after = new Date()): Date {
  const next = computeNextRunAtOrNull(configJson, after);
  if (!next) throw new InvalidScheduleError("This schedule has no further run.");
  return next;
}

export function computePreviousRunAt(configJson: Record<string, unknown> | null, before: Date): Date {
  const previous = previousScheduleSlot(parseSchedule(configJson), before);
  if (!previous) throw new InvalidScheduleError("This schedule had no earlier run.");
  return previous;
}

/**
 * A configuration as it is stored: `schedule` normalized (a local single time resolved, an interval anchored, a
 * schedule that would never run refused with its reason) or a legacy `cron` validated. A configuration naming both is
 * refused, so neither silently wins. An unchanged `schedule` (an edit of the prompt of a single run that already ran)
 * is kept as stored.
 */
export function normalizeScheduleConfig(
  configJson: Record<string, unknown>,
  options: { now?: Date; previous?: Record<string, unknown> | null } = {},
): Record<string, unknown> {
  const hasSchedule = configJson.schedule !== undefined && configJson.schedule !== null;
  if (hasSchedule && typeof configJson.cron === "string") {
    throw new InvalidScheduleError("Use either config_json.schedule or config_json.cron, not both.");
  }
  if (hasSchedule) {
    if (options.previous && JSON.stringify(options.previous.schedule) === JSON.stringify(configJson.schedule)) return configJson;
    return { ...configJson, schedule: normalizeScheduleSpec(configJson.schedule, options.now) };
  }
  computeNextRunAt(configJson, options.now);
  return configJson;
}

export function describeScheduleConfig(configJson: Record<string, unknown> | null): string | null {
  try {
    const spec = scheduleSpecFromConfig(configJson);
    return spec ? describeScheduleSpec(spec) : null;
  } catch {
    return null;
  }
}
