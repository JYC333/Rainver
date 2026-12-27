/**
 * Schedule requests (`.agent/architecture/SYSTEM_ACTIONS.md`, "Schedule control"): the person's own items from a
 * conversation others read (a Project's mainline or a Room).
 *
 * There the Agent never sees the person's own kinds (`monitoring.status.list` withholds them) and `schedule.update`
 * refuses them, so `schedule.request_own` drafts an owner-only card (`schedule_request`, private, owner-only type)
 * carrying only what the person said in the conversation: the action, the time rule, the kind they named. Under the
 * reply only that person sees it; on it they choose one of their own items (`schedule.request.options`, read live
 * for their browser only, and `schedule.request.choose`) and accept the revision they were shown. Acceptance rechecks
 * that they are still an active member who reads the Project and applies the change through the same category
 * adapter as a private turn (`scheduleTargets.ts`), so the owning domain's owner rules, consent, budget and delivery
 * decide it. The Agent reads back only the request's state (`schedule.request_status`): never which item, its
 * title, id or times.
 */
import {
  ScheduleRequestProposalPayloadSchema, type MonitoringCategory, type OperationActor, type OperationInput, type RegisteredSystemActionDefinition,
  type ScheduleControlResult, type ScheduleRequestChosen, type ScheduleRequestOptions, type ScheduleRequestProposalPayload, type ScheduleRequestResult,
  type ScheduleSpec,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { runHostWorkOutsideOperation } from "../../db/operationTransaction.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { lockActivePerson } from "../access/activePerson.js";
import { canReadProject } from "../projects/access.js";
import { proposalRevisionSql } from "../proposals/proposalRevision.js";
import type { ProposalApplierRegistry } from "../proposals/applierRegistry.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { assertDirectInstructionActor, sessionActor } from "../systemActions/operations/actor.js";
import { hidden, markedRefusal, OperationError, OperationRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { describeScheduleSpec, InvalidScheduleError, normalizeScheduleSpec, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { scheduleControlTurn } from "./monitoringAudience.js";
import type { MonitoringTurn } from "./monitoringAudience.js";
import { ScheduleTargetRefusal, type ScheduleDomainCommands, type ScheduleTargetInput, type ScheduleTargetOperation } from "./scheduleTargetTypes.js";

export const SCHEDULE_REQUEST_PROPOSAL = "schedule_request";
const DOMAIN = "schedules";
const EXPIRES_MS = 7 * 86_400_000;
const CHOICES_MAX = 100;
type Action = ScheduleRequestProposalPayload["action"];

/**
 * The person's own kinds a card can apply each action to (the kinds their adapters take it for without a Run). The
 * Project-visible kinds whose changes draft a card in the conversation itself (Project monitoring, Gmail application
 * updates) are changed by the Agent directly there. Pausing a Following topic on the card commits its Runs'
 * cancellation with the pause; the process stop follows the acceptance's commit (`proposal.accept` runs the adapter's
 * `afterCommit`, `scheduleRequestAfterCommit`), and the Run sweep finishes one it missed.
 */
const KINDS: Record<Action, readonly MonitoringCategory[]> = {
  update: ["automation", "gmail_digest", "source_channel", "source_processing_rule", "source_goal", "daily_capture_report", "phd_opportunity_search"],
  set_status: ["automation", "gmail_monitor", "gmail_digest", "source_channel", "source_processing_rule", "source_goal", "daily_capture_report", "phd_opportunity_search", "phd_reminders"],
  run_now: ["automation", "gmail_digest", "source_channel", "source_processing_rule", "source_goal", "daily_capture_report", "phd_opportunity_search"],
};
function kindsFor(payload: Pick<ScheduleRequestProposalPayload, "action" | "status" | "kind">): MonitoringCategory[] {
  return KINDS[payload.action].filter((kind) => !payload.kind || kind === payload.kind);
}

const OPERATION: Record<Action, ScheduleTargetOperation> = { update: "schedule.update", set_status: "schedule.set_status", run_now: "schedule.run_now" };
const KIND_LABEL: Record<MonitoringCategory, string> = {
  gmail_mailbox: "Gmail mailbox", gmail_monitor: "Gmail new-mail monitor", gmail_digest: "Gmail summary", gmail_application_update: "Gmail application updates",
  project_monitoring: "Project monitoring", automation: "Automation", source_goal: "Following topic", source_channel: "Source collection",
  source_processing_rule: "Source processing rule", daily_capture_report: "daily capture report", phd_opportunity_search: "PhD opportunity search",
  phd_reminders: "PhD application reminders",
};

function what(payload: Pick<ScheduleRequestProposalPayload, "action" | "schedule" | "status" | "kind">): string {
  const item = payload.kind ? `your ${KIND_LABEL[payload.kind]}` : "one of your own items";
  if (payload.action === "update") return `Change when ${item} runs to: ${describeScheduleSpec(payload.schedule!)}`;
  if (payload.action === "set_status") return `${payload.status === "paused" ? "Pause" : "Resume"} ${item}`;
  return `Run ${item} once now, without moving its next scheduled run`;
}

/** The card's text: what was asked here, never which item (the choice is shown beside it, to its owner alone). */
export function scheduleRequestCardSummary(payload: ScheduleRequestProposalPayload): string {
  return `${what(payload)}. You asked: "${payload.request_text}". Choose the item below and accept; nothing changes until you do, and declining changes nothing. Only you see this card: the Agent and others in this conversation never learn which item, and the change follows that item's own rules and permissions.`.slice(0, 2000);
}

function refuse(status: 409 | 422, code: string, message: string): never {
  throw new OperationRefusal(status, DOMAIN, message, { code });
}

/**
 * A refusal the person reads. On their own card (choose, accept) the chosen item's adapter runs that item's own domain
 * checks, which answer with HTTP errors (a daily report's `DailyReportRefusal` included): those become the card's
 * refusal rather than a server error. A missing or unreadable item reads exactly like an unknown id, so the card says
 * no more about another person's items than an unknown id does; a denied change keeps its reason. The card's own
 * hidden answers (another person's card, a person no longer active) are raised outside the adapter and stay hidden.
 */
export function asRefusal(error: unknown, onCard = false): unknown {
  if (error instanceof ScheduleTargetRefusal) return new OperationRefusal(error.status, DOMAIN, error.message, { code: error.code });
  if (error instanceof InvalidScheduleError) return new OperationRefusal(422, DOMAIN, error.message, { code: "schedule_invalid" });
  // The item's own domain command answers an item the person cannot reach with the hidden not-found.
  const missing = error instanceof OperationError && !(error instanceof OperationRefusal) && error.httpStatus === 404;
  if (onCard && (error instanceof HttpError || missing)) {
    if (missing || (error as HttpError).statusCode === 404) {
      return new OperationRefusal(409, DOMAIN, "That item is not one of yours this request can change (or it no longer exists). Choose another item, or decline.", { code: "schedule_target_not_found" });
    }
    const http = error as HttpError;
    if (http.statusCode === 403) return new OperationRefusal(409, DOMAIN, http.message, { code: "schedule_not_permitted" });
    return markedRefusal(http, DOMAIN) ?? error;
  }
  return error;
}

function result(id: string, payload: Pick<ScheduleRequestProposalPayload, "action" | "schedule">, state: ScheduleRequestResult["state"], explanation: string): ScheduleRequestResult {
  const spec = payload.action === "update" ? payload.schedule : null;
  return {
    ok: true, request_id: id, state,
    schedule_description: spec ? describeScheduleSpec(spec).slice(0, 400) : null,
    upcoming: spec && state === "pending" ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : [],
    explanation: explanation.slice(0, 1200),
  };
}

const PENDING_NOTE = "Nothing has changed yet. Under your reply only the person who asked sees a card; on it they choose which of their own items this applies to and accept it there. Tell them to look at it; do not say whether they have such an item, guess its name, or ask them to move to another conversation. Check later with schedule.request_status, which never says which item.";

/** `schedule.request_own`: the person's own direct turn where others read, about the person's own items. */
async function requestOwn(db: Queryable, raw: OperationInput<"schedule.request_own">, actor: OperationActor, turn: MonitoringTurn, key: string | null): Promise<ScheduleRequestResult> {
  if (turn.audience === "private" || !turn.projectId) {
    refuse(409, "schedule_request_not_needed", "Only the person reads this conversation: read their items with monitoring.status.list and change them with schedule.update, schedule.set_status or schedule.run_now.");
  }
  if (key) {
    const existing = (await db.query<{ id: string; payload_json: unknown }>(
      `SELECT id,payload_json FROM proposals WHERE space_id=$1 AND created_by_run_id=$2 AND proposal_type=$3 AND action_idempotency_key=$4`,
      [turn.spaceId, actor.run_id, SCHEDULE_REQUEST_PROPOSAL, key])).rows[0];
    const stored = existing && ScheduleRequestProposalPayloadSchema.safeParse(existing.payload_json);
    if (existing && stored?.success) return result(existing.id, stored.data, "pending", PENDING_NOTE);
  }
  let schedule: ScheduleSpec | null = null;
  if (raw.action === "update") {
    if (!raw.schedule || raw.status) refuse(422, "schedule_request_invalid", "update takes the new time rule (schedule) and no status.");
    try { schedule = normalizeScheduleSpec(raw.schedule); } catch (error) { throw asRefusal(error); }
  } else if (raw.action === "set_status") {
    if (!raw.status || raw.schedule) refuse(422, "schedule_request_invalid", "set_status takes status (active or paused) and no schedule.");
  } else if (raw.schedule || raw.status) {
    refuse(422, "schedule_request_invalid", "run_now takes neither a schedule nor a status.");
  }
  const draft = { action: raw.action, schedule, status: raw.status ?? null, kind: raw.kind ?? null };
  if (draft.kind && !kindsFor(draft).length) {
    // About the kind in general, never about what the person has.
    if (draft.kind === "project_monitoring" || draft.kind === "gmail_application_update") {
      refuse(409, "schedule_request_shared_kind", "That kind is the Project's and is visible here: read it with monitoring.status.list and change it directly with schedule.update, schedule.set_status or schedule.run_now.");
    }
    refuse(422, "schedule_not_supported", draft.kind === "gmail_monitor" || draft.kind === "gmail_mailbox"
      ? "A Gmail new-mail monitor or mailbox has no time rule of its own (new mail triggers it); a monitor can only be paused or resumed. For mail at set times ask for a Gmail summary (gmail_digest)."
      : draft.kind === "phd_reminders" ? "PhD application reminders follow each application's due date; they can only be paused or resumed."
      : `That kind cannot take this request.`);
  }
  const run = (await db.query<{ session_id: string | null }>(`SELECT session_id FROM runs WHERE id=$1 AND space_id=$2`, [actor.run_id, turn.spaceId])).rows[0];
  const payload = ScheduleRequestProposalPayloadSchema.parse({
    proposal_type: SCHEDULE_REQUEST_PROPOSAL, action_id: "schedule.request_own", ...draft,
    request_text: raw.request_text.trim(), project_id: turn.projectId, session_id: run?.session_id ?? null, choice: null,
  });
  const proposal = await insertProposalRow(db, {
    spaceId: turn.spaceId, proposalType: SCHEDULE_REQUEST_PROPOSAL,
    title: "Schedule change for one of your items", summary: scheduleRequestCardSummary(payload),
    rationale: "Drafted from the person's request in a conversation others read. Only they see it and choose the item; the Agent never learns which.",
    payload: payload as Record<string, unknown>,
    createdByUserId: null, createdByAgentId: actor.agent_id, createdByRunId: actor.run_id, ownerUserId: turn.person,
    visibility: "private", riskLevel: "medium", projectId: null, actionIdempotencyKey: key,
    expiresAt: new Date(Date.now() + EXPIRES_MS).toISOString(),
  });
  return result(proposal.id, payload, "pending", PENDING_NOTE);
}

/**
 * Who may read a request's state: the person's own direct turn (no delegation, continuation or schedule in its lineage)
 * in a conversation of a Project they still read. A read-only query, so it takes no person lock; it answers the state
 * of that person's own request of the same Project only.
 */
async function statusTurn(db: Queryable, actor: OperationActor): Promise<{ person: string; spaceId: string; projectId: string | null }> {
  if (actor.principal.kind !== "agent" || !actor.run_id || !actor.on_behalf_of_user_id) throw hidden();
  await assertDirectInstructionActor(db, actor);
  const run = (await db.query<{ project_id: string | null; session_project_id: string | null }>(
    `SELECT r.project_id,s.project_id AS session_project_id FROM runs r LEFT JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
      WHERE r.id=$1 AND r.space_id=$2`, [actor.run_id, actor.space_id])).rows[0];
  const projectId = run?.project_id ?? run?.session_project_id ?? null;
  const person = actor.on_behalf_of_user_id;
  return { person, spaceId: actor.space_id, projectId: projectId && await canReadProject(db, actor.space_id, projectId, person) ? projectId : null };
}

/** `schedule.request_status`: the same person's turn in a conversation of the same Project; the state only. */
async function requestStatus(db: Queryable, requestId: string, turn: { person: string; spaceId: string; projectId: string | null }): Promise<ScheduleRequestResult> {
  const row = (await db.query<{ status: string; expired: boolean; owner_user_id: string | null; payload_json: unknown }>(
    `SELECT status,(expires_at IS NOT NULL AND expires_at<=now()) AS expired,owner_user_id,payload_json FROM proposals
      WHERE id=$1 AND space_id=$2 AND proposal_type=$3`, [requestId, turn.spaceId, SCHEDULE_REQUEST_PROPOSAL])).rows[0];
  const payload = row && ScheduleRequestProposalPayloadSchema.safeParse(row.payload_json);
  if (!row || !payload?.success || !turn.projectId || row.owner_user_id !== turn.person || payload.data.project_id !== turn.projectId) {
    refuse(409, "schedule_request_not_found", "No such request of this person in this Project. Use the request_id schedule.request_own returned.");
  }
  const data = payload.data;
  if (row.status === "accepted") return result(requestId, data, "applied", "The person accepted it on their card and it was applied to the item they chose; that item's own status panel shows its next runs. Do not guess which item.");
  if (row.status === "rejected") return result(requestId, data, "declined", "The person declined it; nothing changed.");
  if (row.status === "pending" && !row.expired) return result(requestId, data, "pending", PENDING_NOTE);
  return result(requestId, data, "expired", "It was not accepted in time; nothing changed. Draft a new request if they still want it.");
}

interface CardRow { id: string; status: string; expired: boolean; owner_user_id: string | null; visibility: string; payload_json: unknown; summary: string | null; revision: string }

/** The caller's own request card, or the hidden 404 (anyone else, the Space owner and admins included). */
async function ownCard(db: Queryable, actor: OperationActor, proposalId: string) {
  if (actor.principal.kind !== "user" || !actor.on_behalf_of_user_id) throw hidden();
  const row = (await db.query<CardRow>(
    `SELECT p.id,p.status,(p.expires_at IS NOT NULL AND p.expires_at<=now()) AS expired,p.owner_user_id,p.visibility,p.payload_json,p.summary,
            ${proposalRevisionSql("p")} AS revision
       FROM proposals p WHERE p.id=$1 AND p.space_id=$2 AND p.proposal_type=$3`, [proposalId, actor.space_id, SCHEDULE_REQUEST_PROPOSAL])).rows[0];
  if (!row || row.owner_user_id !== actor.on_behalf_of_user_id || row.visibility !== "private") throw hidden();
  const payload = ScheduleRequestProposalPayloadSchema.safeParse(row.payload_json);
  if (!payload.success) throw hidden();
  return { row, payload: payload.data };
}

/** The person, still active, acting as only they read the card's Project (which they must still read). */
async function ownerTurn(db: Queryable, spaceId: string, person: string, projectId: string): Promise<MonitoringTurn> {
  try { await lockActivePerson(db, spaceId, person); } catch { throw hidden(); }
  if (!await canReadProject(db, spaceId, projectId, person)) {
    refuse(409, "schedule_request_project_gone", "You no longer read the Project this request was made in, so it cannot be applied. Change the item on its own page.");
  }
  return { person, spaceId, projectId, audience: "private" };
}

function targetInput(payload: ScheduleRequestProposalPayload): ScheduleTargetInput {
  return payload.action === "update" ? { schedule: payload.schedule! } : payload.action === "set_status" ? { status: payload.status! } : {};
}

/**
 * The domain commands the adapters run, built once per configuration as the runtime builds them for the schedule
 * tools: host construction (each captures its module's pool), never part of the operation's own work.
 */
const builtCommands = new WeakMap<ServerConfig, ScheduleDomainCommands>();
async function domainCommands(config: ServerConfig): Promise<ScheduleDomainCommands> {
  const cached = builtCommands.get(config);
  if (cached) return cached;
  const { scheduleDomainCommands } = await import("./scheduleTargets.js");
  const built = await runHostWorkOutsideOperation(async () => scheduleDomainCommands(config));
  builtCommands.set(config, built);
  return built;
}

async function adapterContext(db: Queryable, config: ServerConfig, turn: MonitoringTurn) {
  return { db, config, actor: sessionActor({ spaceId: turn.spaceId, userId: turn.person }), turn, commands: await domainCommands(config) };
}

async function optionsOf(config: ServerConfig, actor: OperationActor, card: Awaited<ReturnType<typeof ownCard>>): Promise<ScheduleRequestOptions> {
  const applies = card.row.status === "pending" && !card.row.expired;
  const categories = kindsFor(card.payload);
  const choices: ScheduleRequestOptions["choices"] = [];
  let incomplete = false;
  if (applies && categories.length) {
    // The person's own items, as only they read that Project (monitoring.status.mine): to this browser only.
    const { listOwnMonitoringStatus } = await import("./monitoringStatusTool.js");
    const identity = { spaceId: actor.space_id, userId: actor.on_behalf_of_user_id! };
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const read = await runHostWorkOutsideOperation(() => listOwnMonitoringStatus(getDbPool(config.databaseUrl!), config, identity,
        { project_id: card.payload.project_id, categories, limit: 50, ...(cursor ? { cursor } : {}) }));
      if (read.unavailable.length || read.truncated.length) incomplete = true;
      for (const item of read.items) {
        if (item.owner !== "you" || item.state === "ended") continue;
        choices.push({ category: item.category, id: item.id, title: item.title, state: item.state, cadence: item.cadence, next_run_at: item.next_run_at,
          selected: card.payload.choice?.category === item.category && card.payload.choice.id === item.id });
      }
      if (!read.next_cursor) break;
      cursor = read.next_cursor;
      if (page === 2) incomplete = true;
    }
  }
  if (choices.length > CHOICES_MAX) incomplete = true;
  return {
    proposal_id: card.row.id, applies, action: card.payload.action,
    schedule_description: card.payload.action === "update" && card.payload.schedule ? describeScheduleSpec(card.payload.schedule).slice(0, 400) : null,
    choices: choices.slice(0, CHOICES_MAX), incomplete, summary: card.row.summary, card_revision: applies ? card.row.revision : null,
  };
}

/** The owner's choice: checked by that item's own adapter now (locks and rules, no write), recorded on the card. */
async function choose(db: Queryable, config: ServerConfig, actor: OperationActor, input: OperationInput<"schedule.request.choose">): Promise<ScheduleRequestChosen> {
  const { lockProposalTransitions } = await import("../systemActions/operations/proposalTransitions.js");
  const transitions = await lockProposalTransitions(db, actor.space_id, [input.proposal_id]);
  const card = await ownCard(db, actor, input.proposal_id);
  if (card.row.status !== "pending" || card.row.expired || transitions.hasLinked(card.row.id)) {
    refuse(409, "schedule_request_not_pending", "This request was already decided or has expired. Ask again in the conversation.");
  }
  if (!kindsFor(card.payload).includes(input.category)) refuse(409, "schedule_request_kind_not_offered", "This request does not apply to that kind of item.");
  const turn = await ownerTurn(db, actor.space_id, actor.on_behalf_of_user_id!, card.payload.project_id);
  const { scheduleTarget } = await import("./scheduleTargets.js");
  try {
    await scheduleTarget(input.category).prepare(await adapterContext(db, config, turn), input.id, OPERATION[card.payload.action], targetInput(card.payload));
  } catch (error) { throw asRefusal(error, true); }
  const payload = { ...card.payload, choice: { category: input.category, id: input.id } };
  const { revisePendingPayload } = await import("../proposals/payloadRevision.js");
  const revisedId = await revisePendingPayload(db, transitions, actor.space_id, card.row.id, payload as Record<string, unknown>);
  if (revisedId !== card.row.id) throw new OperationError("operation_conflict", 409);
  const after = await ownCard(db, actor, card.row.id);
  return { proposal_id: card.row.id, choice: payload.choice, summary: after.row.summary, card_revision: after.row.revision };
}

/**
 * `schedule_request` applier: only its owner, deciding on the card the revision that showed their choice. Applied
 * through the chosen item's adapter as that person (the same checks and writes as their private turn); a refusal
 * leaves the card pending with the reason, so they can choose another item or decline.
 */
export function registerScheduleRequestProposalApplier(registry: ProposalApplierRegistry): void {
  registry.register(SCHEDULE_REQUEST_PROPOSAL, async ({ db, config, proposal, userId, ownerCardDecision, revisionConfirmed }) => {
    const payload = ScheduleRequestProposalPayloadSchema.parse(proposal.payload_json);
    if (!ownerCardDecision || !proposal.owner_user_id || proposal.owner_user_id !== userId || proposal.visibility !== "private") throw hidden();
    if (!payload.choice || !revisionConfirmed) refuse(409, "schedule_request_not_chosen", "Choose the item on the card in its conversation, then accept it there.");
    if (!kindsFor(payload).includes(payload.choice.category)) refuse(409, "schedule_request_kind_not_offered", "This request does not apply to that kind of item.");
    const turn = await ownerTurn(db, proposal.space_id, userId, payload.project_id);
    const { scheduleTarget } = await import("./scheduleTargets.js");
    const adapter = scheduleTarget(payload.choice.category);
    const ctx = await adapterContext(db, config, turn);
    const op = OPERATION[payload.action];
    let applied: ScheduleControlResult;
    try {
      await adapter.prepare(ctx, payload.choice.id, op, targetInput(payload));
      applied = await adapter.execute(ctx, payload.choice.id, op, targetInput(payload));
    } catch (error) { throw asRefusal(error, true); }
    return { result_type: "schedule_request", result: {
      category: applied.category, id: applied.id, title: applied.title, status: applied.status, schedule_description: applied.schedule_description,
      next_run_at: applied.next_run_at, upcoming: applied.upcoming, run_request: applied.run_request, explanation: applied.explanation,
    } };
  });
}

/**
 * After a card's acceptance commits: the chosen item's deferred post-commit step (e.g. stopping the Runs a Following
 * topic's pause cancelled), exactly as after the same change in the person's own turn. Rebuildable and best effort.
 */
export async function scheduleRequestAfterCommit(config: ServerConfig, output: { result_type?: unknown; result?: unknown } | null, actor: OperationActor): Promise<void> {
  if (output?.result_type !== "schedule_request") return;
  const result = output.result as ScheduleControlResult | undefined;
  if (!result?.category) return;
  const { scheduleTarget } = await import("./scheduleTargets.js");
  await scheduleTarget(result.category).afterCommit?.(config, result, actor);
}

/** Agent tools (`schedule.request_own`, `schedule.request_status`) and the owner's card reads/choice (user principal). */
export function scheduleRequestRegistrations(config: ServerConfig, definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  const runScope = async (_db: Queryable, _raw: unknown, actor: OperationActor) => ({
    authority: `space:${actor.space_id}:run:${actor.run_id ?? "none"}`, targets: {}, resourceType: "run", resourceId: actor.run_id,
  });
  const cardScope = async (_db: Queryable, raw: unknown) => {
    const proposalId = (raw as { proposal_id: string }).proposal_id;
    return { authority: `proposal:${proposalId}`, targets: { proposal_id: proposalId }, resourceType: "proposal", resourceId: proposalId };
  };
  const owns = async (db: Queryable, raw: unknown, actor: OperationActor) => { await ownCard(db, actor, (raw as { proposal_id: string }).proposal_id); };
  const classifyError = (error: unknown) => {
    const refusal = asRefusal(error);
    return refusal instanceof OperationRefusal ? refusal : undefined;
  };
  // The owner's choice on their own card: the chosen item's domain refusals are theirs to read.
  const classifyCardError = (error: unknown) => {
    const refusal = asRefusal(error, true);
    return refusal instanceof OperationRefusal ? refusal : undefined;
  };
  return [
    {
      definition: definitions.get("schedule.request_own")!,
      resolve: runScope,
      async authorize(db, _raw, actor) { await scheduleControlTurn(db, actor); },
      classifyError,
      async execute(db, raw, actor, invocation) {
        return requestOwn(db, raw as OperationInput<"schedule.request_own">, actor, await scheduleControlTurn(db, actor), invocation?.idempotencyKey ?? null);
      },
    },
    {
      definition: definitions.get("schedule.request_status")!,
      readKind: "metadata",
      resolve: runScope,
      async authorize(db, _raw, actor) { await statusTurn(db, actor); },
      classifyError,
      async execute(db, raw, actor) { return requestStatus(db, (raw as { request_id: string }).request_id, await statusTurn(db, actor)); },
    },
    {
      definition: definitions.get("schedule.request.options")!,
      readKind: "metadata",
      resolve: cardScope,
      authorize: owns,
      async execute(db, raw, actor) { return optionsOf(config, actor, await ownCard(db, actor, (raw as { proposal_id: string }).proposal_id)); },
    },
    {
      definition: definitions.get("schedule.request.choose")!,
      resolve: cardScope,
      authorize: owns,
      // A replayed choice names the owner's item: only to that owner.
      authorizeResult: owns,
      classifyError: classifyCardError,
      async execute(db, raw, actor) { return choose(db, config, actor, raw as OperationInput<"schedule.request.choose">); },
    },
  ];
}
