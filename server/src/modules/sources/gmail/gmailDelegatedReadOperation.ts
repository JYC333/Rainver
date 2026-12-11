/**
 * `source.gmail.delegated.read` — a member's read of the owner's mail under the owner's delegation (ADR 0035 §4).
 *
 * - **Who and where.** The Run is the member's own `manual` turn in an ordinary conversation of the delegation's
 *   Project whose every reader reads that Project; the delegation is active, bound to the connection's current
 *   generation, the connection is active and opted in, and both people are active and read the Project
 *   (`delegatedReadAdmits`). The snapshot offer only asks whether any live share of someone else's mailbox
 *   reaches the member there (`liveDelegations`); one resolution (`resolveSharedMailbox`) then decides the mailbox,
 *   with the audience check, for the call, every send and the release. A share of the member's own mailbox never
 *   counts (their own mail is read under their own authorization, `source.gmail.mail.read`).
 * - **Within the owner's scope.** Every query is `(<scope>) (<query>)`: the member's words may not contain
 *   parentheses or braces and quotes must balance, so the scope group can never be closed or bypassed; a read
 *   without words is a search of the scope alone. Google stays read-only (`gmailAgentReadContract.ts`).
 * - **Rechecked before every Gmail send and at release.** Before each send (the list and every message of a
 *   page) the call's whole admission is checked again — the Run, its conversation and Project, every reader of
 *   the turn including the Room roster, both people, the delegation and the connection — so a reader outside the
 *   Project who joins between two sends stops the read at the next one. The release (audit transaction) takes the Project
 *   `FOR SHARE` → both people → Run `FOR UPDATE` → owner mutex → connection → delegation `FOR UPDATE`,
 *   the order of every ending (membership writer: Project first; connection writers: mutex → connection;
 *   revocation: mutex → delegation), so an ending either commits first and the result is withheld, or waits.
 *   Agent reads turned off, the connection changed, the share revoked or another share of the mailbox now chosen
 *   is withheld with the same fixed refusal a send would give (`OperationReleaseRefusal`), never a generic failure.
 * - **The owner's data, the owner's audit.** The Run's taint records a sensitive `core:gmail` read whose owner is
 *   the mailbox owner. Later turns inherit the same scope, with `gmail_scope.grant_id` the delegation id.
 *   Only reads made under a still-live Project-wide share of that Project allow eligible same-Project Applications
 *   and Task writes (`gmailSharedProjectWriteDecision`); other outward writes and Memory stay restricted. The owner's audit row
 *   (`delegated_read`, actor = the member, the delegation) and the delegation's count and last use are written
 *   in the same transaction. Arguments and results never enter event logs (`privateToolCalls.ts`).
 */
import { GMAIL_AGENT_PAGE_SIZE, type GmailAgentReadOutput, type GmailDelegatedReadInput, type OperationActor, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import { runHostWorkOutsideOperation } from "../../../db/operationTransaction.js";
import { lockActivePeople } from "../../access/activePerson.js";
import { recordAgentDataRead } from "../../contentAccess/agentReads.js";
import { audienceWithinProject, runScenario, scenarioOrigin } from "../../plugins/dataAccess.js";
import { actorReaders } from "../../plugins/releaseGate.js";
import { assertProjectReadableLocked, canReadProject } from "../../projects/access.js";
import type { Queryable } from "../../routeUtils/common.js";
import { persistRunContextTaint } from "../../runs/contextTaint.js";
import { effectiveRunTrigger } from "../../systemActions/effectiveRunTrigger.js";
import { assertCurrentActor } from "../../systemActions/operations/actor.js";
import { hidden, OperationError, OperationRefusal, OperationReleaseRefusal } from "../../systemActions/operations/errors.js";
import type { OperationRegistration } from "../../systemActions/operations/types.js";
import { projectReadAccessSql } from "../../access/contentAccessSql.js";
import { GMAIL_CONSENT_ID } from "./gmailAgentReadGrants.js";
import { gmailAgentTransportFailure } from "./gmailAgentReadErrors.js";
import { readGmailForAgent } from "./gmailAgentReads.js";
import { GmailReadError, recheckGmailRead, type GmailReadSnapshot } from "./gmailReadAuthority.js";
import { lockGmailOwner } from "./gmailConnections.js";

export const GMAIL_DELEGATED_READ_ACTION = "source.gmail.delegated.read" as const;
const FACTS = Symbol("rainver.gmail.delegated_read_facts");
/** Gmail `q` is capped at 300 characters with the read contract's exclusions appended. */
const SCOPED_QUERY_MAX = 300 - " -in:drafts -in:chats -in:spam -in:trash".length;

interface Delegation { id: string; owner_user_id: string; gmail_connection_id: string; connection_generation: number; project_id: string; query_scope: string | null; mailbox_email: string }
interface ReleaseFacts { v: 1; snapshot: GmailReadSnapshot; delegationId: string; ownerUserId: string; projectId: string; messageIds: string[]; truncated: boolean; requestId: string }

const withheld = () => new OperationError("operation_audit_unavailable", 503, true);
const MESSAGES: Record<string, string> = {
  gmail_delegation_direct_turn_required: "Shared Gmail can be read in a direct turn started by a Project member. Ask the member to address the Agent directly in this Project. This refusal does not indicate that the Project share is missing.",
  gmail_delegation_project_unavailable: "This turn does not have an accessible Project conversation for shared Gmail. Use a conversation in the Project.",
  gmail_delegation_unavailable: "No mailbox is shared for this person's turns in this Project. The mailbox owner can share it with the entire Project.",
  gmail_delegation_ended: "The mailbox read authorization for this Project has ended (revoked, the mailbox disconnected, reconnected or no longer allowing Agent reads, or its owner left the Project). The mailbox owner can share it with the Project again.",
  gmail_delegation_own_mailbox: "That is the instructing person's own mailbox. Read it with source.gmail.mail.read under their own authorization, not under a Project share.",
  gmail_reauth_required: "Google no longer accepts the shared mailbox's connection. The mailbox owner reconnects it under Connectors → Gmail and shares it with the Project again. This does not concern the member's Project access.",
  gmail_connection_changed: "The shared mailbox's connection changed during this read, so nothing was delivered. Read again once; if the share has ended, the mailbox owner can share it with the Project again.",
  gmail_connection_inactive: "The shared mailbox's connection changed during this read, so nothing was delivered. Read again once; if the share has ended, the mailbox owner can share it with the Project again.",
  gmail_agent_read_unavailable: "The mailbox owner turned off Agent reads for the shared mailbox during this read, so nothing was delivered. It can be read again only after the owner allows Agent reads and shares it with the Project again.",
  gmail_delegation_selection_changed: "A different share of this mailbox applies to this person in this Project since this read started (for example the owner shared it with the whole Project), so nothing was delivered. A share is still in place: read again to read under the one that applies now.",
  gmail_delegation_mailbox_ambiguous: "Several mailboxes are delegated to this person in this Project; ask which one and pass mailbox_email.",
  gmail_delegation_audience_outside_project: "Someone who can read this conversation does not work in this Project, so delegated mail is not read here.",
  gmail_delegation_query_invalid: "Use plain Gmail search words without parentheses or braces, with balanced quotes; the owner's scope is added to every search.",
  gmail_delegation_query_too_long: "These search words are too long together with the owner's scope; use fewer words.",
};
/** A refusal whose fixed code the per-send recheck carries into the read's own refusal. */
class DelegationRefusal extends OperationRefusal {
  constructor(status: 409 | 422 | 429, readonly refusalCode: string, extra: Record<string, unknown>) {
    super(status, "sources", MESSAGES[refusalCode] ?? refusalCode.replaceAll("_", " "), { code: refusalCode, ...extra });
  }
}
const refuse = (status: 409 | 422 | 429, code: string, extra: Record<string, unknown> = {}) => new DelegationRefusal(status, code, extra);
/** The release withholds the result with the fixed refusal a send would have given (`OperationReleaseRefusal`). */
const stoppedAtRelease = (code: string) => new OperationReleaseRefusal(refuse(409, code));

/** `(<scope>) (<words>)`, or null when the member's words could reach past the owner's scope. */
export function scopedDelegationQuery(scope: string, words: string | undefined): string | null {
  const query = words?.trim();
  if (query && (/[(){}]/.test(query) || (query.match(/"/g)?.length ?? 0) % 2)) return null;
  return query ? `(${scope}) (${query})` : `(${scope})`;
}

function delegatedQuery(delegation: Delegation, words: string | undefined): string | null {
  if (delegation.query_scope === null) return words ?? null;
  const query = scopedDelegationQuery(delegation.query_scope, words);
  if (query === null) throw refuse(422, "gmail_delegation_query_invalid");
  if (query.length > SCOPED_QUERY_MAX) throw refuse(422, "gmail_delegation_query_too_long");
  return query;
}

/**
 * The live shares of other people's mailboxes that reach the member in this Project, Project-wide first, then
 * newest; no lock unless asked. A share of the member's own mailbox never counts: their own mail is read under
 * their own authorization (`source.gmail.mail.read`). The owner must still read the Project. With `mailbox`, only
 * that mailbox's shares are returned and locked (the release holds only its owner's mutex).
 */
async function liveDelegations(db: Queryable, input: { spaceId: string; granteeUserId: string; projectId: string; mailbox?: string; lock?: boolean }): Promise<Delegation[]> {
  return (await db.query<Delegation>(
    `SELECT d.id,d.owner_user_id,d.gmail_connection_id,d.connection_generation,d.project_id,d.query_scope,c.mailbox_email
       FROM gmail_read_delegations d JOIN gmail_connections c ON c.id=d.gmail_connection_id AND c.space_id=d.space_id AND c.owner_user_id=d.owner_user_id
       JOIN users o ON o.id=d.owner_user_id AND o.status='active'
       JOIN space_memberships om ON om.space_id=d.space_id AND om.user_id=d.owner_user_id AND om.status='active'
      WHERE d.space_id=$1 AND (d.grantee_user_id=$2 OR d.grantee_user_id IS NULL) AND d.owner_user_id<>$2 AND d.project_id=$3 AND d.status='active'
        AND c.status='active' AND c.agent_read_enabled AND c.generation=d.connection_generation
        AND ($4::text IS NULL OR lower(c.mailbox_email)=$4)
        AND ${projectReadAccessSql("d.space_id", "d.project_id", "d.owner_user_id")}
      ORDER BY (d.grantee_user_id IS NULL) DESC,d.created_at DESC,d.id${input.lock ? " FOR UPDATE OF d" : ""}`,
    [input.spaceId, input.granteeUserId, input.projectId, input.mailbox ?? null])).rows;
}

/** The Project of the member's active conversation (private to them, a Room or the mainline) they still read. */
async function memberProjectConversation(db: Queryable, input: { spaceId: string; sessionId: string; member: string }): Promise<string | null> {
  const session = (await db.query<{ project_id: string }>(
    `SELECT s.project_id FROM sessions s WHERE s.id=$1 AND s.space_id=$2 AND s.status='active' AND s.project_id IS NOT NULL AND (s.room_id IS NOT NULL OR s.user_id=$3)`,
    [input.sessionId, input.spaceId, input.member])).rows[0];
  return session && await canReadProject(db, input.spaceId, session.project_id, input.member) ? session.project_id : null;
}

/**
 * The one server resolution of which shared mailbox a member's request reads in a Project: the call, every Gmail
 * send and the release resolve it (the tool offer only needs some live share, `liveDelegations`). One mailbox per
 * connection, a Project-wide share before an individual grant of the same mailbox (the wider one, and the only one
 * whose reads may become Project facts). Refusals name what applies, without naming any mailbox:
 * `gmail_delegation_own_mailbox` (the member named their own mailbox), `gmail_delegation_mailbox_ambiguous`,
 * `gmail_delegation_ended` or `gmail_delegation_unavailable`.
 *
 * `ended` is reported only for a past share with server evidence that it covered this current member: an
 * individual grant naming them, or a delegated read they made under it (the owner's audit). A Project-wide share
 * that ended before the member joined, or that they never used, is `unavailable`, so the answer never reveals
 * that a mailbox was once shared in the Project to someone it never reached.
 *
 * A named mailbox is matched against a past share only on the connection generation that share was bound to: an
 * address changes only with a reconnect, which moves the generation, so the connection's current address is the
 * address that share covered only while the generation is the same. Neither a share nor its audit records an
 * address of its own, so with the generation moved there is no trusted record that the named address was ever
 * shared with this member, and the answer is `unavailable` — a member covered by an old share never learns that
 * the reconnected mailbox now has a new address.
 */
async function resolveSharedMailbox(db: Queryable, input: { spaceId: string; member: string; projectId: string; mailbox: string | undefined; lock?: boolean }): Promise<Delegation> {
  const byConnection = new Map<string, Delegation>();
  for (const row of await liveDelegations(db, { spaceId: input.spaceId, granteeUserId: input.member, projectId: input.projectId, mailbox: input.mailbox, lock: input.lock })) {
    if (!byConnection.has(row.gmail_connection_id)) byConnection.set(row.gmail_connection_id, row);
  }
  const chosen = [...byConnection.values()];
  if (chosen.length > 1) throw refuse(409, "gmail_delegation_mailbox_ambiguous");
  if (chosen.length) return chosen[0]!;
  if (input.mailbox && (await db.query(`SELECT 1 FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 AND lower(mailbox_email)=$3 LIMIT 1`,
    [input.spaceId, input.member, input.mailbox])).rows.length) throw refuse(409, "gmail_delegation_own_mailbox");
  const ended = (await db.query(
    `SELECT 1 FROM gmail_read_delegations d JOIN gmail_connections c ON c.id=d.gmail_connection_id AND c.space_id=d.space_id
      WHERE d.space_id=$1 AND (d.grantee_user_id=$2 OR d.grantee_user_id IS NULL) AND d.owner_user_id<>$2 AND d.project_id=$3
        AND ($4::text IS NULL OR (lower(c.mailbox_email)=$4 AND c.generation=d.connection_generation))
        AND (d.grantee_user_id=$2 OR EXISTS (SELECT 1 FROM gmail_read_audit_events a
              WHERE a.space_id=d.space_id AND a.owner_user_id=d.owner_user_id AND a.delegation_id=d.id
                AND a.actor_user_id=$2 AND a.operation='delegated_read'))
      LIMIT 1`,
    [input.spaceId, input.member, input.projectId, input.mailbox ?? null])).rows.length > 0;
  throw refuse(409, ended ? "gmail_delegation_ended" : "gmail_delegation_unavailable");
}

/**
 * Whether a member may be offered the tool in this conversation now (snapshot): some live share of someone else's
 * mailbox reaches them in its Project. Mailbox choice (ambiguity) and the audience are decided at the call.
 */
export async function gmailDelegatedReadAvailable(db: Queryable, input: { spaceId: string; userId: string; sessionId: string | null }): Promise<boolean> {
  if (!input.sessionId) return false;
  const projectId = await memberProjectConversation(db, { spaceId: input.spaceId, sessionId: input.sessionId, member: input.userId });
  return !!projectId && (await liveDelegations(db, { spaceId: input.spaceId, granteeUserId: input.userId, projectId })).length > 0;
}

/**
 * The member's own turn in an ordinary conversation of a Project whose readers all read it, and the one live
 * delegation it reads under (by `mailbox_email` when several). Refusals carry fixed codes only.
 */
async function delegatedReadAdmits(db: Queryable, actor: OperationActor, mailbox: string | undefined, lock = false): Promise<{ delegation: Delegation; sessionId: string }> {
  const member = actor.on_behalf_of_user_id;
  if (actor.principal.kind !== "agent" || !actor.run_id || !member) throw hidden();
  const run = (await db.query<{ id: string; status: string; session_id: string | null; trigger_origin: string; delegation_id: string | null; instructed_by_user_id: string | null;
    instructed_by_agent_id: string | null; parent_run_id: string | null; visibility: string; owner_user_id: string | null; agent_id: string | null; project_id: string | null; space_id: string }>(
    `SELECT id,status,session_id,trigger_origin,delegation_id,instructed_by_user_id,instructed_by_agent_id,parent_run_id,visibility,owner_user_id,agent_id,project_id,space_id
       FROM runs WHERE id=$1 AND space_id=$2`, [actor.run_id, actor.space_id])).rows[0];
  if (!run || run.status !== "running" || !run.session_id || run.instructed_by_user_id !== member) throw refuse(409, "gmail_delegation_direct_turn_required");
  const effective = await effectiveRunTrigger(db, run as never);
  if (scenarioOrigin(run as never, effective.origin) !== "manual" || effective.instructedByUserId !== member) throw refuse(409, "gmail_delegation_direct_turn_required");
  const projectId = await memberProjectConversation(db, { spaceId: actor.space_id, sessionId: run.session_id, member });
  if (!projectId) throw refuse(409, "gmail_delegation_project_unavailable");
  if (!await delegatedReadAudienceAdmits(db, { spaceId: actor.space_id, readers: (await actorReaders(db, actor)).readers, member, sessionId: run.session_id, projectId }))
    throw refuse(409, "gmail_delegation_audience_outside_project");
  const delegation = await resolveSharedMailbox(db, { spaceId: actor.space_id, member, projectId, mailbox, lock });
  return { delegation, sessionId: run.session_id };
}

/**
 * Everyone who reads what the member's turn answers, all reading the Project: the Run's own audience
 * (`actorReaders`: its visibility, owner, grantees and the Room's Project readers) plus — in a Room or the
 * mainline — every active roster row, as a Room Run's readers are taken from it (`listActiveRoomUserIds`) and a
 * roster row outlives Project membership. So a person who is not in the Project and joins the Room is a reader
 * here even though `roomAudience` filters them out, and the read stops (the digest rule,
 * `gmailDigestConversationAdmits`).
 */
async function delegatedReadAudienceAdmits(db: Queryable, input: { spaceId: string; readers: readonly string[]; member: string; sessionId: string; projectId: string }): Promise<boolean> {
  const readers = new Set(input.readers);
  if (!readers.has(input.member)) return false;
  for (const row of (await db.query<{ user_id: string }>(
    `SELECT m.user_id FROM sessions s JOIN room_user_members m ON m.space_id=s.space_id AND m.room_id=s.room_id AND m.status='active' WHERE s.id=$1 AND s.space_id=$2`,
    [input.sessionId, input.spaceId])).rows) readers.add(row.user_id);
  return audienceWithinProject(db, input.spaceId, input.projectId, [...readers]);
}

/**
 * Whether the member's turn may save Gmail-derived facts to `projectId` under the Project-wide shares that cover
 * its reads (`grants`: each read's recorded grant id → mailbox owner, as verified at that read's release).
 *
 * - **The conversation.** The member's own `manual` turn in an ordinary conversation of that Project whose every
 *   reader (Run audience and Room roster) reads the Project — the delegated-read audience rule.
 * - **Coverage, from server facts only.** A read is covered only by the grant it was released under: that grant
 *   (`gmail_scope.grant_id`) must itself be a live Project-wide share (no named member, no search scope) of this
 *   Project by the recorded owner, on its connection's current generation. A later share does not reach back over
 *   reads made under an individual or owner-only grant or an ended share: the owner never agreed to that use, so
 *   the recovery is a new conversation that reads again under the share.
 *
 * The covering connections and shares are held `FOR SHARE` through the write (revocation takes them `FOR UPDATE`),
 * at submission and again in the transaction that applies an approved proposal.
 */
export async function gmailSharedProjectWriteDecision(
  db: Queryable, actor: Parameters<typeof runScenario>[1], projectId: string, grants: ReadonlyMap<string, string>,
): Promise<"admitted" | "conversation_not_eligible" | "gmail_share_required"> {
  const member = actor.on_behalf_of_user_id;
  if (!member) return "conversation_not_eligible";
  const session = (await db.query<{id: string}>(
    `SELECT s.id FROM runs r JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
      WHERE r.id=$1 AND r.space_id=$2 AND r.instructed_by_user_id=$3
        AND (r.project_id IS NULL OR r.project_id=$4)
        AND s.project_id=$4 AND s.status='active' AND (s.room_id IS NOT NULL OR s.user_id=$3)`,
    [actor.run_id, actor.space_id, member, projectId])).rows[0];
  if (!session) return "conversation_not_eligible";
  const scenario = await runScenario(db, actor);
  if (scenario?.origin !== "manual" || !await delegatedReadAudienceAdmits(db, {
    spaceId: actor.space_id, readers: scenario.audience, member, sessionId: session.id, projectId,
  })) return "conversation_not_eligible";
  const live = (await db.query<{id: string; owner_user_id: string}>(
    `SELECT d.id,d.owner_user_id FROM gmail_connections c
       JOIN gmail_read_delegations d ON d.gmail_connection_id=c.id AND d.space_id=c.space_id AND d.owner_user_id=c.owner_user_id
       JOIN users o ON o.id=d.owner_user_id AND o.status='active'
       JOIN space_memberships om ON om.space_id=d.space_id AND om.user_id=d.owner_user_id AND om.status='active'
      WHERE d.space_id=$1 AND d.project_id=$2 AND d.id=ANY($3::varchar[])
        AND d.grantee_user_id IS NULL AND d.query_scope IS NULL AND d.status='active'
        AND c.status='active' AND c.agent_read_enabled AND c.generation=d.connection_generation
        AND ${projectReadAccessSql("d.space_id", "d.project_id", "d.owner_user_id")}
      ORDER BY c.id,d.id FOR SHARE OF c,d`,
    [actor.space_id, projectId, [...grants.keys()]])).rows;
  return live.length === grants.size && live.every(row => grants.get(row.id) === row.owner_user_id) ? "admitted" : "gmail_share_required";
}

/**
 * Whether exactly this delegation still admits a Gmail send now, checked immediately before every send — the
 * list and each message of a page: the same admission as the call (`delegatedReadAdmits`: the member's running
 * `manual` turn, its conversation still an active one of the delegation's Project, every reader — Run audience
 * and Room roster — reading the Project, both people reading it, the delegation and connection live), and the
 * same delegation chosen. A reader outside the Project who joins between two sends stops the read at the next.
 *
 * Why it stopped, by fixed code: another live share of the same mailbox now chosen (a Project-wide share added
 * over an individual grant, or the reverse) is `gmail_delegation_selection_changed` — a share is still in place,
 * so it is never reported as ended. The call's own share gone with none of its mailbox left is
 * `gmail_delegation_ended`: this call was admitted under it, which is the member's evidence of coverage.
 */
async function delegationLive(db: Queryable, input: { actor: OperationActor; mailbox: string | undefined; delegation: Delegation }): Promise<string | null> {
  try {
    return selectionStopped((await delegatedReadAdmits(db, input.actor, input.mailbox)).delegation, input.delegation);
  } catch (error) {
    if (error instanceof DelegationRefusal) return admittedShareStopped(error);
    if (error instanceof OperationError) return "gmail_delegation_unavailable";
    throw error;
  }
}

type AdmittedShare = Pick<Delegation, "id" | "owner_user_id" | "gmail_connection_id" | "project_id">;
/** Null while the call's own share is still the one chosen; otherwise a changed selection or an ended share. */
function selectionStopped(current: AdmittedShare, admitted: AdmittedShare): string | null {
  const sameMailbox = current.gmail_connection_id === admitted.gmail_connection_id && current.project_id === admitted.project_id;
  if (sameMailbox && current.id === admitted.id && current.owner_user_id === admitted.owner_user_id) return null;
  return sameMailbox ? "gmail_delegation_selection_changed" : "gmail_delegation_ended";
}
/** A refusal of a call that was admitted under a share: no share left is that share ended (the admission is the evidence). */
const admittedShareStopped = (error: DelegationRefusal) => error.refusalCode === "gmail_delegation_unavailable" ? "gmail_delegation_ended" : error.refusalCode;

export function gmailDelegatedReadRegistration(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>, config: ServerConfig): OperationRegistration {
  return {
    definition: definitions.get(GMAIL_DELEGATED_READ_ACTION)!,
    readKind: "content",
    async resolve(_db, _raw, actor) {
      return { authority: `gmail_delegated_read:${actor.run_id ?? "none"}`, targets: { run_id: actor.run_id }, resourceType: "gmail_connection", resourceId: null };
    },
    async authorize(db, raw, actor) {
      const input = raw as GmailDelegatedReadInput;
      const { delegation } = await delegatedReadAdmits(db, actor, input.mailbox_email);
      delegatedQuery(delegation, input.query);
    },
    async execute(db, raw, actor, invocation) {
      const input = raw as GmailDelegatedReadInput;
      const { delegation } = await delegatedReadAdmits(db, actor, input.mailbox_email);
      const query = delegatedQuery(delegation, input.query);
      let read: Awaited<ReturnType<typeof readGmailForAgent>>;
      // Why the per-send recheck stopped the read, reported with its own fixed code.
      let sendRefusal: string | null = null;
      try {
        read = await runHostWorkOutsideOperation(async () => readGmailForAgent(config, getDbPool(config.databaseUrl!), {
          spaceId: actor.space_id, ownerUserId: delegation.owner_user_id, connectionId: delegation.gmail_connection_id, projectId: delegation.project_id,
          query, max: input.max_messages ?? GMAIL_AGENT_PAGE_SIZE.default, pageToken: input.page_token,
          signal: invocation?.signal ?? new AbortController().signal,
          // An ending committed before this read refuses the send; one committed after is caught at release.
          authorizeSend: async (tx) => {
            sendRefusal = await delegationLive(tx, { actor, mailbox: input.mailbox_email, delegation });
            if (sendRefusal) throw new GmailReadError(409, "gmail_delegation_unavailable");
          },
        }));
      } catch (error) {
        if (error instanceof GmailReadError) {
          if (sendRefusal && error.code === "gmail_delegation_unavailable") throw refuse(409, sendRefusal);
          // The owner left the Project, was disabled or forgot the connection after this call was admitted: the
          // delegation recheck names why (ended for this member), else the hidden refusal stands.
          if (error.code === "gmail_not_found") {
            const reason = await delegationLive(db, { actor, mailbox: input.mailbox_email, delegation });
            throw reason ? refuse(409, reason) : hidden();
          }
          if (error.status === 409 || error.status === 422) throw refuse(error.status, error.code);
          throw gmailAgentTransportFailure(error);
        }
        throw error;
      }
      const output: GmailAgentReadOutput = read.output;
      Object.defineProperty(output, FACTS, { enumerable: false, value: {
        v: 1, snapshot: read.snapshot, delegationId: delegation.id, ownerUserId: delegation.owner_user_id, projectId: delegation.project_id,
        messageIds: output.items.map((item) => item.id), truncated: output.truncated, requestId: invocation?.requestId ?? "",
      } satisfies ReleaseFacts });
      return output;
    },
    releaseFacts(raw) {
      return raw && typeof raw === "object" ? (raw as { [FACTS]?: ReleaseFacts })[FACTS] ?? null : null;
    },
    async releaseGate(audit, release) {
      await releaseGmailDelegatedRead(audit, release.actor, release.facts as ReleaseFacts | null);
    },
  };
}

/** The release of one delegated read, in the audit transaction (lock order in the module comment). */
export async function releaseGmailDelegatedRead(db: Queryable, actor: OperationActor, facts: ReleaseFacts | null): Promise<void> {
  const member = actor.on_behalf_of_user_id;
  if (actor.principal.kind !== "agent" || !member || !facts || facts.v !== 1) throw withheld();
  try {
    await assertProjectReadableLocked(db, actor.space_id, facts.projectId, member);
    await assertProjectReadableLocked(db, actor.space_id, facts.projectId, facts.ownerUserId);
    await lockActivePeople(db, actor.space_id, [member, facts.ownerUserId]);
  } catch { throw withheld(); }
  const run = (await db.query<{ id: string; visibility: "private" | "selected_users" | "space_shared" }>(
    `SELECT id,visibility FROM runs WHERE id=$1 AND space_id=$2 FOR UPDATE`, [actor.run_id, actor.space_id])).rows[0];
  if (!run) throw withheld();
  try { await assertCurrentActor(db, actor); } catch { throw withheld(); }
  await lockGmailOwner(db, { spaceId: actor.space_id, userId: facts.ownerUserId });
  // A change committed after the last send is named exactly as the next send would have named it; the refusal
  // rolls this transaction back, so no audit, provenance or count is written and nothing is delivered.
  try { await recheckGmailRead(db, facts.snapshot); } catch (error) {
    throw error instanceof GmailReadError && error.status === 409 ? stoppedAtRelease(error.code) : withheld();
  }
  let admitted: Delegation;
  try { admitted = (await delegatedReadAdmits(db, actor, facts.snapshot.mailboxEmail?.toLowerCase(), true)).delegation; } catch (error) {
    throw error instanceof DelegationRefusal ? stoppedAtRelease(admittedShareStopped(error)) : withheld();
  }
  const stopped = selectionStopped(admitted, { id: facts.delegationId, owner_user_id: facts.ownerUserId, gmail_connection_id: facts.snapshot.connectionId, project_id: facts.projectId });
  if (stopped) throw stoppedAtRelease(stopped);
  // Keep the actual mailbox owner and exact delegation in current and inherited read provenance.
  await persistRunContextTaint(db, {
    runId: run.id, spaceId: actor.space_id, instructingUserId: member, runVisibility: run.visibility,
    items: [{ ownerUserId: facts.ownerUserId, visibility: "private", pluginReadOwner: true }],
    pluginReads: [{ plugin_id: GMAIL_CONSENT_ID, data_class: "sensitive", owner_user_id: facts.ownerUserId,
      gmail_scope: { project_id: facts.projectId, grant_id: facts.delegationId } }],
  });
  await recordAgentDataRead(db, {
    spaceId: actor.space_id, ownerUserId: facts.ownerUserId, runId: run.id, agentId: actor.agent_id, actionId: GMAIL_DELEGATED_READ_ACTION,
    resourceType: "gmail_message", resourceIds: facts.messageIds, dataClass: "sensitive", grantId: null,
  });
  await db.query(
    `INSERT INTO gmail_read_audit_events (id,space_id,owner_user_id,actor_user_id,gmail_connection_id,project_id,selection_id,operation,
       google_thread_id,item_count,truncated,request_id,run_id,agent_id,delegation_id,accessed_at)
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,NULL,'delegated_read',NULL,$6,$7,$8,$9,$10,$11,clock_timestamp())`,
    [actor.space_id, facts.ownerUserId, member, facts.snapshot.connectionId, facts.projectId, facts.messageIds.length, facts.truncated,
      facts.requestId.slice(0, 128) || run.id, run.id, actor.agent_id ?? actor.principal.id, facts.delegationId]);
  await db.query(`UPDATE gmail_read_delegations SET read_count=read_count+1,last_used_at=clock_timestamp() WHERE id=$1`, [facts.delegationId]);
}
