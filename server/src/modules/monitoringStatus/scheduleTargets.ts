import { projectRuleWorkSubject } from "../sources/gmail/gmailProjectRuleAuthority.js";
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
  ScheduleTargetRefusal, type ScheduleCreateInput, type ScheduleDomainCommand, type ScheduleDomainCommands, type ScheduleTargetAdapter, type ScheduleTargetContext,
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
  return guarded(category as MonitoringCategory, adapter);
}

/**
 * The one work decision (ADR 0040, `decideWorkAuthority`) for the item a call addresses: `manage` to change, pause,
 * resume or run it; `view` to answer a stored result again. The person of the turn, with the Agent acting for them
 * (person ∩ Agent). A domain rule never widens what this decision refuses, so a Project item is managed by its current
 * writers (its creator gets nothing extra) and a personal one by its owner alone, on every surface that reaches an
 * adapter: Agent tools, the owner's cards and the automation center.
 *
 * `decide` answers without throwing so a caller can take the decision's locks (the person's Space and Project roles
 * `FOR SHARE`, the Project's Agent list) before the domain's own row locks and still let the domain's refusal speak
 * first (`guarded`). `assertWorkDecision` throws the refusal.
 */
export async function decideWorkGate(ctx: ScheduleTargetContext, category: MonitoringCategory, id: string, capability: "view" | "manage"): Promise<WorkGate> {
  const { loadWorkSubject } = await import("../access/workSubjects.js");
  const { decideWorkAuthority } = await import("../access/workAuthority.js");
  const subject = await loadWorkSubject(ctx.db, category, ctx.turn.spaceId, id, ctx.turn.person, projectRuleWorkSubject);
  if (!subject) return { allowed: false, subject: null, refusal: notFound() };
  const decision = await decideWorkAuthority(ctx.db, { userId: ctx.turn.person, agentId: ctx.actor.agent_id }, subject, capability, { lockAuthority: capability === "manage" });
  if (decision.allowed) return { allowed: true, subject, refusal: null };
  if (decision.reason === "not_visible") return { allowed: false, subject, refusal: notFound() };
  return { allowed: false, subject, refusal: workRefusal(decision.reason!) };
}

type WorkGate = { allowed: boolean; subject: import("../access/workAuthority.js").WorkSubject | null; refusal: ScheduleTargetRefusal | null };

export async function assertWorkDecision(ctx: ScheduleTargetContext, category: MonitoringCategory, id: string, capability: "view" | "manage"): Promise<void> {
  const gate = await decideWorkGate(ctx, category, id, capability);
  if (!gate.allowed) throw gate.refusal!;
}

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such item this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");
const workRefusal = (reason: string) => new ScheduleTargetRefusal(409, `work_${reason}`, WORK_REFUSAL_TEXT[reason] ?? "This item cannot be managed here now.");

const WORK_REFUSAL_TEXT: Partial<Record<string, string>> = {
  project_read_required: "You no longer read this item's Project, so it cannot be managed here.",
  project_write_required: "Only people who can edit this Project manage its shared work; a read-only member sees its state.",
  manager_restricted: "This Project limits who manages this item, and you are not one of them. Ask the Project owner.",
  personal_owner_only: "This is another person's own work: only they manage it, wherever it shows.",
  agent_not_admitted: "The Agent acting here is not one of this Project's Agents, so it cannot manage the Project's work.",
  execution_agent_not_admitted: "The Agent that would run it is not one of this Project's Agents. Name one of the Project's Agents (agent_id), or ask a Project editor to add it.",
  outside_authorized_scope: "The resource owner's offer names who may manage work on it, and you are not one of them. Ask the resource owner.",
};

/**
 * A Space owner/admin's stop-loss pause of an Automation they do not manage (the Automations domain's own rule,
 * `automationScheduleTarget`): it only stops, never changes or runs anything. It is still the person ∩ the Agent acting
 * for them: an Agent that is not one of the Project's cannot pause its work, and a person below admin gets nothing here.
 */
async function automationStopLoss(ctx: ScheduleTargetContext, subject: import("../access/workAuthority.js").WorkSubject | null): Promise<boolean> {
  if (!subject) return false;
  const role = (await ctx.db.query<{ role: string }>(
    `SELECT role FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active' LIMIT 1 FOR SHARE`, [ctx.turn.spaceId, ctx.turn.person])).rows[0]?.role;
  if (role !== "owner" && role !== "admin") return false;
  if (ctx.actor.agent_id && subject.ownership !== "personal" && subject.projectId) {
    const { agentAdmittedToProject } = await import("../access/workAuthority.js");
    if (!await agentAdmittedToProject(ctx.db, subject.spaceId, subject.projectId, ctx.actor.agent_id, true)) return false;
  }
  return true;
}

/**
 * Creating an Automation: a Project-bound one needs the person to manage the Project's work with the Agent acting for
 * them (person ∩ calling Agent, the same `manage` decision as a change), and, separately, the Agent it will run with
 * to be one of the Project's now; a personal one is the person's own (the domain checks they may use that Agent and
 * the Space's rule for personal Automations). Neither widens the other: naming a Project Agent as the runner gives
 * a calling Agent outside the Project nothing, and a calling Project Agent cannot bind a runner the Project lacks.
 */
async function createGate(ctx: ScheduleTargetContext, input: ScheduleCreateInput): Promise<ScheduleTargetRefusal | null> {
  const inProject = input.in_project ?? ctx.turn.projectId !== null;
  if (!inProject || !ctx.turn.projectId) return null;
  const { decideWorkAuthority, agentAdmittedToProject } = await import("../access/workAuthority.js");
  const subject = { spaceId: ctx.turn.spaceId, ownership: "project" as const, projectId: ctx.turn.projectId, ownerUserId: null, status: "active" as const };
  const decision = await decideWorkAuthority(ctx.db, { userId: ctx.turn.person, agentId: ctx.actor.agent_id }, subject, "manage", { lockAuthority: true });
  if (!decision.allowed) return decision.reason === "not_visible" ? notFound() : workRefusal(decision.reason!);
  const runner = input.agent_id ?? ctx.actor.agent_id;
  if (runner && !await agentAdmittedToProject(ctx.db, ctx.turn.spaceId, ctx.turn.projectId, runner, true)) return workRefusal("execution_agent_not_admitted");
  return null;
}

/** Where others read, only kinds every Project reader already sees, and only through this conversation's Project. */
function guarded(category: MonitoringCategory, adapter: ScheduleTargetAdapter): ScheduleTargetAdapter {
  const check = (ctx: ScheduleTargetContext, input?: ScheduleTargetInput) => {
    if (ctx.turn.audience === "project_shared" && !adapter.shared) {
      throw new ScheduleTargetRefusal(409, "schedule_private_here", "This kind is the person's own and others read this conversation, so it is not addressed here directly (that would reveal it). Call schedule.request_own with the same change instead: a card only the person sees lets them choose the item and confirm it. Do not name it or ask them to move.");
    }
    if (input?.agent_id !== undefined && !adapter.takesAgent) {
      throw new ScheduleTargetRefusal(422, "schedule_invalid", "agent_id is only for a Source processing rule (category source_processing_rule); this kind keeps the Agent it was set up with. Call again without agent_id.");
    }
  };
  /**
   * The decision first, with its locks (the person's roles and the Project's Agents `FOR SHARE`), after the Project the
   * operation core locked before the person and the Run (`lockBeforeActor`, `scheduleControl.ts`) and before the domain
   * locks its own rows in `adapter.prepare`: Project → person → Run → roles → domain row, the order of every Project
   * write (`projects/access.ts`), so an archive, a role removal or an Agent leaving the Project waits for this change or
   * is seen by it, never deadlocks with it. The domain's own refusal still speaks first (its codes stay); this decision
   * then refuses whatever the domain would have allowed. `execute` decides again in the same transaction, under the
   * same locks.
   */
  const gate = async (ctx: ScheduleTargetContext, id: string, op: ScheduleTargetOperation, input: ScheduleTargetInput) => {
    const decided = await decideWorkGate(ctx, category, id, "manage");
    if (decided.allowed) return () => Promise.resolve();
    if (category === "automation" && op === "schedule.set_status" && input.status === "paused" && await automationStopLoss(ctx, decided.subject))
      return () => Promise.resolve();
    return async () => { throw decided.refusal!; };
  };
  return {
    shared: adapter.shared,
    ...(adapter.takesAgent ? { takesAgent: true } : {}),
    prepare: async (ctx, id, op, input) => {
      check(ctx, input);
      const refuse = await gate(ctx, id, op, input);
      await adapter.prepare(ctx, id, op, input);
      await refuse();
    },
    execute: async (ctx, id, op, input) => { check(ctx, input); await (await gate(ctx, id, op, input))(); return adapter.execute(ctx, id, op, input); },
    address: async (ctx, id) => { check(ctx); await adapter.address(ctx, id); await assertWorkDecision(ctx, category, id, "view"); },
    ...(adapter.prepareCreate ? { prepareCreate: async (ctx: ScheduleTargetContext, input: ScheduleCreateInput) => {
      const refusal = await createGate(ctx, input);
      await adapter.prepareCreate!(ctx, input);
      if (refusal) throw refusal;
    } } : {}),
    ...(adapter.create ? { create: async (ctx: ScheduleTargetContext, input: ScheduleCreateInput) => {
      const refusal = await createGate(ctx, input);
      if (refusal) throw refusal;
      return adapter.create!(ctx, input);
    } } : {}),
    ...(adapter.afterCommit ? { afterCommit: adapter.afterCommit } : {}),
  };
}
