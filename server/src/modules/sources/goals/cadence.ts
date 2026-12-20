/**
 * When a followed topic collects, kept apart from what its owner approved.
 *
 * - The approved usage limit is the interval the owner confirmed when following it (`follow_json.interval_seconds`,
 *   `SourceGoalBudgetSchema` 1 h–7 d; the budget's own value for a topic confirmed before that was recorded). Only the
 *   owner's follow confirmation changes it; slowing down never lowers it.
 * - The cadence is either the elapsed interval after each collection (`budget_json.interval_seconds`, at least the
 *   approved limit and at most the budget's 7 days) or a rule (`compatibility_json.schedule`: calendar, cron, an
 *   anchored interval, a longer interval, a start or an end, or one collection at a later time); after a rule's last
 *   slot nothing is due.
 * - Collections are measured between their scheduled due times (the slot the scheduler admitted), so a heartbeat a few
 *   seconds late never pushes the next day's slot past the limit. A rule's slot that would come sooner than the limit
 *   after the previous due time (the 23-hour day when clocks spring forward) is delayed until the limit, never skipped
 *   and never taken early: the daily intent stays and the upcoming times show when it actually collects. A delay never
 *   passes the rule's end (exactly at it is still taken): when the limit reaches past it nothing more is due, and a new
 *   rule with no collection left that way is refused.
 */
import type { ScheduleSpec } from "@rainver/protocol";
import { describeScheduleSpec, nextScheduleSlot, upcomingScheduleSlots } from "../../scheduler/scheduleSpec.js";

type CadenceGoal = {
  budget_json: { interval_seconds: number };
  follow_json?: { interval_seconds?: number | null } | null;
  compatibility_json?: Record<string, unknown> | null;
};

/** The usage limit its owner approved: the shortest time between two automatic collections, in seconds. */
export function approvedIntervalSeconds(goal: CadenceGoal): number {
  const approved = goal.follow_json?.interval_seconds;
  return typeof approved === "number" && approved > 0 ? approved : goal.budget_json.interval_seconds;
}

/** The stored recurring rule, or null when it collects on its elapsed interval. */
export function goalScheduleRule(goal: Pick<CadenceGoal, "compatibility_json">): ScheduleSpec | null {
  const rule = goal.compatibility_json?.schedule;
  return rule && typeof rule === "object" ? rule as ScheduleSpec : null;
}

/** The zone's UTC offset at an instant, in minutes. */
function zoneOffsetMinutes(zone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return Math.round((Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second")) - at.getTime()) / 60_000);
}

/**
 * The shortest gap between consecutive slots of a rule, in seconds, as the wall clock of its zone counts it (over its
 * next 400 slots; Infinity with fewer than two): a daily 09:00 is 24 h apart even across a DST change, whose shorter
 * real day the cadence absorbs by delaying that one slot (`nextGoalCollection`). An interval counts elapsed time.
 */
export function shortestGapSeconds(spec: ScheduleSpec, now = new Date()): number {
  if (spec.kind === "interval") return spec.every_minutes * 60;
  const zone = (spec as { timezone?: string }).timezone ?? "UTC";
  const slots = upcomingScheduleSlots(spec, now, 400);
  let gap = Infinity;
  for (let i = 1; i < slots.length; i += 1) {
    const real = (slots[i]!.getTime() - slots[i - 1]!.getTime()) / 1000;
    gap = Math.min(gap, real + (zoneOffsetMinutes(zone, slots[i]!) - zoneOffsetMinutes(zone, slots[i - 1]!)) * 60);
  }
  return gap;
}

/** The longest elapsed interval the budget field holds (`SourceGoalBudgetSchema`); a longer one is kept as a rule. */
export const BUDGET_INTERVAL_MAX_SECONDS = 604_800;

/**
 * The elapsed interval (seconds) a requested rule is, or null when it must be kept as a rule: a plain interval with no
 * start, end or explicitly given anchor (`asked` is the request before normalization adds one) that the budget field
 * can hold. An explicit anchor keeps its phase; a gap longer than 7 days is not capped by the budget's own range.
 */
export function elapsedIntervalSeconds(spec: ScheduleSpec, asked: unknown): number | null {
  if (spec.kind !== "interval" || spec.starts_at || spec.ends_at) return null;
  if (asked && typeof asked === "object" && (asked as { anchor_at?: unknown }).anchor_at) return null;
  const seconds = spec.every_minutes * 60;
  return seconds <= BUDGET_INTERVAL_MAX_SECONDS ? seconds : null;
}

/**
 * The next automatic collection after one due at `lastDueAt` (null when none is known). With a rule: its first slot
 * after that one and not before `now` (missed slots are not replayed), delayed to the approved limit after `lastDueAt`
 * when it comes sooner; null when the rule has no slot left, also when that delay would pass the rule's end (exactly at
 * the end is still taken; every later slot is past it too). With an elapsed interval: that interval after it.
 */
export function nextGoalCollection(goal: CadenceGoal, lastDueAt: Date | null, now = new Date()): Date | null {
  const rule = goalScheduleRule(goal);
  if (!rule) return new Date((lastDueAt ?? now).getTime() + goal.budget_json.interval_seconds * 1000);
  const after = Math.max(now.getTime() - 1, lastDueAt ? lastDueAt.getTime() : -Infinity);
  const slot = nextScheduleSlot(rule, new Date(after));
  if (!slot) return null;
  const floor = lastDueAt ? lastDueAt.getTime() + approvedIntervalSeconds(goal) * 1000 : -Infinity;
  const at = Math.max(slot.getTime(), floor);
  const endsAt = "ends_at" in rule && rule.ends_at ? Date.parse(rule.ends_at) : null;
  return endsAt !== null && at > endsAt ? null : new Date(at);
}

/**
 * When a resumed topic collects: at once (or, within the approved limit, as soon as the limit after the last
 * collection allows) with an elapsed interval; at its rule's next slot from now with a rule (within its start and end,
 * nothing due once it has ended). A pause never buys an extra collection.
 */
export function resumedGoalCollection(goal: CadenceGoal, lastDueAt: Date | null, now = new Date()): Date | null {
  if (!goalScheduleRule(goal)) return new Date(Math.max(now.getTime(), lastDueAt ? lastDueAt.getTime() + approvedIntervalSeconds(goal) * 1000 : now.getTime()));
  return nextGoalCollection(goal, lastDueAt, now);
}

/** The next `count` automatic collections from `next` on, as the cadence takes them. */
export function upcomingGoalCollections(goal: CadenceGoal, next: Date | null, count: number): Date[] {
  const out: Date[] = [];
  for (let at = next; at && out.length < count; at = nextGoalCollection(goal, at, at)) out.push(at);
  return out;
}

/** Content-free English description for tool receipts and status reads. */
export function describeGoalCadence(goal: CadenceGoal): string {
  const rule = goalScheduleRule(goal);
  const approved = approvedIntervalSeconds(goal);
  const span = (seconds: number) => seconds % 3600 === 0 ? `${seconds / 3600} h` : `${Math.round(seconds / 60)} min`;
  if (!rule) return `about every ${span(goal.budget_json.interval_seconds)} after each collection`;
  if (rule.kind === "once") return `${describeScheduleSpec(rule)}, no sooner than ${span(approved)} after the previous collection (its approved usage limit)`;
  return `${describeScheduleSpec(rule)}, at least ${span(approved)} apart (its approved usage limit; a slot sooner than that after the previous one is delayed until it)`;
}
