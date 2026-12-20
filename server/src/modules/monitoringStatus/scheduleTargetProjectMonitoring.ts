/**
 * Schedule control for Project information monitoring (`project_monitoring`, id = the monitoring; ADR 0039 §3: a
 * Project may keep several, each with its own rule, pause and runs, and a Project id still names its only one), through the Project
 * monitoring module's own paths (`projects/monitoring/`, PROJECTS.md "Confirmed information monitoring schedule"):
 *
 * - When it collects is any `ScheduleSpec` (every N minutes, several times a day, weekdays, month days, cron, a start
 *   or end, or one collection at a later time, unlike a check now) stored as the configuration's `schedule.collection`,
 *   in the zone the rule names; after its last slot nothing is due (the monitoring stays on). The rule's zone is its
 *   own: the Project's day boundary (`timezone`: local days, daily totals, digest) is shared by the Project's
 *   monitorings and never moves with a rule. A one-time time given without a zone is read in the current rule's zone
 *   (else the Project's day zone). Every slot is one collection, separate from the
 *   Project digest, which still recommends from each complete local day at its `digest_time`. On a monitoring that
 *   already collects automatically, a new rule in any zone (same digest time) is the Project's to set: any writer
 *   changes it at once through `project.monitoring.details.update`, within the approved Source, scope and limits, and
 *   becomes the person its collections run as (ADR 0039 §1); beyond the Source owner's offer that command asks the
 *   owner instead and the result is waiting (`owner_request`), the same for a resume. Otherwise (turning automatic collection on, or another
 *   digest time) it takes effect only through the Project owner's approval of a new monitoring configuration, so it drafts that proposal through
 *   `ProjectMonitoringService.propose` (the card shows the new and the current timing) and is reported as waiting:
 *   nothing changes until it is accepted, and the current schedule keeps running. A writer who cannot approve it gets
 *   the card placed in the Project for its owner (`reviewPlacement`), never linked to their private chat or Room;
 *   without anyone who could approve it, nothing is drafted and the pending proposal stays. Its Source, scope, limits, relevance
 *   rule and approved history stay; a paused monitoring stays paused.
 * - Pause/resume is `project.monitoring.state.update` (a Project writer; a resume keeps a due slot only while its
 *   dispatch window is open, otherwise the rule's next slot from now, or nothing due after its last).
 * - Run now is `project.monitoring.run.start` (a check run under the active version); its next slot does not move.
 */
import { randomUUID } from "node:crypto";
import type { ProjectMonitoringConfig, ScheduleControlResult, ScheduleSpec } from "@rainver/protocol";
import { canWriteProject } from "../projects/access.js";
import { normalizeScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { describeMonitoringSchedule, monitoringRule } from "../sources/monitoring/schedule.js";
import { authorizeDomainCommand, domainStep, runDomainCommand } from "./scheduleTargetCommand.js";
import { ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext, type ScheduleTargetInput } from "./scheduleTargetTypes.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";

type Row = { id: string; project_id: string; paused: number; version_id: string; config_json: ProjectMonitoringConfig; config_hash: string; rule_id: string | null; next_run_at: Date | string | null };

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such Project monitoring this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");
/** The Information Digest default delivery time, for a monitoring confirmed without a schedule. */
const DEFAULT_DIGEST_TIME = "07:00";

/**
 * The confirmed monitoring `id` names: a monitoring id, or a Project id while that Project keeps exactly one confirmed
 * monitoring (with several, a Project id is refused with the ids to choose from, never the first of them).
 */
async function readable(ctx: ScheduleTargetContext, id: string): Promise<Row> {
  const rows = (await ctx.db.query<Row>(
    `SELECT m.id,m.project_id,m.paused,v.id AS version_id,v.config_json,v.config_hash,v.rule_id,t.next_run_at
       FROM project_information_monitorings m JOIN projects p ON p.id=m.project_id AND p.space_id=m.space_id
       JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id
       LEFT JOIN scheduler_tasks t ON t.task_type='project_information_monitoring' AND t.task_key=m.id AND t.space_id=m.space_id
      WHERE (m.id=$1 OR m.project_id=$1) AND m.space_id=$2 AND p.status='active' AND p.deleted_at IS NULL AND ${projectReadAccessSql("p.space_id", "p.id", "$3")}
      ORDER BY m.created_at,m.id`,
    [id, ctx.turn.spaceId, ctx.turn.person])).rows;
  const own = rows.find((candidate) => candidate.id === id);
  if (!own && rows.length > 1) {
    throw new ScheduleTargetRefusal(409, "schedule_target_ambiguous", `This Project has ${rows.length} monitorings; ask the person which one and pass its id (${rows.slice(0, 10).map((candidate) => candidate.id).join(", ")}) from monitoring.status.list.`);
  }
  const row = own ?? rows[0];
  if (!row || (ctx.turn.audience === "project_shared" && row.project_id !== ctx.turn.projectId)) throw notFound();
  if (!await canWriteProject(ctx.db, ctx.turn.spaceId, row.project_id, ctx.turn.person)) {
    throw new ScheduleTargetRefusal(409, "schedule_not_permitted", "Only a writer of this Project changes, pauses or runs its monitoring.");
  }
  return row;
}

function result(row: Row, explanation: string, extra: Partial<ScheduleControlResult> = {}): ScheduleControlResult {
  const rule = monitoringRule(row.config_json);
  const active = !row.paused && !!rule;
  // Upcoming times follow its due slot (none once a rule's last slot has been collected).
  const next = active && row.next_run_at ? new Date(row.next_run_at) : null;
  return {
    ok: true, category: "project_monitoring", id: row.id, title: "Project information monitoring", status: row.paused ? "paused" : "active",
    schedule_description: describeMonitoringSchedule(row.config_json).slice(0, 400),
    next_run_at: next ? next.toISOString() : null,
    upcoming: next ? [next, ...upcomingScheduleSlots(rule!, next, 4)].map((d) => d.toISOString()) : [],
    run_request: null, ...extra, explanation: explanation.slice(0, 1200),
  };
}

/** Equal rules, where an interval asked for without an anchor matches the stored one of the same step. */
function sameRule(current: ScheduleSpec | null, next: ScheduleSpec, asked: ScheduleSpec): boolean {
  if (!current) return false;
  if (next.kind === "interval" && current.kind === "interval" && !(asked as { anchor_at?: string }).anchor_at) {
    const { anchor_at: _a, ...a } = current;
    const { anchor_at: _b, ...b } = next;
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return JSON.stringify(current) === JSON.stringify(next);
}

/** The configuration a requested rule gives (normalized by the shared slot engine), or the concrete reason it cannot. */
function requestedConfig(row: Row, input: ScheduleTargetInput): { config: ProjectMonitoringConfig; unchanged: boolean } {
  const cfg = row.config_json;
  // The rule keeps the zone it names (Tokyo time for one monitoring, New York time for another); the Project's day
  // boundary (`cfg.timezone`: its local days, daily totals and digest) never moves with it. A one-time time asked for
  // without a zone is read in the current rule's zone, else the Project's day zone. An interval without one keeps it as before.
  const ruleZone = (cfg.schedule?.collection && "timezone" in cfg.schedule.collection && cfg.schedule.collection.timezone) || cfg.timezone;
  const asked = input.schedule as { kind?: unknown; timezone?: unknown } | undefined;
  const zoned = asked && typeof asked === "object" && asked.kind === "once" && !asked.timezone
    ? { ...asked, timezone: ruleZone } : input.schedule;
  const spec: ScheduleSpec = normalizeScheduleSpec(zoned);
  const current = cfg.schedule ?? null;
  const config: ProjectMonitoringConfig = {
    ...cfg,
    schedule: {
      recent_window_candidates: current?.recent_window_candidates ?? cfg.daily.candidates,
      digest_time: current?.digest_time ?? DEFAULT_DIGEST_TIME,
      collection: spec,
    },
  };
  return { config, unchanged: sameRule(monitoringRule(cfg), spec, input.schedule!) };
}

/**
 * A new timing the Project's writers set in place (ADR 0039 §1): the monitoring already collects automatically, and
 * only its collection rule changes (in whatever zone it names), with the same digest time and the Project's day
 * boundary unchanged. Anything else drafts the owner's approval.
 */
function inPlace(row: Row, config: ProjectMonitoringConfig): boolean {
  const current = row.config_json.schedule;
  return !!current && !!row.rule_id && config.timezone === row.config_json.timezone && config.schedule?.digest_time === current.digest_time;
}
// Every command names the monitoring through its active version (each version belongs to one monitoring).
const scheduleBody = (row: Row, config: ProjectMonitoringConfig) => ({ project_id: row.project_id, expected_version_id: row.version_id, schedule: config.schedule! });

const stateBody = (row: Row, paused: boolean) => ({ project_id: row.project_id, expected_version_id: row.version_id, paused });
const runBody = (row: Row) => ({ project_id: row.project_id, version_id: row.version_id, config_hash: row.config_hash, idempotency_key: `schedule:${randomUUID()}`, kind: "check" as const });

export const projectMonitoringScheduleTarget: ScheduleTargetAdapter = {
  // Project monitoring is shown to every Project reader; changes need a Project writer (and the owner's approval for a rule).
  shared: true,
  async address(ctx, id) { await readable(ctx, id); },
  async prepare(ctx, id, op, input) {
    const row = await readable(ctx, id);
    if (op === "schedule.update") {
      const { config, unchanged } = requestedConfig(row, input);
      if (unchanged) return;
      if (inPlace(row, config)) { await authorizeDomainCommand(ctx, "project.monitoring.details.update", scheduleBody(row, config), notFound); return; }
      await assertDrafter(ctx, row);
      return;
    }
    if (op === "schedule.set_status") {
      if ((input.status === "paused") === !!row.paused) return;
      await authorizeDomainCommand(ctx, "project.monitoring.state.update", stateBody(row, input.status === "paused"), notFound);
      return;
    }
    if (row.paused) throw new ScheduleTargetRefusal(409, "schedule_paused", "This monitoring is paused; resume it before running it.");
    await authorizeDomainCommand(ctx, "project.monitoring.run.start", runBody(row), notFound);
  },
  async execute(ctx, id, op, input) {
    const row = await readable(ctx, id);
    if (op === "schedule.update") {
      const { config, unchanged } = requestedConfig(row, input);
      if (unchanged || !inPlace(row, config)) return draftProposal(ctx, row, input);
      const changed = await runDomainCommand<OwnerRequested>(ctx, "project.monitoring.details.update", scheduleBody(row, config), notFound);
      if (changed.state === "requested") return waiting(row, changed);
      return result(await readable(ctx, row.id),
        `Changed in place: it now ${describeMonitoringSchedule(config)}. Its Source, scope, limits and relevance rule are unchanged, so no new approval was needed; the scheduled collections now run as the person who changed it.${row.paused ? " It stays paused." : ""}${lastSlot(config) ? " After its last collection nothing more is due until a new rule or a check now." : ""}`);
    }
    if (op === "schedule.set_status") {
      const paused = input.status === "paused";
      if (paused === !!row.paused) return result(row, `Already ${input.status}; nothing changed.`);
      const changed = await runDomainCommand<OwnerRequested>(ctx, "project.monitoring.state.update", stateBody(row, paused), notFound);
      if (changed.state === "requested") return waiting(row, changed);
      return result(await readable(ctx, row.id), paused ? "Paused: no collection runs until it is resumed." : "Resumed: it collects on its rule (its original due slot is kept).");
    }
    const out = await runDomainCommand<{ id: string }>(ctx, "project.monitoring.run.start", runBody(row), notFound);
    return result(await readable(ctx, row.id), "Started one monitoring check now under its confirmed configuration and limits. Its next scheduled collection is unchanged.",
      { run_request: { job_id: out.id ?? null, status: "started" } });
  },
};

/**
 * A new monitoring configuration is drafted by someone who manages its Source (its owner, or a Space owner/admin), or
 * by a writer of the Source's Project who reads it in full: within its owner's offer for Project monitoring it is
 * drafted, beyond it the owner is asked first (ADR 0039 §2; the same check the draft runs). Anyone else is told so
 * here, before anything is drafted, instead of a not-found; the pending proposal stays.
 */
async function assertDrafter(ctx: ScheduleTargetContext, row: Row): Promise<void> {
  const [{ sourceWorkAuthority }, { PROJECT_MONITORING_OUTPUTS }] = await Promise.all([import("../projectResources/sourceWork.js"), import("@rainver/protocol")]);
  try {
    await sourceWorkAuthority(ctx.db, { spaceId: ctx.turn.spaceId, userId: ctx.turn.person }, {
      channelId: row.config_json.source_channel_id, projectId: row.project_id, purpose: "project_monitoring", subjectId: row.id, outputs: PROJECT_MONITORING_OUTPUTS });
  } catch {
    throw new ScheduleTargetRefusal(409, "schedule_source_owner_required", "Only the owner of this monitoring's Source (or a Space owner or admin), or a writer of its Project the owner shares it with, can draft a new collection time for the Project owner to approve. The person can ask them; meanwhile they can pause it or run one check now. Nothing was changed and any pending approval stays.");
  }
}

type OwnerRequested = { state?: "requested"; request_id?: string; explanation?: string };

/**
 * An in-place change or a resume makes this person the one its collections run as; beyond the Source owner's offer the
 * command changed nothing and asked the owner (ADR 0039 §2), which is reported as waiting, never as done.
 */
function waiting(row: Row, requested: OwnerRequested): ScheduleControlResult {
  return result(row, `Waiting for the Source owner: nothing changed yet, and it keeps its current timing and state. ${requested.explanation ?? ""}`,
    { owner_request: { request_id: requested.request_id!, status: "pending" } });
}

/** A rule with a last slot (one-time, or with an end). */
function lastSlot(config: ProjectMonitoringConfig): boolean {
  const rule = config.schedule?.collection;
  return !!rule && (rule.kind === "once" || ("ends_at" in rule && !!rule.ends_at));
}

async function draftProposal(ctx: ScheduleTargetContext, row: Row, input: ScheduleTargetInput): Promise<ScheduleControlResult> {
  const { config, unchanged } = requestedConfig(row, input);
  if (unchanged) return result(row, "That is already when it collects; nothing needs approving.");
  await assertDrafter(ctx, row);
  const run = (await ctx.db.query<{ visibility: string | null; agent_id: string | null }>("SELECT visibility,agent_id FROM runs WHERE id=$1 AND space_id=$2", [ctx.actor.run_id, ctx.turn.spaceId])).rows[0];
  const [{ ProjectMonitoringService }, { runVisibility }] = await Promise.all([import("../projects/monitoring/service.js"), import("../runs/runInputEnvelope.js")]);
  const drafted = await domainStep(() => new ProjectMonitoringService(ctx.db, ctx.config).propose(
    { spaceId: ctx.turn.spaceId, userId: ctx.turn.person }, row.project_id,
    { monitoring_id: row.id, expected_active_version_id: row.version_id, idempotency_key: `schedule:${randomUUID()}`, config },
    { agentId: run?.agent_id ?? ctx.actor.agent_id ?? null, runId: ctx.actor.run_id ?? null, visibility: runVisibility(run?.visibility), proposalKind: "scope" }), notFound) as { proposal: { id: unknown; status?: unknown } | null; in_conversation?: boolean; resource_request?: { request_id: string } };
  // Beyond the Source owner's offer: nothing is drafted until they approve this person's request (ADR 0039 §2).
  if (!drafted.proposal) return result(row,
    `Nothing was drafted yet: this monitoring's Source is another member's and their offer to this Project does not cover this change. Asked them first; once they approve, it is drafted as this person's for the Project owner's approval. Until then the current timing (${describeMonitoringSchedule(row.config_json)}) keeps running; declined or unanswered within 7 days, nothing changes.`);
  // Drafted by someone who cannot approve it, it is placed in the Project (unlinked from this conversation) for its owner.
  const where = drafted.in_conversation === false
    ? " It waits for the Project owner on the Project's proposals (only the requested timing is shown there, nothing of this conversation); it is not a card here, so tell the person the owner has to accept it."
    : "";
  return result(row,
    `Drafted the Project owner's approval: it would ${describeMonitoringSchedule(config)}.${where} Nothing has changed yet: the current timing (${describeMonitoringSchedule(row.config_json)}) keeps running until it is accepted; declining changes nothing. Each slot is one collection that continues from where the previous one stopped; the daily limits still bound all of a local day's collections together. Its Source, scope, limits, relevance rule and approved history stay${row.paused ? ", and it stays paused" : ""}.${lastSlot(config) ? " After its last collection nothing more is due: monitoring stays on with no automatic collection until a new rule or a check now; accepted after that time, it has nothing due." : ""}`,
    { confirmation: { proposal_id: String(drafted.proposal.id), status: typeof drafted.proposal.status === "string" ? drafted.proposal.status : "pending" } });
}
