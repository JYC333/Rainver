/**
 * The one slot engine behind every user-schedulable kind (`ScheduleSpec`, packages/protocol/src/schedules.ts).
 *
 * Wall-clock rules (`calendar`, `cron`) are computed by `cron-parser` in the rule's IANA zone, exactly as the legacy
 * `config_json.cron` path always was, so DST behaves the same everywhere: a skipped wall time runs the same distance
 * past the jump and a repeated one runs once (`localDay.ts` documents the same rule). Elapsed-time rules (`interval`)
 * are anchored instants plus whole steps, so "every 17 minutes" stays 17 minutes across the hour, a day and DST.
 *
 * Nothing here knows a domain. Each owner stores the spec on its own row, asks for its next slot, and keeps its own
 * trigger, authorization and delivery; legacy `{cron, timezone}` configurations read as a one-expression `cron` spec.
 */
import { CronExpressionParser } from "cron-parser";
import { ScheduleSpecSchema, type ScheduleSpec } from "@rainver/protocol";
import { isValidTimezone, zonedLocalToUtc, zonedParts } from "./localDay.js";

export class InvalidScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidScheduleError";
  }
}

const MINUTE = 60_000;
const LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::00)?$/;
/** A rule whose next slot lies further out than this is treated as one that never runs (e.g. only on 30 February). */
const HORIZON_MS = 5 * 366 * 24 * 3_600_000;

function fail(message: string): never {
  throw new InvalidScheduleError(message);
}

function zoneOf(spec: ScheduleSpec): string {
  return ("timezone" in spec && spec.timezone) || "UTC";
}

/** Strict parse of a stored or requested spec, with the checks zod cannot make (timezone, cron syntax, bounds). */
export function parseScheduleSpec(raw: unknown): ScheduleSpec {
  const parsed = ScheduleSpecSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    fail(`Invalid schedule${issue?.path.length ? ` (${issue.path.join(".")})` : ""}: ${issue?.message ?? "unrecognized shape"}`);
  }
  const spec = parsed.data;
  const timezone = zoneOf(spec);
  if (!isValidTimezone(timezone)) fail(`Unknown timezone '${timezone}'. Use an IANA name such as Asia/Shanghai or Europe/London.`);
  if (spec.kind === "cron") {
    for (const expression of spec.expressions) {
      if (expression.trim().split(/\s+/).length !== 5) fail(`Cron expression '${expression}' must have 5 fields (minute hour day month weekday).`);
      try { CronExpressionParser.parse(expression, { tz: timezone }); }
      catch (error) { fail(`Cron expression '${expression}' is invalid: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
  if ("starts_at" in spec && "ends_at" in spec && spec.starts_at && spec.ends_at && Date.parse(spec.starts_at) >= Date.parse(spec.ends_at)) {
    fail("ends_at must be after starts_at.");
  }
  return spec;
}

/**
 * The spec as it is stored: validated, a local `once` time resolved to its instant in the zone, an interval given its
 * anchor (one interval from `now` when the request named none), and refused when it would never run again — a time
 * already past, or a calendar rule with no day in the next five years — with the concrete reason.
 */
export function normalizeScheduleSpec(raw: unknown, now: Date = new Date()): ScheduleSpec {
  const spec = parseScheduleSpec(raw);
  let normalized: ScheduleSpec = spec;
  if (spec.kind === "once") {
    const at = resolveOnceInstant(spec.at, zoneOf(spec));
    normalized = { ...spec, at: at.toISOString(), timezone: zoneOf(spec) };
  } else if (spec.kind === "interval" && !spec.anchor_at) {
    const start = spec.starts_at ? Math.max(Date.parse(spec.starts_at), now.getTime()) : now.getTime();
    const first = Math.ceil((start + spec.every_minutes * MINUTE) / MINUTE) * MINUTE;
    normalized = { ...spec, anchor_at: new Date(first).toISOString() };
  }
  const next = nextScheduleSlot(normalized, now);
  if (!next) {
    if (normalized.kind === "once") fail(`The time ${formatLocal(new Date(normalized.at), zoneOf(normalized))} (${zoneOf(normalized)}) has already passed; choose a future time.`);
    if ("ends_at" in normalized && normalized.ends_at && Date.parse(normalized.ends_at) <= now.getTime()) fail("ends_at has already passed; choose a later end or remove it.");
    fail("This schedule has no run in the next five years (for example a day that does not exist in the chosen months).");
  }
  return normalized;
}

function resolveOnceInstant(value: string, timezone: string): Date {
  const local = LOCAL_DATETIME.exec(value.trim());
  if (local) {
    const [, y, mo, d, h, mi] = local.map(Number) as number[];
    if (mo! < 1 || mo! > 12 || d! < 1 || d! > 31 || h! > 23 || mi! > 59) fail(`'${value}' is not a valid local date and time.`);
    const instant = zonedLocalToUtc({ year: y!, month: mo!, day: d!, hour: h!, minute: mi! }, timezone);
    const back = zonedParts(instant, timezone);
    if (back.day !== d && back.hour === h) fail(`'${value}' is not a valid local date and time.`);
    return instant;
  }
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(value)) fail(`'${value}' needs an offset (e.g. 2026-12-18T09:00:00+08:00) or the local form YYYY-MM-DDTHH:MM with timezone.`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) fail(`'${value}' is not a valid date and time.`);
  return date;
}

/** The cron expressions a calendar rule compiles to (each one a slot set; the rule is their union). */
export function calendarCronExpressions(spec: Extract<ScheduleSpec, { kind: "calendar" }>): string[] {
  const byMinute = new Map<number, Set<number>>();
  for (const time of spec.times) {
    const [hour, minute] = time.split(":").map(Number) as [number, number];
    if (!byMinute.has(minute)) byMinute.set(minute, new Set());
    byMinute.get(minute)!.add(hour);
  }
  const month = spec.months ? [...new Set(spec.months)].sort((a, b) => a - b).join(",") : "*";
  const days: { dom: string; dow: string }[] = [];
  if (spec.weekdays) days.push({ dom: "*", dow: [...new Set(spec.weekdays.map((d) => d % 7))].sort((a, b) => a - b).join(",") });
  else if (spec.month_days) {
    const plain = [...new Set(spec.month_days.filter((d) => d > 0))].sort((a, b) => a - b);
    if (plain.length) days.push({ dom: plain.join(","), dow: "*" });
    if (spec.month_days.includes(-1)) days.push({ dom: "L", dow: "*" });
  } else if (spec.nth_weekdays) {
    for (const { nth, weekday } of spec.nth_weekdays) days.push({ dom: "*", dow: nth === -1 ? `${weekday % 7}L` : `${weekday % 7}#${nth}` });
  } else days.push({ dom: "*", dow: "*" });
  const out: string[] = [];
  for (const [minute, hours] of [...byMinute].sort((a, b) => a[0] - b[0])) {
    const hourList = [...hours].sort((a, b) => a - b).join(",");
    for (const day of days) out.push(`${minute} ${hourList} ${day.dom} ${month} ${day.dow}`);
  }
  return out;
}

function cronSet(spec: Extract<ScheduleSpec, { kind: "calendar" | "cron" }>): string[] {
  return spec.kind === "cron" ? spec.expressions : calendarCronExpressions(spec);
}

function cronStep(expression: string, at: Date, timezone: string, direction: "next" | "prev"): Date | null {
  try {
    // tz must be explicit: cron-parser otherwise uses the host process's local zone, not UTC.
    return CronExpressionParser.parse(expression, { currentDate: at, tz: timezone })[direction]().toDate();
  } catch (error) {
    // An exhausted iterator is "no slot"; a malformed rule is the caller's error.
    if (error instanceof Error && /out of the time span|Invalid explicit day|Unable to find/i.test(error.message)) return null;
    throw new InvalidScheduleError(error instanceof Error ? error.message : String(error));
  }
}

/** The first slot strictly after `after`, or null when there is none (a `once` that ran, a schedule past its end). */
export function nextScheduleSlot(spec: ScheduleSpec, after: Date): Date | null {
  const startsAt = "starts_at" in spec && spec.starts_at ? Date.parse(spec.starts_at) : null;
  const endsAt = "ends_at" in spec && spec.ends_at ? Date.parse(spec.ends_at) : null;
  const from = startsAt !== null && startsAt - 1 > after.getTime() ? new Date(startsAt - 1) : after;
  let next: number | null = null;
  if (spec.kind === "once") {
    const at = Date.parse(spec.at);
    next = Number.isNaN(at) ? resolveOnceInstant(spec.at, zoneOf(spec)).getTime() : at;
    if (next <= after.getTime()) next = null;
  } else if (spec.kind === "interval") {
    const step = spec.every_minutes * MINUTE;
    const anchor = spec.anchor_at ? Date.parse(spec.anchor_at) : Math.ceil((after.getTime() + 1) / MINUTE) * MINUTE;
    const t = from.getTime();
    next = t < anchor ? anchor : anchor + (Math.floor((t - anchor) / step) + 1) * step;
  } else {
    for (const expression of cronSet(spec)) {
      const slot = cronStep(expression, from, zoneOf(spec), "next");
      if (slot && (next === null || slot.getTime() < next)) next = slot.getTime();
    }
  }
  if (next === null || (endsAt !== null && next > endsAt) || next - after.getTime() > HORIZON_MS) return null;
  return new Date(next);
}

/** The last slot strictly before `before`, or null when the schedule had none. */
export function previousScheduleSlot(spec: ScheduleSpec, before: Date): Date | null {
  const startsAt = "starts_at" in spec && spec.starts_at ? Date.parse(spec.starts_at) : null;
  const endsAt = "ends_at" in spec && spec.ends_at ? Date.parse(spec.ends_at) : null;
  const to = endsAt !== null && endsAt + 1 < before.getTime() ? new Date(endsAt + 1) : before;
  let previous: number | null = null;
  if (spec.kind === "once") {
    const at = Date.parse(spec.at);
    previous = at < before.getTime() ? at : null;
  } else if (spec.kind === "interval") {
    const step = spec.every_minutes * MINUTE;
    const anchor = spec.anchor_at ? Date.parse(spec.anchor_at) : null;
    const t = to.getTime();
    previous = anchor === null || t <= anchor ? null : anchor + (Math.ceil((t - anchor) / step) - 1) * step;
  } else {
    for (const expression of cronSet(spec)) {
      const slot = cronStep(expression, to, zoneOf(spec), "prev");
      if (slot && (previous === null || slot.getTime() > previous)) previous = slot.getTime();
    }
  }
  if (previous === null || (startsAt !== null && previous < startsAt)) return null;
  return new Date(previous);
}

/** The next `count` slots after `after` (what "when will it run?" answers), stopping early when the schedule ends. */
export function upcomingScheduleSlots(spec: ScheduleSpec, after: Date, count: number): Date[] {
  const out: Date[] = [];
  let cursor = after;
  for (let i = 0; i < count; i += 1) {
    const next = nextScheduleSlot(spec, cursor);
    if (!next) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/**
 * A stored configuration's spec: `schedule` when present, otherwise the legacy `{cron, timezone}` pair (UTC when the
 * timezone is absent) as a one-expression cron spec. Null when the configuration names no schedule.
 */
export function scheduleSpecFromConfig(config: Record<string, unknown> | null | undefined): ScheduleSpec | null {
  const cfg = config ?? {};
  if (cfg.schedule !== undefined && cfg.schedule !== null) return parseScheduleSpec(cfg.schedule);
  if (typeof cfg.cron === "string" && cfg.cron.trim()) {
    const timezone = typeof cfg.timezone === "string" && cfg.timezone.trim() ? cfg.timezone : "UTC";
    return parseScheduleSpec({ kind: "cron", expressions: [cfg.cron.trim()], timezone });
  }
  return null;
}

/** A domain's daily wall-clock time as a spec, the shape older rows store (`local_time`, `time_zone`). */
export function dailyScheduleSpec(localTime: string, timezone: string): ScheduleSpec {
  return { kind: "calendar", times: [localTime.slice(0, 5)], timezone };
}

const WEEKDAY_NAMES = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
function formatLocal(date: Date, timezone: string): string {
  const p = zonedParts(date, timezone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}
function ordinal(n: number): string {
  if (n === -1) return "last";
  return `${n}${n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th"}`;
}

/** Plain-language cadence (English, content-free), used by status reads and tool receipts. */
export function describeScheduleSpec(spec: ScheduleSpec): string {
  const tz = zoneOf(spec);
  const range = ("starts_at" in spec && spec.starts_at ? ` from ${formatLocal(new Date(spec.starts_at), tz)}` : "")
    + ("ends_at" in spec && spec.ends_at ? ` until ${formatLocal(new Date(spec.ends_at), tz)}` : "");
  if (spec.kind === "once") return `once at ${formatLocal(new Date(spec.at), tz)} (${tz})`;
  if (spec.kind === "interval") {
    const m = spec.every_minutes;
    const every = m % 1440 === 0 ? `${m / 1440} day(s)` : m % 60 === 0 ? `${m / 60} hour(s)` : `${m} minute(s)`;
    return `every ${every}${spec.anchor_at ? ` starting ${formatLocal(new Date(spec.anchor_at), tz)} (${tz})` : ""}${range}`;
  }
  if (spec.kind === "cron") return `cron ${spec.expressions.join(" | ")} (${tz})${range}`;
  const days = spec.weekdays
    ? [1, 2, 3, 4, 5].every((d) => spec.weekdays!.includes(d)) && spec.weekdays.length === 5 ? "on weekdays" : `on ${[...new Set(spec.weekdays)].sort().map((d) => WEEKDAY_NAMES[d]).join(", ")}`
    : spec.month_days ? `on day ${spec.month_days.map((d) => d === -1 ? "last" : String(d)).join(", ")} of the month`
    : spec.nth_weekdays ? `on the ${spec.nth_weekdays.map((r) => `${ordinal(r.nth)} ${WEEKDAY_NAMES[r.weekday]}`).join(", ")} of the month`
    : "every day";
  const months = spec.months ? ` in month(s) ${spec.months.join(", ")}` : "";
  return `${days}${months} at ${[...spec.times].sort().join(", ")} (${tz})${range}`;
}
