import { projectRuleWorkSubject } from "../sources/gmail/gmailProjectRuleAuthority.js";
import type { MonitoringCategory } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { loadWorkSubject } from "../access/workSubjects.js";
import { workConfigVersion, workRunHistory, workVerificationFrom } from "../access/workRunRead.js";

/**
 * The stored time rule a person may change, as its kind stores and runs it (interval, calendar, cron, with its zone),
 * for every kind the center can reschedule: an Automation's or processing rule's `schedule` or legacy `{cron, timezone}`,
 * a Gmail summary's or missed-mail check's rule or daily time, a Project monitoring's collection rule, a Following
 * topic's rule or elapsed interval, a Source's rule or legacy UTC scan label, a daily report's, a PhD search's (or its
 * older daily/weekly 09:00). Null only where it has none (a manual Automation, an unscheduled monitoring) or it cannot
 * be read; the center then says so instead of offering a default.
 */
async function storedSchedule(db: Queryable, category: MonitoringCategory, spaceId: string, id: string, person: string): Promise<import("@rainver/protocol").ScheduleSpec | null> {
  const { ScheduleSpecSchema } = await import("@rainver/protocol");
  const parsed = (value: unknown) => { const rule = ScheduleSpecSchema.safeParse(value); return rule.success ? rule.data : null; };
  const one = async <T,>(sql: string): Promise<T | undefined> => (await db.query<T & Record<string, unknown>>(sql, [id, spaceId])).rows[0];
  try {
    if (category === "automation" || category === "source_processing_rule") {
      const { scheduleSpecFromConfig } = await import("../scheduler/scheduleSpec.js");
      const row = await one<{ c: Record<string, unknown> | null; t: string }>(category === "automation"
        ? `SELECT config_json AS c,trigger_type AS t FROM automations WHERE id=$1 AND space_id=$2`
        : `SELECT trigger_config_json AS c,trigger_type AS t FROM source_post_processing_rules WHERE id=$1 AND space_id=$2`);
      return row && row.t === "schedule" ? parsed(scheduleSpecFromConfig(row.c)) : null;
    }
    if (category === "gmail_digest" || category === "gmail_application_update") {
      const row = await one<{ kind: string; local_time: string | null; time_zone: string | null; delivery_schedule: unknown; catch_up_schedule: unknown }>(
        `SELECT kind,local_time,time_zone,delivery_schedule,catch_up_schedule FROM gmail_digests WHERE id=$1 AND space_id=$2`);
      if (!row) return null;
      if (row.kind === "application") {
        const { applicationDailyCheck } = await import("../sources/gmail/gmailApplicationCatchUp.js");
        const check = applicationDailyCheck(row);
        return check ? parsed(check.schedule ?? { kind: "calendar", times: [check.local_time], timezone: check.time_zone }) : null;
      }
      const { gmailSummarySpec } = await import("../sources/gmail/gmailDigestSchedule.js");
      return row.kind === "daily" ? parsed(gmailSummarySpec(row)) : null;
    }
    if (category === "project_monitoring") {
      const row = await one<{ c: import("@rainver/protocol").ProjectMonitoringConfig }>(
        `SELECT v.config_json AS c FROM project_information_monitorings m JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id WHERE m.id=$1 AND m.space_id=$2`);
      const { monitoringRule } = await import("../sources/monitoring/schedule.js");
      return row ? parsed(monitoringRule(row.c)) : null;
    }
    if (category === "source_goal") {
      const row = await one<{ compatibility_json: Record<string, unknown> | null; budget_json: { interval_seconds?: number } | null }>(
        `SELECT compatibility_json,budget_json FROM source_goals WHERE id=$1 AND space_id=$2`);
      if (!row) return null;
      const { goalScheduleRule } = await import("../sources/goals/cadence.js");
      const rule = goalScheduleRule(row);
      // Without a rule of its own it collects an elapsed interval after each collection: that interval, unanchored.
      const every = row.budget_json?.interval_seconds;
      return rule ? parsed(rule) : every && every >= 60 ? parsed({ kind: "interval", every_minutes: Math.round(every / 60) }) : null;
    }
    if (category === "source_channel") {
      const row = await one<{ r: unknown }>(`SELECT schedule_rule_json AS r FROM source_channels WHERE id=$1 AND space_id=$2`);
      const { parseSourceScheduleRule } = await import("../sources/sourceScheduleInput.js");
      const rule = parseSourceScheduleRule(row?.r);
      if (!rule) return null;
      if ("schedule" in rule) return parsed(rule.schedule);
      // A legacy scan label is a UTC wall-clock rule.
      const at = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
      if (rule.frequency === "hourly") return parsed({ kind: "cron", expressions: [`${rule.minute} * * * *`], timezone: "UTC" });
      if (rule.frequency === "daily") return parsed({ kind: "calendar", times: [at(rule.hour, rule.minute)], timezone: "UTC" });
      return parsed({ kind: "calendar", times: [at(rule.hour, rule.minute)], weekdays: [rule.weekday], timezone: "UTC" });
    }
    if (category === "daily_capture_report") {
      const { PgDailyReportSettingsRepository } = await import("../dailyReports/repository.js");
      const row = await new PgDailyReportSettingsRepository(db).get(spaceId, person);
      return row && row.id === id ? parsed(row.schedule ?? { kind: "calendar", times: [row.local_time], timezone: row.timezone }) : null;
    }
    if (category === "phd_opportunity_search") {
      const row = await one<{ m: { schedule?: unknown; frequency?: string; timezone?: string } | null }>(
        `SELECT metadata_json AS m FROM scheduler_tasks WHERE id::text=$1 AND space_id=$2 AND task_type='phd_opportunity_search'`);
      if (!row?.m) return null;
      // Its older settings run daily or every Monday at 09:00 in its zone (`phdSearchSchedule.ts` cadence).
      return parsed(row.m.schedule ?? { kind: "cron", expressions: [row.m.frequency === "daily" ? "0 9 * * *" : "0 9 * * 1"], timezone: row.m.timezone ?? "UTC" });
    }
  } catch { return null; }
  return null;
}

function pushConfigured(category: MonitoringCategory, gmailPush: boolean | null | undefined): boolean | null {
  return category === "gmail_application_update" || category === "gmail_digest" || category === "gmail_monitor" ? gmailPush ?? null : null;
}

/**
 * The viewer's work authority for one listed item (`WorkItemAuthoritySchema`): the one decision for `manage` (person ∩
 * Agent) and `execute` (the work's own basis), the kind's trigger, operations and limits, and its verification.
 */
export async function workItemAuthority(db: Queryable, input: { category: MonitoringCategory; spaceId: string; id: string; personUserId: string; agentId?: string | null;
  item?: unknown; gmailPush?: boolean | null }): Promise<import("@rainver/protocol").WorkItemAuthority | null> {
  const { WORK_KIND_REGISTRY } = await import("@rainver/protocol");
  const { decideWorkAuthority } = await import("../access/workAuthority.js");
  const loaded = await loadWorkSubject(db, input.category, input.spaceId, input.id, input.personUserId, projectRuleWorkSubject);
  if (!loaded) return null;
  // A preference the package holds (PhD reminders, an older PhD search id): its real state as listed — off or snoozed is
  // paused here, so the person is offered resume (which also ends a snooze), never a pause of what is already off.
  const listed = (input.item as { state?: string } | undefined)?.state;
  const subject = (loaded as { statusFromListing?: boolean }).statusFromListing && listed
    ? { ...loaded, status: listed === "ended" ? "stopped" as const : listed === "off" || listed === "paused" ? "paused" as const : "active" as const } : loaded;
  const kind = WORK_KIND_REGISTRY[input.category];
  const manage = await decideWorkAuthority(db, { userId: input.personUserId, agentId: input.agentId ?? null }, subject, "manage");
  const execute = await decideWorkAuthority(db, { userId: null }, subject, "execute");
  const operations = !manage.allowed ? [] : kind.operations.filter((op) => subject.status === "stopped" ? false
    : op === "pause" ? subject.status === "active" : op === "resume" ? subject.status === "paused" : op === "check_now" ? subject.status === "active" : true);
  const verified = await verificationOf(db, input);
  return {
    ownership: subject.ownership, trigger: await effectiveTrigger(db, input.category, input.spaceId, input.id, kind.trigger, verified.push_configured),
    can_manage: manage.allowed, operations,
    reason: manage.reason, next_step: manage.next_step, executes: execute.allowed, execute_reason: execute.reason,
    limits: [...kind.limits], ...verified, has_schedule: verified.schedule !== null,
    // Its time rule and its run-by-run history only to someone who may change it; others keep the safe state and result
    // (`verification`, `verified_by`) and whether it has a rule at all.
    ...(manage.allowed ? {} : { schedule: null, history: [] }), project_id: subject.projectId,
  };
}

/**
 * What actually starts it now, not only what its kind can do: Gmail work reacts to arrivals only where push is set up on
 * this instance (otherwise the mailbox's regular checks and its schedule find mail); a processing rule runs on its own
 * trigger (a schedule or new items).
 */
async function effectiveTrigger(db: Queryable, category: MonitoringCategory, spaceId: string, id: string,
  trigger: import("@rainver/protocol").WorkItemAuthority["trigger"], push: boolean | null): Promise<import("@rainver/protocol").WorkItemAuthority["trigger"]> {
  if ((category === "gmail_application_update" || category === "gmail_monitor") && push === false)
    return trigger === "event_and_scheduled" || trigger === "event" ? "scheduled" : trigger;
  if (category === "source_processing_rule") {
    const row = (await db.query<{ t: string }>(`SELECT trigger_type AS t FROM source_post_processing_rules WHERE id=$1 AND space_id=$2`, [id, spaceId])).rows[0];
    if (row?.t === "schedule") return "scheduled";
    if (row?.t === "items_materialized") return "event";
  }
  return trigger;
}

/** Verification, history, stored rule and push state of one item, from its own recorded runs (`access/workRuns.ts`). */
async function verificationOf(db: Queryable, input: { category: MonitoringCategory; spaceId: string; id: string; personUserId: string; gmailPush?: boolean | null }) {
  const version = await workConfigVersion(db, input.category, input.spaceId, input.id);
  const history = await workRunHistory(db, { spaceId: input.spaceId, category: input.category, itemId: input.id, currentVersion: version });
  const { verification, by } = workVerificationFrom(history);
  return {
    verification, verified_by: by, history,
    schedule: await storedSchedule(db, input.category, input.spaceId, input.id, input.personUserId),
    push_configured: pushConfigured(input.category, input.gmailPush),
  };
}
