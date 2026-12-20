/**
 * Schedule control for the person's own settings-backed kinds, through their owning modules' write paths:
 *
 * - **Daily capture report** (`daily_capture_report`): its settings write (`daily_capture.settings.patch` semantics,
 *   `PgDailyReportSettingsRepository.update` under the active-person lock). Trigger and data window are separate: the
 *   trigger is any time rule with any gap, or one later trigger (one plain daily time stays its daily time); the data is whole
 *   local days — a daily time reports the previous day, a rule reports every complete day not yet reported (at most
 *   `DAILY_REPORT_RULE_DAYS`), one report per local day. Pause/resume is `enabled`; run now is the `daily_capture.run`
 *   steps (yesterday's report, deduplicated per local day).
 * - **Gmail new-mail monitor** (`gmail_monitor`): event-triggered (no clock); pause and resume are its owner's command
 *   (`setGmailMonitorStatusIn`). A changed rule or a run now is refused with that reason.
 */
import type { ScheduleControlResult } from "@rainver/protocol";
import { lockActivePerson } from "../access/activePerson.js";
import { HttpError } from "../routeUtils/common.js";
import { describeScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { DAILY_REPORT_RULE_DAYS, PgDailyReportSettingsRepository, type DailyReportSettingRow } from "../dailyReports/repository.js";
import type { ScheduleSpec } from "@rainver/protocol";
import { prepareDailyReport } from "../dailyReports/authority.js";
import { requiredReportRule } from "../dailyReports/repository.js";
import { requestDailyReport } from "../dailyReports/runOperation.js";
import { authorizeGmailMonitorCommand, setGmailMonitorStatusIn } from "../sources/gmail/gmailMonitors.js";
import { ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext, type ScheduleTargetInput } from "./scheduleTargetTypes.js";

const person = (ctx: ScheduleTargetContext) => ({ spaceId: ctx.turn.spaceId, userId: ctx.turn.person });

async function ownSetting(ctx: ScheduleTargetContext, id: string): Promise<DailyReportSettingRow> {
  const row = await new PgDailyReportSettingsRepository(ctx.db).get(ctx.turn.spaceId, ctx.turn.person);
  if (!row || row.id !== id) throw new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such daily capture report of yours. Copy category and id from monitoring.status.list.");
  return row;
}

/** What a report trigger covers (content-free): the data window, apart from when it is triggered. */
export function reportWindowText(row: Pick<DailyReportSettingRow, "schedule">): string {
  return row.schedule
    ? `each trigger reports every complete local day not yet reported (at most ${DAILY_REPORT_RULE_DAYS}), one report per day; a trigger with no such day adds nothing`
    : "each run reports the previous complete local day, one report per day";
}

function reportResult(row: DailyReportSettingRow, explanation: string, runRequest: ScheduleControlResult["run_request"] = null): ScheduleControlResult {
  const spec: ScheduleSpec = row.schedule ?? { kind: "calendar" as const, times: [row.local_time], timezone: row.timezone };
  return {
    ok: true, category: "daily_capture_report", id: row.id, title: "Daily capture report", status: row.enabled ? "active" : "paused",
    schedule_description: `${describeScheduleSpec(spec)}; ${reportWindowText(row)}`.slice(0, 400), next_run_at: row.enabled ? row.next_run_at ?? null : null,
    upcoming: row.enabled ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : [],
    run_request: runRequest, explanation: explanation.slice(0, 1200),
  };
}

/** One plain daily time stays the report's daily time; any other time rule is its trigger rule (checked by the settings write). */
function reportTime(input: ScheduleTargetInput): { local_time: string; timezone: string } | { schedule: ScheduleSpec } {
  const spec = input.schedule!;
  if (spec.kind === "calendar" && spec.times.length === 1 && !spec.weekdays && !spec.month_days && !spec.nth_weekdays && !spec.months && !spec.starts_at && !spec.ends_at) {
    return { local_time: spec.times[0]!, timezone: spec.timezone ?? "UTC" };
  }
  return { schedule: spec };
}

async function settingsWrite<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 422) throw new ScheduleTargetRefusal(422, "schedule_invalid", error.message);
    throw error;
  }
}

export const dailyReportScheduleTarget: ScheduleTargetAdapter = {
  shared: false,
  async address(ctx, id) { await ownSetting(ctx, id); },
  async prepare(ctx, id, op, input) {
    const row = await ownSetting(ctx, id);
    if (op === "schedule.update") {
      const time = reportTime(input);
      if ("schedule" in time) await settingsWrite(async () => requiredReportRule(time.schedule));
    }
    if (op === "schedule.run_now") {
      await prepareDailyReport(ctx.db, ctx.turn.spaceId, ctx.turn.person, {});
      return;
    }
    if (op === "schedule.set_status" && (input.status === "active") === row.enabled) return;
    await lockActivePerson(ctx.db, ctx.turn.spaceId, ctx.turn.person);
  },
  async execute(ctx, id, op, input) {
    const row = await ownSetting(ctx, id);
    const repo = new PgDailyReportSettingsRepository(ctx.db);
    if (op === "schedule.run_now") {
      const queued = await requestDailyReport(ctx.db, ctx.turn.spaceId, ctx.turn.person, {}, "manual");
      return reportResult(row, queued.status === "completed" ? "Yesterday's report already exists; nothing new was queued." : "Queued the report for the previous local day. Its next scheduled report is unchanged.",
        { job_id: queued.job_id ?? null, status: queued.status });
    }
    if (op === "schedule.set_status") {
      if ((input.status === "active") === row.enabled) return reportResult(row, `Already ${input.status}; nothing changed.`);
      const updated = await settingsWrite(() => repo.update(ctx.turn.spaceId, ctx.turn.person, { enabled: input.status === "active" }));
      return reportResult(updated, updated.enabled ? "Resumed: it runs at its next time; missed days are not replayed." : "Paused: no report runs until it is resumed.");
    }
    const time = reportTime(input);
    const updated = await settingsWrite(() => repo.update(ctx.turn.spaceId, ctx.turn.person, time));
    return reportResult(updated, `${"schedule" in time ? "It is now triggered by the new rule" : `It now runs every day at ${time.local_time} (${time.timezone})`}; ${reportWindowText(updated)}. Its other settings are unchanged${updated.enabled ? "" : ", and it stays paused"}.`);
  },
};

export const gmailMonitorScheduleTarget: ScheduleTargetAdapter = {
  shared: false,
  async address(ctx, id) {
    try {
      await authorizeGmailMonitorCommand(ctx.db, person(ctx), id);
    } catch {
      throw new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such Gmail monitor of yours. Copy category and id from monitoring.status.list.");
    }
  },
  async prepare(ctx, id, op) {
    if (op !== "schedule.set_status") {
      throw new ScheduleTargetRefusal(422, "schedule_not_supported", "A Gmail new-mail monitor is event-triggered: it reminds when matching mail arrives, so it has no time rule to change or run. For mail at set times use a Gmail summary (gmail_digest); it can be paused or resumed.");
    }
    await gmailMonitorScheduleTarget.address(ctx, id);
  },
  async execute(ctx, id, _op, input) {
    const out = await setGmailMonitorStatusIn(ctx.db, person(ctx), id, input.status!) as { status?: string };
    const status = out.status ?? input.status!;
    return {
      ok: true, category: "gmail_monitor", id, title: "Gmail new-mail monitor", status, schedule_description: "when matching mail arrives",
      next_run_at: null, upcoming: [], run_request: null,
      explanation: status === "paused" ? "Paused: it reminds about no mail until it is resumed." : "Resumed: it reminds when matching mail arrives from now on.",
    };
  },
};
