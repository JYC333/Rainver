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
  SCHEDULE_OPERATION_SCHEMAS, type OperationActor, type RegisteredSystemActionDefinition, type ScheduleControlResult, type ScheduleOperationId,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { assertDirectInstructionActor } from "../systemActions/operations/actor.js";
import { hidden, markedRefusal, OperationRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { InvalidScheduleError, describeScheduleSpec, normalizeScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { monitoringTurn, type MonitoringTurn } from "./monitoringAudience.js";
import { scheduleDomainCommands, scheduleTarget } from "./scheduleTargets.js";
import { ScheduleTargetRefusal, type ScheduleDomainCommands, type ScheduleTargetContext, type ScheduleTargetOperation } from "./scheduleTargetTypes.js";

const DOMAIN = "schedules";
type Target = { category: string; id: string };

/** The person's own direct turn, and what its conversation lets it address. */
export async function scheduleControlTurn(db: Queryable, actor: OperationActor): Promise<MonitoringTurn> {
  if (actor.principal.kind !== "agent" || !actor.run_id || !actor.on_behalf_of_user_id) throw hidden();
  await assertDirectInstructionActor(db, actor);
  const turn = await monitoringTurn(db, actor.run_id, actor.space_id);
  if (!turn || turn.person !== actor.on_behalf_of_user_id) {
    throw new OperationRefusal(409, DOMAIN, "Schedules are changed only in the person's own turn of their own conversation or of a Project conversation whose readers all read the Project. This turn is not that (someone outside the Project reads it, it was not their own message, or the conversation ended).", { code: "schedule_own_turn_required" });
  }
  return turn;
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
    ...(id === "schedule.preview" ? {} : { domainAuthorizationFirst: true as const }),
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
