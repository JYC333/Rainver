/**
 * The owner's mailbox choice on their own pending Gmail monitor card (`source.gmail.monitor.mailbox_options` query,
 * `source.gmail.monitor.select_mailbox` command), the same "chosen on the card" pattern as an application-update card's
 * Agent and model (ADR 0036, `gmailApplicationExecution.ts`).
 *
 * A card drafted where others read the conversation names no mailbox to the Agent: it always offers the choice here
 * (`mailbox_choices`, possibly empty) and the owner picks one of their mailboxes. Only the card's owner reads or
 * changes it (anyone else, the Space owner and admins included: the hidden 404); the addresses come from the owner's
 * own connection rows at read time and reach only their browser. The choices are the owner's active mailboxes in the
 * card's Space now — so one connected after the card was drafted (from the card's own connect entry) can be chosen —
 * plus any the card offered that is no longer active. Choosing rechecks that the mailbox is an active connection of
 * theirs, records it among the card's choices and the identical monitor it would reuse, then redraws the card in
 * place; accepting names the revision the owner was shown, so what was chosen is exactly what applies. Nothing is
 * monitored until acceptance.
 */
import { GMAIL_MONITOR_MAILBOX_CHOICES_MAX, GmailMonitorProposalPayloadSchema, type GmailMonitorMailboxOptions, type OperationActor, type OperationInput, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { proposalRevisionSql } from "../../proposals/proposalRevision.js";
import { hidden, OperationError, OperationRefusal } from "../../systemActions/operations/errors.js";
import type { OperationRegistration } from "../../systemActions/operations/types.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { lockGmailOwner } from "./gmailConnections.js";
import { identicalGmailMonitor } from "./gmailMonitorCriteria.js";
import { gmailMonitorCardSummary } from "./gmailMonitorProposal.js";

interface CardRow { id: string; status: string; expired: boolean; owner_user_id: string | null; visibility: string; payload_json: unknown; summary: string | null; revision: string }

/** The caller's own monitor card, or the hidden 404. */
async function ownerMonitorCard(db: Queryable, actor: OperationActor, proposalId: string) {
  if (actor.principal.kind !== "user" || !actor.on_behalf_of_user_id) throw hidden();
  const row = (await db.query<CardRow>(
    `SELECT p.id,p.status,(p.expires_at IS NOT NULL AND p.expires_at<=now()) AS expired,p.owner_user_id,p.visibility,p.payload_json,p.summary,
            ${proposalRevisionSql("p")} AS revision
       FROM proposals p WHERE p.id=$1 AND p.space_id=$2 AND p.proposal_type='gmail_monitor_create'`, [proposalId, actor.space_id])).rows[0];
  if (!row || row.owner_user_id !== actor.on_behalf_of_user_id || row.visibility !== "private") throw hidden();
  const payload = GmailMonitorProposalPayloadSchema.safeParse(row.payload_json);
  if (!payload.success) throw hidden();
  return { row, payload: payload.data };
}

async function optionsOf(db: Queryable, actor: OperationActor, card: Awaited<ReturnType<typeof ownerMonitorCard>>): Promise<GmailMonitorMailboxOptions> {
  const offered = card.payload.mailbox_choices;
  if (!offered) return { proposal_id: card.row.id, applies: false, choices: [], summary: card.row.summary, card_revision: card.row.revision };
  // The owner's active mailboxes now, then what the card offered or chose that is no longer active (shown as such).
  const rows = (await db.query<{ id: string; mailbox_email: string; status: string }>(
    `(SELECT id,mailbox_email,status FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND status='active' ORDER BY connected_at,id LIMIT $4)
     UNION ALL
     (SELECT id,mailbox_email,status FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND status<>'active' AND id=ANY($3::varchar[]) ORDER BY connected_at,id)`,
    [actor.space_id, actor.on_behalf_of_user_id, [...offered, ...(card.payload.connection_id ? [card.payload.connection_id] : [])], GMAIL_MONITOR_MAILBOX_CHOICES_MAX])).rows;
  return {
    proposal_id: card.row.id, applies: true,
    choices: rows.slice(0, GMAIL_MONITOR_MAILBOX_CHOICES_MAX).map((row) => ({
      connection_id: row.id, mailbox_email: row.mailbox_email, available: row.status === "active", selected: card.payload.connection_id === row.id,
    })),
    summary: card.row.summary, card_revision: card.row.revision,
  };
}

async function selectMailbox(db: Queryable, actor: OperationActor, input: OperationInput<"source.gmail.monitor.select_mailbox">): Promise<GmailMonitorMailboxOptions> {
  // The proposal subsystem's order (its transition keys and row lock), then the owner's Gmail locks, as acceptance.
  const { lockProposalTransitions } = await import("../../systemActions/operations/proposalTransitions.js");
  const transitions = await lockProposalTransitions(db, actor.space_id, [input.proposal_id]);
  const card = await ownerMonitorCard(db, actor, input.proposal_id);
  if (card.row.status !== "pending" || card.row.expired || transitions.hasLinked(card.row.id)) {
    throw new OperationRefusal(409, "gmail", "This card was already decided or has expired. Ask for a new one in conversation.", { code: "gmail_card_not_pending" });
  }
  if (!card.payload.mailbox_choices) {
    throw new OperationRefusal(409, "gmail", "This card does not offer that mailbox.", { code: "gmail_monitor_mailbox_not_offered" });
  }
  const identity = { spaceId: actor.space_id, userId: actor.on_behalf_of_user_id! };
  try { await lockActivePerson(db, identity.spaceId, identity.userId); } catch { throw hidden(); }
  await lockGmailOwner(db, identity);
  const connection = (await db.query<{ id: string; mailbox_email: string; status: string }>(
    `SELECT id,mailbox_email,status FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
    [input.connection_id, identity.spaceId, identity.userId])).rows[0];
  if (!connection) throw new OperationRefusal(409, "gmail", "This card does not offer that mailbox.", { code: "gmail_monitor_mailbox_not_offered" });
  if (connection.status !== "active") {
    throw new OperationRefusal(409, "gmail", "That mailbox is not connected now. Reconnect it under Connectors → Gmail, or choose another.", { code: "gmail_connection_inactive" });
  }
  const existing = card.payload.create_new ? null : await identicalGmailMonitor(db, { spaceId: identity.spaceId, ownerUserId: identity.userId, connectionId: connection.id, criteria: card.payload.criteria });
  // The chosen mailbox joins the card's choices (it may have been connected since), within the bound.
  const choices = [...card.payload.mailbox_choices.filter((id) => id !== connection.id), connection.id].slice(-GMAIL_MONITOR_MAILBOX_CHOICES_MAX);
  const payload = {
    ...card.payload, connection_id: connection.id, mailbox_email: connection.mailbox_email, mailbox_choices: choices,
    existing_monitor_id: existing?.id ?? null, existing_monitor_status: existing?.status ?? null,
  };
  const { revisePendingPayload } = await import("../../proposals/payloadRevision.js");
  const revisedId = await revisePendingPayload(db, transitions, actor.space_id, card.row.id, payload as Record<string, unknown>);
  if (revisedId !== card.row.id) throw new OperationError("operation_conflict", 409);
  await db.query(`UPDATE proposals SET summary=$3 WHERE id=$1 AND space_id=$2`, [card.row.id, actor.space_id, gmailMonitorCardSummary({ ...payload, existing: existing?.status ?? null })]);
  return optionsOf(db, actor, await ownerMonitorCard(db, actor, card.row.id));
}

/** User principal, `public_api`, the owner's own private card only — also when a recorded choice is replayed. */
export function gmailMonitorCardChoiceRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  const resolve = async (_db: Queryable, raw: unknown) => {
    const proposalId = (raw as { proposal_id: string }).proposal_id;
    return { authority: `proposal:${proposalId}`, targets: { proposal_id: proposalId }, resourceType: "proposal", resourceId: proposalId };
  };
  const owns = async (db: Queryable, raw: unknown, actor: OperationActor) => { await ownerMonitorCard(db, actor, (raw as { proposal_id: string }).proposal_id); };
  return [
    {
      definition: definitions.get("source.gmail.monitor.mailbox_options")!,
      readKind: "metadata",
      resolve,
      authorize: owns,
      async execute(db, raw, actor) { return optionsOf(db, actor, await ownerMonitorCard(db, actor, (raw as { proposal_id: string }).proposal_id)); },
    },
    {
      definition: definitions.get("source.gmail.monitor.select_mailbox")!,
      resolve,
      authorize: owns,
      // A replayed choice names the owner's mailboxes: only to that owner.
      authorizeResult: owns,
      async execute(db, raw, actor) { return selectMailbox(db, actor, raw as OperationInput<"source.gmail.monitor.select_mailbox">); },
    },
  ];
}
