/**
 * Schedule control for Following topics (`source_goal`, `.agent/architecture/SOURCE_GOALS.md`), through the goal's own
 * commands (`source.goal.feedback` / `.pause` / `.resume` / `.check`, `sources/goals/operations.ts`): their goal lock,
 * owner and Project writer rule, Source fingerprint checks and post-commit Run stop are exactly theirs. A Project
 * topic's timing is managed by any writer of its Project (ADR 0039 §1); it keeps collecting on its owner's Source and
 * Agent within the limit the owner approved, so a faster limit, content and scope stay the owner's.
 *
 * What its owner approved when following it stays apart from when it collects (`sources/goals/cadence.ts`):
 * - the approved usage limit (`follow_json.interval_seconds`, 1 hour to 7 days) is the shortest time between automatic
 *   collections; only the owner's own follow confirmation changes it, never a conversation and never a slower rule;
 * - a new rule is any `ScheduleSpec` (an interval after each collection, several times a day, weekdays, month days,
 *   cron, a start or end, or one collection at a later time, unlike a check now) whose every gap is at least that limit:
 *   it applies at once (`source.goal.feedback` kind `schedule`), and going back up to the limit later needs no
 *   confirmation. A rule with a shorter gap is refused (`schedule_budget_confirmation_required`, the owner's follow
 *   confirmation raises the limit). After a rule's last slot nothing is due (the topic stays followed). Gaps are counted on the rule's wall clock (a daily time stays 24 h across DST); at run time a slot that
 *   would come sooner than the limit after the previous due time is delayed until the limit, never skipped, and the
 *   upcoming times show when it actually collects. A delay never passes the rule's end (exactly at it is taken): a new
 *   rule whose every remaining slot it would push past its end is refused (`schedule_invalid`), and once it does at run
 *   time nothing more is due. An interval longer than 7 days, or with an explicit anchor, is kept
 *   as a rule (the budget field holds at most 7 days and no phase).
 * - pause/resume are the goal's own (resume re-checks every Source binding; it collects at once with an elapsed
 *   interval once the limit since the last collection allows, or at the rule's next slot within its start and end; a
 *   pause stops a running collection after the commit, also when accepted on the person's own card). A topic that is
 *   not active yet is refused here, so a resume never needs the activation's post-commit step;
 * - run now is the goal's manual check; its automatic cadence does not move.
 */
import { randomUUID } from "node:crypto";
import type { ScheduleControlResult, ScheduleSpec } from "@rainver/protocol";
import { authorizeDomainCommand, runDomainCommand } from "./scheduleTargetCommand.js";
import { ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext, type ScheduleTargetInput, type ScheduleTargetOperation } from "./scheduleTargetTypes.js";
import { goalVisibleSql } from "../sources/goals/itemVisibility.js";
import { canWriteProject } from "../projects/access.js";
import { InvalidScheduleError, normalizeScheduleSpec } from "../scheduler/scheduleSpec.js";
import { approvedIntervalSeconds, describeGoalCadence, elapsedIntervalSeconds, goalScheduleRule, nextGoalCollection, shortestGapSeconds, upcomingGoalCollections } from "../sources/goals/cadence.js";

type Goal = { id: string; owner_user_id: string; project_id: string | null; status: string; active_version_id: string | null;
  budget_json: { interval_seconds: number }; follow_json: { interval_seconds?: number } | null; compatibility_json: Record<string, unknown> | null;
  manual: boolean; next_run_at: Date | string | null; last_run_at: Date | string | null; task_status: string | null };

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such Following topic this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");

async function readable(ctx: ScheduleTargetContext, id: string): Promise<Goal> {
  const row = (await ctx.db.query<Goal>(
    `SELECT g.id,g.owner_user_id,g.project_id,g.status,g.active_version_id,g.budget_json,g.follow_json,g.compatibility_json,
            COALESCE(g.compatibility_json->>'execution_mode','')='manual' AS manual,t.next_run_at,t.last_run_at,t.status AS task_status
       FROM source_goals g LEFT JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=g.id
      WHERE g.id=$1 AND g.space_id=$2 AND ${goalVisibleSql("g", "$3")}`, [id, ctx.turn.spaceId, ctx.turn.person])).rows[0];
  if (!row) throw notFound();
  // Where others read, only this conversation's own Project's topics (every reader already sees them).
  if (ctx.turn.audience === "project_shared" && row.project_id !== ctx.turn.projectId) throw notFound();
  // A Project topic's timing is the Project's (ADR 0039 §1): any writer of its Project, within the owner's approved limit.
  if (row.owner_user_id !== ctx.turn.person && !(row.project_id && await canWriteProject(ctx.db, ctx.turn.spaceId, row.project_id, ctx.turn.person))) {
    throw new ScheduleTargetRefusal(409, "schedule_not_permitted", row.project_id
      ? "Only a writer of this topic's Project changes, pauses or runs it; ask one of them."
      : "Only this topic's owner changes when it collects; ask them.");
  }
  return row;
}

const hours = (seconds: number) => seconds % 3600 === 0 ? `${seconds / 3600} hour(s)` : `${Math.round(seconds / 60)} minutes`;

function result(goal: Goal, explanation: string, runRequest: ScheduleControlResult["run_request"] = null): ScheduleControlResult {
  const running = goal.status === "running";
  const next = running && goal.next_run_at ? new Date(goal.next_run_at) : null;
  return {
    ok: true, category: "source_goal", id: goal.id, title: null, status: running ? "active" : goal.status,
    schedule_description: describeGoalCadence(goal).slice(0, 400),
    next_run_at: next ? next.toISOString() : null,
    upcoming: upcomingGoalCollections(goal, next, 5).map((d) => d.toISOString()),
    run_request: runRequest, explanation: explanation.slice(0, 1200),
  };
}

/** The rule asked for (normalized by the shared slot engine), or the concrete reason it cannot be this topic's cadence. */
function requestedRule(goal: Goal, input: ScheduleTargetInput): ScheduleSpec {
  let spec: ScheduleSpec;
  try { spec = normalizeScheduleSpec(input.schedule); } catch (error) {
    if (error instanceof InvalidScheduleError) throw new ScheduleTargetRefusal(422, "schedule_invalid", error.message);
    throw error;
  }
  const approved = approvedIntervalSeconds(goal);
  if (shortestGapSeconds(spec) < approved) {
    throw new ScheduleTargetRefusal(409, "schedule_budget_confirmation_required", `Its owner approved collecting at most once every ${hours(approved)} when following it (its usage limit); this rule has a shorter gap. Only the owner's own follow confirmation raises that limit (Sources → Following → its topic), never a conversation. A rule whose every gap is at least ${hours(approved)}, a pause or one check now can be done here.`);
  }
  // Within its gaps, yet every slot it has left would be delayed by the limit past its end: it would never collect.
  const last = goal.last_run_at ? new Date(goal.last_run_at) : null;
  if (elapsedIntervalSeconds(spec, input.schedule) === null && last && !nextGoalCollection({ ...goal, compatibility_json: { ...(goal.compatibility_json ?? {}), schedule: spec } }, last)) {
    const end = "ends_at" in spec && spec.ends_at ? spec.ends_at : null;
    throw new ScheduleTargetRefusal(422, "schedule_invalid", `This rule would never collect: its last collection was due at ${last.toISOString()} and its owner approved at most once every ${hours(approved)}, so the next cannot come before ${new Date(last.getTime() + approved * 1000).toISOString()}${end ? `, after this rule's end (${end})` : ""}. Choose a later end (or none), or check it once now.`);
  }
  return spec;
}

/** Already its cadence: the same elapsed interval with no rule, or the same rule (an interval's anchor aside). */
function unchanged(goal: Goal, spec: ScheduleSpec, input: ScheduleTargetInput): boolean {
  const current = goalScheduleRule(goal);
  const elapsed = elapsedIntervalSeconds(spec, input.schedule);
  if (elapsed !== null) return !current && elapsed === goal.budget_json.interval_seconds;
  if (!current) return false;
  if (spec.kind === "interval" && current.kind === "interval" && !(input.schedule as { anchor_at?: string }).anchor_at) {
    const { anchor_at: _a, ...a } = current;
    const { anchor_at: _b, ...b } = spec;
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return JSON.stringify(current) === JSON.stringify(spec);
}

function command(goal: Goal, op: ScheduleTargetOperation, input: ScheduleTargetInput, spec?: ScheduleSpec) {
  if (op === "schedule.run_now") return { id: "source.goal.check" as const, body: { goal_id: goal.id, expected_version_id: goal.active_version_id } };
  if (op === "schedule.set_status") return input.status === "paused"
    ? { id: "source.goal.pause" as const, body: { goal_id: goal.id } }
    : { id: "source.goal.resume" as const, body: { goal_id: goal.id, version_id: goal.active_version_id } };
  // The rule as asked: the goal's feedback normalizes it itself and sees whether an interval's anchor was given.
  return { id: "source.goal.feedback" as const, body: { goal_id: goal.id, kind: "schedule", schedule: input.schedule ?? spec, idempotency_key: randomUUID() } };
}

const same = (goal: Goal, input: ScheduleTargetInput) => (input.status === "paused") === (goal.status === "paused");

export const sourceGoalScheduleTarget: ScheduleTargetAdapter = {
  shared: true,
  async address(ctx, id) { await readable(ctx, id); },
  async prepare(ctx, id, op, input) {
    const goal = await readable(ctx, id);
    if (goal.manual) throw new ScheduleTargetRefusal(422, "schedule_not_supported", "This topic is followed manually: it collects only when checked, so it has no cadence to change, pause or run on. Its owner switches it to automatic collection under Sources → Following.");
    if (!goal.active_version_id) throw new ScheduleTargetRefusal(409, "schedule_not_ready", "This topic is not being followed yet: its owner finishes setting it up under Sources → Following.");
    if (op === "schedule.set_status" && same(goal, input)) return;
    if (op === "schedule.run_now" && goal.status !== "running") throw new ScheduleTargetRefusal(409, "schedule_paused", "This topic is paused; resume it before checking it.");
    if (op === "schedule.update") {
      const spec = requestedRule(goal, input);
      if (unchanged(goal, spec, input)) return;
      const c = command(goal, op, input, spec);
      await authorizeDomainCommand(ctx, c.id, c.body, notFound);
      return;
    }
    const c = command(goal, op, input);
    await authorizeDomainCommand(ctx, c.id, c.body, notFound);
  },
  async execute(ctx, id, op, input) {
    const goal = await readable(ctx, id);
    if (op === "schedule.set_status" && same(goal, input)) return result(goal, `Already ${input.status}; nothing changed.`);
    if (op === "schedule.update") {
      const spec = requestedRule(goal, input);
      if (unchanged(goal, spec, input)) return result(goal, "That is already when it collects; nothing changed.");
      const c = command(goal, op, input, spec);
      await runDomainCommand(ctx, c.id, c.body, notFound);
      const after = await readable(ctx, id);
      const last = spec.kind === "once" || ("ends_at" in spec && !!spec.ends_at);
      return result(after, `It now collects ${describeGoalCadence(after)}${after.status === "running" ? "" : " once it is resumed"}.${last ? " After its last collection nothing more is due: it stays followed with no automatic collection until a new rule or a check now." : ""} The usage limit its owner approved (at most once every ${hours(approvedIntervalSeconds(after))}) is unchanged: a later rule may go back up to it without a new confirmation, and only the owner's follow confirmation raises it.`);
    }
    const c = command(goal, op, input);
    const out = await runDomainCommand<{ status?: string; job_id?: string }>(ctx, c.id, c.body, notFound);
    if (op === "schedule.run_now") {
      return result(await readable(ctx, id), out.status === "in_progress" ? "A collection is already running; no second one was queued. Its automatic cadence is unchanged."
        : "Queued one collection now. Its automatic cadence is unchanged.", { job_id: out.job_id ?? null, status: out.status ?? "queued" });
    }
    const now = await readable(ctx, id);
    // A rule that ended (or whose remaining slots the limit pushes past its end) leaves nothing due after a resume.
    const nothingDue = now.status === "running" && !now.next_run_at && !!goalScheduleRule(now);
    return result(now, input.status === "paused"
      ? "Paused: it collects nothing until it is resumed; a collection already running is stopped."
      : nothingDue ? "Resumed: its Sources were checked again, but its rule has no collection left (its end has passed, or the approved usage limit since the last collection reaches past it), so nothing automatic is due; set a new rule or check it now."
      : "Resumed: its Sources were checked again; it collects at the next time shown (at once when its approved limit since the last collection allows, otherwise when it does, or at its rule's next slot), then on its cadence.");
  },
  async afterCommit(config, output, actor) {
    if (output.status !== "paused") return;
    // The goal command's own post-commit step: stop the Runs whose cancellation the pause committed.
    const { sourceGoalRegistrations } = await import("../sources/goals/operations.js");
    const { SOURCE_GOAL_OPERATION_IDS } = await import("@rainver/protocol");
    const pause = sourceGoalRegistrations(config, new Map())[SOURCE_GOAL_OPERATION_IDS.indexOf("source.goal.pause")]!;
    await pause.afterCommit?.({ id: output.id, space_id: actor.space_id }, actor);
  },
};
