/**
 * Schedule control for the person's scheduled Source collection (`source_channel`): the steps of the
 * `source.channel.update` and `source.channel.scan` commands (`sources/sourceMonitorOperations.ts`) run inside this
 * operation's transaction, so the creator-only rule, the managed-Source and Project writer checks, the lock order
 * (Project → connection → channel) and a Following topic's ownership of a channel's schedule are exactly theirs.
 *
 * - A new rule is any `ScheduleSpec` with any gap (provider quotas and one pending scan per channel bound it when a scan
 *   runs), also with a start or end, or one collection at a later time (`once`, unlike a scan now), stored as the
 *   channel's own rule (`schedule_rule_json.schedule`, with the nearest scan label as `fetch_frequency`); every later
 *   scan is rescheduled from it, and after its last slot nothing is due (the channel stays on).
 * - Pause/resume is the channel's status (its rule is kept while paused).
 * - Run now is the channel's manual scan; its next scheduled scan does not move.
 */
import type { ScheduleControlResult } from "@rainver/protocol";
import { describeScheduleSpec, normalizeScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { HttpError } from "../routeUtils/common.js";
import { connectionAdmitsReaderClause } from "../sources/sourceItemAccess.js";
import { parseSourceScheduleRule, sourceScheduleRuleFromSpec, type SourceScheduleRule } from "../sources/sourceScheduleInput.js";
import { channelTopicSql } from "../sources/sourceConnectionScheduler.js";
import { authorizeDomainCommand, runDomainCommand } from "./scheduleTargetCommand.js";
import { ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext, type ScheduleTargetInput, type ScheduleTargetOperation } from "./scheduleTargetTypes.js";

type Channel = { id: string; name: string; status: string; fetch_frequency: string; schedule_rule_json: unknown; connection_status: string | null; next_run_at: Date | string | null };

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such scheduled Source of yours this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");

/** The person's own scheduled channel under the Sources read rule (as `monitoring.status.list` lists it). */
async function readable(ctx: ScheduleTargetContext, id: string): Promise<Channel> {
  const row = (await ctx.db.query<Channel>(
    `SELECT c.id,c.name,c.status,c.fetch_frequency,c.schedule_rule_json,conn.status AS connection_status,t.next_run_at
       FROM source_channels c JOIN source_connections conn ON conn.id=c.source_connection_id AND conn.space_id=c.space_id
       LEFT JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=(SELECT g.id FROM source_goals g WHERE g.space_id=c.space_id AND g.legacy_channel_id=c.id AND ${channelTopicSql("g")} AND g.status<>'deleted')
      WHERE c.id=$1 AND c.space_id=$2 AND c.created_by_user_id=$3 AND c.status<>'archived' AND c.fetch_frequency<>'manual'
        AND ${connectionAdmitsReaderClause("conn", "$3")}`, [id, ctx.turn.spaceId, ctx.turn.person])).rows[0];
  if (!row) throw notFound();
  return row;
}

/** The rule as text, in the form it is stored (legacy forms are UTC). */
export function sourceRuleText(frequency: string, stored: unknown): string {
  const rule = parseSourceScheduleRule(stored);
  if (!rule || rule.frequency !== frequency) return frequency;
  if ("schedule" in rule) return describeScheduleSpec(rule.schedule);
  const at = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  if (rule.frequency === "hourly") return `every hour at minute ${rule.minute} (UTC)`;
  if (rule.frequency === "daily") return `every day at ${at(rule.hour, rule.minute)} (UTC)`;
  return `every ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][rule.weekday - 1]} at ${at(rule.hour, rule.minute)} (UTC)`;
}

function result(channel: Channel, explanation: string, runRequest: ScheduleControlResult["run_request"] = null): ScheduleControlResult {
  const active = channel.status === "active" && channel.connection_status !== "paused" && channel.connection_status !== "archived";
  const rule = parseSourceScheduleRule(channel.schedule_rule_json);
  const spec = rule && "schedule" in rule ? rule.schedule : null;
  const next = active && channel.next_run_at ? new Date(channel.next_run_at).toISOString() : null;
  return {
    ok: true, category: "source_channel", id: channel.id, title: channel.name.slice(0, 300) || null, status: active ? "active" : "paused",
    schedule_description: sourceRuleText(channel.fetch_frequency, channel.schedule_rule_json).slice(0, 400),
    next_run_at: next,
    upcoming: !active ? [] : spec ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : next ? [next] : [],
    run_request: runRequest, explanation: explanation.slice(0, 1200),
  };
}

function requestedRule(input: ScheduleTargetInput): Extract<SourceScheduleRule, { schedule: unknown }> {
  try {
    return sourceScheduleRuleFromSpec(normalizeScheduleSpec(input.schedule));
  } catch (error) {
    if (error instanceof HttpError) throw new ScheduleTargetRefusal(422, "schedule_not_supported", error.message);
    throw error;
  }
}

function command(channel: Channel, op: ScheduleTargetOperation, input: ScheduleTargetInput, rule?: SourceScheduleRule) {
  if (op === "schedule.run_now") return { id: "source.channel.scan" as const, body: { source_channel_id: channel.id } };
  if (op === "schedule.set_status") return { id: "source.channel.update" as const, body: { source_channel_id: channel.id, changes: { status: input.status } } };
  return { id: "source.channel.update" as const, body: { source_channel_id: channel.id, changes: { fetch_frequency: rule!.frequency, schedule_rule: rule } } };
}

export const sourceChannelScheduleTarget: ScheduleTargetAdapter = {
  shared: false,
  async address(ctx, id) { await readable(ctx, id); },
  async prepare(ctx, id, op, input) {
    const channel = await readable(ctx, id);
    if (op === "schedule.set_status" && input.status === channel.status) return;
    const c = command(channel, op, input, op === "schedule.update" ? requestedRule(input) : undefined);
    await authorizeDomainCommand(ctx, c.id, c.body, notFound);
  },
  async execute(ctx, id, op, input) {
    const channel = await readable(ctx, id);
    if (op === "schedule.set_status" && input.status === channel.status) return result(channel, `Already ${channel.status}; nothing changed.`);
    const rule = op === "schedule.update" ? requestedRule(input) : undefined;
    const c = command(channel, op, input, rule);
    const out = await runDomainCommand<{ id?: string; status?: string }>(ctx, c.id, c.body, notFound);
    const current = await readable(ctx, id);
    if (op === "schedule.run_now") {
      return result(current, "Queued one scan now. Its next scheduled scan is unchanged.", { job_id: out.id ?? null, status: out.status ?? "pending" });
    }
    if (op === "schedule.update") {
      const last = rule!.schedule.kind === "once" || ("ends_at" in rule!.schedule && !!rule!.schedule.ends_at);
      return result(current, `It is now collected ${describeScheduleSpec(rule!.schedule)}${current.status === "active" ? "" : "; it stays paused"}.${last ? " After its last collection nothing more is due: it stays on with no next scan until a new rule or a scan now." : ""} Its Source, query and collected items are unchanged; a scan still waits for the provider's request quota and for a scan of it still pending; a scan now never moves or uses its scheduled one.`);
    }
    return result(current, input.status === "paused" ? "Paused: it is not collected until it is resumed; its rule is kept." : "Resumed: it is collected at its rule's next time.");
  },
};
