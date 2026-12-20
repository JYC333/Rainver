/**
 * Schedule control for the person's PhD application reminders of one Project (`phd_reminders`, id = the Project).
 *
 * Reminders are derived: each application item's own due date decides when it is reminded, and the reminder check
 * itself (about every 10 minutes) is internal. So a new rule and "run once" are refused with that reason. Pause and
 * resume are the person's own reminder preference in that Project (`enabled`; resume also ends a snooze), written by the
 * package's own `plugin.phd_application.reminder.update` steps — resolve, authorize (package enabled for the person,
 * Project binding), execute and result release — run as the person themself in this audited `schedule.manage` turn.
 * That command stays person-only for Agents everywhere else; only the person's own direct turn reaches it here.
 */
import type { OperationActor, ScheduleControlResult } from "@rainver/protocol";
import { sessionActor } from "../systemActions/operations/actor.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { domainStep } from "./scheduleTargetCommand.js";
import { ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext } from "./scheduleTargetTypes.js";

const UPDATE = "plugin.phd_application.reminder.update";
const GET = "plugin.phd_application.reminder.get";
type Preference = { enabled: boolean; zone: string; snooze_until: string | null };

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such PhD application reminders of yours this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");
const DERIVED = "PhD application reminders follow each application item's own due date, and the reminder check itself is internal, so they have no time rule to change or run. Change an item's due date in its application; pause or resume the reminders here.";

async function steps(ctx: ScheduleTargetContext, id: string): Promise<OperationRegistration> {
  const { pluginOperations } = await import("../plugins/operationRegistry.js");
  const found = pluginOperations(ctx.config).find((registration) => registration.definition?.id === id);
  if (!found) throw new ScheduleTargetRefusal(409, "phd_application_not_enabled", "PhD Application is not installed here, so it has no reminders to change.");
  return found;
}

/** The person themself, as the package's person-only reminder commands require. */
const person = (ctx: ScheduleTargetContext): OperationActor => sessionActor({ spaceId: ctx.turn.spaceId, userId: ctx.turn.person });

async function run<T>(ctx: ScheduleTargetContext, id: string, body: Record<string, unknown>, write: boolean): Promise<T> {
  const registration = await steps(ctx, id);
  const actor = person(ctx);
  return domainStep(async () => {
    const scope = await registration.resolve(ctx.db, body, actor);
    await registration.authorize(ctx.db, body, actor, scope);
    if (!write && id === UPDATE) return undefined as T;
    const output = await registration.execute(ctx.db, body, actor);
    await registration.authorizeResult?.(ctx.db, output, actor);
    return output as T;
  }, notFound);
}

function result(project: string, preference: Preference, explanation: string): ScheduleControlResult {
  const snoozed = preference.enabled && preference.snooze_until && Date.parse(preference.snooze_until) > Date.now();
  return {
    ok: true, category: "phd_reminders", id: project, title: "PhD application reminders",
    status: preference.enabled ? snoozed ? "snoozed" : "active" : "paused",
    schedule_description: `reminds of due application items, checked about every 10 minutes (${preference.zone})`,
    next_run_at: null, upcoming: [], run_request: null, explanation: explanation.slice(0, 1200),
  };
}

export const phdRemindersScheduleTarget: ScheduleTargetAdapter = {
  shared: false,
  async address(ctx, id) { await run<Preference>(ctx, GET, { project_id: id }, true); },
  async prepare(ctx, id, op, input) {
    if (op !== "schedule.set_status") throw new ScheduleTargetRefusal(422, "schedule_not_supported", DERIVED);
    const current = await run<Preference>(ctx, GET, { project_id: id }, true);
    await run(ctx, UPDATE, { project_id: id, enabled: input.status === "active", zone: current.zone, snooze_hours: 0 }, false);
  },
  async execute(ctx, id, op, input) {
    if (op !== "schedule.set_status") throw new ScheduleTargetRefusal(422, "schedule_not_supported", DERIVED);
    const current = await run<Preference>(ctx, GET, { project_id: id }, true);
    const enabled = input.status === "active";
    const snoozed = !!current.snooze_until && Date.parse(current.snooze_until) > Date.now();
    if (current.enabled === enabled && !(enabled && snoozed)) return result(id, current, `Already ${enabled ? "on" : "paused"}; nothing changed.`);
    const updated = await run<Preference>(ctx, UPDATE, { project_id: id, enabled, zone: current.zone, snooze_hours: 0 }, true);
    return result(id, updated, enabled
      ? "Resumed: due application items in this Project are reminded again from the next check (a snooze was ended). Item due dates are unchanged."
      : "Paused: no application reminders in this Project until they are resumed. Item due dates and the applications are unchanged.");
  },
};
