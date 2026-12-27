/**
 * One collector per kind of monitoring, schedule or automatic follow-up a person can set up. Each reads through its
 * owning module's own read rule (or the exact predicate it exports) and returns content-free items; none writes,
 * starts or sends anything. Gmail reuses `source.gmail.monitoring.status`'s answer as a whole, so both tools say the
 * same thing.
 *
 * Every collector reads at most `COLLECTOR_BOUND + 1` rows and reports when the bound was reached, so a long list is
 * truncated visibly, never silently.
 */
import { describeScheduleSpec } from "../scheduler/scheduleSpec.js";
import type { MonitoringCategory, MonitoringStatusItem, ProjectMonitoringConfig } from "@rainver/protocol";
import { describeMonitoringSchedule } from "../sources/monitoring/schedule.js";
import { describeGoalCadence } from "../sources/goals/cadence.js";
import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import type { Queryable } from "../routeUtils/common.js";
import { PgAutomationRepository } from "../automations/repository.js";
import { describeScheduleConfig } from "../automations/schedule.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { canReadProject } from "../projects/access.js";
import { goalPresentationTitleSql } from "../sources/goals/presentation.js";
import { goalVisibleSql } from "../sources/goals/itemVisibility.js";
import { channelTopicSql } from "../sources/sourceConnectionScheduler.js";
import { channelAdmitsReader, processingProjectReadable } from "../sources/postProcessing/repository.js";
import { connectionAdmitsReaderClause } from "../sources/sourceItemAccess.js";
import { openOperatorFault, readGmailMonitoringState, type GmailMonitoringState } from "../sources/gmail/gmailMonitoringStatusTool.js";
import { isMonitoringFailureReason } from "../projects/monitoring/failureReasons.js";
import { GMAIL_DIGEST_OWED_SQL, GMAIL_DIGEST_REPLACED_SQL, GMAIL_ENDED_VISIBLE_DAYS, GMAIL_OPERATOR_CODES } from "../sources/gmail/gmailMonitoringHealth.js";
import { gmailSummarySpec } from "../sources/gmail/gmailDigestSchedule.js";
import { scopedProjectId, type MonitoringTurn } from "./monitoringAudience.js";
import { sourceRuleText } from "./scheduleTargetSourceChannel.js";

export const COLLECTOR_BOUND = 200;

export interface Collected { items: MonitoringStatusItem[]; truncated: boolean }
/** `runId` null: the signed-in person's own panel (`monitoring.status.mine`), read as only they read it. */
export interface CollectorContext { db: Pool; config: ServerConfig; runId: string | null; turn: MonitoringTurn }

type Time = string | Date | null | undefined;
const iso = (value: Time) => value === null || value === undefined || value === "" ? null : Number.isNaN(new Date(value).getTime()) ? null : new Date(value).toISOString();
const CODE = /^[a-z][a-z0-9_.:-]{0,79}$/;
/** Only a fixed code is ever repeated; anything else (free text, an object, nothing) becomes the generic `fallback`. */
const errorCode = (value: unknown, fallback: string | null = null): string | null => typeof value === "string" && CODE.test(value) ? value : fallback;
const clip = (value: string | null | undefined, max: number) => value == null ? null : value.slice(0, max);
const bounded = <T>(rows: T[]): { rows: T[]; truncated: boolean } => ({ rows: rows.slice(0, COLLECTOR_BOUND), truncated: rows.length > COLLECTOR_BOUND });
const item = (value: Omit<MonitoringStatusItem, "owner_name" | "project_name" | "retry_at" | "last_error_code" | "detail_tool" | "cadence"> & Partial<MonitoringStatusItem>): MonitoringStatusItem => ({
  owner_name: null, project_name: null, retry_at: null, last_error_code: null, detail_tool: null, cadence: null, ...value,
  next_step: value.next_step.slice(0, 600),
});

async function projectNames(db: Queryable, turn: MonitoringTurn, ids: Iterable<string | null>): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const wanted = [...new Set([...ids].filter((id): id is string => !!id))];
  if (!wanted.length) return out;
  const rows = (await db.query<{ id: string; name: string }>(`SELECT id,name FROM projects WHERE space_id=$1 AND id=ANY($2::varchar[])`, [turn.spaceId, wanted])).rows;
  // A shared conversation is about its own Project: no other Project is named there, and none the person cannot read.
  for (const row of rows) out.set(row.id, turn.audience === "private" && await canReadProject(db, turn.spaceId, row.id, turn.person) ? clip(row.name, 512) : null);
  return out;
}

// ---------------------------------------------------------------------------------------------------------- Gmail

/**
 * Gmail as `source.gmail.monitoring.status` answers it in this same turn (`readGmailMonitoringState`, the one reading
 * both tools share): mailboxes only where the person alone reads — every connection of theirs in this Space, also one
 * read only on demand or for summaries — and application updates the person shares with this Project plus other
 * members' shared ones (live or ended). Each section is authorized and filtered before it is bounded, and read up to
 * `COLLECTOR_BOUND` (not the tool's own smaller page), so this list pages through what the tool can only mark as more.
 */
export async function collectGmail(ctx: CollectorContext): Promise<Partial<Record<MonitoringCategory, Collected>>> {
  const state = await readGmailMonitoringState(ctx.db, ctx.config, ctx.runId ?? { person: ctx.turn.person, projectId: ctx.turn.projectId }, ctx.turn.spaceId,
    { mailboxes: COLLECTOR_BOUND, applicationUpdates: COLLECTOR_BOUND, projectAutomations: COLLECTOR_BOUND });
  const out: Partial<Record<MonitoringCategory, Collected>> = {};
  const detail = "source.gmail.monitoring.status";
  // Its own turn rule refused (a non-Project private run is still the person's): nothing is known, not "none".
  if (!state) return out;
  if (state.mailboxes) {
    out.gmail_mailbox = { truncated: state.truncated.includes("mailboxes"), items: state.mailboxes.map((box) => {
      // An open fault only the operator can clear counts even while checks still pass on an earlier access token.
      const open = openOperatorFault(box.faults);
      const operator = (box.last_error_code !== null && GMAIL_OPERATOR_CODES.has(box.last_error_code)) || open !== null;
      const owed = box.application_updates_need_new_card > 0;
      // Not checked for new mail now (read only on demand, or monitored once and its rules since ended or paused): judged
      // by its connection and open faults alike, so a refusal or an operator fault is never reported as merely off.
      const state: MonitoringStatusItem["state"] = !box.monitored || box.mode === "off"
        ? box.last_error_code === "gmail_reauth_required" || owed ? "needs_owner"
          : box.last_error_code === "gmail_connection_inactive" ? "off" : operator ? "needs_operator" : box.last_error_code ? "failing"
          : box.paused_monitors > 0 ? "paused" : "off"
        : box.mode === "stopped" ? "needs_owner"
        : operator ? "needs_operator"
        : box.mode === "delayed" || box.failure_count > 0 ? "failing" : "active";
      const code = state === "needs_operator" && box.last_error_code === null && open ? open.code : box.last_error_code;
      const delivery: MonitoringStatusItem["delivery"] = box.mode === "realtime" ? "realtime" : box.mode === "delayed" ? "delayed"
        : box.mode === "stopped" || box.mode === "off" ? "manual" : "scheduled";
      // Its id is the connection's, so a long address never makes the id or the cursor too long; the title carries it.
      return item({ category: "gmail_mailbox", id: box.connection_id, title: clip(box.mailbox_email, 300), owner: "you", state, delivery,
        cadence: box.check_interval_seconds === null ? null : `about every ${Math.max(1, Math.round(box.check_interval_seconds / 60))} min`,
        last_run_at: box.last_attempt_at, last_success_at: box.last_success_at, next_run_at: box.next_check_at,
        retry_at: box.failure_count > 0 ? box.next_check_at : null, last_outcome: box.failure_count > 0 ? "failed" : box.last_success_at ? "succeeded" : null,
        last_error_code: code, next_step: box.explanation, detail_tool: detail });
    }) };
  }
  const updates: MonitoringStatusItem[] = [];
  // In a shared conversation the reading already left out rules whose results stay private.
  for (const rule of state.updates) updates.push(applicationItem(rule, "you"));
  // A Project rule's missed-mail check is the Project's own schedule (its editors change it): its next time is shown with
  // it wherever it is listed. A member's own rule keeps its mailbox times to its owner.
  const projectNext = state.others.length ? new Map((await ctx.db.query<{ id: string; at: Time }>(
    `SELECT id,catch_up_next_at AS at FROM gmail_digests WHERE id=ANY($1::varchar[]) AND space_id=$2 AND ownership='project' AND status='active' AND waiting_on IS NULL`,
    [state.others.map((rule) => rule.digest_id), ctx.turn.spaceId])).rows.map((row) => [row.id, iso(row.at)])) : new Map<string, string | null>();
  for (const rule of state.others) {
    const listed = applicationItem(rule, "other");
    updates.push(projectNext.has(rule.digest_id) ? { ...listed, next_run_at: projectNext.get(rule.digest_id) ?? null } : listed);
  }
  out.gmail_application_update = { truncated: state.truncated.includes("application_updates") || state.truncated.includes("project_automations") || updates.length > COLLECTOR_BOUND,
    items: updates.slice(0, COLLECTOR_BOUND) };
  return out;
}

/** How new and missed mail reaches an application update: its usual check interval, and its daily catch-up check (ADR 0034 §1a). */
function applicationCadence(monitoring: GmailMonitoringState["updates"][number]["monitoring"]): string | null {
  if (!monitoring) return null;
  const every = monitoring.check_interval_seconds ? `new mail about every ${Math.max(1, Math.round(monitoring.check_interval_seconds / 60))} min` : null;
  const daily = monitoring.daily_check ? `missed mail checked daily at ${monitoring.daily_check.local_time} (${monitoring.daily_check.time_zone})`
    : monitoring.scheduled_check ? `missed mail checked ${describeScheduleSpec(monitoring.scheduled_check)}` : null;
  return [every, daily].filter(Boolean).join("; ") || null;
}

function applicationItem(rule: GmailMonitoringState["updates"][number], owner: "you" | "other"): MonitoringStatusItem {
  // One its owner stopped (by hand, a disconnect, Agent reads off, the permission withdrawn) or replaced owes nothing.
  const state: MonitoringStatusItem["state"] = rule.status === "ended" ? rule.ended_cause === "authorization_lost" ? "needs_owner" : "ended"
    : rule.status === "paused" ? rule.monitoring?.action === "owner" || rule.last_error_code ? "needs_owner" : "paused"
    : rule.monitoring?.mode === "delayed" ? rule.monitoring.action === "owner" ? "needs_owner" : "failing"
    : rule.last_error_code ? "failing" : "active";
  const mode = rule.monitoring?.mode;
  const delivery: MonitoringStatusItem["delivery"] = rule.status !== "active" || !mode ? "manual" : mode === "realtime" ? "realtime" : mode === "delayed" ? "delayed" : "scheduled";
  return item({ category: "gmail_application_update", id: rule.digest_id, title: "Automatic application updates from Gmail", owner,
    owner_name: owner === "other" ? clip(rule.owner_name ?? null, 200) : null, project_name: rule.project_name ?? null, state, delivery,
    cadence: applicationCadence(rule.monitoring),
    // The daily catch-up check's next slot is a mailbox time: only where its owner alone reads (`catch_up`).
    last_run_at: rule.last_completed_at, last_success_at: rule.last_completed_at, next_run_at: rule.status === "active" ? rule.catch_up?.next_at ?? null : null, retry_at: rule.retry_at,
    last_outcome: rule.processing ? "running" : rule.last_error_code && rule.status === "active" ? "failed" : null,
    last_error_code: rule.last_error_code, next_step: rule.explanation, detail_tool: "source.gmail.monitoring.status" });
}

/**
 * The person's own new-mail monitors and scheduled summaries: their mail's settings, named only where they alone read. A
 * summary is bound to a Project: listed only while its Project exists and the person reads it (leaving or a deletion
 * removes it at once). A one-Project read lists only that Project's summaries; mailbox monitors are nobody's Project work.
 */
export async function collectGmailOwn(ctx: CollectorContext): Promise<Partial<Record<MonitoringCategory, Collected>>> {
  const { db, turn } = ctx;
  const monitors = bounded((await db.query<{ id: string; status: string; mailbox_email: string; connection_status: string; match_count: number; last_matched_at: Time; active_since: Time }>(
    `SELECT r.id,r.status,c.mailbox_email,c.status AS connection_status,r.match_count,r.last_matched_at,r.active_since
       FROM gmail_monitor_rules r JOIN gmail_connections c ON c.id=r.gmail_connection_id
      WHERE r.space_id=$1 AND r.owner_user_id=$2 AND NOT $4::boolean ORDER BY r.created_at,r.id LIMIT $3`,
    [turn.spaceId, turn.person, COLLECTOR_BOUND + 1, scopedProjectId(turn) !== null])).rows);
  const digests = bounded((await db.query<{ id: string; kind: "daily" | "rule"; status: string; project_id: string; mailbox_email: string; connection_status: string;
    local_time: string | null; time_zone: string | null; delivery_schedule: unknown; next_run_at: Time; retry_not_before: Time; last_delivered_at: Time; last_error_code: string | null;
    failure_count: number; owed: boolean; replaced: boolean }>(
    `SELECT d.id,d.kind,d.status,d.project_id,c.mailbox_email,c.status AS connection_status,d.local_time,d.time_zone,d.delivery_schedule,d.next_run_at,d.retry_not_before,d.last_delivered_at,
            d.last_error_code,d.failure_count,
            ${GMAIL_DIGEST_OWED_SQL} AS owed,
            (d.status='ended' AND ${GMAIL_DIGEST_REPLACED_SQL}) AS replaced
       FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id
      WHERE d.space_id=$1 AND d.owner_user_id=$2 AND d.kind<>'application' AND (d.status<>'ended' OR d.ended_at>now()-make_interval(days=>$4))
        AND ($5::varchar IS NULL OR d.project_id=$5) AND ${projectReadAccessSql("d.space_id", "d.project_id", "$2")}
      ORDER BY d.created_at,d.id LIMIT $3`, [turn.spaceId, turn.person, COLLECTOR_BOUND + 1, GMAIL_ENDED_VISIBLE_DAYS, scopedProjectId(turn)])).rows);
  const names = await projectNames(db, turn, digests.rows.map((row) => row.project_id));
  return {
    gmail_monitor: { truncated: monitors.truncated, items: monitors.rows.map((row) => {
      const stopped = row.connection_status !== "active";
      return item({ category: "gmail_monitor", id: row.id, title: clip(`New-mail monitor on ${row.mailbox_email}`, 300), owner: "you",
        state: row.status !== "active" ? "paused" : stopped ? "needs_owner" : "active", delivery: row.status !== "active" || stopped ? "manual" : "scheduled",
        last_run_at: iso(row.last_matched_at), last_success_at: null, next_run_at: null, last_outcome: null,
        last_error_code: stopped ? row.connection_status === "reauth_required" ? "gmail_reauth_required" : "gmail_connection_inactive" : null,
        next_step: row.status !== "active" ? "Paused by its owner; it checks no mail until resumed under Connectors → Gmail."
          : stopped ? "Its mailbox is not connected: reconnect it under Connectors → Gmail and the monitor continues by itself."
          : `On; ${row.match_count} matching message(s) so far. Whether checks are real-time is the mailbox's own status.`,
        detail_tool: "source.gmail.monitoring.status" });
    }) },
    gmail_digest: { truncated: digests.truncated, items: digests.rows.map((row) => {
      const daily = row.kind === "daily";
      const spec = daily ? gmailSummarySpec(row) : null;
      return item({
        category: "gmail_digest", id: row.id, title: clip(`${daily ? row.delivery_schedule ? "Scheduled Gmail summary of" : "Daily Gmail summary of" : "Gmail summary of matching mail in"} ${row.mailbox_email}`, 300), owner: "you",
        project_name: names.get(row.project_id) ?? null,
        state: row.status === "ended" ? row.owed ? "needs_owner" : "ended" : row.status === "paused" ? row.last_error_code ? "needs_owner" : "paused"
          : row.failure_count > 0 ? "failing" : "active",
        delivery: row.status === "active" ? "scheduled" : "manual",
        // A rule summary has no time of day: it is delivered when a new-mail monitor of the mailbox matches.
        cadence: spec ? clip(describeScheduleSpec(spec), 160) : daily ? "schedule unreadable" : "when a new-mail monitor of the mailbox matches",
        last_run_at: iso(row.last_delivered_at), last_success_at: iso(row.last_delivered_at), next_run_at: row.status === "active" && daily ? iso(row.next_run_at) : null,
        retry_at: row.status === "active" ? iso(row.retry_not_before) : null, last_outcome: row.failure_count > 0 ? "failed" : row.last_delivered_at ? "succeeded" : null,
        last_error_code: errorCode(row.last_error_code),
        next_step: row.status === "ended"
          ? row.owed ? row.connection_status === "active"
              ? "Ended when Google refused the earlier connection of the mailbox. The mailbox is connected again, which does not restart it: its owner confirms a new summary card in the Project's conversation."
              : "Ended: Google no longer accepts the mailbox. Its owner reconnects it under Connectors → Gmail, then confirms a new summary card."
            : row.replaced ? "Ended and replaced by a newer summary card, listed on its own. Nothing is owed for this one."
            : "Ended by its owner or with its Gmail permission; nothing restarts it unless its owner confirms a new summary card."
          : row.status === "paused" ? row.last_error_code ? "Paused because of a problem; its owner confirms a new card to resume." : "Paused by its owner."
          : row.failure_count > 0 ? "Its latest delivery failed; it retries by itself at the retry time."
          : daily ? "Delivered on schedule." : "Delivered when its mailbox's new-mail monitors match; whether checks are real-time is the mailbox's own status.",
      });
    }) },
  };
}

// ---------------------------------------------------------------------------------------------------- Automations

/**
 * Automations the person reads (`automationReadableSql` through the repository): their personal ones and those of
 * Projects they read where they alone read the conversation; in a shared Project conversation only that Project's.
 * Name, target kind, schedule and the latest fire's outcome — never the prompt, configuration or output.
 */
export async function collectAutomations(ctx: CollectorContext): Promise<Collected> {
  const { db, turn } = ctx;
  const all = (await new PgAutomationRepository(db).list(turn.spaceId, {
    readableBy: turn.person, ...(scopedProjectId(turn) ? { projectId: scopedProjectId(turn)! } : {}),
  })).filter((row) => row.status !== "archived" && row.access !== "ops");
  const { rows, truncated } = bounded(all);
  const ids = rows.map((row) => row.id);
  const last = new Map((await db.query<{ automation_id: string; at: Time; ended: Time; outcome: string | null; code: unknown }>(
    `SELECT DISTINCT ON (ar.automation_id) ar.automation_id,ar.created_at AS at,COALESCE(ar.native_ended_at,r.ended_at) AS ended,
            COALESCE(ar.native_status,r.status) AS outcome,COALESCE(ar.native_error_json->>'error_code',ar.native_error_json->>'code',r.error_json->>'error_code',r.error_json->>'code') AS code
       FROM automation_runs ar LEFT JOIN runs r ON r.id=ar.run_id WHERE ar.automation_id=ANY($1::varchar[])
      ORDER BY ar.automation_id,ar.created_at DESC,ar.id DESC`, [ids])).rows.map((row) => [row.automation_id, row]));
  const success = new Map((await db.query<{ automation_id: string; at: Time }>(
    `SELECT ar.automation_id,max(COALESCE(ar.native_ended_at,r.ended_at,ar.created_at)) AS at
       FROM automation_runs ar LEFT JOIN runs r ON r.id=ar.run_id WHERE ar.automation_id=ANY($1::varchar[])
        AND COALESCE(ar.native_status,r.status) IN ('succeeded','degraded') GROUP BY ar.automation_id`, [ids])).rows.map((row) => [row.automation_id, row.at]));
  const owners = new Map((await db.query<{ id: string; display_name: string | null }>(`SELECT id,display_name FROM users WHERE id=ANY($1::varchar[])`,
    [[...new Set(rows.map((row) => row.owner_user_id))]])).rows.map((row) => [row.id, row.display_name]));
  const names = await projectNames(db, turn, rows.map((row) => row.project_id));
  return { truncated, items: rows.map((row) => {
    const fire = last.get(row.id);
    const outcome = fire?.outcome ?? null;
    const failed = outcome === "failed" || outcome === "orphaned";
    const target = typeof row.config_json?.target_type === "string" ? row.config_json.target_type : "automation";
    const config = row.config_json ?? {};
    const scheduled = row.trigger_type === "schedule";
    const mine = row.owner_user_id === turn.person;
    return item({
      category: "automation", id: row.id, title: clip(row.name, 300) ?? target, owner: mine ? "you" : "other", owner_name: mine ? null : clip(owners.get(row.owner_user_id), 200) ?? null,
      project_name: row.project_id ? names.get(row.project_id) ?? null : null,
      state: row.status === "paused" ? "paused" : failed ? "failing" : "active",
      delivery: row.status !== "active" || !scheduled ? "manual" : "scheduled",
      cadence: scheduled ? clip(`${target}: ${describeScheduleConfig(config) ?? "schedule unreadable"}`, 160) : clip(`${target}: started by hand`, 160),
      last_run_at: iso(fire?.at ?? row.last_fired_at), last_success_at: iso(success.get(row.id)), next_run_at: row.status === "active" && scheduled ? iso(row.next_run_at) : null,
      last_outcome: outcome === null ? null : outcome === "running" || outcome === "queued" || outcome === "waiting_for_dependency" || outcome === "waiting_for_review" || outcome === "cancelling" ? "running"
        : outcome === "succeeded" ? "succeeded" : outcome === "degraded" ? "partial" : outcome === "skipped" || outcome === "cancelled" ? "skipped" : "failed",
      last_error_code: failed ? errorCode(fire?.code, "automation_run_failed") : null,
      next_step: row.status === "paused" ? "Paused. Its owner resumes it under Agents → Automations."
        : failed ? "Its latest fire failed; a schedule fires again at its next time. Its owner sees the reason under Agents → Automations."
        : scheduled && row.status === "active" && !row.next_run_at ? "Its schedule has no further run (a single run that already ran, or past its end). Change its schedule to run it again."
        : scheduled ? "Runs on its schedule." : "Runs only when someone starts it.",
    });
  }) };
}

// ------------------------------------------------------------------------------------------- Project monitoring

/**
 * Project information monitoring and its daily recommendations, one item per monitoring (ADR 0039 §3; item id = the
 * monitoring id): its active version, its pause flag, its schedule row and its latest operation — the same rows
 * `ProjectMonitoringService.state` reads for Project readers, without candidates, objective, Source or configuration
 * text. A shared conversation: its own Project; a private one: every Project the person reads. An unconfirmed draft is
 * its proposal's business (its own read rule), so it is not listed here.
 */
export async function collectProjectMonitoring(ctx: CollectorContext): Promise<Collected> {
  const { db, turn } = ctx;
  const all = (await db.query<{ id: string; project_id: string; ordinal: number; siblings: number; paused: number; confirmed: boolean; next_run_at: Time; last_run_at: Time; blocked: string | null;
    op_status: string | null; op_reason: string | null; op_at: Time; success_at: Time; config_json: ProjectMonitoringConfig }>(
    `SELECT m.id,m.project_id,m.paused,v.config_json,
            row_number() OVER (PARTITION BY m.project_id ORDER BY m.created_at,m.id)::int AS ordinal,
            count(*) OVER (PARTITION BY m.project_id)::int AS siblings,
            COALESCE(v.config_json ? 'schedule' AND v.config_json->'schedule' <> 'null'::jsonb,false) AS confirmed,
            t.next_run_at,t.last_run_at,t.metadata_json->>'blocked_reason' AS blocked,op.status AS op_status,op.reason AS op_reason,op.updated_at AS op_at,
            (SELECT max(ok.updated_at) FROM project_operations ok WHERE ok.space_id=m.space_id AND ok.project_id=m.project_id
                AND ok.progress_json->>'purpose'='information_monitoring' AND ok.progress_json->>'monitoring_id'=m.id AND ok.status='completed') AS success_at
       FROM project_information_monitorings m
       JOIN projects p ON p.id=m.project_id AND p.space_id=m.space_id
       JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id
       LEFT JOIN scheduler_tasks t ON t.task_type='project_information_monitoring' AND t.task_key=m.id AND t.space_id=m.space_id
       LEFT JOIN LATERAL (SELECT o.status,o.updated_at,o.progress_json->>'reason' AS reason FROM project_operations o WHERE o.space_id=m.space_id AND o.project_id=m.project_id
                AND o.progress_json->>'purpose'='information_monitoring' AND o.progress_json->>'monitoring_id'=m.id ORDER BY o.created_at DESC LIMIT 1) op ON true
      WHERE p.space_id=$1 AND p.status='active' AND p.deleted_at IS NULL AND ${projectReadAccessSql("p.space_id", "p.id", "$2")}
        AND ($3::varchar IS NULL OR p.id=$3)
      ORDER BY m.project_id,m.created_at,m.id LIMIT $4`, [turn.spaceId, turn.person, scopedProjectId(turn), COLLECTOR_BOUND + 1])).rows;
  const { rows, truncated } = bounded(all);
  const names = await projectNames(db, turn, [...new Set(rows.map((row) => row.project_id))]);
  return { truncated, items: rows.map((row) => {
    const paused = !!row.paused;
    const scheduled = !paused && row.confirmed;
    // A run ends `completed` with a reason; a fault reason (not a cap or partial coverage) is a failed run.
    const failed = row.op_status === "failed" || (row.op_status === "completed" && isMonitoringFailureReason(row.op_reason));
    return item({
      category: "project_monitoring", id: row.id,
      // Several of one Project are told apart by their order (oldest first) and cadence; no objective text here.
      title: row.siblings > 1 ? `Project information monitoring ${row.ordinal} of ${row.siblings}` : "Project information monitoring",
      owner: "you", project_name: names.get(row.project_id) ?? null,
      state: paused ? "paused" : row.blocked === "permission_changed" ? "needs_owner" : row.blocked || failed ? "failing" : "active",
      delivery: scheduled ? "scheduled" : "manual", cadence: row.confirmed ? clip(describeMonitoringSchedule(row.config_json), 160) : null,
      last_run_at: iso(row.op_at ?? row.last_run_at), last_success_at: iso(row.success_at), next_run_at: scheduled ? iso(row.next_run_at) : null,
      last_outcome: row.op_status === null ? null : failed ? "failed" : row.op_status === "completed" ? "succeeded" : row.op_status === "cancelled" ? "skipped"
        : row.op_status === "active" || row.op_status === "waiting_review" ? "running" : null,
      last_error_code: errorCode(row.blocked, failed ? errorCode(row.op_reason, "monitoring_run_failed") : null),
      next_step: paused ? "Paused; a Project writer resumes it in the Project's monitoring settings."
        : row.blocked === "permission_changed" ? "Its Source or Agent permission changed: a Project writer reviews and confirms the monitoring again."
        : row.blocked ? "Its scheduled collection is blocked; it retries at the next slot. The Project's monitoring page shows the reason."
        : failed ? "The latest monitoring run failed; its next scheduled slot runs again. The Project's monitoring page shows the reason."
        : row.confirmed ? (row.next_run_at ? "Collects on its rule; recommendations follow in the Project digest for each complete day." : "Its collection rule has no slot left: a Project writer proposes a new rule (schedule.update), or runs one check now.")
        : "Confirmed without a schedule: it runs only when someone starts it, or a Project writer proposes a rule (schedule.update).",
      detail_tool: "project.monitoring.read",
    });
  }) };
}

// -------------------------------------------------------------------------------------------------------- Sources

/** Following topics (`goalVisibleSql`): personal ones only where the person alone reads; Project ones to Project readers. */
export async function collectSourceGoals(ctx: CollectorContext): Promise<Collected> {
  const { db, turn } = ctx;
  const all = (await db.query<{ id: string; owner_user_id: string; project_id: string | null; status: string; title: string; budget_json: { interval_seconds: number } | null;
    follow_json: { interval_seconds?: number } | null; compatibility_json: Record<string, unknown> | null;
    next_run_at: Time; last_run_at: Time; task_status: string | null; repairs: number; retry_at: Time; last_success_at: Time; run_status: string | null; run_error: unknown; run_at: Time; owner_name: string | null }>(
    `SELECT g.id,g.owner_user_id,g.project_id,g.status,${goalPresentationTitleSql("g")} AS title,g.budget_json,g.follow_json,g.compatibility_json,
            t.next_run_at,t.last_run_at,t.status AS task_status,u.display_name AS owner_name,
            (SELECT count(*)::int FROM source_goal_bindings b WHERE b.goal_id=g.id AND b.status IN ('repair_required','repairing')) AS repairs,
            (SELECT min(b.retry_at) FROM source_goal_bindings b WHERE b.goal_id=g.id AND b.retry_at>now()) AS retry_at,
            (SELECT max(b.last_success_at) FROM source_goal_bindings b WHERE b.goal_id=g.id) AS last_success_at,
            lr.status AS run_status,lr.result_json->'error' AS run_error,COALESCE(lr.ended_at,lr.started_at) AS run_at
       FROM source_goals g LEFT JOIN users u ON u.id=g.owner_user_id
       LEFT JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=g.id
       LEFT JOIN LATERAL (SELECT r.status,r.result_json,r.started_at,r.ended_at FROM source_goal_runs r WHERE r.goal_id=g.id ORDER BY r.started_at DESC LIMIT 1) lr ON true
      WHERE g.space_id=$1 AND ${goalVisibleSql("g", "$2")} AND ($3::varchar IS NULL OR g.project_id=$3)
        AND NOT ${channelTopicSql("g")}
      ORDER BY g.created_at,g.id LIMIT $4`,
    [turn.spaceId, turn.person, scopedProjectId(turn), COLLECTOR_BOUND + 1])).rows;
  const { rows, truncated } = bounded(all);
  const names = await projectNames(db, turn, rows.map((row) => row.project_id));
  return { truncated, items: rows.map((row) => {
    const running = row.status === "running";
    const setup = ["draft", "exploring", "needs_information", "preview_ready"].includes(row.status);
    const failed = row.run_status === "failed" || row.run_status === "interrupted";
    const seconds = Number(row.budget_json?.interval_seconds);
    const mine = row.owner_user_id === turn.person;
    return item({
      category: "source_goal", id: row.id, title: clip(row.title, 300), owner: mine ? "you" : "other", owner_name: mine ? null : clip(row.owner_name, 200),
      project_name: row.project_id ? names.get(row.project_id) ?? null : null,
      state: row.status === "paused" ? "paused" : row.status === "needs_intervention" || row.repairs > 0 ? "needs_owner" : setup ? "off" : failed ? "failing" : "active",
      delivery: running && row.task_status === "active" ? "scheduled" : "manual",
      cadence: Number.isFinite(seconds) && seconds > 0 ? clip(describeGoalCadence({ ...row, budget_json: { interval_seconds: seconds } }), 160) : null,
      last_run_at: iso(row.run_at ?? row.last_run_at), last_success_at: iso(row.last_success_at), next_run_at: running ? iso(row.next_run_at) : null, retry_at: iso(row.retry_at),
      last_outcome: row.run_status === null ? null : failed ? "failed" : row.run_status === "succeeded" ? "succeeded" : "running",
      last_error_code: failed ? errorCode((row.run_error as { code?: unknown } | null)?.code ?? row.run_error, "collection_failed") : row.repairs > 0 ? "source_repair_required" : null,
      next_step: row.status === "paused" ? "Paused by its owner; resume it under Sources → Following."
        : row.status === "needs_intervention" || row.repairs > 0 ? "A Source of it needs repair: its owner opens it under Sources → Following and confirms the repair."
        : setup ? "Not running yet: its owner finishes setting it up under Sources → Following."
        : failed ? "Its latest collection failed; it retries by itself."
        : running && row.task_status === "active" && !row.next_run_at ? "Its collection rule has no slot left (its end has passed, or the usage limit its owner approved, counted from the last collection, reaches past it): its owner sets a new rule (schedule.update) or checks it now."
        : "Collects on its cadence, within the usage limit its owner approved.",
    });
  }) };
}

/**
 * The person's own scheduled Source collection: channels they created that are fetched on a schedule, and only while
 * the channel's Source still admits them (`connectionAdmitsReaderClause`, the Sources read rule) — a creator who left
 * the Project of a Project Source, or whose Source was archived or deleted, learns nothing of it here. The rule is in
 * the query, before the bound, so a hidden channel neither takes a place nor is counted. A one-Project read keeps only
 * channels of that Project's Sources (the channel's work subject), also in the query before the bound.
 */
export async function collectSourceChannels(ctx: CollectorContext): Promise<Collected> {
  const { db, turn } = ctx;
  const all = (await db.query<{ id: string; name: string; status: string; fetch_frequency: string; schedule_rule_json: unknown; repair_status: string | null; connection_status: string | null;
    next_run_at: Time; last_run_at: Time; task_status: string | null; job_status: string | null; job_code: unknown; job_at: Time; success_at: Time }>(
    `SELECT c.id,c.name,c.status,c.fetch_frequency,c.schedule_rule_json,conn.repair_status,conn.status AS connection_status,t.next_run_at,t.last_run_at,t.status AS task_status,
            j.status AS job_status,j.error_code AS job_code,COALESCE(j.completed_at,j.started_at) AS job_at,
            (SELECT max(ok.completed_at) FROM extraction_jobs ok WHERE ok.space_id=c.space_id AND ok.job_type='connection_scan' AND ok.metadata_json->>'source_channel_id'=c.id AND ok.status='succeeded') AS success_at
       FROM source_channels c JOIN source_connections conn ON conn.id=c.source_connection_id AND conn.space_id=c.space_id
       LEFT JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=(SELECT g.id FROM source_goals g WHERE g.space_id=c.space_id AND g.legacy_channel_id=c.id AND ${channelTopicSql("g")} AND g.status<>'deleted')
       LEFT JOIN LATERAL (SELECT status,error_code,completed_at,started_at FROM extraction_jobs x WHERE x.space_id=c.space_id AND x.job_type='connection_scan'
          AND x.metadata_json->>'source_channel_id'=c.id ORDER BY x.created_at DESC LIMIT 1) j ON true
      WHERE c.space_id=$1 AND c.created_by_user_id=$2 AND c.status<>'archived' AND c.fetch_frequency<>'manual'
        AND ${connectionAdmitsReaderClause("conn", "$2")}
        AND ($4::varchar IS NULL OR conn.project_id=$4)
      ORDER BY c.created_at,c.id LIMIT $3`, [turn.spaceId, turn.person, COLLECTOR_BOUND + 1, scopedProjectId(turn)])).rows;
  const { rows, truncated } = bounded(all);
  return { truncated, items: rows.map((row) => {
    const repair = row.repair_status !== null && row.repair_status !== "ok";
    const failed = row.job_status === "failed";
    const active = row.status === "active" && row.connection_status !== "paused" && row.connection_status !== "archived";
    return item({
      category: "source_channel", id: row.id, title: clip(row.name, 300), owner: "you",
      state: !active ? "paused" : repair ? "needs_owner" : failed ? "failing" : "active",
      delivery: active && !repair && row.task_status === "active" ? "scheduled" : "manual", cadence: clip(sourceRuleText(row.fetch_frequency, row.schedule_rule_json), 160),
      last_run_at: iso(row.job_at ?? row.last_run_at), last_success_at: iso(row.success_at), next_run_at: active ? iso(row.next_run_at) : null,
      last_outcome: row.job_status === null ? null : row.job_status === "succeeded" ? "succeeded" : row.job_status === "failed" ? "failed" : row.job_status === "skipped" ? "skipped" : "running",
      last_error_code: failed ? errorCode(/^\d{3}$/.test(String(row.job_code)) ? `source_http_${row.job_code}` : row.job_code, "source_scan_failed") : repair ? `source_${row.repair_status}` : null,
      next_step: !active ? "Paused; resume it under Sources." : repair ? "Its Source needs repair under Sources before collection continues."
        : row.task_status === "active" && !row.next_run_at ? "Its collection rule has no slot left: set a new rule (schedule.update) or scan it now."
        : failed ? "Its latest scan failed; the next scheduled scan retries." : "Collects on its schedule.",
    });
  }) };
}

/**
 * Source processing rules (summaries, extraction, proposals run on new or scheduled items), under the read rule of the
 * Sources processing list (`channelAdmitsReader`, `processingProjectReadable`): its channel's Source still admits the
 * person and, for a Project rule, they still read the Project. Checked in the query, before the bound.
 *
 * - `private`: the person's own rules (they run for them, or they made them) and the rules of each Project they read on
 *   that Project's own Sources (the Project's work, ADR 0039 §1).
 * - `project_shared`: only this Project's rules on its own Sources — name, state, trigger and times, which every
 *   reader of the Project may see. Never a personal rule, another Project's, or any rule's actions or settings.
 *
 * `owner` is whether it runs for the person (`you`), else the name of the person it runs for.
 */
export async function collectSourceProcessingRules(ctx: CollectorContext): Promise<Collected> {
  const { db, turn } = ctx;
  const all = (await db.query<{ id: string; name: string; status: string; trigger_type: string; trigger_config_json: Record<string, unknown> | null; last_fired_at: Time; next_run_at: Time;
    run_status: string | null; run_error: unknown; run_at: Time; success_at: Time; project_id: string | null; responsible_user_id: string; responsible_name: string | null }>(
    `SELECT r.id,r.name,r.status,r.trigger_type,r.trigger_config_json,r.last_fired_at,t.next_run_at,r.project_id,r.responsible_user_id,ru.display_name AS responsible_name,
            lr.status AS run_status,COALESCE(lr.error_json->>'error_code',lr.error_json->>'agent_run_error_code',lr.error_json->>'code') AS run_error,COALESCE(lr.completed_at,lr.started_at) AS run_at,
            (SELECT max(ok.completed_at) FROM source_post_processing_runs ok WHERE ok.rule_id=r.id AND ok.status='succeeded') AS success_at
       FROM source_post_processing_rules r
       JOIN source_channels ch ON ch.id=r.source_channel_id AND ch.space_id=r.space_id
       JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id
       LEFT JOIN users ru ON ru.id=r.responsible_user_id
       LEFT JOIN scheduler_tasks t ON t.task_type='source_post_processing_rule' AND t.task_key=r.id
       LEFT JOIN LATERAL (SELECT status,error_json,completed_at,started_at FROM source_post_processing_runs x WHERE x.rule_id=r.id ORDER BY x.created_at DESC LIMIT 1) lr ON true
      WHERE r.space_id=$1 AND r.status<>'archived'
        AND ${channelAdmitsReader("r", "$2")} AND ${processingProjectReadable("r", "$2")}
        AND CASE WHEN $4::varchar IS NULL
              THEN (r.responsible_user_id=$2 OR r.created_by_user_id=$2 OR (r.project_id IS NOT NULL AND sc.project_id=r.project_id))
              ELSE (r.project_id=$4 AND sc.project_id=$4) END
      ORDER BY r.created_at,r.id LIMIT $3`, [turn.spaceId, turn.person, COLLECTOR_BOUND + 1, scopedProjectId(turn)])).rows;
  const { rows, truncated } = bounded(all);
  const names = await projectNames(db, turn, rows.map((row) => row.project_id));
  return { truncated, items: rows.map((row) => {
    const failed = row.run_status === "failed";
    const mine = row.responsible_user_id === turn.person;
    return item({
      category: "source_processing_rule", id: row.id, title: clip(row.name, 300), owner: mine ? "you" : "other", owner_name: mine ? null : clip(row.responsible_name, 200) ?? null,
      project_name: row.project_id ? names.get(row.project_id) ?? null : null,
      state: row.status !== "active" ? "paused" : failed ? "failing" : "active",
      delivery: row.status !== "active" || row.trigger_type === "manual" ? "manual" : "scheduled",
      cadence: row.trigger_type === "schedule" ? clip(describeScheduleConfig(row.trigger_config_json) ?? "schedule unreadable", 160) : row.trigger_type === "items_materialized" ? "when new Source items arrive" : "started by hand",
      last_run_at: iso(row.run_at ?? row.last_fired_at), last_success_at: iso(row.success_at), next_run_at: row.status === "active" && row.trigger_type === "schedule" ? iso(row.next_run_at) : null,
      last_outcome: row.run_status === null ? null : row.run_status === "succeeded" ? "succeeded" : row.run_status === "failed" ? "failed" : row.run_status === "skipped" ? "skipped" : "running",
      last_error_code: failed ? errorCode(row.run_error, "processing_failed") : null,
      next_step: row.status !== "active" ? (row.project_id ? "Paused; a writer of its Project can resume it (schedule.set_status), and then it runs for them." : "Paused; resume it under Sources.")
        : failed ? "Its latest run failed; it runs again on the next trigger." : "Runs on its trigger.",
    });
  }) };
}

// --------------------------------------------------------------------------------------------- Personal schedules

/** The person's daily capture report (their own setting in this Space). */
export async function collectDailyCaptureReport(ctx: CollectorContext): Promise<Collected> {
  const { db, turn } = ctx;
  const { PgDailyReportSettingsRepository } = await import("../dailyReports/repository.js");
  const setting = await new PgDailyReportSettingsRepository(db).get(turn.spaceId, turn.person);
  if (!setting) return { truncated: false, items: [] };
  const task = (await db.query<{ state_json: { last_slot_outcome?: { status?: string } } | null; last_run_at: Time }>(
    `SELECT state_json,last_run_at FROM scheduler_tasks WHERE task_type='daily_capture_report' AND space_id=$1 AND user_id=$2 LIMIT 1`, [turn.spaceId, turn.person])).rows[0];
  const outcome = task?.state_json?.last_slot_outcome?.status ?? null;
  // A slot every day of which was refused (policy or the report's own refusal) did not report: a failure, not a success.
  const failed = outcome === "failed" || outcome === "error" || outcome === "refused";
  return { truncated: false, items: [item({
    category: "daily_capture_report", id: setting.id, title: "Daily capture report", owner: "you",
    state: !setting.enabled ? "off" : failed ? "failing" : "active", delivery: setting.enabled ? "scheduled" : "manual",
    cadence: clip(setting.schedule ? `triggered ${describeScheduleSpec(setting.schedule)}; reports each complete local day not yet reported` : `daily at ${setting.local_time} ${setting.timezone}`, 160), last_run_at: iso(task?.last_run_at), last_success_at: null,
    next_run_at: setting.enabled ? iso(setting.next_run_at) : null, last_outcome: outcome === null ? null : failed ? "failed" : outcome === "skipped" ? "skipped" : "succeeded",
    last_error_code: failed ? outcome === "refused" ? "daily_report_refused" : "daily_report_failed" : null,
    next_step: !setting.enabled ? "Turned off; it can be turned on in the daily report settings." : failed ? "The last report failed; the next one runs at its time." : `Last report date: ${setting.last_report_date ?? "none yet"}.`,
  })] };
}

/**
 * The person's recurring PhD opportunity searches (each its own item, id = the search's id; several may share a
 * Project, ADR 0039 §3). While PhD Application is not
 * installed or not enabled for them now (`operationPluginEnabled`, as the scan asks) each reads `off`, never `active`.
 */
export async function collectPhdSearches(ctx: CollectorContext): Promise<Collected> {
  const { db, turn } = ctx;
  // Only Projects the person still reads, decided in the query before the bound (a search of a Project they left is not
  // theirs to see); a one-Project read only that Project's searches, likewise before the bound.
  const tasks = bounded((await db.query<{ id: string; project_id: string }>(
    `SELECT t.id, t.metadata_json->>'project_id' AS project_id FROM scheduler_tasks t
       JOIN projects p ON p.space_id=t.space_id AND p.id=t.metadata_json->>'project_id' AND p.status='active' AND p.deleted_at IS NULL
      WHERE t.task_type='phd_opportunity_search' AND t.space_id=$1 AND t.user_id=$2 AND t.status<>'archived'
        AND ${projectReadAccessSql("p.space_id", "p.id", "$2")}
        AND ($4::varchar IS NULL OR p.id=$4)
      ORDER BY t.metadata_json->>'project_id',t.created_at,t.id LIMIT $3`, [turn.spaceId, turn.person, COLLECTOR_BOUND + 1, scopedProjectId(turn)])).rows);
  const [{ readPhdSearchSchedule }, { operationPackageFacts }, { operationPluginEnabled }, { phdSearchTitle }] = await Promise.all([
    import("../plugins/phdSearchSchedule.js"), import("../plugins/registry.js"), import("../plugins/operationEnablement.js"),
    import("./scheduleTargetPhd.js")]);
  // The scan runs a search only while the package is installed and enabled for its owner now (their switch, role and
  // dependencies); otherwise it searches nothing and pauses the schedule at its next time (`authority_lost`). So a
  // schedule that reads active is not active while the package is off for this person.
  const enabled = !!operationPackageFacts(ctx.config, "phd_application")
    && await operationPluginEnabled(db, "phd_application", turn.spaceId, turn.person, ctx.config);
  const names = await projectNames(db, turn, tasks.rows.map((row) => row.project_id));
  const items: MonitoringStatusItem[] = [];
  for (const { id, project_id: projectId } of tasks.rows) {
    const view = await readPhdSearchSchedule(db, projectId, turn.person, turn.spaceId, { search_id: id });
    if (!view) continue;
    if (!enabled) {
      items.push(item({
        category: "phd_opportunity_search", id, title: phdSearchTitle(view.criteria), owner: "you", project_name: names.get(projectId) ?? null,
        state: "off", delivery: "manual", cadence: view.schedule_description ?? `${view.frequency} (${view.timezone})`, last_run_at: null,
        last_success_at: iso((view.last_success as { at?: string } | null)?.at ?? null), next_run_at: null, retry_at: null, last_outcome: null,
        last_error_code: "phd_application_not_enabled",
        next_step: "Not searching: PhD Application is not enabled for this person now (turned off for them, or their role or a package it needs no longer allows it). An active schedule pauses itself at its next time; once the package is enabled again, its owner resumes it in the Project's opportunity search.",
      }));
      continue;
    }
    const success = (view.last_success as { at?: string } | null)?.at ?? null;
    const failed = view.outcome === "failed" || view.outcome === "unavailable";
    items.push(item({
      category: "phd_opportunity_search", id, title: phdSearchTitle(view.criteria), owner: "you", project_name: names.get(projectId) ?? null,
      state: view.status === "paused" ? view.auto_paused ? "needs_owner" : "paused" : failed ? "failing" : "active",
      delivery: view.status === "active" ? "scheduled" : "manual", cadence: view.schedule_description ?? `${view.frequency} (${view.timezone})`,
      last_run_at: null, last_success_at: iso(success), next_run_at: view.status === "active" ? iso(view.next_run_at as Time) : null,
      last_outcome: view.outcome === "saved" ? "succeeded" : view.outcome === "queued" ? "running" : failed ? "failed" : null,
      last_error_code: errorCode(view.failure_reason, failed ? "search_failed" : null),
      next_step: view.auto_paused ? `Paused after ${view.consecutive_failures} failed searches; its owner checks the reason in the Project's opportunity search and resumes it.`
        : view.status === "paused" ? "Paused by its owner." : failed ? "The last search failed; it runs again at the next time." : "Searches on its schedule.",
    }));
  }
  return { truncated: tasks.truncated, items };
}

/**
 * PhD application reminders: the Applications package checks each bound Project about every 10 minutes and reminds a
 * reader of due items, unless that person turned them off or snoozed them (their own preference, read through the
 * package's role as the reminder scan does). A Project without a saved preference reminds by default.
 *
 * The scan reminds only a recipient it admits (`phdRecipientAdmitted`): an active member who reads the Project and for
 * whom the package is enabled now (`operationPluginEnabled` — their own switch, their role and its dependencies). So a
 * Project the person no longer reads is not listed (decided before the bound), and one where the package is not
 * enabled for them is `off`, never `active`, and its preference is not read.
 */
export async function collectPhdReminders(ctx: CollectorContext): Promise<Collected> {
  const { db, turn, config } = ctx;
  const { operationPackageFacts } = await import("../plugins/registry.js");
  if (!operationPackageFacts(config, "phd_application")) return { truncated: false, items: [] };
  const [{ applicationRecipients }, { operationPluginEnabled }] = await Promise.all([import("../plugins/phdSearchNotices.js"), import("../plugins/operationEnablement.js")]);
  const candidates: { project_id: string }[] = [];
  for (const row of await applicationRecipients(db, scopedProjectId(turn))) {
    if (row.space_id !== turn.spaceId || row.user_id !== turn.person || !await canReadProject(db, turn.spaceId, row.project_id, turn.person)) continue;
    candidates.push(row);
    if (candidates.length > COLLECTOR_BOUND) break;
  }
  const mine = bounded(candidates);
  const enabled = await operationPluginEnabled(db, "phd_application", turn.spaceId, turn.person, config);
  const [{ withPluginDb }, { operationTransaction }, { sessionActor }, { reminderPreference }, { withTransaction }] = await Promise.all([
    import("../plugins/operationDb.js"), import("../../db/operationTransaction.js"), import("../systemActions/operations/actor.js"),
    import("../plugins/phdItemSchedule.js"), import("../../db/tx.js")]);
  const names = await projectNames(db, turn, mine.rows.map((row) => row.project_id));
  const items: MonitoringStatusItem[] = [];
  for (const row of mine.rows) {
    if (!enabled) {
      items.push(item({
        category: "phd_reminders", id: row.project_id, title: "PhD application reminders", owner: "you", project_name: names.get(row.project_id) ?? null,
        state: "off", delivery: "manual", cadence: null, last_run_at: null, last_success_at: null, next_run_at: null, retry_at: null, last_outcome: null,
        last_error_code: "phd_application_not_enabled",
        next_step: "Not sent: PhD Application is not enabled for this person now (turned off for them, or their role or a package it needs no longer allows it). Reminders resume once it is enabled for them again.",
      }));
      continue;
    }
    const preference = await withTransaction(db, async (tx) => {
      const port = operationTransaction(tx);
      try { return await withPluginDb(port.db, "phd_application", sessionActor({ spaceId: turn.spaceId, userId: turn.person }), (pdb) => reminderPreference(pdb, row.project_id)); }
      finally { port.close(); }
    });
    const off = !!preference && !preference.enabled;
    const snoozed = !off && preference?.snooze_until && new Date(preference.snooze_until).getTime() > Date.now() ? new Date(preference.snooze_until).toISOString() : null;
    items.push(item({
      category: "phd_reminders", id: row.project_id, title: "PhD application reminders", owner: "you", project_name: names.get(row.project_id) ?? null,
      state: off ? "off" : snoozed ? "paused" : "active", delivery: off || snoozed ? "manual" : "scheduled",
      cadence: `checked about every 10 min; reminds of due items (${preference?.zone ?? "UTC"})`, last_run_at: null, last_success_at: null,
      next_run_at: null, retry_at: null, last_outcome: null,
      next_step: off ? "Turned off in the Project's application reminders; turning them on there resumes them."
        : snoozed ? `Snoozed until ${snoozed}; they resume by themselves after that.` : "Reminds of due application items. When the last reminder was sent is not recorded here.",
    }));
  }
  return { truncated: mine.truncated, items };
}
