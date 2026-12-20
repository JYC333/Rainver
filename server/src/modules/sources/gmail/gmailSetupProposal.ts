/**
 * One Gmail card for what the owner asked for in this conversation (ADR 0035 §2): `source.gmail.setup.propose`.
 *
 * - **One card, separate records.** The owner names everything at once — on-demand reading, a daily or rule
 *   digest, automatic application updates — and confirms one owner-only `gmail_setup` card. Acceptance writes
 *   each part exactly as its own card would (`applyGmailDigestCard`, the `core:gmail` on-demand consent), in one
 *   transaction: each keeps its own consent row and automation, so each pauses, ends and is revoked on its own.
 * - **Reuse, never re-ask.** What is already allowed in this Project for this mailbox — a live on-demand consent,
 *   an active digest of that kind in this conversation, by this Agent, at the asked time and time zone (daily) and
 *   still on the configuration its card showed, an active automation with the same facts, Agent, model and
 *   delivery — is listed as reused and not put on the card; when everything is, no card is drafted. Only something
 *   new or different is confirmed (an automation is reused while its own private execution conversation still binds the
 *   Agent and model confirmed for it, ADR 0036).
 * - **Which task (ADR 0039 §3).** A mailbox and Project may hold several digests or automations of one kind. A part
 *   with `create_new` always adds one (also an identical one); a part with `digest_id` changes exactly that one in place
 *   (`replaces_digest_id`, keeping its history) or sets up again an ended one that owes a new card; a part naming neither
 *   is reused when one of them is exactly what was asked, new when there is none, and otherwise answered with the
 *   candidates to choose from (`resolveGmailTaskTarget`) — never the first of them.
 * - **Same checks as each card.** Every part is drafted by its own drafting code in draft-only mode (owner's turn,
 *   conversation audience inside the Project, Applications binding, pinned model, time zone, re-confirmation in
 *   its own conversation), so the combined card can never admit what a single card would refuse.
 *
 * Lock order as every Gmail writer: Project → person → Run → owner mutex → connection → digest → consent.
 */
import { sameSummaryTiming, summaryRuleText } from "./gmailDigestSchedule.js";
import {
  GmailDigestProposalPayloadSchema, GmailSetupProposalPayloadSchema, GMAIL_APPLICATION_UPDATE_EFFECTS,
  type GmailSetupProposeInput, type GmailSetupProposalPayload, type SystemActionId,
} from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import { assertProjectReadableLocked } from "../../projects/access.js";
import type { ProposalApplierRegistry } from "../../proposals/applierRegistry.js";
import { insertProposalRow } from "../../proposals/reviewPackets.js";
import { withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import type { RunRecord } from "../../runs/repository.js";
import { hidden, OperationError } from "../../systemActions/operations/errors.js";
import type { SystemActionExecutor } from "../../systemActions/gateway.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { lockGmailOwner } from "./gmailConnections.js";
import { GMAIL_AGENT_READ_PURPOSE, GMAIL_CONSENT_ID } from "./gmailAgentReadGrants.js";
import { applyGmailDigestCard, gmailDigestConversationAdmits, type DigestRow } from "./gmailDigests.js";
import { gmailTaskChoice, resolveGmailTaskTarget } from "./gmailTaskTarget.js";
import { proposeGmailDigest } from "./gmailDigestProposal.js";
import { ownerOnlyConversation, ownerTurn, proposeGmailApplicationUpdates, type GmailSetupDraftPart } from "./gmailApplicationUpdates.js";
import { applicationUpdateRuntimeMatches, digestRuntimeMatches } from "./gmailApplicationUpdateRuns.js";
import { applicationDailyCheck, fallbackCheckSetting, sameDailyCheck, type DailyCheck } from "./gmailApplicationCatchUp.js";

/** Whether the requested missed-mail check is the one in force; a rule that cannot be set is a change, refused when drafted. */
function sameRequestedCheck(requested: Parameters<typeof fallbackCheckSetting>[0], current: DailyCheck | null): boolean {
  try { return sameDailyCheck(fallbackCheckSetting(requested, new Date(), current), current); } catch { return false; }
}
import { applyConflict, gmailCardAudience, gmailCardAudienceCovers, gmailCardAudienceText } from "./gmailApplicationSharedConversation.js";

const TOOL = "source.gmail.setup.propose" as const;
type Purpose = GmailSetupProposalPayload["reused"][number];
const result = (modelResult: Record<string, unknown>) => ({ modelResult, summary: { tool_name: TOOL, ok: modelResult.ok === true, ...(modelResult.ok === true ? {} : { error: modelResult.error }) } });
const refusal = (code: string, message: string, extra: Record<string, unknown> = {}) => result({ ok: false, error: code, message, ...extra });
const OWNER_TURN = "Gmail access is set up only by the mailbox owner, in their own turn, in a conversation of this Project whose readers all work in it (their private conversation, a Room or the mainline). Ask them to continue there.";

/** Whether a live on-demand read consent of the owner already covers this Project and mailbox at its generation. */
async function liveReadConsent(db: Queryable, input: { spaceId: string; ownerUserId: string; projectId: string; connectionId: string; generation: number; lock?: boolean }): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM plugin_data_grants WHERE space_id=$1 AND data_owner_user_id=$2 AND plugin_id=$3 AND purpose=$4 AND scope='project'
      AND project_id=$5 AND connection_id=$6 AND connection_generation=$7 AND status='active'${input.lock ? " FOR UPDATE" : ""}`,
    [input.spaceId, input.ownerUserId, GMAIL_CONSENT_ID, GMAIL_AGENT_READ_PURPOSE, input.projectId, input.connectionId, input.generation])).rows.length > 0;
}

/** Whether digest `row` is active with its consent live at this generation (a reused part must be in force). */
async function inForce(db: Queryable, row: DigestRow, generation: number): Promise<boolean> {
  return row.status === "active" && (await db.query(`SELECT 1 FROM plugin_data_grants g WHERE g.id=$1 AND g.status='active' AND g.connection_generation=$2`,
    [row.grant_id, generation])).rows.length > 0;
}

const sortedEffects = (effects: readonly string[]) => [...new Set(effects)].sort((a, b) =>
  GMAIL_APPLICATION_UPDATE_EFFECTS.indexOf(a as never) - GMAIL_APPLICATION_UPDATE_EFFECTS.indexOf(b as never));

/**
 * The combined card's text: one line per part (on-demand reading, each digest part's own line), what is reused, and
 * the audience whenever reading is new — unless a part's own line already states that same audience (a shared digest
 * or full application part does; a schedule-only part or a kept line does not). Also redrawn when the owner chooses the
 * application part's Agent and model on the card (`gmailApplicationExecution.ts`).
 */
export function gmailSetupSummary(input: {
  onDemandRead: boolean; mailboxEmail: string; partLines: readonly string[]; reused: readonly string[]; audience: GmailSetupProposalPayload["audience"];
}): string {
  const lines = [
    ...(input.onDemandRead ? [`On request: Agents may read and search ${input.mailboxEmail} in every conversation of this Project (your private conversations, its Rooms and the mainline), 5 messages per page by default and up to 500, until you revoke it; never in another Project. Answers are visible to whoever reads the conversation you asked in, including people who join later and can read its history.`] : []),
    ...input.partLines,
    ...(input.reused.length ? [`Already allowed and kept as is: ${input.reused.join(", ")}.`] : []),
    "Each part is kept, paused and ended on its own under Connectors → Gmail.",
  ];
  const audience = input.audience && input.onDemandRead ? gmailCardAudienceText(input.audience) : null;
  const stated = audience !== null && input.partLines.some((line) => line.includes(audience));
  return lines.map((line) => `• ${line}`).join("\n") + (audience && !stated ? `\n${audience}` : "");
}

export async function proposeGmailSetup(db: Queryable, config: ServerConfig, runId: string, spaceId: string, input: GmailSetupProposeInput, idempotencyKey: string | null) {
  return withQueryableTransaction(db, async (tx) => {
    const turn = await ownerTurn(tx, runId, spaceId, "SHARE", true);
    if (!turn) return refusal("gmail_digest_owner_turn_required", OWNER_TURN);
    const { run, owner, projectId } = turn;
    const shared = !ownerOnlyConversation(turn);
    if (idempotencyKey) {
      const existing = (await tx.query<{ id: string; status: string }>(
        `SELECT id,status FROM proposals WHERE space_id=$1 AND created_by_run_id=$2 AND proposal_type='gmail_setup' AND action_idempotency_key=$3`,
        [spaceId, run.id, idempotencyKey])).rows[0];
      if (existing) return result({ ok: true, proposal_id: existing.id, status: existing.status });
    }
    const connections = (await tx.query<{ id: string; mailbox_email: string; generation: number }>(
      `SELECT id,mailbox_email,generation FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND status='active' AND agent_read_enabled ORDER BY connected_at FOR SHARE`,
      [spaceId, owner])).rows;
    const chosen = input.mailbox_email ? connections.filter((row) => row.mailbox_email.toLowerCase() === input.mailbox_email) : connections;
    if (!chosen.length) return refusal("gmail_not_connected", "No Gmail connection here allows Agent reads. The owner connects Gmail and turns on Agent reads under Connectors → Gmail first.");
    if (chosen.length > 1) return refusal("gmail_digest_mailbox_ambiguous", "Ask the owner which mailbox, then pass mailbox_email.", shared ? {} : { mailboxes: chosen.map((row) => row.mailbox_email) });
    const connection = chosen[0]!;
    const mailbox = connection.mailbox_email.toLowerCase();
    const reused: Purpose[] = [];
    /** What was asked for and is left exactly as it is, without being in force as asked (a paused automation). */
    const kept: string[] = [];
    const parts: GmailSetupDraftPart[] = [];
    let onDemandRead = false;
    if (input.read) {
      if (await liveReadConsent(tx, { spaceId, ownerUserId: owner, projectId, connectionId: connection.id, generation: connection.generation })) reused.push("read");
      else onDemandRead = true;
    }
    // Each digest part is drafted by its own code, which refuses exactly what its own card would.
    const scope = (kind: "daily" | "rule" | "application") => ({ spaceId, owner, connectionId: connection.id, projectId, kind, here: run.session_id!, shared });
    for (const [purpose, digestInput] of [
      ["daily_digest", input.daily_digest ? { kind: "daily" as const, ...input.daily_digest, mailbox_email: mailbox } : null],
      ["rule_digest", input.rule_digest ? { kind: "rule" as const, ...(input.rule_digest === true ? {} : input.rule_digest), mailbox_email: mailbox } : null],
    ] as const) {
      if (!digestInput) continue;
      // Reused only when it is exactly what was asked for here: the same conversation and Agent, the same time and
      // time zone, and the execution configuration its card showed is still this conversation's. Otherwise the
      // card changes it in place (the owner sees what it is now) — never a silent "already allowed".
      const differencesOf = async (current: DigestRow) => {
        const differences = [
          ...(current.session_id !== run.session_id || current.agent_id !== run.agent_id ? ["delivered in another conversation or by another Agent"] : []),
          ...(digestInput.kind === "daily" && !sameSummaryTiming(current, { local_time: digestInput.local_time ?? null, time_zone: digestInput.time_zone ?? null, schedule: digestInput.schedule ?? null })
            ? [current.local_time ? `now at ${current.local_time} (${current.time_zone})` : `now ${summaryRuleText(current)}`] : []),
          ...(!await inForce(tx, current, connection.generation) ? [current.status === "paused" ? "paused" : "its permission ended"] : []),
        ];
        if (!differences.length && !await digestRuntimeMatches(tx, current)) differences.push("now on another Agent runtime, Provider, model or session options");
        return differences;
      };
      const target = await resolveGmailTaskTarget(tx, scope(digestInput.kind), { digest_id: digestInput.digest_id, create_new: digestInput.create_new });
      let note: string | undefined;
      if (target.mode === "choose") {
        // Neither named: one of them already exactly as asked is reused; otherwise the person says which one.
        let exact = false;
        if (target.code === "gmail_digest_target_ambiguous") for (const row of target.live) if (!(await differencesOf(row)).length) { exact = true; break; }
        if (exact) { reused.push(purpose); continue; }
        return result({ ok: false, ...gmailTaskChoice(target), part: purpose });
      }
      if (target.mode === "change") {
        const differences = await differencesOf(target.row);
        if (!differences.length) { reused.push(purpose); continue; }
        note = differences.join("; ");
      }
      let part: GmailSetupDraftPart | null = null;
      const drafted = await proposeGmailDigest(tx, runId, spaceId, digestInput, null, { draftOnly: (value) => { part = value; }, target: { resolved: target, note } });
      if (!drafted.modelResult.ok || !part) return result({ ...drafted.modelResult, part: purpose });
      parts.push(part);
    }
    if (input.application_updates) {
      const target = await resolveGmailTaskTarget(tx, scope("application"), { digest_id: input.application_updates.digest_id, create_new: input.application_updates.create_new });
      const sameAs = async (current: DigestRow) => {
        const effects = sortedEffects(input.application_updates!.effects ?? current.effects ?? GMAIL_APPLICATION_UPDATE_EFFECTS.filter(effect => effect !== "item_progress"));
        // The same facts on the same Agent and model, delivering to the same place: already allowed.
        // Its Agent and model are its own (ADR 0036), held by its private execution conversation, not this one's: it is
        // reused while that conversation still binds exactly what was confirmed. Another Agent or model is a new card
        // (`source.gmail.application_updates.propose`). One confirmed before cards said it runs as the conversation runs
        // (no `conversation_launch`, any backend) is never reused: it waits for a new card, and its start pauses it until
        // one is accepted (ADR 0037 §6, §7), so it is drafted again here and changed in place on acceptance.
        return current.status === "active" && !input.application_updates!.change_execution && current.runtime_binding?.conversation_launch === true && (!input.application_updates!.add_sent || !!current.runtime_binding.sent_from)
          && (!input.application_updates!.effects || !effects.includes("contact") || (current.runtime_binding.project_contacts === true && current.runtime_binding.correspondence_progress === true))
          && JSON.stringify(sortedEffects(current.effects ?? [])) === JSON.stringify(effects)
          && (current.notice_session_id ?? null) === (shared ? run.session_id : null)
          // A different daily catch-up schedule is a change too (ADR 0034 §1a).
          && (input.application_updates!.fallback_check === undefined || sameRequestedCheck(input.application_updates!.fallback_check, applicationDailyCheck(current)))
          && await inForce(tx, current, connection.generation) && await applicationUpdateRuntimeMatches(tx, current);
      };
      let current: DigestRow | null = null;
      if (target.mode === "choose") {
        let exact = false;
        if (target.code === "gmail_digest_target_ambiguous") for (const row of target.live) if (await sameAs(row)) { exact = true; break; }
        if (!exact) return result({ ok: false, ...gmailTaskChoice(target), part: "application_updates" });
        reused.push("application_updates");
      } else if (target.mode === "change" && await sameAs(target.row)) reused.push("application_updates");
      else {
        current = target.mode === "change" ? target.row : null;
        let part: GmailSetupDraftPart | null = null;
        const named = target.mode === "new" ? { create_new: true as const, digest_id: undefined } : { digest_id: target.row.id, create_new: undefined };
        const drafted = await proposeGmailApplicationUpdates(tx, config, runId, spaceId, { ...input.application_updates, ...named, mailbox_email: mailbox }, null, { draftOnly: (value) => { part = value; } });
        if (drafted.modelResult.ok === true && drafted.modelResult.already_allowed === true && !part) {
          // `fallback_check` alone asks only for the schedule (ADR 0034 §1a), and it is already the automation's: its part
          // has nothing to change. The rule stays exactly as it is — paused or active, its destination, Agent and model —
          // and the card's other parts go on. It is never reported as allowed and in force when it is not.
          kept.push(current?.status === "paused"
            ? "Automatic application updates already look for missed mail on the schedule asked for, and stay paused: this card does not resume them (resuming is its own step)."
            : "Automatic application updates already look for missed mail on the schedule asked for; nothing else of them changes here. To change their Agent, model or where results go, use a separate application updates card.");
        } else if (drafted.modelResult.ok !== true || !part) return result({ ...drafted.modelResult, part: "application_updates" });
        else parts.push(part);
      }
    }
    if (!onDemandRead && !parts.length) {
      return result({ ok: true, already_allowed: reused, ...(kept.length ? { not_changed: kept } : {}),
        next_step: kept.length ? `Nothing new needs confirming. ${kept.join(" ")} Tell the owner exactly this; do not call anything resumed or in force that is not.`
          : "Everything asked for is already allowed in this Project for this mailbox; nothing new needs confirming. Use it directly." });
    }
    const audience = shared ? await gmailCardAudience(tx, { spaceId, sessionId: run.session_id!, readers: turn.conversation.readers, isMainline: turn.conversation.isMainline }) : null;
    const summary = gmailSetupSummary({ onDemandRead, mailboxEmail: connection.mailbox_email, partLines: [...parts.map((part) => part.summary), ...kept], reused, audience });
    const payload: GmailSetupProposalPayload = {
      proposal_type: "gmail_setup", action_id: TOOL, connection_id: connection.id, connection_generation: connection.generation, mailbox_email: connection.mailbox_email,
      project_id: projectId, session_id: run.session_id!, agent_id: run.agent_id!, shared_conversation: shared, audience,
      on_demand_read: onDemandRead, parts: parts.map((part) => ({ ...GmailDigestProposalPayloadSchema.parse(part.payload), card_summary: part.summary })), reused,
    };
    const proposal = await insertProposalRow(tx, {
      spaceId, proposalType: "gmail_setup",
      title: `Gmail for this Project · ${connection.mailbox_email}`,
      summary,
      rationale: "Drafted from the mailbox owner's request in this conversation: one confirmation for every part listed, each written as its own permission. Nothing that is already allowed is asked again.",
      payload,
      createdByUserId: null, createdByAgentId: run.agent_id, createdByRunId: run.id, ownerUserId: owner,
      visibility: "private", riskLevel: "high", projectId: null, actionIdempotencyKey: idempotencyKey,
    });
    return result({
      ok: true, proposal_id: proposal.id, status: proposal.status, reused, ...(kept.length ? { not_changed: kept } : {}),
      next_step: shared
        ? "Nothing runs yet. Only the mailbox owner sees and decides the card. Do not repeat mail content here."
        : "Nothing runs yet. The mailbox owner accepts or declines the one card in this conversation.",
    });
  });
}

/**
 * Accepting the combined card: each part exactly as its own card's acceptance (rechecked live), in one
 * transaction — all of them or nothing. On-demand reading writes the owner's standing `core:gmail` consent for
 * this Project and mailbox unless one is live already (ADR 0033 §1), after the same rechecks as an approval:
 * the owner reads the Project, the connection is active, opted in and at the shown generation, and the
 * conversation's readers all read the Project and were shown on the card.
 */
export function registerGmailSetupProposalApplier(registry: ProposalApplierRegistry): void {
  registry.register("gmail_setup", async ({ db, proposal, userId, config, ownerCardDecision, revisionConfirmed }) => {
    const payload = GmailSetupProposalPayloadSchema.parse(proposal.payload_json);
    if (!ownerCardDecision || !proposal.owner_user_id || proposal.owner_user_id !== userId || proposal.visibility !== "private") throw hidden();
    if (payload.shared_conversation !== !!payload.audience) throw new OperationError("operation_conflict", 409);
    for (const part of payload.parts) {
      if (part.connection_id !== payload.connection_id || part.project_id !== payload.project_id || part.session_id !== payload.session_id
        || part.connection_generation !== payload.connection_generation) throw new OperationError("operation_conflict", 409);
    }
    const identity = { spaceId: proposal.space_id, userId };
    let readGrantId: string | null = null;
    if (payload.on_demand_read) {
      try { await assertProjectReadableLocked(db, identity.spaceId, payload.project_id, userId); } catch { throw new OperationError("operation_conflict", 409); }
      try { await lockActivePerson(db, identity.spaceId, userId); } catch { throw hidden(); }
      await lockGmailOwner(db, identity);
      const connection = (await db.query<{ status: string; agent_read_enabled: boolean; generation: number }>(
        `SELECT status,agent_read_enabled,generation FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
        [payload.connection_id, identity.spaceId, userId])).rows[0];
      if (!connection) throw hidden();
      if (connection.status !== "active" || !connection.agent_read_enabled || connection.generation !== payload.connection_generation) throw new OperationError("operation_conflict", 409);
      const conversation = await gmailDigestConversationAdmits(db, { spaceId: identity.spaceId, ownerUserId: userId, projectId: payload.project_id, sessionId: payload.session_id, ownerOnly: !payload.shared_conversation });
      if (!conversation) throw new OperationError("operation_conflict", 409);
      if (payload.shared_conversation && !gmailCardAudienceCovers(payload.audience, conversation.readers))
        throw await applyConflict("gmail_digest_audience_changed", "Someone can read this conversation who was not shown on the card. Draft a new card here so it names everyone who will read the answers.");
      if (!await liveReadConsent(db, { spaceId: identity.spaceId, ownerUserId: userId, projectId: payload.project_id, connectionId: payload.connection_id, generation: payload.connection_generation, lock: true })) {
        const { PluginDataGrantRepository } = await import("../../plugins/dataGrantRepository.js");
        readGrantId = await new PluginDataGrantRepository(db, config).createCoreProjectConsent(identity, {
          consentId: GMAIL_CONSENT_ID, projectId: payload.project_id, connectionId: payload.connection_id,
          generation: payload.connection_generation, purpose: GMAIL_AGENT_READ_PURPOSE,
        });
      }
    }
    const digests: string[] = [];
    for (const part of payload.parts) {
      const applied = await applyGmailDigestCard({ db, proposal, userId, config, ownerCardDecision, revisionConfirmed }, part);
      digests.push(String(applied.result.digest_id));
    }
    return { result_type: "gmail_setup" as const, result: { connection_id: payload.connection_id, read_grant_id: readGrantId, digest_ids: digests } };
  });
}

export function registerGmailSetupTools(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async (input, context) =>
    proposeGmailSetup(getDbPool(config.databaseUrl!), config, run.id, run.space_id, input as GmailSetupProposeInput, context.idempotency_key ?? null));
}
