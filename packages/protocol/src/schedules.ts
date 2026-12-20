import {z} from 'zod';

/**
 * One time expression shared by every user-schedulable kind (Automations, Sources, Gmail summaries and catch-up
 * checks, Project monitoring, daily reports, PhD searches). The server computes slots from it with the existing
 * `cron-parser` and IANA zones (`server/src/modules/scheduler/scheduleSpec.ts`); each domain keeps its own trigger,
 * authorization and delivery. Any legal value is accepted as given: no preset frequencies, and quotas or throttles are
 * never folded into the person's frequency.
 *
 * - `once`: one run at `at` (an ISO instant with offset, or a local `YYYY-MM-DDTHH:MM` read in `timezone`).
 * - `interval`: every `every_minutes` minutes of elapsed time from `anchor_at` (the first run), so "every 17 minutes"
 *   stays 17 minutes across the hour and "every 2 hours" across DST. The server fills `anchor_at` when omitted.
 * - `calendar`: wall-clock `times` in `timezone` on every day, or only on `weekdays` (1 Monday … 7 Sunday), on
 *   `month_days` (1–31; -1 the last day), or on `nth_weekdays` (e.g. the first Monday, the last Friday), optionally
 *   only in `months`. A day missing from a month (the 31st) is skipped in that month. Set at most one day selector.
 * - `cron`: one or more 5-field cron expressions in `timezone`, each slot the earliest of them.
 *
 * `starts_at`/`ends_at` bound a recurring schedule; after `ends_at` (or the single `once` run) it has no next run.
 * DST: a wall time skipped by the clock runs at the same distance past the jump; a repeated wall time runs once.
 */
const HHMM=/^([01]\d|2[0-3]):[0-5]\d$/;
const instant=z.string().datetime({offset:true});
const zone=z.string().min(1).max(64).describe('IANA timezone, e.g. Asia/Shanghai or America/New_York');
const weekday=z.number().int().min(1).max(7);
const bounds={starts_at:instant.optional().describe('No run before this instant.'),ends_at:instant.optional().describe('No run after this instant.')};

export const ScheduleOnceSchema=z.object({
  kind:z.literal('once'),
  at:z.string().min(16).max(40).describe('ISO instant with offset, or local YYYY-MM-DDTHH:MM in timezone'),
  timezone:zone.optional(),
}).strict();
export const ScheduleIntervalSchema=z.object({
  kind:z.literal('interval'),
  every_minutes:z.number().int().min(1).max(366*24*60).describe('Any positive whole number of minutes, e.g. 17 or 120'),
  anchor_at:instant.optional().describe('The first run; later runs keep this phase. Omit to start one interval from now.'),
  timezone:zone.optional(),
  ...bounds,
}).strict();
export const ScheduleCalendarSchema=z.object({
  kind:z.literal('calendar'),
  times:z.array(z.string().regex(HHMM,'HH:MM, 24-hour')).min(1).max(96).describe('Wall-clock times of day, e.g. ["08:15","17:40"]'),
  timezone:zone,
  weekdays:z.array(weekday).min(1).max(7).optional().describe('1 Monday … 7 Sunday; e.g. [1,2,3,4,5] for workdays'),
  month_days:z.array(z.number().int().min(-1).max(31).refine(v=>v!==0,'0 is not a day')).min(1).max(32).optional().describe('Days of the month; -1 is the last day'),
  nth_weekdays:z.array(z.object({nth:z.number().int().min(-1).max(5).refine(v=>v!==0,'nth is 1–5 or -1 (last)'),weekday}).strict()).min(1).max(35).optional()
    .describe('e.g. [{"nth":1,"weekday":1}] the first Monday; nth -1 is the last'),
  months:z.array(z.number().int().min(1).max(12)).min(1).max(12).optional(),
  ...bounds,
}).strict().refine(v=>[v.weekdays,v.month_days,v.nth_weekdays].filter(Boolean).length<=1,
  {message:'Choose at most one of weekdays, month_days and nth_weekdays'});
export const ScheduleCronSchema=z.object({
  kind:z.literal('cron'),
  expressions:z.array(z.string().min(9).max(120)).min(1).max(24).describe('5-field cron expressions'),
  timezone:zone,
  ...bounds,
}).strict();

export const ScheduleSpecSchema=z.union([ScheduleOnceSchema,ScheduleIntervalSchema,ScheduleCalendarSchema,ScheduleCronSchema])
  .describe('When it runs: once, every N minutes, calendar times, or cron expressions');
export type ScheduleSpec=z.infer<typeof ScheduleSpecSchema>;
export type ScheduleKind=ScheduleSpec['kind'];
