/**
 * Schedule control for Automations: the same locks, service and fire intent as the `automation.update`,
 * `automation.create` and `automation.fire` operations (`automations/operations.ts`, `fireRequests.ts`), so the manager
 * rule (`canManageAutomation`; a Space owner/admin who does not manage it may only stop it), Project writer authority,
 * target preflight, credential grants and the scheduler's slot lock are exactly theirs.
 *
 * - A new rule replaces the stored one in place (`config_json.schedule`, a legacy `cron` removed): the Automation is
 *   never paused, its prompt, target, Project, grants and history stay, a slot already queued is not repeated and its
 *   next slot is computed from the new rule.
 * - A manual Automation given a rule becomes scheduled in place.
 * - Run now queues one manual fire; the next scheduled slot does not move.
 * - A Project Automation is the Project's shared work: any person who manages it there changes, runs, pauses or resumes
 *   it as themselves; changing what or when it runs makes them its responsible person (`AutomationService.update`).
 */
import type { ScheduleControlResult } from "@rainver/protocol";
import { lockAutomationConfiguration, lockAutomationFire } from "../automations/configurationAuthority.js";
import { enqueueAutomationFire } from "../automations/fireIntent.js";
import { PgAutomationRepository, type AutomationRow } from "../automations/repository.js";
import { AutomationService } from "../automations/service.js";
import { describeScheduleSpec, scheduleSpecFromConfig, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import {
  ScheduleTargetRefusal, type ScheduleCreateInput, type ScheduleTargetAdapter, type ScheduleTargetContext, type ScheduleTargetInput,
  type ScheduleTargetOperation,
} from "./scheduleTargetTypes.js";

const notFound = () => new ScheduleTargetRefusal(409, "schedule_target_not_found", "No such Automation this conversation can address. Copy category and id from monitoring.status.list; never compose an id.");

async function readable(ctx: ScheduleTargetContext, id: string): Promise<AutomationRow> {
  const row = await new PgAutomationRepository(ctx.db).get(ctx.turn.spaceId, id, { readableBy: ctx.turn.person });
  if (!row || row.status === "archived" || row.access === "ops") throw notFound();
  // Where others read, only this conversation's own Project's Automations (every reader already sees them).
  if (ctx.turn.audience === "project_shared" && row.project_id !== ctx.turn.projectId) throw notFound();
  return row;
}

/** The stored configuration with the new rule; a legacy cron goes, and a timezone the target also reads follows the rule. */
function withRule(config: Record<string, unknown> | null, schedule: unknown): Record<string, unknown> {
  const { cron: _legacy, ...rest } = config ?? {};
  const zone = schedule && typeof schedule === "object" && typeof (schedule as { timezone?: unknown }).timezone === "string"
    ? (schedule as { timezone: string }).timezone : null;
  return { ...rest, schedule, ...(zone && "timezone" in rest ? { timezone: zone } : {}) };
}

function body(row: AutomationRow, op: ScheduleTargetOperation, input: ScheduleTargetInput): Record<string, unknown> {
  if (op === "schedule.update") {
    return { config_json: withRule(row.config_json, input.schedule), ...(row.trigger_type !== "schedule" ? { trigger_type: "schedule" } : {}) };
  }
  return { status: input.status };
}

export function automationResult(row: AutomationRow, note: string, runRequest: ScheduleControlResult["run_request"] = null): ScheduleControlResult {
  let spec = null;
  try { spec = row.trigger_type === "schedule" ? scheduleSpecFromConfig(row.config_json) : null; } catch { spec = null; }
  const active = row.status === "active";
  return {
    ok: true, category: "automation", id: row.id, title: row.name?.slice(0, 300) ?? null, status: row.status,
    schedule_description: spec ? describeScheduleSpec(spec).slice(0, 400) : row.trigger_type === "schedule" ? "schedule unreadable" : "runs only when started",
    next_run_at: active && row.trigger_type === "schedule" ? row.next_run_at : null,
    upcoming: spec && active ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : [],
    run_request: runRequest,
    explanation: note.slice(0, 1200),
  };
}

export const automationScheduleTarget: ScheduleTargetAdapter = {
  shared: true,
  async address(ctx, id) { await readable(ctx, id); },
  async prepare(ctx, id, op, input) {
    const row = await readable(ctx, id);
    if (!(op === "schedule.set_status" && input.status === row.status)) {
      await assertRoleAllows(ctx, { targetType: String(row.config_json?.target_type ?? "agent_run"), projectId: row.project_id });
      await assertManages(ctx, row);
    }
    if (op === "schedule.run_now") {
      if (row.status !== "active") throw new ScheduleTargetRefusal(409, "schedule_paused", "This Automation is paused; resume it before running it.");
      await lockAutomationFire(ctx.db, ctx.turn.spaceId, ctx.turn.person, { space_id: ctx.turn.spaceId, automation_id: id, ...(input.instruction ? { instruction: input.instruction } : {}) });
      return;
    }
    if (op === "schedule.set_status" && input.status === row.status) return;
    await lockAutomationConfiguration(ctx.db, ctx.turn.spaceId, ctx.turn.person, { space_id: ctx.turn.spaceId, automation_id: id, ...body(row, op, input) });
  },
  async execute(ctx, id, op, input) {
    const row = await readable(ctx, id);
    if (op === "schedule.run_now") {
      const fire = await AutomationService.forFireAdmissionTransaction(ctx.config, ctx.db).prepareFire({
        spaceId: ctx.turn.spaceId, automationId: id, actorUserId: ctx.turn.person, triggerType: "manual",
        ...(input.instruction ? { instruction: input.instruction } : {}),
      });
      const receipt = await enqueueAutomationFire(ctx.db, fire);
      return automationResult(row, "Queued one run now. Its next scheduled run is unchanged; check the outcome later with monitoring.status.list.",
        { job_id: receipt.job_id, status: receipt.status });
    }
    if (op === "schedule.set_status" && input.status === row.status) return automationResult(row, `Already ${row.status}; nothing changed.`);
    const updated = await AutomationService.forConfigurationTransaction(ctx.config, ctx.db).update({
      spaceId: ctx.turn.spaceId, automationId: id, actorUserId: ctx.turn.person, body: body(row, op, input),
    });
    const note = op === "schedule.update"
      ? `Rule changed in place${row.trigger_type !== "schedule" ? " (it now runs on this schedule)" : ""}; it was not paused, and its prompt, Project, permissions and history are unchanged. A run already queued is not repeated.`
      : updated.status === "paused" ? "Paused: no further scheduled runs until it is resumed." : "Resumed: it runs at the next slot of its rule; missed slots are not replayed.";
    const handover = updated.owner_user_id !== row.owner_user_id
      ? " This person changed when it runs, so its unattended runs now use their own access and permissions; the previous responsible person's permission for it ended."
      : "";
    return automationResult(updated, note + handover);
  },
  async prepareCreate(ctx, input) {
    await lockAutomationConfiguration(ctx.db, ctx.turn.spaceId, ctx.turn.person, { space_id: ctx.turn.spaceId, ...await createBody(ctx, input) });
  },
  async create(ctx, input) {
    const { project_id, project_folder_id, agent_id, ...rest } = await createBody(ctx, input);
    const row = await AutomationService.forConfigurationTransaction(ctx.config, ctx.db).create({
      spaceId: ctx.turn.spaceId, ownerUserId: ctx.turn.person,
      body: { ...rest, agent_id, ...(project_id ? { project_id } : {}), ...(project_folder_id ? { project_folder_id } : {}) },
    });
    return automationResult(row, row.project_id
      ? `${input.schedule ? "Created and scheduled" : "Created; it runs only when started"}. It is this Project's Automation: every Project writer can manage it, and its creator is recorded.`
      : input.schedule ? "Created and scheduled; it is the person's own Automation." : "Created; it runs only when started.");
  },
};

/**
 * The Space's Automation policy (`ruleAutomation`, policy/decisionCore.ts) lets a member below admin create or change
 * an Agent task or Workflow bound to a Project they manage; a personal (unbound) Automation stays the Space owner's
 * and admins'. Policy remains the authority and still decides every write; this answers the person's request
 * beforehand with what they can do instead of a generic denial. It widens nothing.
 */
async function assertRoleAllows(ctx: ScheduleTargetContext, shape: { targetType: string; projectId: string | null }): Promise<void> {
  if ((shape.targetType === "agent_run" || shape.targetType === "workflow") && shape.projectId) return;
  const role = await new PgAutomationRepository(ctx.db).getMembershipRole(ctx.turn.spaceId, ctx.turn.person);
  if (role === "owner" || role === "admin") return;
  throw new ScheduleTargetRefusal(409, "schedule_automation_admin_only", "In this Space only its owner or an admin may have a personal Automation that is not bound to a Project. The person can have it bound to a Project they write (in_project true in that Project's conversation), or ask the Space owner or an admin.");
}

/**
 * A Project Automation is managed by its Project's writers (within any explicit restriction, `canManageAutomation`);
 * a Project viewer or a person outside the restriction reads it and is told who can change it instead.
 */
async function assertManages(ctx: ScheduleTargetContext, row: AutomationRow): Promise<void> {
  if (await new PgAutomationRepository(ctx.db).canManage(row, ctx.turn.person)) return;
  if (!row.project_id) return; // A personal one stays the owner's; the service answers anyone else.
  throw new ScheduleTargetRefusal(409, "schedule_not_manager", row.manager_user_ids?.length
    ? "This Project Automation is restricted to the people its Project chose; the person can read it but not change or run it. Ask one of them or the Project owner."
    : "Only people who write to this Project can change or run its Automations; the person can read it. Ask a Project writer or the Project owner.");
}

async function createBody(ctx: ScheduleTargetContext, input: ScheduleCreateInput) {
  const inProject = input.in_project ?? ctx.turn.projectId !== null;
  if (ctx.turn.audience === "project_shared" && !inProject) {
    throw new ScheduleTargetRefusal(409, "schedule_private_here", "Others read this conversation, so an Automation created here belongs to its Project. Create a personal one where only the person reads.");
  }
  if (inProject && !ctx.turn.projectId) throw new ScheduleTargetRefusal(422, "schedule_no_project", "This conversation has no Project to bind the Automation to; pass in_project false.");
  const agentId = input.agent_id ?? ctx.actor.agent_id;
  if (!agentId) throw new ScheduleTargetRefusal(422, "schedule_agent_required", "Name the Agent that runs it (agent_id).");
  // A Project-bound Automation runs in the Project's primary active folder, as the Automations page chooses it.
  const folder = inProject ? (await ctx.db.query<{ id: string }>(
    `SELECT id FROM project_folders WHERE space_id=$1 AND project_id=$2 AND status='active'
      ORDER BY is_primary DESC, created_at, id LIMIT 1`, [ctx.turn.spaceId, ctx.turn.projectId])).rows[0]?.id ?? null : null;
  if (!input.prompt === !input.workflow) {
    throw new ScheduleTargetRefusal(422, "schedule_target_required", "Give prompt for an Agent task or workflow for a Workflow, not both.");
  }
  const projectId = inProject ? ctx.turn.projectId : null;
  await assertRoleAllows(ctx, { targetType: input.workflow ? "workflow" : "agent_run", projectId });
  const target = input.workflow
    ? { target_type: "workflow", workflow_asset_key: await workflowKey(ctx, input.workflow.asset_key, { projectId, agentId }), workflow_resolution: "pin", input_json: input.workflow.input ?? {} }
    : { target_type: "agent_run", prompt: input.prompt };
  return {
    name: input.name, agent_id: agentId, project_id: projectId, project_folder_id: folder,
    trigger_type: input.schedule ? "schedule" : "manual",
    config_json: { ...target, ...(input.schedule ? { schedule: input.schedule } : {}) },
  };
}

/**
 * Which Workflow templates may be named and bound here. Only Workflows whose approved version the new Automation can
 * actually resolve, and that every reader of this conversation may hear named, are candidates for the exact key, the
 * exact name and the list of alternatives alike, so a refusal never names (and a key never binds) another Project's or
 * person's Workflow:
 * - the Space's and the system's own, everywhere;
 * - the bound Project's own, when the Automation is bound to this conversation's Project;
 * - the person's own personal Workflow, only for a personal Automation in a conversation only they read;
 * - the running Agent's own, only where only the person reads.
 * The asset read rule (`canReadAssetOwnerScope`) still applies on top, and the Automation service resolves and pins the
 * approved version under the same scope.
 */
export function workflowBindable(
  row: { owner_scope_type: string; owner_scope_id: string | null },
  where: { audience: "private" | "project_shared"; person: string; projectId: string | null; agentId: string | null },
): boolean {
  if (row.owner_scope_type === "space" || row.owner_scope_type === "system") return true;
  if (row.owner_scope_type === "project") return Boolean(where.projectId && row.owner_scope_id === where.projectId);
  if (where.audience !== "private") return false;
  if (row.owner_scope_type === "user") return !where.projectId && row.owner_scope_id === where.person;
  if (row.owner_scope_type === "agent") return Boolean(where.agentId && row.owner_scope_id === where.agentId);
  return false;
}

/**
 * The Workflow template the person named, by key or exact display name, among those they may use here
 * (`workflowBindable` and the asset read rule). A miss lists only those same candidates.
 */
async function workflowKey(ctx: ScheduleTargetContext, named: string, bound: { projectId: string | null; agentId: string }): Promise<string> {
  const { canReadAssetOwnerScope } = await import("../evolution/assetAccess.js");
  const rows = (await ctx.db.query<{ asset_key: string; display_name: string; space_id: string | null; owner_scope_type: string; owner_scope_id: string | null; metadata_json: Record<string, unknown> | null }>(
    `SELECT asset_key,display_name,space_id,owner_scope_type,owner_scope_id,metadata_json FROM evolvable_assets
      WHERE asset_type='workflow_template' AND status='active' AND (space_id=$1 OR space_id IS NULL)
      ORDER BY (asset_key=$2) DESC, space_id NULLS LAST, display_name, asset_key LIMIT 200`, [ctx.turn.spaceId, named])).rows;
  const identity = { spaceId: ctx.turn.spaceId, userId: ctx.turn.person };
  const where = { audience: ctx.turn.audience, person: ctx.turn.person, projectId: bound.projectId, agentId: bound.agentId };
  const usable = [];
  for (const row of rows) if (workflowBindable(row, where) && await canReadAssetOwnerScope(ctx.db, identity, row as never)) usable.push(row);
  const exact = usable.find((row) => row.asset_key === named);
  if (exact) return exact.asset_key;
  const byName = usable.filter((row) => row.display_name.trim().toLowerCase() === named.trim().toLowerCase());
  if (byName.length === 1) return byName[0]!.asset_key;
  const shown = (byName.length > 1 ? byName : usable).slice(0, 20).map((row) => `${row.display_name} (key ${row.asset_key})`);
  throw new ScheduleTargetRefusal(409, "schedule_workflow_not_found", `${byName.length > 1 ? "Several Workflows have that name; pass the key of the one the person means." : `No Workflow with that key or name that this person may use ${bound.projectId ? "in this Project" : "for a personal Automation"}.`}${shown.length ? ` They may use: ${shown.join("; ")}.` : " Ask them which one."}`);
}
