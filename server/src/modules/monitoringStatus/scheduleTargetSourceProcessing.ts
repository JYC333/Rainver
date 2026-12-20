/**
 * Schedule control for Source processing rules: the steps of the `source.processing.rule.update` and
 * `source.processing.rule.dispatch` commands (`sources/sourceProcessingOperations.ts`) run inside this operation's
 * transaction, so the managed-Source rule, Project writer authority, monitor-parent and rule locks, Agent visibility and
 * the rule's fingerprinted manual dispatch are exactly theirs.
 *
 * - A new rule replaces the stored trigger rule in place (`trigger_config_json.schedule`, a legacy `cron` removed);
 *   the rule is not paused and its cursor, actions and run history stay. A manual or new-item rule given a time rule
 *   runs on that rule from then on (the note says so).
 * - Run now queues one manual dispatch; the next scheduled slot does not move.
 * - A change or resume beyond the Source owner's offer changes nothing: the command asks the owner, and the result says
 *   it is waiting (`owner_request`), never that it changed.
 * - A change or resume makes this person the one it runs for (ADR 0039 §1), so it runs with an Agent they may use
 *   (`takeoverAgent`): the one they name, else its own when they may use it, else the system Source processing Agent,
 *   said in the result. The choice is part of the change, so a request to the owner freezes it and approval rechecks it
 *   for the requester. Another person's private Agent is never used, named or kept. A pause hands nothing over and takes
 *   no Agent; run now uses the rule's Agent for this person and is refused, with the way on, when they may not use it.
 */
import type { ScheduleControlResult } from "@rainver/protocol";
import { describeScheduleConfig } from "../automations/schedule.js";
import { scheduleSpecFromConfig, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { canReadAgent } from "../agents/agentAccess.js";
import { channelAdmitsReader, processingProjectReadable, type SourcePostProcessingRuleOut } from "../sources/postProcessing/repository.js";
import { SourceProcessingInputError } from "../sources/postProcessing/commandErrors.js";
import {
  ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext, type ScheduleTargetInput, type ScheduleTargetOperation,
} from "./scheduleTargetTypes.js";

type Rule = { id: string; source_channel_id: string; agent_id: string; status: string; trigger_type: string; trigger_config_json: Record<string, unknown> | null };
/** The Agent a change or resume sets: an id, null for the system Source processing Agent, undefined to keep its own. */
type Takeover = { agentId: string | null | undefined; note: string };

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such Source processing rule this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");

/**
 * A rule this turn may address, as `monitoring.status.list` lists it: in the person's own conversation their own rules
 * and their Projects' rules on those Projects' own Sources; where others read, only this Project's rules on its own
 * Sources (ADR 0039 §1). Whether they may change, resume or run it is the Source command's own decision (its manager,
 * or within the owner's offer for its actions); a change or resume makes them the person it runs for.
 */
async function readable(ctx: ScheduleTargetContext, id: string): Promise<Rule> {
  const row = (await ctx.db.query<Rule>(
    `SELECT r.id,r.source_channel_id,r.agent_id,r.status,r.trigger_type,r.trigger_config_json FROM source_post_processing_rules r
       JOIN source_channels ch ON ch.id=r.source_channel_id AND ch.space_id=r.space_id
       JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id
      WHERE r.id=$1 AND r.space_id=$3 AND r.status<>'archived'
        AND ${channelAdmitsReader("r", "$2")} AND ${processingProjectReadable("r", "$2")}
        AND CASE WHEN $4::varchar IS NULL
              THEN (r.responsible_user_id=$2 OR r.created_by_user_id=$2 OR (r.project_id IS NOT NULL AND sc.project_id=r.project_id))
              ELSE (r.project_id=$4 AND sc.project_id=$4) END`,
    [id, ctx.turn.person, ctx.turn.spaceId, ctx.turn.audience === "project_shared" ? ctx.turn.projectId : null])).rows[0];
  if (!row) throw notFound();
  return row;
}

/** May this person run work with this Agent (active, and theirs to use)? Asked the same way for any id, so nothing is revealed. */
async function agentUsable(ctx: ScheduleTargetContext, agentId: string): Promise<boolean> {
  const active = (await ctx.db.query("SELECT 1 FROM agents WHERE space_id=$1 AND id=$2 AND status='active'", [ctx.turn.spaceId, agentId])).rows[0];
  return !!active && await canReadAgent(ctx.db, { spaceId: ctx.turn.spaceId, userId: ctx.turn.person }, agentId);
}

/**
 * The Agent a change or resume runs the rule with from then on, for this person. A pause or a run now sets none (null
 * result); a pause naming one is refused, since it hands nothing over.
 */
async function takeoverAgent(ctx: ScheduleTargetContext, rule: Rule, op: ScheduleTargetOperation, input: ScheduleTargetInput): Promise<Takeover | null> {
  const stops = op === "schedule.set_status" && input.status === "paused";
  if (op === "schedule.run_now" || stops) {
    if (input.agent_id !== undefined) throw new ScheduleTargetRefusal(422, "schedule_invalid", "A pause keeps the Agent and the person the rule runs for; an Agent is chosen only when changing or resuming it. Call again without agent_id.");
    return null;
  }
  if (input.agent_id === null) return { agentId: null, note: " It runs with the system Source processing Agent from this change on, as asked." };
  if (input.agent_id !== undefined) {
    if (!await agentUsable(ctx, input.agent_id)) throw new ScheduleTargetRefusal(409, "schedule_agent_unusable", "That Agent is not one this person may use, or it is not active, so nothing changed. Name an Agent of theirs (for example this conversation's Agent), pass agent_id null for the system Source processing Agent, or omit agent_id.");
    return { agentId: input.agent_id, note: " It runs with the Agent this person chose from this change on." };
  }
  if (await agentUsable(ctx, rule.agent_id)) return { agentId: undefined, note: "" };
  return { agentId: null, note: " Its Agent is not one this person may use, so the system Source processing Agent runs it from this change on; to use one of their own Agents instead, change it again with agent_id." };
}

function commandInput(rule: Rule, op: ScheduleTargetOperation, input: ScheduleTargetInput, takeover: Takeover | null) {
  if (op === "schedule.run_now") return { id: "source.processing.rule.dispatch" as const, body: { source_channel_id: rule.source_channel_id, rule_id: rule.id, mode: "run" } };
  const agent = takeover && takeover.agentId !== undefined ? { agent_id: takeover.agentId } : {};
  if (op === "schedule.set_status") return { id: "source.processing.rule.update" as const, body: { source_channel_id: rule.source_channel_id, rule_id: rule.id, changes: { status: input.status, ...agent } } };
  // Only a rule that already runs on a clock keeps its other trigger keys; a legacy cron goes with the new rule.
  const { cron: _legacy, ...kept } = rule.trigger_type === "schedule" ? rule.trigger_config_json ?? {} : {};
  return { id: "source.processing.rule.update" as const, body: { source_channel_id: rule.source_channel_id, rule_id: rule.id, changes: {
    ...(rule.trigger_type !== "schedule" ? { trigger_type: "schedule" } : {}),
    trigger_config_json: { ...kept, schedule: input.schedule },
    ...agent,
  } } };
}

/**
 * Setting the status it already has changes nothing, unless it names an Agent: an active rule "resumed" with one is taken
 * over with it, and a pause naming one is refused (`takeoverAgent`).
 */
const unchanged = (rule: Rule, op: ScheduleTargetOperation, input: ScheduleTargetInput) =>
  op === "schedule.set_status" && input.status === rule.status && input.agent_id === undefined;

/** Run now is for this person with the rule's own Agent: refused, with the way on, when they may not use it. */
async function assertRunnable(ctx: ScheduleTargetContext, rule: Rule) {
  if (!await agentUsable(ctx, rule.agent_id)) throw new ScheduleTargetRefusal(409, "schedule_agent_unusable", "This rule runs with an Agent this person may not use, so it cannot run for them now and nothing was queued. Take it over first with schedule.update (or schedule.set_status active when paused), which switches it to an Agent they may use and makes them the person it runs for, then run it; or ask the person it runs for.");
}

/** Run one step of the Source command, translating its refusals into ones the Agent can relay. */
async function step<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SourceProcessingInputError) throw new ScheduleTargetRefusal(422, "schedule_invalid", error.message);
    throw error;
  }
}

async function authorizeCommand(ctx: ScheduleTargetContext, command: ReturnType<typeof commandInput>) {
  const steps = ctx.commands.get(command.id)!;
  const scope = await step(() => steps.resolve(ctx.db, command.body, ctx.actor));
  await step(() => steps.authorize(ctx.db, command.body, ctx.actor, scope));
}

function result(rule: SourcePostProcessingRuleOut | Rule & { name?: string; next_run_at?: string | null }, note: string, runRequest: ScheduleControlResult["run_request"] = null): ScheduleControlResult {
  const scheduled = rule.trigger_type === "schedule";
  const config = (rule.trigger_config_json ?? null) as Record<string, unknown> | null;
  let spec = null;
  try { spec = scheduled ? scheduleSpecFromConfig(config) : null; } catch { spec = null; }
  const active = rule.status === "active";
  return {
    ok: true, category: "source_processing_rule", id: rule.id, title: ("name" in rule && rule.name ? rule.name : "").slice(0, 300) || null, status: rule.status,
    schedule_description: scheduled ? (describeScheduleConfig(config) ?? "schedule unreadable").slice(0, 400)
      : rule.trigger_type === "items_materialized" ? "runs when new Source items arrive" : "runs only when started",
    next_run_at: active && scheduled ? rule.next_run_at ?? null : null,
    upcoming: spec && active ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : [],
    run_request: runRequest,
    explanation: note.slice(0, 1200),
  };
}

export const sourceProcessingScheduleTarget: ScheduleTargetAdapter = {
  shared: true,
  takesAgent: true,
  async address(ctx, id) { await readable(ctx, id); },
  async prepare(ctx, id, op, input) {
    const rule = await readable(ctx, id);
    if (unchanged(rule, op, input)) return;
    if (op === "schedule.run_now" && rule.status !== "active") throw new ScheduleTargetRefusal(409, "schedule_paused", "This processing rule is paused; resume it before running it.");
    if (op === "schedule.run_now") await assertRunnable(ctx, rule);
    await authorizeCommand(ctx, commandInput(rule, op, input, await takeoverAgent(ctx, rule, op, input)));
  },
  async execute(ctx, id, op, input) {
    const rule = await readable(ctx, id);
    if (unchanged(rule, op, input)) return result(rule, `Already ${rule.status}; nothing changed.`);
    const takeover = await takeoverAgent(ctx, rule, op, input);
    const command = commandInput(rule, op, input, takeover);
    const steps = ctx.commands.get(command.id)!;
    const output = await step(() => steps.execute(ctx.db, command.body, ctx.actor));
    await step(() => steps.authorizeResult?.(ctx.db, output, ctx.actor) ?? Promise.resolve());
    if (op === "schedule.run_now") {
      const receipt = output as { job_id: string | null; status: string };
      const current = await readable(ctx, id);
      return result(current, "Queued one run now. Its next scheduled run is unchanged; check the outcome later with monitoring.status.list.",
        receipt.job_id ? { job_id: receipt.job_id, status: receipt.status } : null);
    }
    if ((output as { state?: string }).state === "requested") {
      // Beyond the Source owner's offer nothing changed: the owner was asked (ADR 0039 §2).
      const requested = output as { request_id: string; explanation: string };
      const agent = takeover?.note ? ` Once approved:${takeover.note}` : "";
      return { ...result(rule, `Waiting for the Source owner: nothing changed yet. ${requested.explanation}${agent}`), owner_request: { request_id: requested.request_id, status: "pending" } };
    }
    const updated = output as SourcePostProcessingRuleOut;
    // A change or resume hands its unattended runs to the person who made it (ADR 0039 §1); a pause hands nothing over.
    const handedOver = updated.status === "active" && updated.responsible_user_id === ctx.turn.person
      ? " From now on it runs for this person, under their own access to its Source." : "";
    const text = op === "schedule.update"
      ? `Rule changed in place${rule.trigger_type === "items_materialized" ? "; it now runs on this schedule instead of when new items arrive" : rule.trigger_type === "manual" ? "; it now runs on this schedule" : ""}. It was not paused, and its actions, Project, cursor and history are unchanged.`
      : updated.status === "paused" ? "Paused: it does not run until it is resumed."
      : rule.status === "active" ? "Taken over: it keeps running on its trigger." : "Resumed: it runs on its trigger again; missed slots are not replayed.";
    return result(updated, `${text}${handedOver}${updated.status === "active" ? takeover?.note ?? "" : ""}`);
  },
};
