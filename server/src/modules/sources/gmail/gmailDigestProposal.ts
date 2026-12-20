/**
 * `source.gmail.digest.propose` — an Agent turns "send me a summary of my mail
 * every morning at 8" into the one confirmation card of a scheduled digest
 * (ADR 0033 phase B). It reads no mail and returns no mail data.
 *
 * Only in the mailbox owner's own turn (`manual`, not delegated or
 * unattended) of an ordinary conversation of a Project — their own private
 * conversation (whose audience is the owner alone), a Room or the Project
 * mainline (whose every reader reads the Project) — which is the conversation
 * the digest will deliver into, and only for an active connection on which the
 * owner turned Agent reads on. The draft is a private `gmail_digest_create`
 * proposal (owner-only type, shown and decidable only by the owner, also in a
 * Room): its card shows the mailbox, kind, time and time zone, window and the
 * delivery conversation, and only the owner can accept it
 * (`registerGmailDigestProposalApplier`), which writes the consent and the
 * digest together. Scenario check, replay lookup and insert share one
 * transaction behind the owner's person lock and mutex.
 */
import type { GmailDigestProposeInput, ScheduleSpec, SystemActionId } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { canReadProject } from "../../projects/access.js";
import { insertProposalRow } from "../../proposals/reviewPackets.js";
import { withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import type { RunRecord } from "../../runs/repository.js";
import type { SystemActionExecutor } from "../../systemActions/gateway.js";
import { lockGmailOwner } from "./gmailConnections.js";
import { gmailMonitorScenarioAllowed } from "./gmailMonitorProposal.js";
import { gmailSummaryRule, validGmailDigestTimeZone } from "./gmailDigestSchedule.js";
import { describeScheduleSpec, InvalidScheduleError } from "../../scheduler/scheduleSpec.js";
import { gmailDigestConversationAdmits } from "./gmailDigests.js";
import { gmailTaskChoice, gmailTaskScheduleText, resolveGmailTaskTarget, type GmailTaskTarget } from "./gmailTaskTarget.js";
import { currentApplicationUpdateRuntime } from "./gmailApplicationUpdateRuns.js";
import { gmailCardAudience, gmailCardAudienceText } from "./gmailApplicationSharedConversation.js";
import type { GmailCardAudience } from "@rainver/protocol";
import { effectiveRunTrigger } from "../../systemActions/effectiveRunTrigger.js";
import { scenarioOrigin } from "../../plugins/dataAccess.js";

const TOOL = "source.gmail.digest.propose" as const;
type Refusal = "gmail_digest_private_turn_required" | "gmail_digest_audience_outside_project" | "gmail_not_connected" | "gmail_digest_mailbox_ambiguous" | "gmail_digest_time_zone_invalid" | "gmail_digest_schedule_invalid" | "gmail_digest_runtime_unresolved"
  | "gmail_digest_target_ambiguous" | "gmail_digest_target_not_found" | "gmail_digest_target_conflict";

const refusal = (code: Refusal, message: string, extra: Record<string, unknown> = {}) => ({
  modelResult: { ok: false, error: code, message, ...extra },
  summary: { tool_name: TOOL, ok: false, error: code },
});
const PRIVATE = "A Gmail digest can only be set up by the mailbox owner, in their own turn, in a conversation of a Project: their private conversation, a Room or the Project mainline. Ask them to continue there.";
const OUTSIDE = "Someone who reads this conversation does not work in its Project, so a Gmail digest cannot be delivered here. The owner sets it up in another conversation of the Project whose readers all work in it: their private conversation, a Room or the mainline.";

interface StoredRun {
  id: string; space_id: string; agent_id: string | null; project_id: string | null; visibility: string; owner_user_id: string | null;
  session_id: string | null; trigger_origin: string; delegation_id: string | null; instructed_by_agent_id: string | null;
  instructed_by_user_id: string | null; parent_run_id: string | null;
}

export async function proposeGmailDigest(db: Queryable, runId: string, spaceId: string, input: GmailDigestProposeInput, idempotencyKey: string | null,
  options: {
    draftOnly?: (part: { payload: Record<string, unknown>; summary: string; change: boolean }) => void;
    /**
     * Combined card only (ADR 0035 §2): the task this part is about, already resolved by the combined card
     * (`resolveGmailTaskTarget`): a new digest, exactly the digest it changes in place (`replaces_digest_id`, its
     * version — the accepted card in force and its time — frozen with the card, so a card drafted against an earlier
     * version never applies) with `note` saying how it differs, or an ended one it sets up again.
     */
    target?: { resolved: GmailTaskTarget; note?: string };
  } = {}) {
  const owner = (await db.query<{ instructed_by_user_id: string | null }>(`SELECT instructed_by_user_id FROM runs WHERE id=$1 AND space_id=$2`, [runId, spaceId])).rows[0]?.instructed_by_user_id ?? null;
  if (!owner) return refusal("gmail_digest_private_turn_required", PRIVATE);
  return withQueryableTransaction(db, async (tx) => {
    try { await lockActivePerson(tx, spaceId, owner); } catch { return refusal("gmail_digest_private_turn_required", "The mailbox owner is no longer an active member here."); }
    // Person → Run → mutex, as every Gmail release of this same Run takes them (never the mutex first).
    const run = (await tx.query<StoredRun>(`SELECT id,space_id,agent_id,project_id,visibility,owner_user_id,session_id,trigger_origin,delegation_id,instructed_by_agent_id,
        instructed_by_user_id,parent_run_id FROM runs WHERE id=$1 AND space_id=$2 FOR SHARE`, [runId, spaceId])).rows[0];
    await lockGmailOwner(tx, { spaceId, userId: owner });
    if (!run || run.instructed_by_user_id !== owner || !run.agent_id || !run.session_id) return refusal("gmail_digest_private_turn_required", PRIVATE);
    // The conversation the digest delivers into: an ordinary conversation of a Project the owner reads.
    const session = (await tx.query<{ project_id: string | null; room_id: string | null }>(
      `SELECT project_id,room_id FROM sessions WHERE id=$1 AND space_id=$2 AND status='active' AND project_id IS NOT NULL AND (room_id IS NOT NULL OR user_id=$3)`,
      [run.session_id, spaceId, owner])).rows[0];
    if (!session?.project_id || !await canReadProject(tx, spaceId, session.project_id, owner)) return refusal("gmail_digest_private_turn_required", PRIVATE);
    let audience: GmailCardAudience | null = null;
    if (session.room_id) {
      // A Room or mainline: the owner's own turn, and every reader of the conversation works in its Project.
      const effective = await effectiveRunTrigger(tx, run);
      if (scenarioOrigin(run, effective.origin) !== "manual" || effective.instructedByUserId !== owner) return refusal("gmail_digest_private_turn_required", PRIVATE);
      const conversation = await gmailDigestConversationAdmits(tx, { spaceId, ownerUserId: owner, projectId: session.project_id, sessionId: run.session_id, runId: run.id });
      if (!conversation) return refusal("gmail_digest_audience_outside_project", OUTSIDE);
      // The card names who reads the digest now and that later readers of the conversation's history read it too (ADR 0035 §1).
      audience = await gmailCardAudience(tx, { spaceId, sessionId: run.session_id, readers: conversation.readers, isMainline: conversation.isMainline });
    } else if (!(await gmailMonitorScenarioAllowed(tx, run))) return refusal("gmail_digest_private_turn_required", PRIVATE);
    // The Agent, runtime, model and session options the digest will run on, shown on the card and kept (ADR 0035 §3).
    const binding = await currentApplicationUpdateRuntime(tx, { spaceId, sessionId: run.session_id, agentId: run.agent_id });
    if (!binding) return refusal("gmail_digest_runtime_unresolved", "This conversation has no confirmed Agent runtime yet, so the card could not name what the digest runs on. Ask the owner to send a message here first, then try again.");
    if (idempotencyKey && !options.draftOnly) {
      const existing = (await tx.query<{ id: string; status: string }>(
        `SELECT id,status FROM proposals WHERE space_id=$1 AND created_by_run_id=$2 AND proposal_type='gmail_digest_create' AND action_idempotency_key=$3`,
        [spaceId, run.id, idempotencyKey])).rows[0];
      if (existing) return accepted(existing.id, existing.status);
    }
    const timing = input.kind === "daily" ? summaryTiming(input) : { local_time: null, time_zone: null };
    if ("refusal" in timing) return timing.refusal;
    const connections = (await tx.query<{ id: string; mailbox_email: string; generation: number }>(
      `SELECT id,mailbox_email,generation FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND status='active' AND agent_read_enabled ORDER BY connected_at FOR SHARE`,
      [spaceId, owner])).rows;
    const chosen = input.mailbox_email ? connections.filter((row) => row.mailbox_email.toLowerCase() === input.mailbox_email) : connections;
    if (!chosen.length) return refusal("gmail_not_connected", "No Gmail connection here allows Agent reads. The owner connects Gmail and turns on Agent reads under Connectors → Gmail first.");
    // The reply reaches the whole conversation: the owner's addresses are listed only in their private one.
    if (chosen.length > 1) return refusal("gmail_digest_mailbox_ambiguous", session.room_id ? "Ask the owner which mailbox, then pass mailbox_email." : "Ask which mailbox, then pass mailbox_email.", session.room_id ? {} : { mailboxes: chosen.map((row) => row.mailbox_email) });
    const connection = chosen[0]!;
    // Which digest the card is about (ADR 0039 §3): a new one, exactly the one named, or the person is asked which.
    const target = options.target?.resolved ?? await resolveGmailTaskTarget(tx, { spaceId, owner, connectionId: connection.id, projectId: session.project_id,
      kind: input.kind, here: run.session_id, shared: !!session.room_id }, { digest_id: input.digest_id, create_new: input.create_new });
    if (target.mode === "choose") return { modelResult: { ok: false, ...gmailTaskChoice(target) }, summary: { tool_name: TOOL, ok: false, error: target.code } };
    const localTime = timing.local_time;
    const timeZone = timing.time_zone;
    const deliverySchedule = "delivery_schedule" in timing ? timing.delivery_schedule ?? null : null;
    const kindTitle = input.kind === "daily" ? (deliverySchedule ? "Scheduled Gmail digest" : "Daily Gmail digest") : "Gmail monitor-match digest";
    const replaced = target.mode === "change" ? target.row : null;
    const note = options.target?.note ?? (replaced ? `now ${gmailTaskScheduleText(replaced)}${replaced.status === "paused" ? ", paused" : ""}` : "");
    const others = target.mode === "new" ? (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM gmail_digests WHERE space_id=$1 AND owner_user_id=$2
        AND gmail_connection_id=$3 AND project_id=$4 AND kind=$5 AND status<>'ended'`, [spaceId, owner, connection.id, session.project_id, input.kind])).rows[0]!.n : 0;
    const summary = (replaced ? `Changes one existing ${input.kind === "daily" ? "scheduled" : "monitor-match"} digest (${note}) in place, keeping its history${replaced.status === "paused" ? " and resuming it" : ""}, to: `
        : target.mode === "rebuild" ? "Sets up again the digest that ended when Google refused the mailbox, as a new digest: "
        : others ? `Adds another digest beside the ${others} of this kind already set up for this mailbox and Project (each runs, pauses and ends on its own): ` : "")
      + digestCardSummary({ kind: input.kind, mailbox_email: connection.mailbox_email, local_time: localTime, time_zone: timeZone, delivery_schedule: deliverySchedule, shared: !!session.room_id,
        agent_name: binding.agent_name, model_label: binding.model_label, audience });
    const payload = {
      proposal_type: "gmail_digest_create", action_id: TOOL, kind: input.kind, connection_id: connection.id, connection_generation: connection.generation,
      mailbox_email: connection.mailbox_email, project_id: session.project_id, session_id: run.session_id, agent_id: run.agent_id,
      local_time: localTime, time_zone: timeZone, ...(deliverySchedule ? { delivery_schedule: deliverySchedule } : {}),
      shared_conversation: !!session.room_id, runtime_binding: binding, ...(audience ? { audience } : {}),
      ...(replaced ? { replaces_digest_id: replaced.id, replaces_proposal_id: replaced.proposal_id, replaces_local_time: replaced.local_time,
        ...(replaced.delivery_schedule ? { replaces_delivery_schedule: replaced.delivery_schedule } : {}) } : {}),
      ...(target.mode === "rebuild" ? { rebuilds_digest_id: target.row.id } : {}),
    };
    if (options.draftOnly) {
      options.draftOnly({ payload, summary, change: !!replaced });
      return { modelResult: { ok: true as const }, summary: { tool_name: TOOL, ok: true } };
    }
    const proposal = await insertProposalRow(tx, {
      spaceId, proposalType: "gmail_digest_create",
      title: `${kindTitle} · ${connection.mailbox_email}${localTime ? ` · ${localTime} ${timeZone}` : deliverySchedule ? ` · ${describeScheduleSpec(deliverySchedule)}` : ""}`.slice(0, 500),
      summary,
      rationale: `Drafted from the mailbox owner's request. Accepting allows this Agent to read this mailbox for this digest only, on this conversation's own runtime (its CLI and model process the mail), and to post the summary only into this ${session.room_id ? "conversation, where every member reads it" : "private conversation"}. Pause or end it any time under Connectors → Gmail.`,
      payload,
      createdByUserId: null, createdByAgentId: run.agent_id, createdByRunId: run.id, ownerUserId: owner,
      visibility: "private", riskLevel: "high", projectId: null, actionIdempotencyKey: idempotencyKey,
    });
    return accepted(proposal.id, proposal.status);
  });
}

/**
 * A daily summary's timing as asked: one time of day in a zone, or any time rule (normalized as stored, any gap, also a
 * single later delivery; its zone is the digest's time zone). Exactly one of the two.
 */
export function summaryTiming(input: { local_time?: string; time_zone?: string; schedule?: ScheduleSpec }):
  { local_time: string | null; time_zone: string; delivery_schedule?: ScheduleSpec } | { refusal: ReturnType<typeof refusal> } {
  if (input.schedule) {
    if (input.local_time || input.time_zone) return { refusal: refusal("gmail_digest_schedule_invalid", "Give either local_time with time_zone (once a day) or schedule (any time rule), not both.") };
    try {
      const rule = gmailSummaryRule(input.schedule);
      return { local_time: null, time_zone: ("timezone" in rule && rule.timezone) || "UTC", delivery_schedule: rule };
    } catch (error) {
      if (error instanceof InvalidScheduleError) return { refusal: refusal("gmail_digest_schedule_invalid", error.message) };
      throw error;
    }
  }
  if (!input.local_time || !input.time_zone) return { refusal: refusal("gmail_digest_schedule_invalid", "Give local_time with time_zone for once a day, or schedule for any other time rule.") };
  if (!validGmailDigestTimeZone(input.time_zone)) return { refusal: refusal("gmail_digest_time_zone_invalid", "Use an IANA time zone such as Europe/Berlin or Asia/Shanghai; ask the owner if unsure.") };
  return { local_time: input.local_time, time_zone: input.time_zone };
}

/** What the one card tells the owner before they decide (shown only to them). */
export function digestCardSummary(payload: {
  kind: string; mailbox_email: string; local_time: string | null; time_zone: string | null; delivery_schedule?: ScheduleSpec | null; shared?: boolean;
  agent_name?: string; model_label?: string; audience?: GmailCardAudience | null;
}): string {
  const what = payload.kind === "daily" && payload.delivery_schedule
    ? "a summary of your inbox since the previous digest at each time of the rule (each one covers the mail since the previous one, including daylight-saving changes; no search words)"
    : payload.kind === "daily"
    ? "every day, a summary of your inbox since the previous digest (one daily window, including daylight-saving changes; no search words)"
    : "a summary when your Gmail monitors match new mail (each message once)";
  const where = payload.shared ? "delivered only into this conversation, where every member (all of them in this Project) reads it" : "delivered only into this private conversation";
  // ADR 0035 §3: what it runs on, and that a change pauses it instead of switching silently.
  const runtime = payload.agent_name && payload.model_label
    ? ` Runs on ${payload.agent_name} with ${payload.model_label}; if this conversation's Agent, runtime or model changes, the digest pauses until you confirm a new card here.`
    : "";
  return `Mailbox ${payload.mailbox_email}: ${what}${payload.kind === "daily" ? payload.delivery_schedule ? `, ${describeScheduleSpec(payload.delivery_schedule)}` : `, at ${payload.local_time} (${payload.time_zone})` : ""}, ${where}.${runtime}${payload.audience ? ` ${gmailCardAudienceText(payload.audience)}` : ""}`;
}

function accepted(proposalId: string, status: string) {
  return {
    modelResult: {
      ok: true, proposal_id: proposalId, status,
      next_step: "Nothing runs yet. The mailbox owner accepts or declines the card in this conversation. After acceptance the digest arrives here according to the schedule or matching rule shown; they can pause or end it under Connectors → Gmail.",
    },
    summary: { tool_name: TOOL, ok: true },
  };
}

export function registerGmailDigestTools(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async (input, context) =>
    proposeGmailDigest(getDbPool(config.databaseUrl!), run.id, run.space_id, input as GmailDigestProposeInput, context.idempotency_key ?? null));
}
