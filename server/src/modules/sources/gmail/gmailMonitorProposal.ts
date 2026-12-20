/**
 * `source.gmail.monitor.propose` — the one Gmail Agent tool that drafts a new-mail monitor. An Agent turns what the
 * person said ("tell me when the admissions office replies", "remind me of every new inbox mail") into a fixed-field
 * monitor draft; it never reads mail and gets no Gmail data back.
 *
 * Where (decided from the stored Run, in the owner's own `manual` turn — not delegated, a continuation or unattended):
 * - **A conversation of a Project** (`ownerTurn`): the owner's private conversation of it, a Room or the mainline,
 *   while every reader of the conversation reads the Project (also anyone a Room roster or the Run's own grants add).
 *   A reader outside the Project, a non-Project shared conversation or any unknown audience refuses.
 * - **The owner's own active private chat outside any Project** (`ownerAloneOutsideProject`, ADR 0030's
 *   personal-write row): the only fallback. Never a Room or mainline however few read it, a Run without a
 *   conversation, or a Project conversation `ownerTurn` refused (Project access withdrawn, the conversation ended, the
 *   Run and its conversation on different Projects) — what cannot be confirmed is refused, never answered as private.
 * A monitor reminds only its owner, privately and without subject or text, wherever it was asked for: the
 * conversation's readers never receive a match. What they could learn is only what the owner said themselves.
 *
 * Where others read, the result an Agent (and so the shared conversation) receives is the same whether the owner has
 * no, one or several Gmail mailboxes, an existing rule or not, and whatever `mailbox_email` says: a card is always
 * drafted, its mailbox chosen on the card (`mailbox_choices`, `source.gmail.monitor.select_mailbox`) — preselected when
 * there is exactly one; with none the owner connects one from the card and then chooses it. So no address, connection
 * or rule is ever confirmed or probed through the tool. Asking again for the same monitor in the same conversation
 * shows the same pending card instead of a second one, under the new reply too (`proposal_card_placements`, owner-only,
 * never in Run events); an identical monitor the owner already has is reused on
 * acceptance instead of duplicated (an active one is kept; a paused one resumes only when the card said it would),
 * and the card says so — only to the owner.
 *
 * Output: a private `gmail_monitor_create` proposal (visibility `private`, owner = that person, no Project on the row —
 * the conversation's Project is only the monitor's context label in the payload). Only the owner sees and decides it
 * (`registerGmailMonitorProposalApplier`), on the card in this same conversation. The tool summary persisted as Run
 * evidence is content-free.
 */
import {
  GMAIL_MONITOR_MAILBOX_CHOICES_MAX, GmailMonitorCriteriaSchema, GmailMonitorProposalPayloadSchema,
  type GmailMonitorCriteria, type GmailMonitorProposalPayload, type GmailMonitorProposeInput, type SystemActionId,
} from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { scenarioOrigin } from "../../plugins/dataAccess.js";
import { personAloneConversation } from "../../access/personAloneConversation.js";
import { insertProposalRow } from "../../proposals/reviewPackets.js";
import { withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import type { RunRecord } from "../../runs/repository.js";
import { effectiveRunTrigger } from "../../systemActions/effectiveRunTrigger.js";
import type { SystemActionExecutor } from "../../systemActions/gateway.js";
import { lockGmailOwner } from "./gmailConnections.js";
import { identicalGmailMonitor, normalizedGmailMonitorCriteria } from "./gmailMonitorCriteria.js";

const TOOL = "source.gmail.monitor.propose" as const;

interface StoredRun {
  id: string; space_id: string; agent_id: string | null; project_id: string | null; visibility: string; owner_user_id: string | null;
  session_id: string | null; trigger_origin: string; delegation_id: string | null; instructed_by_agent_id: string | null;
  instructed_by_user_id: string | null; parent_run_id: string | null;
}

export type GmailMonitorProposalRefusal =
  | "gmail_monitor_owner_turn_required" | "gmail_not_connected" | "gmail_monitor_mailbox_ambiguous" | "gmail_monitor_criteria_invalid";

const refusal = (code: GmailMonitorProposalRefusal, message: string) => ({
  modelResult: { ok: false, error: code, message },
  summary: { tool_name: TOOL, ok: false, error: code },
});

/**
 * The stored Run's live scenario for an owner-only answer: the person's own `manual` turn in a conversation only they
 * read, now and later (`personAloneConversation`: never a Room or mainline, whatever its headcount). Still the rule for
 * what only the owner may be told (private status details, a private digest); drafting a monitor additionally admits
 * the owner's turn in a Project conversation (`ownerTurn`, above). Returns the conversation's Project, or null.
 */
async function ownerAloneTurn(db: Queryable, run: StoredRun): Promise<{ projectId: string | null } | null> {
  const person = run.instructed_by_user_id;
  if (!person) return null;
  const effective = await effectiveRunTrigger(db, run);
  if (scenarioOrigin(run, effective.origin) !== "manual" || effective.instructedByUserId !== person) return null;
  return personAloneConversation(db, run, person);
}

export async function gmailMonitorScenarioAllowed(db: Queryable, run: StoredRun): Promise<boolean> {
  return (await ownerAloneTurn(db, run)) !== null;
}

/**
 * The fallback when `ownerTurn` admits no Project conversation: only the owner's own turn in their own active private
 * chat outside any Project (no Room; the Run and its conversation on no Project). A Project conversation `ownerTurn`
 * refused — its Project no longer readable, the conversation ended, a Room (however few read it), a Run whose Agent or
 * conversation is missing — never falls back to an answer only the owner may hear: what cannot be confirmed is refused.
 * Shared by `source.gmail.monitor.propose` and `source.gmail.monitoring.status` (and so `monitoring.status.list`'s Gmail
 * kinds).
 */
export async function ownerAloneOutsideProject(db: Queryable, run: StoredRun): Promise<boolean> {
  if (run.project_id !== null) return false;
  const alone = await ownerAloneTurn(db, run);
  return alone !== null && alone.projectId === null;
}

const OWNER_TURN_MESSAGE = "A Gmail monitor is drafted only in the mailbox owner's own turn: in a conversation of a Project whose readers all work in it (their private conversation, a Room or the mainline), or in their own private chat outside any Project. Here someone outside the Project can read, the message is not theirs, the conversation has ended or is no longer theirs to use, or this is not a Project conversation. Say that this conversation cannot hold their monitor card and why; a Room or the mainline of the Project works as well as a private conversation.";
const RUN_COLUMNS = `id,space_id,agent_id,project_id,visibility,owner_user_id,session_id,trigger_origin,delegation_id,instructed_by_agent_id,
            instructed_by_user_id,parent_run_id`;

/**
 * What the owner reads on their card before deciding (never the Agent or another reader): the mailbox (or that they
 * choose or first connect it below), what matches, who is reminded and how, that a reminder is no real-time promise
 * and names no delay, and any identical monitor it reuses.
 */
export function gmailMonitorCardSummary(payload: Pick<GmailMonitorProposalPayload, "purpose" | "criteria" | "mailbox_email" | "connection_id" | "mailbox_choices" | "create_new">
  & { existing?: "active" | "paused" | null }): string {
  const criteria = payload.criteria;
  const inboxOnly = criteria.from_any.length === 0 && criteria.subject_any.length === 0 && criteria.label_any.length === 1 && criteria.label_any[0] === "INBOX";
  const what = inboxOnly ? "every new message that arrives in your inbox" : [
    criteria.from_any.length ? `from ${criteria.from_any.join(" or ")}` : null,
    criteria.subject_any.length ? `with a subject containing ${criteria.subject_any.map((phrase) => `"${phrase}"`).join(" or ")}` : null,
    criteria.label_any.length ? `labelled ${criteria.label_any.join(" or ")}` : null,
  ].filter(Boolean).join(", and ");
  const mailbox = payload.connection_id && payload.mailbox_email ? `Mailbox ${payload.mailbox_email}`
    : payload.mailbox_choices && payload.mailbox_choices.length === 0 ? "Connect a Gmail mailbox below, then choose it" : "Choose the mailbox below";
  const existing = payload.create_new ? " You asked for a separate monitor: accepting adds it next to any you already have with the same fields, each reminded and paused on its own."
    : payload.existing === "active" ? " You already have this exact monitor on this mailbox: accepting keeps it as it is and adds no second one."
    : payload.existing === "paused" ? " You already have this exact monitor on this mailbox, paused: accepting resumes it from now (mail received while it was paused is not reminded) instead of adding a second one." : "";
  return `${mailbox}: a private reminder in your Inbox for ${what} (never drafts, sent, spam, trash or chats). "${payload.purpose}". Only you are reminded, without subject, sender or text; no Agent reads the mail, and nobody else in this conversation sees this card or any reminder. New mail is found by Rainver's own checks of the mailbox, so a reminder is not immediate or guaranteed to arrive at a set time; real time is possible only while Google's push notifications are proven to arrive — ask whether your Gmail monitoring is real-time to see how it is doing. Pause or delete it any time under Connectors → Gmail or in your own status panel in a conversation.${existing}`;
}

/**
 * An identical pending card of the owner's drafted in this same conversation (so they see it here) and still
 * decidable: asking again shows it instead of a second card. Where others read, any such card of the conversation
 * counts (its mailbox is chosen on it); where only the owner reads, only one on the same mailbox.
 */
async function pendingCardHere(tx: Queryable, input: { spaceId: string; owner: string; sessionId: string | null; shared: boolean; connectionId: string | null; criteria: GmailMonitorCriteria }) {
  if (!input.sessionId) return null;
  const rows = (await tx.query<{ id: string; status: string; payload_json: unknown; created_by_run_id: string }>(
    `SELECT p.id,p.status,p.payload_json,p.created_by_run_id FROM proposals p JOIN runs r ON r.id=p.created_by_run_id AND r.space_id=p.space_id
      WHERE p.space_id=$1 AND p.owner_user_id=$2 AND p.proposal_type='gmail_monitor_create' AND p.visibility='private' AND p.status='pending'
        AND (p.expires_at IS NULL OR p.expires_at>now()) AND r.session_id=$3 ORDER BY p.created_at DESC,p.id LIMIT 50`,
    [input.spaceId, input.owner, input.sessionId])).rows;
  const wanted = JSON.stringify(normalizedGmailMonitorCriteria(input.criteria));
  for (const row of rows) {
    const payload = GmailMonitorProposalPayloadSchema.safeParse(row.payload_json);
    if (!payload.success || JSON.stringify(normalizedGmailMonitorCriteria(payload.data.criteria)) !== wanted) continue;
    if (input.shared ? !Array.isArray(payload.data.mailbox_choices) : payload.data.mailbox_choices || payload.data.connection_id !== input.connectionId) continue;
    // A card that no longer describes the owner's identical monitor (paused, resumed or deleted since) is not shown again.
    const current = payload.data.connection_id
      ? await identicalGmailMonitor(tx, { spaceId: input.spaceId, ownerUserId: input.owner, connectionId: payload.data.connection_id, criteria: input.criteria })
      : null;
    if ((current?.id ?? null) !== (payload.data.existing_monitor_id ?? null) || (current?.status ?? null) !== (payload.data.existing_monitor_status ?? null)) continue;
    return { id: row.id, status: row.status, runId: row.created_by_run_id };
  }
  return null;
}

/**
 * The scenario check, the replay lookup and the insert share one transaction behind the owner's person lock and owner
 * mutex: two concurrent calls with one key cannot both insert, and an audience or membership change that commits first
 * is what the check sees. The unlocked read only finds whose locks to take.
 */
export async function proposeGmailMonitor(db: Queryable, runId: string, spaceId: string, input: GmailMonitorProposeInput, idempotencyKey: string | null) {
  const owner = (await db.query<{ instructed_by_user_id: string | null }>(
    `SELECT instructed_by_user_id FROM runs WHERE id=$1 AND space_id=$2`, [runId, spaceId])).rows[0]?.instructed_by_user_id ?? null;
  if (!owner) return refusal("gmail_monitor_owner_turn_required", OWNER_TURN_MESSAGE);
  const criteria = GmailMonitorCriteriaSchema.safeParse({ from_any: input.from_any ?? [], subject_any: input.subject_any ?? [], label_any: input.label_any ?? [] });
  return withQueryableTransaction(db, async (tx) => {
    // A Project conversation (private, Room or mainline; every reader inside the Project), with its locks: person → Run → mutex.
    // Imported when needed: the application-update module reaches the core data tools, which import the Gmail modules.
    const { ownerOnlyConversation, ownerTurn } = await import("./gmailApplicationUpdates.js");
    const turn = await ownerTurn(tx, runId, spaceId, "SHARE", true);
    let run: StoredRun | undefined = turn?.run;
    if (!turn) {
      try { await lockActivePerson(tx, spaceId, owner); } catch { return refusal("gmail_monitor_owner_turn_required", "The mailbox owner is no longer an active member here."); }
      // Person → Run → mutex, as every Gmail release of this same Run takes them (never the mutex first).
      run = (await tx.query<StoredRun>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id=$1 AND space_id=$2 FOR SHARE`, [runId, spaceId])).rows[0];
      await lockGmailOwner(tx, { spaceId, userId: owner });
      // Only a conversation outside any Project that the owner alone reads: a Project conversation `ownerTurn` refused
      // (Project access withdrawn, conversation ended, a Room however few read it) is refused, never answered as private.
      if (!run || run.instructed_by_user_id !== owner || !(await ownerAloneOutsideProject(tx, run))) return refusal("gmail_monitor_owner_turn_required", OWNER_TURN_MESSAGE);
    }
    const stored = run!;
    // Others read this conversation: nothing in the result may depend on the owner's mailboxes or rules.
    const shared = turn !== null && !ownerOnlyConversation(turn);
    if (idempotencyKey) {
      const existing = (await tx.query<{ id: string; status: string }>(
        `SELECT id,status FROM proposals WHERE space_id=$1 AND created_by_run_id=$2 AND proposal_type='gmail_monitor_create' AND action_idempotency_key=$3`,
        [spaceId, stored.id, idempotencyKey])).rows[0]
        // A replay of a call that showed an earlier card again answers with that card.
        ?? (await tx.query<{ id: string; status: string }>(
          `SELECT p.id,p.status FROM proposal_card_placements pl JOIN proposals p ON p.id=pl.proposal_id AND p.space_id=pl.space_id
            WHERE pl.space_id=$1 AND pl.run_id=$2 AND pl.tool_call_id=$3 AND p.proposal_type='gmail_monitor_create'`,
          [spaceId, stored.id, idempotencyKey])).rows[0];
      if (existing) return accepted(existing.id, existing.status, shared);
    }
    if (!criteria.success) return refusal("gmail_monitor_criteria_invalid", "Give at least one sender, subject phrase or label. For every new inbox message pass label_any [\"INBOX\"].");
    // Never choose a personal reminder just because a collaborator has no mailbox of their own.
    // Decide before reading personal connections or reusing a past conversation card.
    if (turn && !input.personal_reminder) {
      const { projectGmailContext } = await import("./gmailProjectApplicationUpdates.js");
      const context = await projectGmailContext(tx, { spaceId, projectId: turn.projectId, userId: owner });
      if (context.delegated_read || context.has_offer || context.shared_updates) {
        return {
          modelResult: {
            ok: true, status: "project_context", personal_card_created: false,
            next_step: "Nothing was set up. Check project.resource_grant.list with {} and monitoring.status.list for this Project. For new mail and daily application checks use one shared application rule with fallback_check. Change an existing rule with schedule.update. Do not ask the person to connect their own Gmail. Only retry with personal_reminder true if they explicitly want private reminders on their own mailbox.",
          },
          summary: { tool_name: TOOL, ok: true },
        };
      }
    }
    const connections = (await tx.query<{ id: string; mailbox_email: string }>(
      `SELECT id,mailbox_email FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND status='active' ORDER BY connected_at,id FOR SHARE`,
      [spaceId, owner])).rows;
    let connection: { id: string; mailbox_email: string } | null;
    let choices: { id: string; mailbox_email: string }[] | null = null;
    if (shared) {
      // Where others read, nothing below may depend on what the owner has: the card always offers the choice (none, one or
      // several mailboxes), and the address the Agent passed never selects or refuses — a match, a miss and no address read
      // the same to it. A hint their own list confirms, or their only mailbox, is preselected.
      choices = connections.slice(0, GMAIL_MONITOR_MAILBOX_CHOICES_MAX);
      connection = (input.mailbox_email ? choices.find((row) => row.mailbox_email.toLowerCase() === input.mailbox_email) : undefined)
        ?? (choices.length === 1 ? choices[0]! : null);
    } else {
      // The audience is the owner alone, so naming their own mailboxes back to them is safe.
      if (!connections.length) {
        return refusal("gmail_not_connected", "This person has no active Gmail connection in this Space. They connect Gmail once under Connectors → Gmail (reminders need no permission for Agents to read mail), then ask again here.");
      }
      const hinted = input.mailbox_email ? connections.filter((row) => row.mailbox_email.toLowerCase() === input.mailbox_email) : connections;
      if (input.mailbox_email && !hinted.length) {
        return refusal("gmail_not_connected", "This person has no active Gmail connection with that address here. Ask which of their mailboxes, or omit mailbox_email.");
      }
      if (hinted.length > 1) {
        return { ...refusal("gmail_monitor_mailbox_ambiguous", "Ask which mailbox, then pass mailbox_email."), modelResult: { ok: false, error: "gmail_monitor_mailbox_ambiguous", mailboxes: hinted.map((row) => row.mailbox_email) } };
      }
      connection = hinted[0]!;
    }
    // The same request again in this conversation shows the card already there; nothing is drafted twice.
    const createNew = input.create_new === true;
    // An explicit request for another one drafts its own card (its retry is the call key above); otherwise the same
    // request again shows the card already there.
    const pending = createNew ? null : await pendingCardHere(tx, { spaceId, owner, sessionId: stored.session_id, shared, connectionId: connection?.id ?? null, criteria: criteria.data });
    if (pending) {
      // Shown again under this reply too, to its owner alone (`proposal_card_placements`): the same card, decided once.
      // Private: the Run's events keep no trace of it, so other readers learn nothing from it.
      if (pending.runId !== stored.id) {
        await tx.query(`INSERT INTO proposal_card_placements (proposal_id,space_id,run_id,tool_call_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [pending.id, spaceId, stored.id, idempotencyKey]);
      }
      return accepted(pending.id, pending.status, shared);
    }
    const existing = connection && !createNew ? await identicalGmailMonitor(tx, { spaceId, ownerUserId: owner, connectionId: connection.id, criteria: criteria.data }) : null;
    // Only the owner reads this conversation: an identical active monitor is named, and nothing is drafted twice.
    if (!shared && existing?.status === "active") return alreadyActive();
    const projectId = turn ? turn.projectId : null;
    const payload = GmailMonitorProposalPayloadSchema.parse({
      proposal_type: "gmail_monitor_create", action_id: TOOL, connection_id: connection?.id ?? null, mailbox_email: connection?.mailbox_email ?? null,
      purpose: input.purpose.trim(), criteria: criteria.data, target_project_id: projectId,
      ...(choices ? { mailbox_choices: choices.map((row) => row.id) } : {}), shared_conversation: shared,
      existing_monitor_id: existing?.id ?? null, existing_monitor_status: existing?.status ?? null,
      ...(createNew ? { create_new: true } : {}),
    });
    const proposal = await insertProposalRow(tx, {
      spaceId, proposalType: "gmail_monitor_create",
      title: "Gmail new-mail monitor", summary: gmailMonitorCardSummary({ ...payload, existing: existing?.status ?? null }),
      rationale: "Drafted from the mailbox owner's request. The server matches new mail against these fields and reminds only the owner, without subject or text. No Agent reads the mail.",
      payload: payload as Record<string, unknown>,
      createdByUserId: null, createdByAgentId: stored.agent_id, createdByRunId: stored.id, ownerUserId: owner,
      visibility: "private", riskLevel: "medium", projectId: null, actionIdempotencyKey: idempotencyKey,
    });
    return accepted(proposal.id, proposal.status, shared);
  });
}

const NOT_REALTIME = "Accepting it does not by itself make reminders real-time, and no delay is promised: new mail is found by Rainver's own checks, in real time only while Google's push notifications are proven to arrive. To say how it is doing, call source.gmail.monitoring.status (or monitoring.status.list) after acceptance; never promise real-time or a number of minutes from this result.";

function accepted(proposalId: string, status: string, shared: boolean) {
  return {
    modelResult: {
      ok: true, proposal_id: proposalId, status,
      next_step: shared
        ? `Nothing is monitored yet. Only the person who asked sees the card, here in this conversation; on it they check or choose the mailbox (connecting Gmail from the card first if needed) and accept or decline it. Others here see neither the card nor any reminder. Do not say whether they have Gmail connected, and do not repeat or guess mailbox addresses, rules or criteria in your reply, or ask them to move to another conversation. ${NOT_REALTIME}`
        : `Nothing is monitored yet. The mailbox owner accepts or declines the card in this conversation (or under Connectors → Gmail). You will not see any mail; matches reach only the owner as a private reminder. ${NOT_REALTIME}`,
    },
    // Run evidence stays content-free: no proposal id (the draft is found by its Run and call key).
    summary: { tool_name: TOOL, ok: true },
  };
}

function alreadyActive() {
  return {
    modelResult: {
      ok: true, already_active: true,
      next_step: `This person already has this exact monitor active on that mailbox, so nothing new was drafted and nothing is enabled twice. ${NOT_REALTIME}`,
    },
    summary: { tool_name: TOOL, ok: true },
  };
}

export function registerGmailMonitorTools(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async (input, context) =>
    proposeGmailMonitor(getDbPool(config.databaseUrl!), run.id, run.space_id, input as GmailMonitorProposeInput, context.idempotency_key ?? null));
}
