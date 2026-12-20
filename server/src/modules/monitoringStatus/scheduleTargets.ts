/**
 * One adapter per `monitoring.status.list` category for schedule control (`scheduleControl.ts`). Each adapter reads the
 * item through its owning module's read rule, takes that module's locks and calls that module's own write path, so its
 * owner rules, Project authority, consent, budget and delivery stay the domain's. `prepare` runs under `authorize`
 * (checks and locks, no write); `execute` writes and answers with the stored rule and the actual next runs.
 *
 * A category or request a domain cannot take is refused with the concrete reason (`ScheduleTargetRefusal`); an
 * event-triggered kind says it has no clock, a derived one names the object that controls it.
 */
import type { MonitoringCategory } from "@rainver/protocol";
import { automationScheduleTarget } from "./scheduleTargetAutomation.js";
import { gmailApplicationScheduleTarget, gmailSummaryScheduleTarget } from "./scheduleTargetGmail.js";
import { phdSearchScheduleTarget } from "./scheduleTargetPhd.js";
import { phdRemindersScheduleTarget } from "./scheduleTargetPhdReminders.js";
import { projectMonitoringScheduleTarget } from "./scheduleTargetProjectMonitoring.js";
import { sourceChannelScheduleTarget } from "./scheduleTargetSourceChannel.js";
import { sourceGoalScheduleTarget } from "./scheduleTargetSourceGoal.js";
import { dailyReportScheduleTarget, gmailMonitorScheduleTarget } from "./scheduleTargetPersonal.js";
import { sourceProcessingScheduleTarget } from "./scheduleTargetSourceProcessing.js";
import type { ServerConfig } from "../../config.js";
import { SOURCE_GOAL_OPERATION_IDS, type SourceGoalOperationId } from "@rainver/protocol";
import { sourceProcessingCommandSteps } from "../sources/sourceProcessingOperations.js";
import { sourceGoalRegistrations } from "../sources/goals/operations.js";
import { sourceMonitorRegistrations } from "../sources/sourceMonitorOperations.js";
import { projectIngressRegistrations } from "../projects/monitoring/operations.js";
import { PROJECT_INGRESS_COMMAND_IDS, projectIngressCommandRegistrations } from "../projects/ingressOperations.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import {
  ScheduleTargetRefusal, type ScheduleDomainCommand, type ScheduleDomainCommands, type ScheduleTargetAdapter, type ScheduleTargetContext,
  type ScheduleTargetInput, type ScheduleTargetOperation,
} from "./scheduleTargetTypes.js";

export { ScheduleTargetRefusal, type ScheduleTargetContext };

/** A kind this version cannot change in the requested way: refused with its reason, never a pretend success. */
function constrained(shared: boolean, reasons: Partial<Record<ScheduleTargetOperation, string>> & { default: string }): ScheduleTargetAdapter {
  const refuse = (op: ScheduleTargetOperation): never => {
    throw new ScheduleTargetRefusal(422, "schedule_not_supported", reasons[op] ?? reasons.default);
  };
  return { shared, prepare: async (_ctx, _id, op) => refuse(op), execute: async (_ctx, _id, op) => refuse(op), address: async () => refuse("schedule.update") };
}

const ADAPTERS: Record<MonitoringCategory, ScheduleTargetAdapter> = {
  automation: automationScheduleTarget,
  gmail_mailbox: constrained(true, {
    default: "A mailbox has no schedule of its own: how often it is checked follows the new-mail monitors, summaries and application updates that use it (and real-time push where Google delivers it), and one mailbox serves all of them, so it is not slowed or sped for one item. Change the item that should run at another time (its category gmail_digest or gmail_application_update) instead.",
  }),
  gmail_monitor: gmailMonitorScheduleTarget,
  gmail_digest: gmailSummaryScheduleTarget,
  gmail_application_update: gmailApplicationScheduleTarget,
  project_monitoring: projectMonitoringScheduleTarget,
  source_goal: sourceGoalScheduleTarget,
  source_channel: sourceChannelScheduleTarget,
  source_processing_rule: sourceProcessingScheduleTarget,
  daily_capture_report: dailyReportScheduleTarget,
  phd_opportunity_search: phdSearchScheduleTarget,
  phd_reminders: phdRemindersScheduleTarget,
};

/**
 * The domain commands adapters run, built from each domain's own registrations (their definitions are not needed:
 * only the resolve/authorize/execute/authorizeResult steps run, inside the schedule operation's transaction).
 */
export function scheduleDomainCommands(config: ServerConfig): ScheduleDomainCommands {
  const none = new Map();
  const goals = sourceGoalRegistrations(config, none);
  const goal = (id: SourceGoalOperationId) => goals[SOURCE_GOAL_OPERATION_IDS.indexOf(id)]!;
  const [channelUpdate, channelScan] = sourceMonitorRegistrations(config, none);
  const [monitoringDetails, monitoringState] = projectIngressRegistrations(none, config);
  const monitoringRun = projectIngressCommandRegistrations(none, config)[PROJECT_INGRESS_COMMAND_IDS.indexOf("project.monitoring.run.start")]!;
  return new Map<ScheduleDomainCommand, OperationRegistration>([
    ["source.processing.rule.update", sourceProcessingCommandSteps(config, "source.processing.rule.update")],
    ["source.processing.rule.dispatch", sourceProcessingCommandSteps(config, "source.processing.rule.dispatch")],
    ["source.goal.pause", goal("source.goal.pause")], ["source.goal.resume", goal("source.goal.resume")],
    ["source.goal.check", goal("source.goal.check")], ["source.goal.feedback", goal("source.goal.feedback")],
    ["source.channel.update", channelUpdate!], ["source.channel.scan", channelScan!],
    ["project.monitoring.details.update", monitoringDetails!], ["project.monitoring.state.update", monitoringState!], ["project.monitoring.run.start", monitoringRun],
  ]);
}

export function scheduleTarget(category: string): ScheduleTargetAdapter {
  const adapter = ADAPTERS[category as MonitoringCategory];
  if (!adapter) throw new ScheduleTargetRefusal(422, "schedule_category_unknown", `Unknown category '${category}'. Copy category and id from monitoring.status.list.`);
  return guarded(adapter);
}

/** Where others read, only kinds every Project reader already sees, and only through this conversation's Project. */
function guarded(adapter: ScheduleTargetAdapter): ScheduleTargetAdapter {
  const check = (ctx: ScheduleTargetContext, input?: ScheduleTargetInput) => {
    if (ctx.turn.audience === "project_shared" && !adapter.shared) {
      throw new ScheduleTargetRefusal(409, "schedule_private_here", "This kind is the person's own and others read this conversation, so it is not addressed here directly (that would reveal it). Call schedule.request_own with the same change instead: a card only the person sees lets them choose the item and confirm it. Do not name it or ask them to move.");
    }
    if (input?.agent_id !== undefined && !adapter.takesAgent) {
      throw new ScheduleTargetRefusal(422, "schedule_invalid", "agent_id is only for a Source processing rule (category source_processing_rule); this kind keeps the Agent it was set up with. Call again without agent_id.");
    }
  };
  return {
    shared: adapter.shared,
    ...(adapter.takesAgent ? { takesAgent: true } : {}),
    prepare: async (ctx, id, op, input) => { check(ctx, input); return adapter.prepare(ctx, id, op, input); },
    execute: async (ctx, id, op, input) => { check(ctx, input); return adapter.execute(ctx, id, op, input); },
    address: async (ctx, id) => { check(ctx); return adapter.address(ctx, id); },
    ...(adapter.prepareCreate ? { prepareCreate: adapter.prepareCreate } : {}),
    ...(adapter.create ? { create: adapter.create } : {}),
    ...(adapter.afterCommit ? { afterCommit: adapter.afterCommit } : {}),
  };
}
