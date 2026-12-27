import { projectRuleWorkSubject } from "../sources/gmail/gmailProjectRuleAuthority.js";
/**
 * Schedule control (`.agent/architecture/SYSTEM_ACTIONS.md`, "Schedule control"): the Agent writes that go with
 * `monitoring.status.list` — preview a time rule, change one item's rule in place, pause or resume it, run it once now,
 * and create an Agent Automation. They are operation-core commands, so each call is policy-audited (`schedule.manage`),
 * keyed by its tool call and transactional.
 *
 * Who may use them: only the person's own direct turn (`assertDirectInstructionActor` + `monitoringTurn`): never a
 * scheduled, delegated, continuation or Automation Run, so nothing a schedule runs can change a schedule or widen its own
 * authority. Where others read the conversation (`project_shared`) only items every Project reader already sees — that
 * Project's own — can be addressed; the person's private kinds are refused there without naming them.
 *
 * What each category may do is its owning domain's decision (`scheduleTargets.ts`): every adapter calls that domain's
 * own write path, so owner rules, Project writer authority, consent, budgets and delivery are the ones it already has.
 * A kind that cannot take a request is refused with its concrete reason and nothing changes.
 */
import {
  MONITORING_CATEGORIES, SCHEDULE_OPERATION_SCHEMAS, type MonitoringCategory, type OperationActor, type RegisteredSystemActionDefinition, type ScheduleControlResult, type ScheduleOperationId,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { assertCurrentActor } from "../systemActions/operations/actor.js";
import { hidden, markedRefusal, OperationError, OperationRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { InvalidScheduleError, describeScheduleSpec, normalizeScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { scheduleControlTurn, type MonitoringTurn } from "./monitoringAudience.js";
import { scheduleDomainCommands, scheduleTarget } from "./scheduleTargets.js";
import { ScheduleTargetRefusal, type ScheduleDomainCommands, type ScheduleTargetContext, type ScheduleTargetOperation } from "./scheduleTargetTypes.js";

const DOMAIN = "schedules";
type Target = { category: string; id: string };

/**
 * The Project of the item an Agent's schedule command addresses, locked before the operation core pins the person and
 * the Run (`lockWorkProjectBeforeActor`): Project → person → Run, then the work decision's role locks and the domain's
 * row locks (`scheduleTargets.ts`). Without it the domain row and the Run were held while the decision waited for the
 * Project an archive, a role removal or an Agent's removal holds. A new Automation is bound to the Run's own Project.
 * It refuses nothing; `authorize` decides everything again under these locks.
 */
async function lockTargetProjectBeforeActor(db: Queryable, id: ScheduleOperationId, raw: unknown, actor: OperationActor): Promise<void> {
  const { lockWorkProjectBeforeActor } = await import("../projects/access.js");
  if (id === "schedule.create_automation") {
    // The Run's own Project, as for every other command: a reader takes it too (`createGate` reads its roles under lock
    // to refuse them), so a reader's creation never takes the Project after the person and the Run an archive waits on.
    if ((raw as { in_project?: boolean }).in_project !== false && actor.run_id) {
      const run = (await db.query<{ project_id: string | null }>("SELECT project_id FROM runs WHERE id=$1 AND space_id=$2", [actor.run_id, actor.space_id])).rows[0];
      if (run?.project_id) await lockWorkProjectBeforeActor(db, actor, run.project_id);
    }
  } else {
    // Every Project the command reads under lock: the item's and the conversation's own (a Project conversation's turn
    // and audience are read from it), in one order (by id) so two commands crossing the same two Projects never invert.
    const projects = new Set<string>();
    const run = actor.run_id ? (await db.query<{ project_id: string | null }>("SELECT project_id FROM runs WHERE id=$1 AND space_id=$2", [actor.run_id, actor.space_id])).rows[0] : undefined;
    if (run?.project_id) projects.add(run.project_id);
    const target = raw as Partial<Target>;
    if (typeof target.category === "string" && typeof target.id === "string" && (MONITORING_CATEGORIES as readonly string[]).includes(target.category)) {
      const { loadWorkSubject } = await import("../access/workSubjects.js");
      const subject = await loadWorkSubject(db, target.category as MonitoringCategory, actor.space_id, target.id, actor.on_behalf_of_user_id ?? null, projectRuleWorkSubject);
      if (subject?.projectId) projects.add(subject.projectId);
    }
    for (const projectId of [...projects].sort()) await lockWorkProjectBeforeActor(db, actor, projectId);
  }
  // Then the person and the Run, before `authorize` takes the decision's role locks and the domain's rows (the core's
  // later pin is the same lock again): Project → person → Run → roles → domain. A refusal is left to the core's pin.
  await assertCurrentActor(db, actor, true).catch((error: unknown) => {
    if (!(error instanceof OperationError) && !(error instanceof HttpError)) throw error;
  });
}

function context(db: Queryable, config: ServerConfig, actor: OperationActor, turn: MonitoringTurn, commands: ScheduleDomainCommands): ScheduleTargetContext {
  return { db, config, actor, turn, commands };
}

function classify(error: unknown) {
  if (error instanceof ScheduleTargetRefusal) return new OperationRefusal(error.status, DOMAIN, error.message, { code: error.code });
  if (error instanceof InvalidScheduleError) return new OperationRefusal(422, DOMAIN, error.message, { code: "schedule_invalid" });
  if (error instanceof HttpError) {
    if (error.statusCode === 404) return hidden();
    if (error.statusCode === 403) return new OperationRefusal(409, DOMAIN, error.message, { code: "schedule_not_permitted" });
    return markedRefusal(error, DOMAIN);
  }
  return undefined;
}

export function scheduleControlRegistrations(config: ServerConfig, definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  const ids = Object.keys(SCHEDULE_OPERATION_SCHEMAS) as ScheduleOperationId[];
  // Domain commands whose own steps an adapter runs; built with the runtime, never inside operation work.
  const commands = scheduleDomainCommands(config);
  return ids.map((id): OperationRegistration => ({
    definition: definitions.get(id)!,
    successStatus: id === "schedule.create_automation" ? 201 : 200,
    // A preview computes slots and reads nothing stored.
    ...(id === "schedule.preview" ? { readKind: "metadata" as const } : {}),
    async resolve(_db, raw, actor) {
      const target = raw as Partial<Target>;
      return {
        authority: `space:${actor.space_id}:run:${actor.run_id ?? "none"}`,
        targets: target.category ? { category: target.category, id: target.id } : {},
        resourceType: "run",
        resourceId: actor.run_id,
      };
    },
    // A replay of a stored result (the same tool call again) is answered from it after the live checks of
    // `authorizeResult` — this person's own turn, and the item still one it may address — not this request's
    // preconditions: a one-time slot that has since passed or a pause since then does not refuse what already ran,
    // and nothing runs twice. Any other replay (a stored refusal) and every new request go through `authorize`.
    ...(id === "schedule.preview" ? {} : { domainAuthorizationFirst: true as const, lockBeforeActor: (db: Queryable, raw: unknown, actor: OperationActor) => lockTargetProjectBeforeActor(db, id, raw, actor) }),
    async authorizeResult(db, output, actor) {
      if (id === "schedule.preview") return;
      const result = output as Partial<ScheduleControlResult>;
      const turn = await scheduleControlTurn(db, actor);
      if (!result?.category || !result.id) throw hidden();
      await scheduleTarget(result.category).address(context(db, config, actor, turn, commands), result.id);
    },
    async authorize(db, raw, actor) {
      if (id === "schedule.preview") {
        if (actor.principal.kind !== "agent") throw hidden();
        return;
      }
      const turn = await scheduleControlTurn(db, actor);
      const ctx = context(db, config, actor, turn, commands);
      if (id === "schedule.create_automation") {
        await scheduleTarget("automation").prepareCreate!(ctx, raw as never);
        return;
      }
      const target = raw as Target;
      await scheduleTarget(target.category).prepare(ctx, target.id, id as ScheduleTargetOperation, raw as never);
    },
    classifyError: classify,
    // A domain command's deferred post-commit step (rebuildable), e.g. stopping the Runs a goal pause cancelled.
    ...(id === "schedule.set_status" ? { async afterCommit(output: unknown, actor: OperationActor) {
      const result = output as ScheduleControlResult;
      if (result?.category) await scheduleTarget(result.category).afterCommit?.(config, result, actor);
    } } : {}),
    async execute(db, raw, actor, _invocation) {
      if (id === "schedule.preview") {
        const input = raw as { schedule: unknown; count?: number };
        const spec = normalizeScheduleSpec(input.schedule);
        return { ok: true, schedule: spec, schedule_description: describeScheduleSpec(spec),
          upcoming: upcomingScheduleSlots(spec, new Date(), input.count ?? 5).map((d) => d.toISOString()) };
      }
      const turn = await scheduleControlTurn(db, actor);
      const ctx = context(db, config, actor, turn, commands);
      if (id === "schedule.create_automation") return scheduleTarget("automation").create!(ctx, raw as never);
      const target = raw as Target;
      return scheduleTarget(target.category).execute(ctx, target.id, id as ScheduleTargetOperation, raw as never);
    },
  }));
}

/**
 * `work.center.control`: the signed-in person's automation center acting on one listed item, through the very adapters and
 * work decision the `schedule.*` tools use (ADR 0040 stage 2), so a page and a conversation act on the same state with the
 * same answer. The person reads as only they read (`private`); their Project rights decide what they manage. No Agent
 * acts, so person ∩ Agent is the person.
 */
export function workCenterControlRegistration(config: ServerConfig, definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration {
  const commands = scheduleDomainCommands(config);
  // The person's own private turn, placed in the item's Project when it is Project work and they read that Project: a
  // Project rule is addressed in its Project (as from that Project's page), never from outside one. Personal and system
  // work stays outside any Project. Who may act is still the domain's checks and the work decision.
  const personTurn = async (db: Queryable, actor: OperationActor, target: { category?: string; id?: string }): Promise<MonitoringTurn> => {
    if (actor.principal.kind !== "user" || !actor.on_behalf_of_user_id) throw hidden();
    const person = actor.on_behalf_of_user_id;
    let projectId: string | null = null;
    if (target.category && target.id && (MONITORING_CATEGORIES as readonly string[]).includes(target.category)) {
      const { loadWorkSubject } = await import("../access/workSubjects.js");
      const subject = await loadWorkSubject(db, target.category as MonitoringCategory, actor.space_id, target.id, person, projectRuleWorkSubject);
      if (subject?.projectId) {
        const { canReadProject } = await import("../projects/access.js");
        if (await canReadProject(db, actor.space_id, subject.projectId, person)) {
          // The item's Project before the person (Project → person → roles → domain), as an Agent's command takes it, so
          // an archive or a role change in flight is waited for or seen, never deadlocked against.
          await db.query("SELECT id FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL FOR UPDATE", [subject.projectId, actor.space_id]);
          if (subject.ownership === "project") projectId = subject.projectId;
        }
      }
    }
    const { lockActivePerson } = await import("../access/activePerson.js");
    try { await lockActivePerson(db, actor.space_id, person); } catch { throw hidden(); }
    return { person, spaceId: actor.space_id, projectId, audience: "private" };
  };
  const mapped = (raw: unknown): { target: Target; op: ScheduleTargetOperation; input: { schedule?: never; status?: "active" | "paused" } } => {
    const input = raw as { category: string; id: string; operation: "reschedule" | "pause" | "resume" | "check_now"; schedule?: unknown };
    const target = { category: input.category, id: input.id };
    if (input.operation === "reschedule") return { target, op: "schedule.update", input: { schedule: normalizeScheduleSpec(input.schedule) as never } };
    if (input.operation === "check_now") return { target, op: "schedule.run_now", input: {} };
    return { target, op: "schedule.set_status", input: { status: input.operation === "pause" ? "paused" : "active" } };
  };
  return {
    definition: definitions.get("work.center.control")!,
    async resolve(_db, raw, actor) {
      const target = raw as Partial<Target>;
      return { authority: `work_center:${actor.space_id}:${actor.on_behalf_of_user_id ?? "none"}`, targets: { category: target.category, id: target.id }, resourceType: "run", resourceId: null };
    },
    domainAuthorizationFirst: true as const,
    async authorizeResult(db, output, actor) {
      const result = output as Partial<ScheduleControlResult>;
      if (!result?.category || !result.id) throw hidden();
      const turn = await personTurn(db, actor, result);
      await scheduleTarget(result.category).address(context(db, config, actor, turn, commands), result.id);
    },
    async authorize(db, raw, actor) {
      const { target, op, input } = mapped(raw);
      const turn = await personTurn(db, actor, target);
      await scheduleTarget(target.category).prepare(context(db, config, actor, turn, commands), target.id, op, input);
    },
    classifyError: classify,
    async afterCommit(output: unknown, actor: OperationActor) {
      const result = output as ScheduleControlResult;
      if (result?.category) await scheduleTarget(result.category).afterCommit?.(config, result, actor);
    },
    async execute(db, raw, actor) {
      const { target, op, input } = mapped(raw);
      const turn = await personTurn(db, actor, target);
      return scheduleTarget(target.category).execute(context(db, config, actor, turn, commands), target.id, op, input);
    },
  };
}
