import type { ScheduleSpec } from "@rainver/protocol";
import { HttpError, objectValue, optionalString } from "../routeUtils/common.js";
import { InvalidScheduleError, nextScheduleSlot, normalizeScheduleSpec, parseScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";

const SCHEDULED_FETCH_FREQUENCIES = new Set(["hourly", "daily", "weekly"]);

export type SourceScheduleRule =
  | { frequency: "hourly"; minute: number }
  | { frequency: "daily"; hour: number; minute: number }
  | { frequency: "weekly"; weekday: number; hour: number; minute: number }
  /** Any time rule (schedule control); `frequency` is the nearest scan label, the slots come from `schedule`. */
  | { frequency: "hourly" | "daily" | "weekly"; schedule: ScheduleSpec };

const HOUR_MS = 3_600_000;

/**
 * A requested rule a Source may be collected on: any time rule with an upcoming slot — recurring with any gap (every 17
 * minutes as well as monthly), with a start or end, or one collection at a later time (`once`, distinct from a scan
 * now). After its last slot nothing is due: the channel stays on with no next scan until a new rule, a scan now or a
 * resume within the rule. There is no floor of our own: what bounds collection is checked when a scan runs — at most
 * one pending scan per channel (`enqueueChannelScanIfDue`), the provider's request quota windows
 * (`sourceRequestQuota.ts`, a refused send waits for its window) and the Source's own runner limits. Returned with the
 * scan label it is nearest to.
 */
export function sourceScheduleRuleFromSpec(raw: unknown): Extract<SourceScheduleRule, { schedule: ScheduleSpec }> {
  let spec: ScheduleSpec;
  // Normalized as stored (an interval anchored); a stored rule normalizes to itself.
  try { spec = normalizeScheduleSpec(raw); } catch (error) {
    throw new HttpError(422, error instanceof InvalidScheduleError ? error.message : "schedule_rule.schedule is invalid");
  }
  const slots = upcomingScheduleSlots(spec, new Date(), 49);
  if (!slots.length) throw new HttpError(422, "This rule has no upcoming run.");
  let gap = Number.POSITIVE_INFINITY;
  for (let i = 1; i < slots.length; i++) gap = Math.min(gap, slots[i]!.getTime() - slots[i - 1]!.getTime());
  if (spec.kind === "interval") gap = spec.every_minutes * 60_000;
  return { frequency: gap < 24 * HOUR_MS ? "hourly" : gap < 7 * 24 * HOUR_MS ? "daily" : "weekly", schedule: spec };
}

interface ResolvedSourceSchedule {
  nextRunAt: string | null;
  scheduleRule: SourceScheduleRule | null;
}

function isScheduledFetchFrequency(fetchFrequency: string): boolean {
  return SCHEDULED_FETCH_FREQUENCIES.has(fetchFrequency);
}

export function resolveRequestedSourceSchedule(input: {
  body: Record<string, unknown>;
  status: string;
  fetchFrequency: string;
  existingNextCheckAt?: unknown;
  existingScheduleRule?: unknown;
  now?: Date;
}): ResolvedSourceSchedule {
  if (input.fetchFrequency === "manual" || !isScheduledFetchFrequency(input.fetchFrequency)) {
    return { nextRunAt: null, scheduleRule: null };
  }

  const now = input.now ?? new Date();
  const requestedRule = parseRequestedScheduleRule(input.body);
  if (requestedRule !== undefined) {
    if (requestedRule === null) {
      if (input.status === "active") {
        throw new HttpError(422, "schedule_rule is required for scheduled source connections");
      }
      return { nextRunAt: null, scheduleRule: null };
    }
    ensureScheduleFrequency(requestedRule, input.fetchFrequency);
    return {
      nextRunAt: computeNextRunAtFromScheduleRule(requestedRule, now),
      scheduleRule: requestedRule,
    };
  }

  const requestedNextCheckAt = parseRequestedNextCheckAt(input.body);
  if (requestedNextCheckAt !== undefined) {
    if (requestedNextCheckAt === null) {
      if (input.status === "active") {
        throw new HttpError(422, "schedule_rule is required for scheduled source connections");
      }
      return { nextRunAt: null, scheduleRule: null };
    }
    ensureFutureNextCheckAt(requestedNextCheckAt, now);
    return {
      nextRunAt: requestedNextCheckAt,
      scheduleRule: scheduleRuleFromDate(input.fetchFrequency, requestedNextCheckAt),
    };
  }

  const existingRule = parseSourceScheduleRule(input.existingScheduleRule);
  if (existingRule && existingRule.frequency === input.fetchFrequency) {
    const existing = futureTimestampString(input.existingNextCheckAt, now);
    return {
      nextRunAt: existing ?? computeNextRunAtFromScheduleRule(existingRule, now),
      scheduleRule: existingRule,
    };
  }

  const existing = futureTimestampString(input.existingNextCheckAt, now);
  if (existing) {
    return {
      nextRunAt: existing,
      scheduleRule: scheduleRuleFromDate(input.fetchFrequency, existing),
    };
  }

  if (input.status !== "active") return { nextRunAt: null, scheduleRule: null };
  throw new HttpError(422, "schedule_rule is required for scheduled source connections");
}

function parseRequestedScheduleRule(body: Record<string, unknown>): SourceScheduleRule | null | undefined {
  if (!Object.hasOwn(body, "schedule_rule")) return undefined;
  if (body.schedule_rule === undefined) return undefined;
  if (body.schedule_rule === null) return null;
  return requiredScheduleRule(body.schedule_rule);
}

export function parseSourceScheduleRule(value: unknown): SourceScheduleRule | null {
  if (!value || typeof value !== "object") return null;
  try {
    return requiredScheduleRule(value, true);
  } catch {
    return null;
  }
}

/** The rule's next scan after `from`; null once a time rule has no slot left (a one-time or ended rule): nothing is due. */
export function computeNextRunAtFromScheduleRule(rule: SourceScheduleRule, from: Date | string = new Date()): string | null {
  const base = dateValue(from) ?? new Date();
  if ("schedule" in rule) return nextScheduleSlot(rule.schedule, base)?.toISOString() ?? null;
  const candidate = new Date(base);
  candidate.setUTCSeconds(0, 0);
  if (rule.frequency === "hourly") {
    candidate.setUTCMinutes(rule.minute, 0, 0);
    if (candidate.getTime() <= base.getTime()) candidate.setUTCHours(candidate.getUTCHours() + 1);
    return candidate.toISOString();
  }
  if (rule.frequency === "daily") {
    candidate.setUTCHours(rule.hour, rule.minute, 0, 0);
    if (candidate.getTime() <= base.getTime()) candidate.setUTCDate(candidate.getUTCDate() + 1);
    return candidate.toISOString();
  }

  const currentWeekday = isoUtcWeekday(candidate);
  let daysToAdd = rule.weekday - currentWeekday;
  if (daysToAdd < 0) daysToAdd += 7;
  candidate.setUTCDate(candidate.getUTCDate() + daysToAdd);
  candidate.setUTCHours(rule.hour, rule.minute, 0, 0);
  if (candidate.getTime() <= base.getTime()) candidate.setUTCDate(candidate.getUTCDate() + 7);
  return candidate.toISOString();
}

function scheduleRuleFromDate(fetchFrequency: string, dateInput: Date | string): SourceScheduleRule {
  const date = dateValue(dateInput);
  if (!date) throw new HttpError(422, "next_check_at must be a valid datetime");
  const minute = date.getUTCMinutes();
  if (fetchFrequency === "hourly") return { frequency: "hourly", minute };
  const hour = date.getUTCHours();
  if (fetchFrequency === "daily") return { frequency: "daily", hour, minute };
  if (fetchFrequency === "weekly") return { frequency: "weekly", weekday: isoUtcWeekday(date), hour, minute };
  throw new HttpError(422, "schedule_rule is only supported for hourly, daily, or weekly source connections");
}

function parseRequestedNextCheckAt(body: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(body, "next_check_at")) return undefined;
  if (body.next_check_at === undefined) return undefined;
  if (body.next_check_at === null) return null;
  const raw = optionalString(body.next_check_at);
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new HttpError(422, "next_check_at must be a valid datetime");
  return parsed.toISOString();
}

function requiredScheduleRule(value: unknown, stored = false): SourceScheduleRule {
  const raw = objectValue(value);
  // A stored time rule stays readable after its last slot (its label as stored), so a one-time or ended rule leaves
  // nothing due rather than falling back to its label's interval.
  if (stored && raw.schedule !== undefined && raw.schedule !== null && SCHEDULED_FETCH_FREQUENCIES.has(String(raw.frequency))) {
    return { frequency: raw.frequency as "hourly" | "daily" | "weekly", schedule: parseScheduleSpec(raw.schedule) };
  }
  if (raw.schedule !== undefined && raw.schedule !== null) {
    const rule = sourceScheduleRuleFromSpec(raw.schedule);
    if (raw.frequency !== undefined && raw.frequency !== rule.frequency) throw new HttpError(422, `schedule_rule.frequency must be ${rule.frequency} for this rule`);
    return rule;
  }
  const frequency = optionalString(raw.frequency);
  if (frequency === "hourly") {
    return { frequency, minute: boundedInteger(raw.minute, "schedule_rule.minute", 0, 59) };
  }
  if (frequency === "daily") {
    return {
      frequency,
      hour: boundedInteger(raw.hour, "schedule_rule.hour", 0, 23),
      minute: boundedInteger(raw.minute, "schedule_rule.minute", 0, 59),
    };
  }
  if (frequency === "weekly") {
    return {
      frequency,
      weekday: boundedInteger(raw.weekday, "schedule_rule.weekday", 1, 7),
      hour: boundedInteger(raw.hour, "schedule_rule.hour", 0, 23),
      minute: boundedInteger(raw.minute, "schedule_rule.minute", 0, 59),
    };
  }
  throw new HttpError(422, "schedule_rule.frequency must be hourly, daily, or weekly");
}

function boundedInteger(value: unknown, field: string, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new HttpError(422, `${field} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function ensureScheduleFrequency(rule: SourceScheduleRule, fetchFrequency: string): void {
  if ("schedule" in rule) return;
  if (rule.frequency !== fetchFrequency) {
    throw new HttpError(422, "schedule_rule.frequency must match fetch_frequency");
  }
}

function ensureFutureNextCheckAt(value: string, now: Date): void {
  const parsed = new Date(value);
  if (parsed.getTime() <= now.getTime()) {
    throw new HttpError(422, "next_check_at must be in the future for scheduled source connections");
  }
}

function futureTimestampString(value: unknown, now: Date): string | null {
  const date = dateValue(value);
  if (!date || date.getTime() <= now.getTime()) return null;
  return date.toISOString();
}

function dateValue(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

function isoUtcWeekday(date: Date): number {
  const day = date.getUTCDay();
  return day === 0 ? 7 : day;
}
