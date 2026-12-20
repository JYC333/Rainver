/**
 * The Project's view and shared management of Gmail application automations (ADR 0034 §8).
 *
 * - **Who sees what.** Every reader of the Project sees its *shared* automations — enabled from a Room or the mainline
 *   of that Project (`notice_session_id`), whose own consent is still live for exactly that Project and mailbox
 *   (`applicationDigestConsentLive`) — content-free: status, Agent and model, coverage start, the last round's outcome
 *   and code, the failure code, count and retry time, and how new mail reaches it now (the mode, the usual interval and
 *   who has to act: `sharedGmailMonitoring`). Never the mailbox address, push or check times, message counts, per-message outcomes,
 *   Gmail links or the fact ledger: those stay the owner's (`gmailApplicationUpdates.ts`). A private automation (set up in
 *   the owner's private conversation) and one whose consent ended or belongs to another Project are not listed and are
 *   the hidden 404 to its commands.
 * - **Who changes what.** A Project editor (`canWriteProject`) pauses an active shared automation, or resumes one that was
 *   paused by hand (no pause reason) under its same live consent, card, Agent and model (`resumeApplicationDigestIn`):
 *   nothing is authorized anew. Ending it (which revokes its consent), a new or changed card, resuming a private
 *   automation or one paused for a reason, reconnecting the mailbox and revoking access stay the mailbox owner's.
 *
 * Lock order of a person's command: the operation core's actor pin → Project and the caller's memberships `FOR SHARE`
 * (`canWriteProject` `lockAuthority`) → the owner (person, Gmail mutex) → connection → digest `FOR UPDATE` → consent
 * `FOR SHARE` (`authorizeGmailDigestCommand`), as the owner's own digest commands and a card's acceptance take them. An
 * Agent turn checks the Project unlocked instead: it already holds its Run, and the Project comes before the Run.
 */
import type { GmailApplicationFallbackCheck, GmailProjectApplicationAutomation, GmailProjectEndedApplicationAutomation, OperationActor, RegisteredSystemActionDefinition } from "@rainver/protocol";
import { GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { canReadProject, canWriteProject } from "../../projects/access.js";
import type { Queryable } from "../../routeUtils/common.js";
import { hidden, OperationError, OperationRefusal } from "../../systemActions/operations/errors.js";
import type { OperationRegistration } from "../../systemActions/operations/types.js";
import {
  APPLICATION_DIGEST_CONSENT_LIVE_SQL, applicationDigestConsentLive, authorizeGmailDigestCommand, gmailDigestAgentAdmitted, gmailDigestConversationAdmits,
  resumeApplicationDigestIn, setGmailDigestStatusIn, type DeliveryRow, type DigestRow,
} from "./gmailDigests.js";
import { InvalidScheduleError } from "../../scheduler/scheduleSpec.js";
import { applicationDailyCheck, applyApplicationSchedule, dailyCheckText, fallbackCheckSetting, sameDailyCheck, type DailyCheck } from "./gmailApplicationCatchUp.js";
import { gmailLockedNow } from "./gmailConnections.js";
import { validGmailDigestTimeZone } from "./gmailDigestSchedule.js";
import {
  GMAIL_ENDED_VISIBLE_DAYS, GMAIL_REAUTH_ENDED_SHARED_SQL, gmailDigestReplacedSql, gmailMailboxStatusOf, sharedGmailMonitoring,
} from "./gmailMonitoringHealth.js";

type Person = { spaceId: string; userId: string };
type ProjectStatus = "active" | "paused";

/** A refusal with a fixed public code: a 409 to the person's API, the refusal result to an Agent turn. */
export class ProjectAutomationRefusal extends Error {
  constructor(readonly code: string, readonly detail: string) { super(code); }
}
/** No shared automation of this Project by that id the caller may see: the hidden 404, never a reason. */
export class ProjectAutomationNotFound extends Error {}
/** A requested rule that cannot work (422), with its reason. */
export class ProjectAutomationInvalid extends Error {
  constructor(readonly code: string, readonly detail: string) { super(code); }
}

const SHARED_SQL = `d.kind='application' AND d.notice_session_id IS NOT NULL`;
const iso = (value: string | Date) => new Date(value).toISOString();
const isoOrNull = (value: string | Date | null) => value === null ? null : iso(value);
const OWNER_CARD = "Only the mailbox owner can resume it: they confirm a new card for it in a conversation of this Project.";

/** Guidance only, after the caller has authorized the current Project turn. None of these flags
 * selects a mailbox or authorizes an action. In particular an offer may have a narrower scope. */
export async function projectGmailContext(db: Queryable, input: Person & { projectId: string }) {
  const { spaceId, projectId, userId } = input;
  const { hasDelegatedProjectMail } = await import("./gmailDelegatedReadOperation.js");
  const delegated_read = await hasDelegatedProjectMail(db, spaceId, projectId, userId);
  const { shared_updates, has_offer } = (await db.query<{ shared_updates: boolean; has_offer: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM gmail_digests d WHERE d.space_id=$1 AND d.project_id=$2 AND ${SHARED_SQL}
       AND ((d.status IN ('active','paused') AND ${APPLICATION_DIGEST_CONSENT_LIVE_SQL}) OR ${GMAIL_REAUTH_ENDED_SHARED_SQL})) AS shared_updates,
       EXISTS (SELECT 1 FROM project_resource_grants g JOIN gmail_connections c
         ON c.id=g.resource_id AND c.space_id=g.space_id AND c.owner_user_id=g.owner_user_id AND c.generation=g.resource_generation
       WHERE g.space_id=$1 AND g.project_id=$2 AND g.resource_kind='gmail_mailbox' AND g.status='active'
         AND (g.expires_at IS NULL OR g.expires_at>now()) AND c.status='active' AND c.agent_read_enabled) AS has_offer`,
    [spaceId, projectId])).rows[0]!;
  return { delegated_read, shared_updates, has_offer };
}

/**
 * The Project's shared automations with live consent, as `viewer` sees them, or null when they cannot read the Project.
 * The consent is checked in the query, before `limit` (default `GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX`), so rules
 * that are no longer shown never take the place of one that is.
 */
export async function listProjectApplicationAutomations(db: Queryable, config: ServerConfig,
  input: Person & { projectId: string; excludeOwnerUserId?: string; limit?: number }): Promise<GmailProjectApplicationAutomation[] | null> {
  if (!await canReadProject(db, input.spaceId, input.projectId, input.userId)) return null;
  const canWrite = await canWriteProject(db, input.spaceId, input.projectId, input.userId);
  const rows = (await db.query<DigestRow & { owner_name: string | null }>(
    `SELECT d.*,u.display_name AS owner_name FROM gmail_digests d LEFT JOIN users u ON u.id=d.owner_user_id
      WHERE d.space_id=$1 AND d.project_id=$2 AND ${SHARED_SQL} AND d.status IN ('active','paused') AND ($3::text IS NULL OR d.owner_user_id<>$3)
        AND ${APPLICATION_DIGEST_CONSENT_LIVE_SQL}
      ORDER BY d.created_at DESC,d.id LIMIT $4`,
    [input.spaceId, input.projectId, input.excludeOwnerUserId ?? null, input.limit ?? GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX])).rows;
  const automations: GmailProjectApplicationAutomation[] = [];
  for (const row of rows) {
    const last = (await db.query<Pick<DeliveryRow, "status" | "finished_at" | "error_code">>(
      `SELECT status,finished_at,error_code FROM gmail_digest_deliveries WHERE digest_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`, [row.id])).rows[0];
    const status = row.status as ProjectStatus;
    automations.push({
      digest_id: row.id, owner_user_id: row.owner_user_id, owner_name: row.owner_name?.slice(0, 200) ?? null, mine: row.owner_user_id === input.userId,
      status, effects: row.effects ?? [], agent_name: row.runtime_binding?.agent_name ?? "", model_label: row.runtime_binding?.model_label ?? "",
      covered_until: iso(row.covered_until), last_delivered_at: isoOrNull(row.last_delivered_at),
      last_run: last ? { status: last.status, finished_at: isoOrNull(last.finished_at), error_code: last.error_code } : null,
      last_error_code: row.last_error_code, retry_at: status === "active" ? isoOrNull(row.retry_not_before) : null, failure_count: row.failure_count,
      monitoring: sharedGmailMonitoring(await gmailMailboxStatusOf(db, config, row.gmail_connection_id), row),
      can_pause: canWrite && status === "active",
      can_resume: canWrite && status === "paused" && row.last_error_code === null,
    });
  }
  return automations;
}

/** How long a shared automation that stopped for good stays visible to the Project as ended. */
export const GMAIL_ENDED_SHARED_VISIBLE_DAYS = GMAIL_ENDED_VISIBLE_DAYS;

/**
 * The Project's shared automations that stopped for good because their Gmail permission ended in the last
 * `GMAIL_ENDED_SHARED_VISIBLE_DAYS` days and that no card set up again (each one: an owner's automations are
 * independent tasks, ADR 0039 §3). Every reader learns only that it ended, whose it was, the fixed reason and what its owner has to
 * do: `owner_reconnect` while Google's refusal still stands, `owner_new_card` once the mailbox is connected again
 * (reconnecting does not restart it), or `stopped` when the permission ended by the owner's own action or with their
 * access to the Project (disconnect, Agent reads off, permission withdrawn) — nothing is owed then. No time, address,
 * effect, Agent or count. Null when `viewer` cannot read the Project. A private automation is never listed, and only a
 * *shared* card that sets exactly this one up again replaces it (`gmailDigestReplacedSql("shared")`): a private card neither
 * hides it nor is hinted at.
 */
export async function listProjectEndedApplicationAutomations(db: Queryable,
  input: Person & { projectId: string; excludeOwnerUserId?: string; limit?: number }): Promise<GmailProjectEndedApplicationAutomation[] | null> {
  if (!await canReadProject(db, input.spaceId, input.projectId, input.userId)) return null;
  const rows = (await db.query<{ id: string; owner_user_id: string; owner_name: string | null; last_error_code: string; connection_status: string; owed: boolean }>(
    `SELECT d.id,d.owner_user_id,u.display_name AS owner_name,d.last_error_code,c.status AS connection_status,${GMAIL_REAUTH_ENDED_SHARED_SQL} AS owed
       FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id LEFT JOIN users u ON u.id=d.owner_user_id
      WHERE d.space_id=$1 AND d.project_id=$2 AND ${SHARED_SQL} AND d.status='ended'
        AND d.last_error_code IN ('gmail_reauth_required','gmail_digest_consent_ended')
        AND d.ended_at>clock_timestamp()-make_interval(days=>$4) AND ($3::text IS NULL OR d.owner_user_id<>$3)
        AND NOT ${gmailDigestReplacedSql("shared")}
      ORDER BY d.ended_at DESC,d.id LIMIT $5`,
    [input.spaceId, input.projectId, input.excludeOwnerUserId ?? null, GMAIL_ENDED_SHARED_VISIBLE_DAYS, input.limit ?? GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX])).rows;
  return rows.map((row) => ({
    digest_id: row.id, owner_user_id: row.owner_user_id, owner_name: row.owner_name?.slice(0, 200) ?? null, mine: row.owner_user_id === input.userId,
    status: "ended" as const, reason: row.last_error_code === "gmail_reauth_required" ? "gmail_reauth_required" as const : "gmail_digest_consent_ended" as const,
    action: !row.owed ? "stopped" as const : row.connection_status === "active" ? "owner_new_card" as const : "owner_reconnect" as const,
  }));
}

/**
 * A Project editor pauses or resumes one shared automation of this Project. `lockAuthority` holds the Project and the
 * caller's memberships `FOR SHARE` (a person's command, before the owner's locks); an Agent turn, which already holds its
 * Run, passes false. Throws `ProjectAutomationNotFound` (hidden) or `ProjectAutomationRefusal` (a fixed code).
 */
export async function setProjectApplicationAutomationStatus(db: Queryable, config: ServerConfig, person: Person,
  input: { projectId: string; digestId: string; status: ProjectStatus }, options: { lockAuthority: boolean }): Promise<{ digest_id: string; project_id: string; status: ProjectStatus }> {
  if (!await canReadProject(db, person.spaceId, input.projectId, person.userId)) throw new ProjectAutomationNotFound();
  const row = (await db.query<{ owner_user_id: string }>(
    `SELECT d.owner_user_id FROM gmail_digests d WHERE d.id=$1 AND d.space_id=$2 AND d.project_id=$3 AND ${SHARED_SQL}`,
    [input.digestId, person.spaceId, input.projectId])).rows[0];
  if (!row) throw new ProjectAutomationNotFound();
  if (!await canWriteProject(db, person.spaceId, input.projectId, person.userId, { lockAuthority: options.lockAuthority }))
    throw new ProjectAutomationRefusal("gmail_digest_project_edit_required", "Only people who can edit this Project can pause or resume its shared Gmail application updates.");
  const owner: Person = { spaceId: person.spaceId, userId: row.owner_user_id };
  // The owner's locks, in the order of their own digest commands; an owner who left the Space has no live consent.
  try { await authorizeGmailDigestCommand(db, owner, input.digestId); } catch (error) {
    if (error instanceof OperationError && error.httpStatus === 404) throw consentEnded("gmail_digest_consent_ended");
    throw error;
  }
  const digest = (await db.query<DigestRow & { connection_status: string }>(
    `SELECT d.*,c.status AS connection_status FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id WHERE d.id=$1`, [input.digestId])).rows[0]!;
  if (digest.status === "ended" || !await applicationDigestConsentLive(db, digest, true))
    throw consentEnded(digest.connection_status === "reauth_required" ? "gmail_reauth_required" : "gmail_digest_consent_ended");
  if (input.status === "paused") {
    // Already paused stays exactly as it is: re-pausing would clear a pause reason (`setGmailDigestStatusIn` re-pauses a
    // failed delivery without its code) and so let an editor resume past the owner's recovery card.
    if (digest.status === "active") await setGmailDigestStatusIn(db, owner, digest.id, "paused");
    return { digest_id: digest.id, project_id: input.projectId, status: "paused" };
  }
  if (digest.status === "paused") {
    if (digest.last_error_code !== null) throw new ProjectAutomationRefusal("gmail_digest_owner_card_required", `It was paused for a reason (${digest.last_error_code}). ${OWNER_CARD}`);
    await assertStillRunnable(db, config, digest);
  }
  await resumeApplicationDigestIn(db, owner, digest.id);
  return { digest_id: digest.id, project_id: input.projectId, status: "active" };
}

/**
 * A Project editor changes only how one shared automation of this Project looks for missed mail (ADR 0039 §2–3): the
 * mailbox owner already allowed the rule for this Project, so a new time within that consent needs no card and no new
 * approval. It is applied at once as the editor (the operation's receipt names them; nothing runs as the owner), under the
 * owner's locks and live consent, exactly as the owner's schedule-only card writes it (`applyApplicationSchedule`): push,
 * the permission, facts, Agent and model, destination, pause and every other rule stay, and a pending schedule card of the
 * owner is outdated by the moved revision. Nothing of the mailbox is read or returned. A private rule, or one whose consent
 * ended, is not the Project's to change.
 */
export async function setProjectApplicationAutomationSchedule(db: Queryable, person: Person,
  input: { projectId: string; digestId: string; fallbackCheck: GmailApplicationFallbackCheck }, options: { lockAuthority: boolean }):
  Promise<{ digest_id: string; project_id: string; status: ProjectStatus; changed: boolean; description: string }> {
  if (!await canReadProject(db, person.spaceId, input.projectId, person.userId)) throw new ProjectAutomationNotFound();
  const row = (await db.query<{ owner_user_id: string }>(
    `SELECT d.owner_user_id FROM gmail_digests d WHERE d.id=$1 AND d.space_id=$2 AND d.project_id=$3 AND ${SHARED_SQL}`,
    [input.digestId, person.spaceId, input.projectId])).rows[0];
  if (!row) throw new ProjectAutomationNotFound();
  if (!await canWriteProject(db, person.spaceId, input.projectId, person.userId, { lockAuthority: options.lockAuthority }))
    throw new ProjectAutomationRefusal("gmail_digest_project_edit_required", "Only people who can edit this Project can change when its shared Gmail application updates look for missed mail.");
  const owner: Person = { spaceId: person.spaceId, userId: row.owner_user_id };
  try { await authorizeGmailDigestCommand(db, owner, input.digestId); } catch (error) {
    if (error instanceof OperationError && error.httpStatus === 404) throw consentEnded("gmail_digest_consent_ended");
    throw error;
  }
  const digest = (await db.query<DigestRow & { connection_status: string }>(
    `SELECT d.*,c.status AS connection_status FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id WHERE d.id=$1`, [input.digestId])).rows[0]!;
  if (digest.status === "ended" || !await applicationDigestConsentLive(db, digest, true))
    throw consentEnded(digest.connection_status === "reauth_required" ? "gmail_reauth_required" : "gmail_digest_consent_ended");
  const current = applicationDailyCheck(digest);
  let requested: DailyCheck | null;
  try { requested = fallbackCheckSetting(input.fallbackCheck, new Date(await gmailLockedNow(db)), current); } catch (error) {
    if (error instanceof InvalidScheduleError) throw new ProjectAutomationInvalid("gmail_catch_up_schedule_invalid", error.message);
    throw error;
  }
  if (requested && !requested.schedule && !validGmailDigestTimeZone(requested.time_zone))
    throw new ProjectAutomationInvalid("gmail_digest_time_zone_invalid", "That time zone is not known: use an IANA time zone such as Asia/Shanghai.");
  const status = digest.status as ProjectStatus;
  if (sameDailyCheck(requested, current)) return { digest_id: digest.id, project_id: input.projectId, status, changed: false, description: dailyCheckText(current).slice(0, 400) };
  await applyApplicationSchedule(db, digest, requested, Date.parse(await gmailLockedNow(db)));
  return { digest_id: digest.id, project_id: input.projectId, status, changed: true, description: dailyCheckText(requested).slice(0, 400) };
}

function consentEnded(code: "gmail_reauth_required" | "gmail_digest_consent_ended"): ProjectAutomationRefusal {
  return new ProjectAutomationRefusal(code, code === "gmail_reauth_required"
    ? "Google no longer accepts this mailbox. The mailbox owner must reconnect it under Connectors → Gmail first; once reconnected, it can be recovered under an active Project offer or on a new owner card."
    : "This automation's Gmail permission has ended and cannot be changed in place. If it ended because an earlier Gmail authorization was lost and the mailbox is reconnected, recover it under an active Project offer (schedule.update) or ask the owner to confirm a new card.");
}

/**
 * What the owner accepted must still hold before it runs again: the owner still edits the Project (the facts are recorded
 * as them), PhD Application is still enabled for them and bound to it, its Agent is still the Project's, and its execution
 * conversation still is the owner's private one of the Project. Otherwise only a new card can resume it.
 */
async function assertStillRunnable(db: Queryable, config: ServerConfig, digest: DigestRow): Promise<void> {
  const { operationPluginEnabled } = await import("../../plugins/operationEnablement.js");
  const { isPluginProjectBound } = await import("../../plugins/projectBindings.js");
  if (!await canWriteProject(db, digest.space_id, digest.project_id, digest.owner_user_id)
    || !await isPluginProjectBound(db, "phd_application", digest.space_id, digest.project_id)
    || !await operationPluginEnabled(db, "phd_application", digest.space_id, digest.owner_user_id, config))
    throw new ProjectAutomationRefusal("gmail_digest_applications_unavailable", `PhD Application is no longer enabled and bound to this Project for the mailbox owner, or they can no longer edit it. ${OWNER_CARD}`);
  if (!await gmailDigestAgentAdmitted(db, { spaceId: digest.space_id, projectId: digest.project_id, agentId: digest.agent_id }))
    throw new ProjectAutomationRefusal("gmail_digest_agent_not_in_project", `Its Agent is no longer one of this Project's Agents. ${OWNER_CARD}`);
  if (!await gmailDigestConversationAdmits(db, { spaceId: digest.space_id, ownerUserId: digest.owner_user_id, projectId: digest.project_id, sessionId: digest.session_id, ownerOnly: true }))
    throw new ProjectAutomationRefusal("gmail_digest_audience_not_owner", `Its private execution conversation is no longer available. ${OWNER_CARD}`);
}

const person = (actor: OperationActor): Person => ({ spaceId: actor.space_id, userId: actor.on_behalf_of_user_id! });
const asOperationError = (error: unknown): never => {
  if (error instanceof ProjectAutomationNotFound) throw hidden();
  if (error instanceof ProjectAutomationRefusal) throw new OperationRefusal(409, "gmail", error.detail, { code: error.code });
  if (error instanceof ProjectAutomationInvalid) throw new OperationRefusal(422, "gmail", error.detail, { code: error.code });
  throw error;
};

/**
 * `source.gmail.application_updates.project_list` (query) and `.project_set_status` (command): user principal,
 * `public_api` only. A caller who cannot read the Project gets the hidden 404; a replayed receipt is released only while
 * the caller still reads the Project.
 */
export function gmailProjectApplicationUpdateRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>, config: ServerConfig): OperationRegistration[] {
  return [
    {
      definition: definitions.get("source.gmail.application_updates.project_list")!,
      readKind: "metadata",
      async resolve(_db, raw) {
        const projectId = (raw as { project_id: string }).project_id;
        return { authority: `project:${projectId}`, targets: { project_id: projectId }, resourceType: "project", resourceId: projectId };
      },
      async authorize(db, raw, actor) {
        if (actor.principal.kind !== "user" || !await canReadProject(db, actor.space_id, (raw as { project_id: string }).project_id, actor.on_behalf_of_user_id!)) throw hidden();
      },
      async execute(db, raw, actor) {
        const scope = { ...person(actor), projectId: (raw as { project_id: string }).project_id };
        const automations = await listProjectApplicationAutomations(db, config, scope);
        const ended = await listProjectEndedApplicationAutomations(db, scope);
        if (!automations || !ended) throw hidden();
        return { automations, ended };
      },
    },
    {
      definition: definitions.get("source.gmail.application_updates.project_set_status")!,
      async resolve(_db, raw) {
        const digestId = (raw as { digest_id: string }).digest_id;
        return { authority: `gmail_digest:${digestId}`, targets: { digest_id: digestId, project_id: (raw as { project_id: string }).project_id }, resourceType: "gmail_digest", resourceId: digestId };
      },
      async authorize(db, raw, actor) {
        if (actor.principal.kind !== "user" || !await canReadProject(db, actor.space_id, (raw as { project_id: string }).project_id, actor.on_behalf_of_user_id!)) throw hidden();
      },
      async authorizeResult(db, raw, actor) {
        const output = raw as { digest_id: string; project_id: string };
        if (!await canReadProject(db, actor.space_id, output.project_id, actor.on_behalf_of_user_id!)) throw hidden();
        const own = await db.query(`SELECT 1 FROM gmail_digests WHERE id=$1 AND space_id=$2 AND project_id=$3`, [output.digest_id, actor.space_id, output.project_id]);
        if (!own.rows.length) throw hidden();
      },
      async execute(db, raw, actor) {
        const input = raw as { project_id: string; digest_id: string; status: ProjectStatus };
        return setProjectApplicationAutomationStatus(db, config, person(actor), { projectId: input.project_id, digestId: input.digest_id, status: input.status }, { lockAuthority: true })
          .catch(asOperationError);
      },
    },
    {
      definition: definitions.get("source.gmail.application_updates.project_set_schedule")!,
      async resolve(_db, raw) {
        const digestId = (raw as { digest_id: string }).digest_id;
        return { authority: `gmail_digest:${digestId}`, targets: { digest_id: digestId, project_id: (raw as { project_id: string }).project_id }, resourceType: "gmail_digest", resourceId: digestId };
      },
      async authorize(db, raw, actor) {
        if (actor.principal.kind !== "user" || !await canReadProject(db, actor.space_id, (raw as { project_id: string }).project_id, actor.on_behalf_of_user_id!)) throw hidden();
      },
      async authorizeResult(db, raw, actor) {
        const output = raw as { digest_id: string; project_id: string };
        if (!await canReadProject(db, actor.space_id, output.project_id, actor.on_behalf_of_user_id!)) throw hidden();
        const own = await db.query(`SELECT 1 FROM gmail_digests WHERE id=$1 AND space_id=$2 AND project_id=$3`, [output.digest_id, actor.space_id, output.project_id]);
        if (!own.rows.length) throw hidden();
      },
      async execute(db, raw, actor) {
        const input = raw as { project_id: string; digest_id: string; fallback_check: GmailApplicationFallbackCheck };
        return setProjectApplicationAutomationSchedule(db, person(actor), { projectId: input.project_id, digestId: input.digest_id, fallbackCheck: input.fallback_check }, { lockAuthority: true })
          .catch(asOperationError);
      },
    },
  ];
}
