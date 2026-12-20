/**
 * Schedule control for one of the person's recurring PhD opportunity searches (`phd_opportunity_search`, id = the
 * search's own id; a person may keep several in one Project, ADR 0039 §3 — an older conversation's Project id still
 * addresses the person's only search there, and is refused as ambiguous once there are several), through
 * the PhD Application host's own scheduler (`plugins/phdSearchSchedule.ts`), under the authority the scan and the
 * `opportunity_schedule.*` commands use: the package enabled for the person now, a writer of the bound active Project.
 *
 * - A new rule is any `ScheduleSpec` (any gap; a start or end; one round at a later time), stored on the search's own
 *   schedule and read by its scan; its criteria, pages, assistant and history stay, and a paused search stays paused.
 *   One round runs at a time: a slot reached while the previous round still runs is skipped. Once the rule has no slot
 *   left the search stays on with nothing due until a new rule, a confirmation on the Opportunities page or a round now.
 * - Pause and resume are the search's own controls (resume re-checks the assistant and runtime).
 * - Run now requests one immediate round (`run_now`); the scan then continues at the rule's next slot, which does not move.
 */
import type { PhdSearchScheduleView, ScheduleControlResult } from "@rainver/protocol";
import { domainStep } from "./scheduleTargetCommand.js";
import { describeScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext } from "./scheduleTargetTypes.js";

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such PhD opportunity search of yours this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");

const phd = () => import("../plugins/phdSearchSchedule.js");

/** A search's title names its first criterion, so several in one Project read apart. */
export const phdSearchTitle = (criteria: readonly string[]) =>
  (criteria[0] ? `Recurring PhD opportunity search: ${criteria[0]}` : "Recurring PhD opportunity search").slice(0, 200);

/** The search's own refusals as reasons the Agent can relay; a hidden one reads as not found. */
const step = <T>(work: () => Promise<T>) => domainStep(work, notFound);

/** The person's own search this id names: by its id, or (an older id) their only search in that Project. */
async function resolve(ctx: ScheduleTargetContext, id: string) {
  const own = (await ctx.db.query<{ project_id: string }>(`SELECT metadata_json->>'project_id' AS project_id FROM scheduler_tasks
    WHERE id::text=$1 AND task_type='phd_opportunity_search' AND space_id=$2 AND user_id=$3 AND status<>'archived'`,
  [id, ctx.turn.spaceId, ctx.turn.person])).rows[0];
  return own ? { project: own.project_id, search: id } : { project: id, search: undefined };
}

async function authorize(ctx: ScheduleTargetContext, id: string) {
  const target = await resolve(ctx, id);
  const { authorizePhdSearchControl } = await phd();
  const actor = await step(() => authorizePhdSearchControl(ctx.db, ctx.config, ctx.turn.spaceId, ctx.turn.person, target.project));
  return { actor, ...target };
}

async function readOwn(ctx: ScheduleTargetContext, target: { project: string; search?: string }) {
  const { readPhdSearchSchedule } = await phd();
  const view = await step(() => readPhdSearchSchedule(ctx.db, target.project, ctx.turn.person, ctx.turn.spaceId, { search_id: target.search }));
  if (!view || view.status === "archived") throw notFound();
  return view;
}

function result(view: PhdSearchScheduleView | null, explanation: string, runRequest: ScheduleControlResult["run_request"] = null): ScheduleControlResult {
  if (!view) throw notFound();
  const spec = view.schedule ?? { kind: "cron" as const, expressions: [view.frequency === "daily" ? "0 9 * * *" : "0 9 * * 1"], timezone: view.timezone };
  const active = view.status === "active";
  return {
    ok: true, category: "phd_opportunity_search", id: view.search_id, title: phdSearchTitle(view.criteria), status: view.status,
    schedule_description: (view.schedule ? describeScheduleSpec(view.schedule) : `${view.frequency === "daily" ? "every day" : "every Monday"} at 09:00 (${view.timezone})`).slice(0, 400),
    next_run_at: active ? view.next_run_at : null,
    upcoming: active ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : [],
    run_request: runRequest, explanation: explanation.slice(0, 1200),
  };
}

export const phdSearchScheduleTarget: ScheduleTargetAdapter = {
  shared: false,
  async address(ctx, id) {
    await readOwn(ctx, await authorize(ctx, id));
  },
  async prepare(ctx, id, op, input) {
    const view = await readOwn(ctx, await authorize(ctx, id));
    if (op === "schedule.run_now" && view.status !== "active") throw new ScheduleTargetRefusal(409, "schedule_paused", "This search is paused; resume it before requesting a round.");
  },
  async execute(ctx, id, op, input) {
    const target = await authorize(ctx, id);
    const { actor, search } = target;
    const project = target.project;
    const { controlPhdSearchSchedule, phdSearchRevision, reschedulePhdSearch } = await phd();
    const before = await readOwn(ctx, target);
    const search_id = search ?? before.search_id;
    if (op === "schedule.update") {
      const changed = await step(() => reschedulePhdSearch(ctx.db, actor, project, input.schedule!, search_id));
      return result(changed.view, `Its search now runs ${describeScheduleSpec(changed.view!.schedule!)}; its criteria, pages and assistant are unchanged; a round reached while the previous one still runs is skipped${changed.view!.status === "paused" ? ", and it stays paused" : ""}.${changed.interrupted ? " The round that was running still finishes, but no longer saves under the changed schedule; the next round runs at the new time." : ""}`);
    }
    if (op === "schedule.set_status") {
      if (input.status === before.status) return result(before, `Already ${before.status}; nothing changed.`);
      const revision = await step(() => phdSearchRevision(ctx.db, project, ctx.turn.person, ctx.turn.spaceId, search_id));
      const view = await step(() => controlPhdSearchSchedule(ctx.db, actor, project, input.status === "paused" ? "pause" : "resume", revision, ctx.config, { search_id }));
      return result(view, input.status === "paused" ? "Paused: no round runs until it is resumed." : "Resumed: it searches at its rule's next time (or at once when a check was pending); missed slots are not replayed.");
    }
    const revision = await step(() => phdSearchRevision(ctx.db, project, ctx.turn.person, ctx.turn.spaceId, search_id));
    const view = await step(() => controlPhdSearchSchedule(ctx.db, actor, project, "run_now", revision, ctx.config, { search_id }));
    const out = result(view, "Requested one round now (it starts at the next scheduler heartbeat). After it, the search continues at its rule's next time, which is unchanged.",
      { job_id: null, status: "requested" });
    // While the round is pending its stored slot is "now"; report the rule's next regular slot instead.
    return { ...out, next_run_at: out.upcoming[0] ?? null };
  },
};
