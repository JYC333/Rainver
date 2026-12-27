import type { WorkDenyReason, WorkNextStep } from "@rainver/protocol";
import type { WorkSubject, WorkBasisCheck } from "../../access/workAuthority.js";
import type { Queryable } from "../../routeUtils/common.js";
import type { DigestRow } from "./gmailDigests.js";
import { applicationDigestConsentLive, gmailDigestConversationAdmits } from "./gmailDigestRunAdmission.js";

export const WAIT_CONNECTION = "gmail_connection_unavailable";
export const WAIT_AUTHORIZATION = "gmail_resource_authorization_ended";

export interface OfferRow {
  id: string; status: string; owner_user_id: string; member_scope: "current" | "future" | "selected"; member_user_ids: string[] | null;
  task_ids: string[] | null; purposes: string[]; outputs: string[] | null; read_scope: { mail?: string }; resource_generation: number;
  expires_at: string | Date | null; max_tasks: number | null; execution: Record<string, unknown> | null; project_id: string; space_id: string;
  resource_kind: string; resource_id: string;
}

interface UseBasisRow { id: string; grant_id: string | null; request_proposal_id: string | null; board_task_id: string | null; created_at: string | Date }

/**
 * Whether the owner changed `offerId` after `since` (a save of theirs; the offer following a same-account reconnect is not
 * a change of what they allow). An exception they approved stands on the offer as it was then: once they change it, the
 * rule has to fit the offer as changed.
 */
export async function offerChangedSince(db: Queryable, offerId: string, since: string | Date): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM project_resource_grant_events WHERE grant_id=$1 AND event='updated' AND created_at>$2
      AND NOT (code IS NOT DISTINCT FROM 'resource_reconnected' AND actor_user_id IS NULL) LIMIT 1`, [offerId, since])).rows.length > 0;
}

const shortfallBasis = (short: string): RuleBasis => short === "grant_expired"
  ? { ok: false, reason: "resource_authorization_expired", next_step: "resource_owner_offers_again", code: short }
  : { ok: false, reason: short === "grant_ended" ? "resource_authorization_ended" : "outside_authorized_scope", next_step: "resource_owner_offers_again", code: short };

/**
 * The basis this rule stands on now: its active use (none: nothing — its authorization ended) and that use's offer. A
 * use created on the owner's approval of one request (`request_proposal_id`) is its own basis, whether or not a standing
 * offer exists: it holds while its offer (when it names one) is live and unexpired.
 */
async function ruleBasisRows(db: Queryable, digest: Pick<DigestRow, "id" | "space_id" | "project_id" | "gmail_connection_id">): Promise<{ use: UseBasisRow | null; offer: OfferRow | null }> {
  const use = (await db.query<UseBasisRow>(
    `SELECT id,grant_id,request_proposal_id,board_task_id,created_at FROM project_resource_grant_uses
      WHERE subject_kind='gmail_digest' AND subject_id=$1 AND space_id=$2 AND project_id=$3 AND resource_id=$4 AND status='active'
      ORDER BY created_at DESC LIMIT 1`, [digest.id, digest.space_id, digest.project_id, digest.gmail_connection_id])).rows[0] ?? null;
  const offer = use?.grant_id ? (await db.query<OfferRow>(`SELECT * FROM project_resource_grants WHERE id=$1 AND space_id=$2 AND project_id=$3`,
    [use.grant_id, digest.space_id, digest.project_id])).rows[0] ?? null : null;
  return { use, offer };
}

/** A basis refusal, with the fixed code a rule that waits for its authorization records. */
type RuleBasis = { ok: true } | { ok: false; reason: WorkDenyReason; next_step: WorkNextStep; code: string };

/**
 * The one check of a Project rule's execution basis, the same at every step that could use it (ADR 0040 §5): the due
 * selection and a manual check, a run's start, every read of mail, every fact it writes and every result it posts. The
 * rule is the tenant's, Project's and mailbox's it names; nothing it waits on; its active use on the owner's live,
 * unexpired offer that still covers it (`offerShortfall`: purpose, effective outputs, read scope, Task, Agent and model)
 * — or the owner's approval of one request; the owner still reads the Project; the mailbox connected as offered with
 * Agent reads on; and its own derived consent live. Expiry is judged against the clock now, never left to the heartbeat.
 */
export async function projectRuleBasis(db: Queryable, digest: DigestRow): Promise<RuleBasis> {
  const ended = (code: string): RuleBasis => ({ ok: false, reason: "resource_authorization_ended", next_step: "resource_owner_offers_again", code });
  if (digest.ownership !== "project") return ended("not_project_rule");
  if (digest.waiting_on === WAIT_CONNECTION) return { ok: false, reason: "resource_unavailable", next_step: "resource_owner_reconnects", code: WAIT_CONNECTION };
  if (digest.waiting_on === WAIT_AUTHORIZATION) return ended(WAIT_AUTHORIZATION);
  // An archived or deleted Project reads and writes nothing more (ADR 0040 §5); unarchiving lets an editor resume it.
  if (!(await db.query(`SELECT 1 FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL AND status='active'`, [digest.project_id, digest.space_id])).rows.length)
    return { ok: false, reason: "project_not_active", next_step: "none", code: "project_not_active" };
  const { use, offer } = await ruleBasisRows(db, digest);
  if (!use) return ended("use_ended");
  if (offer && offer.owner_user_id !== digest.owner_user_id) return ended("grant_owner_mismatch");
  if (offer && offer.status === "active" && offer.expires_at && new Date(offer.expires_at).getTime() <= Date.now())
    return { ok: false, reason: "resource_authorization_expired", next_step: "resource_owner_offers_again", code: "grant_expired" };
  if (!use.request_proposal_id) {
    if (!offer) return ended("grant_ended");
    const short = await offerShortfall(db, offer, digest);
    if (short) return shortfallBasis(short);
  } else if (offer) {
    // The owner's approved exception to a real offer: it never outlives that offer, nor a change of it — revoked, it ends;
    // changed since the approval (narrowed, re-targeted, anything), the rule must fit the offer as it is now.
    if (offer.status !== "active") return ended("grant_ended");
    if (await offerChangedSince(db, offer.id, use.created_at)) {
      const short = await offerShortfall(db, offer, digest);
      if (short) return shortfallBasis(short);
    }
  }
  const { canReadProject } = await import("../../projects/access.js");
  if (!await canReadProject(db, digest.space_id, digest.project_id, digest.owner_user_id))
    return { ok: false, reason: "resource_owner_left", next_step: "resource_owner_offers_again", code: "owner_left_project" };
  const connection = (await db.query<{ status: string; agent_read_enabled: boolean; generation: number; owner_user_id: string; space_id: string }>(
    `SELECT status,agent_read_enabled,generation,owner_user_id,space_id FROM gmail_connections WHERE id=$1`, [digest.gmail_connection_id])).rows[0];
  if (!connection || connection.owner_user_id !== digest.owner_user_id || connection.space_id !== digest.space_id || connection.status !== "active"
    || !connection.agent_read_enabled || (offer && offer.status === "active" && connection.generation !== offer.resource_generation))
    return { ok: false, reason: "resource_unavailable", next_step: "resource_owner_reconnects", code: WAIT_CONNECTION };
  if (!await applicationDigestConsentLive(db, digest)) return ended("gmail_digest_consent_ended");
  return { ok: true };
}

/**
 * The rule as `decideWorkAuthority` sees it. Managers: the Project's editors the offer names (`future`: every current and
 * future editor; `current`/`selected`: the people named) and its owner — Project owner level does not widen an offer's
 * explicit member list. Basis: `projectRuleBasis`. Notice: the conversation it posts to still admits every reader it had
 * (a lost one only stops posting there).
 */
export async function projectRuleWorkSubject(db: Queryable, digest: DigestRow): Promise<WorkSubject> {
  const { offer: useOffer } = await ruleBasisRows(db, digest);
  // Who manages it is limited by the offer it stands on (or, once that ended, the mailbox's live offer to the Project).
  const offer = useOffer ?? (await db.query<OfferRow>(
    `SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND resource_kind='gmail_mailbox' AND resource_id=$3 AND status='active'`,
    [digest.space_id, digest.project_id, digest.gmail_connection_id])).rows[0] ?? null;
  const status = digest.status === "ended" ? "stopped" : digest.status === "paused" ? "paused" : "active";
  return {
    spaceId: digest.space_id, ownership: "project", projectId: digest.project_id, ownerUserId: digest.owner_user_id, status,
    pauseReason: digest.waiting_on ?? null,
    managerScope: async (userId) => {
      if (!offer || offer.member_scope === "future" || userId === offer.owner_user_id || (offer.member_user_ids ?? []).includes(userId)) return { ok: true };
      return { ok: false, reason: "outside_authorized_scope", next_step: "ask_resource_owner" };
    },
    basis: async (): Promise<WorkBasisCheck> => {
      const basis = await projectRuleBasis(db, digest);
      return basis.ok ? basis : { ok: false, reason: basis.reason, next_step: basis.next_step };
    },
    notice: async (): Promise<WorkBasisCheck> => {
      if (!digest.notice_session_id) return { ok: false, reason: "notice_conversation_unavailable", next_step: "editor_chooses_notice_conversation" };
      return await gmailDigestConversationAdmits(db, { spaceId: digest.space_id, ownerUserId: digest.owner_user_id, projectId: digest.project_id, sessionId: digest.notice_session_id })
        ? { ok: true } : { ok: false, reason: "notice_conversation_unavailable", next_step: "editor_chooses_notice_conversation" };
    },
  };
}

/** The execution fields an offer's owner chose for reading their mail: the Agent, runtime and model (and how it launches). */
const executionKey = (agentId: string | null | undefined, binding: Record<string, unknown> | null | undefined) => JSON.stringify([agentId ?? null,
  binding?.runtime_profile_id ?? null, binding?.model_provider_id ?? null, binding?.model_name ?? null]);

/**
 * Whether `offer` covers this rule now, judged by what it allows (never by who asks): live and unexpired, for application
 * updates, recording no output beyond its effective outputs (an offer whose outputs are null allows the standard ones,
 * never `item_progress`), reading no sent mail when it covers the inbox only, on a Task it names when it names some, and on
 * exactly the Agent and model its owner chose to read their mail with.
 */
export async function offerCovers(db: Queryable, offer: OfferRow, digest: DigestRow): Promise<boolean> {
  return (await offerShortfall(db, offer, digest)) === null;
}

/** What of the rule `offer` no longer covers (null: it covers it), as `offerCovers` judges it. */
export async function offerShortfall(db: Queryable, offer: OfferRow, digest: DigestRow): Promise<string | null> {
  if (offer.status !== "active") return "grant_ended";
  if (offer.expires_at && new Date(offer.expires_at).getTime() <= Date.now()) return "grant_expired";
  if (!offer.purposes.includes("application_update")) return "grant_scope_narrowed";
  const { effectiveGrantOutputs } = await import("../../projectResources/grantAuthority.js");
  const outputs = effectiveGrantOutputs({ resource_kind: "gmail_mailbox", outputs: offer.outputs });
  if (outputs && (digest.effects ?? []).some((effect) => !outputs.includes(effect))) return "grant_scope_narrowed";
  if (offer.read_scope?.mail === "inbox" && digest.runtime_binding?.sent_from) return "grant_scope_narrowed";
  if (offer.task_ids) {
    const task = (await db.query<{ board_task_id: string | null }>(
      `SELECT board_task_id FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 ORDER BY created_at DESC LIMIT 1`, [digest.id])).rows[0]?.board_task_id;
    if (!task || !offer.task_ids.includes(task)) return "grant_scope_narrowed";
  }
  const execution = offer.execution as { agent_id?: string; runtime_binding?: Record<string, unknown> } | null;
  if (execution && executionKey(execution.agent_id, execution.runtime_binding) !== executionKey(digest.agent_id, digest.runtime_binding as unknown as Record<string, unknown>))
    return "grant_execution_changed";
  return null;
}
