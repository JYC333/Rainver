/**
 * The Project's view and management of Gmail application automations (ADR 0040).
 *
 * - **Who sees what.** Every reader of the Project sees its *shared* automations — enabled from a Room or the mainline
 *   of that Project (`notice_session_id`), whose own consent is still live for exactly that Project and mailbox
 *   (`applicationDigestConsentLive`) — content-free: status, Agent and model, coverage start, the last round's outcome
 *   and code, the failure code, count and retry time, and how new mail reaches it now (the mode, the usual interval and
 *   who has to act: `sharedGmailMonitoring`). Never the mailbox address, push or check times, message counts, per-message outcomes,
 *   Gmail links or the fact ledger: those stay the owner's (`gmailApplicationUpdates.ts`). A private automation (set up in
 *   the owner's private conversation) and one whose consent ended or belongs to another Project are not listed and are
 *   the hidden 404 to its commands.
 * - **Who changes what.** A Project rule (`ownership='project'`) is managed by whoever the work authority lets manage
 *   it in its Project (ADR 0040 §3). A member's personal rule posting to the Project stays theirs alone
 *   (`assertPersonalOwner`, ADR 0040 §1): its state is listed here, never changed by anyone else.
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
import { gmailMailboxTag } from "../../projectResources/grantAuthority.js";
import { PROJECT_RULE_MAILBOX_FORGOTTEN, PROJECT_RULE_STOPPED } from "./gmailProjectRules.js";
import { applicationDailyCheck, applyApplicationSchedule, catchUpColumns, fallbackCheckSetting, sameDailyCheck, type DailyCheck } from "./gmailApplicationCatchUp.js";
import { dailyCheckText } from "./gmailCardText.js";
import { gmailLockedNow } from "./gmailOwnerLock.js";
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
    `SELECT EXISTS (SELECT 1 FROM gmail_digests d WHERE d.space_id=$1 AND d.project_id=$2 AND d.kind='application'
       AND ((d.ownership='project' AND d.status<>'ended')
         OR (d.notice_session_id IS NOT NULL AND ((d.status IN ('active','paused') AND ${APPLICATION_DIGEST_CONSENT_LIVE_SQL}) OR ${GMAIL_REAUTH_ENDED_SHARED_SQL})))) AS shared_updates,
       EXISTS (SELECT 1 FROM project_resource_grants g JOIN gmail_connections c
         ON c.id=g.resource_id AND c.space_id=g.space_id AND c.owner_user_id=g.owner_user_id AND c.generation=g.resource_generation
       WHERE g.space_id=$1 AND g.project_id=$2 AND g.resource_kind='gmail_mailbox' AND g.status='active'
         AND (g.expires_at IS NULL OR g.expires_at>now()) AND c.status='active' AND c.agent_read_enabled) AS has_offer`,
    [spaceId, projectId])).rows[0]!;
  return { delegated_read, shared_updates, has_offer };
}

/**
 * The Project's application rules as `viewer` sees them, or null when they cannot read the Project: its own rules
 * (`ownership='project'`, ADR 0040), also while they wait on their mailbox or offer, and a member's personal rule that
 * posts to a conversation of the Project while its consent is live (listed for its readers; only its owner manages it).
 * Each carries the viewer's decisions (`authority`: manage, execute, notify, with the reason and next step). The filter
 * runs in the query, before `limit` (default `GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX`).
 */
export async function listProjectApplicationAutomations(db: Queryable, config: ServerConfig,
  /** `excludeOwnerUserId`: leave out that member's personal rules (listed to them as their own); the Project's rules stay. */
  input: Person & { projectId: string; excludeOwnerUserId?: string; limit?: number; agentId?: string | null }): Promise<GmailProjectApplicationAutomation[] | null> {
  if (!await canReadProject(db, input.spaceId, input.projectId, input.userId)) return null;
  const rows = (await db.query<DigestRow & { owner_name: string | null }>(
    `SELECT d.*,u.display_name AS owner_name FROM gmail_digests d LEFT JOIN users u ON u.id=d.owner_user_id
      WHERE d.space_id=$1 AND d.project_id=$2 AND d.kind='application' AND d.status IN ('active','paused') AND ($3::text IS NULL OR d.owner_user_id<>$3 OR d.ownership='project')
        AND (d.ownership='project' OR (d.notice_session_id IS NOT NULL AND ${APPLICATION_DIGEST_CONSENT_LIVE_SQL}))
      ORDER BY d.created_at DESC,d.id LIMIT $4`,
    [input.spaceId, input.projectId, input.excludeOwnerUserId ?? null, input.limit ?? GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX])).rows;
  const { workAuthorityView } = await import("../../access/workAuthority.js");
  const { projectRuleWaitCode } = await import("./gmailProjectRules.js");
  const { projectRuleWorkSubject } = await import("./gmailProjectRuleAuthority.js");
  const automations: GmailProjectApplicationAutomation[] = [];
  for (const row of rows) {
    const last = (await db.query<Pick<DeliveryRow, "status" | "finished_at" | "error_code">>(
      `SELECT status,finished_at,error_code FROM gmail_digest_deliveries WHERE digest_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`, [row.id])).rows[0];
    const status = row.status as ProjectStatus;
    const project = row.ownership === "project";
    const authority = await workAuthorityView(db, { userId: input.userId, agentId: input.agentId ?? null }, project
      ? await projectRuleWorkSubject(db, row) : personalRuleSubject(row));
    const manage = authority.manage.allowed;
    automations.push({
      digest_id: row.id, owner_user_id: row.owner_user_id, owner_name: row.owner_name?.slice(0, 200) ?? null, mine: row.owner_user_id === input.userId,
      status, effects: row.effects ?? [], agent_name: row.runtime_binding?.agent_name ?? "", model_label: row.runtime_binding?.model_label ?? "",
      covered_until: iso(row.covered_until), last_delivered_at: isoOrNull(row.last_delivered_at),
      last_run: last ? { status: last.status, finished_at: isoOrNull(last.finished_at), error_code: last.error_code } : null,
      last_error_code: row.last_error_code, retry_at: status === "active" ? isoOrNull(row.retry_not_before) : null, failure_count: row.failure_count,
      monitoring: sharedGmailMonitoring(await gmailMailboxStatusOf(db, config, row.gmail_connection_id), row),
      ownership: project ? "project" : "personal", include_sent: !!row.runtime_binding?.sent_from, waiting_on: (row.waiting_on ?? null) as GmailProjectApplicationAutomation["waiting_on"], authority,
      can_pause: manage && status === "active",
      // A fault of its own runs is never resumed past by an editor (the mailbox owner chooses again); a wait or a hand pause is.
      can_resume: manage && status === "paused" && (project ? projectRuleWaitCode(row.last_error_code) : row.last_error_code === null),
      can_stop: manage && project,
      can_change_schedule: manage && project,
      can_check_now: manage && project && status === "active" && !row.waiting_on,
      mailbox_tag: gmailMailboxTag(row.gmail_connection_id),
    });
  }
  return automations;
}

/** A member's own rule as the work authority sees it: theirs alone to manage, wherever it posts (ADR 0040 §1). */
function personalRuleSubject(row: DigestRow): import("../../access/workAuthority.js").WorkSubject {
  return { spaceId: row.space_id, ownership: "personal", projectId: row.project_id, ownerUserId: row.owner_user_id,
    status: row.status === "ended" ? "stopped" : row.status === "paused" ? "paused" : "active", pauseReason: row.last_error_code };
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
  // A Project rule outlives the mailbox its owner forgot (detached, `gmail_connection_id` null: ADR 0040 §4), so the
  // connection is joined LEFT; a member's personal rule always has one (it goes with its connection).
  const rows = (await db.query<{ id: string; owner_user_id: string; owner_name: string | null; last_error_code: string; connection_status: string | null; owed: boolean; ownership: string }>(
    `SELECT d.id,d.owner_user_id,u.display_name AS owner_name,d.last_error_code,c.status AS connection_status,d.ownership,
            (d.ownership='personal' AND ${GMAIL_REAUTH_ENDED_SHARED_SQL}) AS owed
       FROM gmail_digests d LEFT JOIN gmail_connections c ON c.id=d.gmail_connection_id LEFT JOIN users u ON u.id=d.owner_user_id
      WHERE d.space_id=$1 AND d.project_id=$2 AND d.kind='application' AND d.status='ended' AND d.ended_at>clock_timestamp()-make_interval(days=>$4)
        AND ((d.ownership='project' AND d.last_error_code IN ($6,$7))
          OR (d.ownership='personal' AND ${SHARED_SQL} AND d.last_error_code IN ('gmail_reauth_required','gmail_digest_consent_ended')
            AND ($3::text IS NULL OR d.owner_user_id<>$3) AND NOT ${gmailDigestReplacedSql("shared")}))
      ORDER BY d.ended_at DESC,d.id LIMIT $5`,
    [input.spaceId, input.projectId, input.excludeOwnerUserId ?? null, GMAIL_ENDED_SHARED_VISIBLE_DAYS, input.limit ?? GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX,
      PROJECT_RULE_STOPPED, PROJECT_RULE_MAILBOX_FORGOTTEN])).rows;
  return rows.map((row) => ({
    digest_id: row.id, owner_user_id: row.owner_user_id, owner_name: row.owner_name?.slice(0, 200) ?? null, mine: row.owner_user_id === input.userId,
    status: "ended" as const, ownership: row.ownership === "project" ? "project" as const : "personal" as const,
    reason: row.ownership === "project" ? row.last_error_code as "gmail_project_rule_stopped" | "gmail_mailbox_forgotten"
      : row.last_error_code === "gmail_reauth_required" ? "gmail_reauth_required" as const : "gmail_digest_consent_ended" as const,
    action: !row.owed ? "stopped" as const : row.connection_status === "active" ? "owner_new_card" as const : "owner_reconnect" as const,
  }));
}

type Actor = Person & { agentId?: string | null };
type RuleTarget = { row: DigestRow & { connection_status: string }; project: boolean };

/** The rule addressed in this Project: a Project rule, or a member's personal rule posting here (null otherwise). */
async function ruleOf(db: Queryable, person: Actor, projectId: string, digestId: string): Promise<RuleTarget> {
  if (!await canReadProject(db, person.spaceId, projectId, person.userId)) throw new ProjectAutomationNotFound();
  const row = (await db.query<DigestRow & { connection_status: string }>(
    `SELECT d.*,c.status AS connection_status FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id
      WHERE d.id=$1 AND d.space_id=$2 AND d.project_id=$3 AND d.kind='application' AND (d.ownership='project' OR d.notice_session_id IS NOT NULL)`,
    [digestId, person.spaceId, projectId])).rows[0];
  // A stopped Project rule is gone for its commands; a member's ended rule answers why to its owner (below).
  if (!row || (row.ownership === "project" && row.status === "ended")) throw new ProjectAutomationNotFound();
  return { row, project: row.ownership === "project" };
}

const MANAGE_TEXT: Record<string, string> = {
  project_write_required: "Only people who can edit this Project can change its Gmail application rules; a read-only member sees their status and results.",
  manager_restricted: "This rule is managed by the people its offer names; ask the Project's owner.",
  outside_authorized_scope: "The mailbox owner's offer names the editors who may manage rules on it, and you are not one of them. Ask the mailbox owner to include you.",
  agent_not_admitted: "The Agent acting here is not one of this Project's Agents, so it cannot change the Project's rules.",
};

/** The caller may manage this Project rule now (the one work authority decision), or a refusal with its reason. */
export async function assertManage(db: Queryable, person: Actor, row: DigestRow, lockAuthority: boolean): Promise<void> {
  const { decideWorkAuthority } = await import("../../access/workAuthority.js");
  const { projectRuleWorkSubject } = await import("./gmailProjectRuleAuthority.js");
  const decision = await decideWorkAuthority(db, { userId: person.userId, agentId: person.agentId ?? null }, await projectRuleWorkSubject(db, row), "manage", { lockAuthority });
  if (decision.allowed) return;
  if (decision.reason === "not_visible") throw new ProjectAutomationNotFound();
  throw new ProjectAutomationRefusal(decision.reason === "project_write_required" ? "gmail_digest_project_edit_required" : `work_${decision.reason}`,
    MANAGE_TEXT[decision.reason ?? ""] ?? "You cannot manage this rule now.");
}

/** A personal rule is its owner's alone, also where it posts to the Project (ADR 0040 §1): nobody else changes it. */
function assertPersonalOwner(person: Actor, row: DigestRow): void {
  if (row.owner_user_id !== person.userId)
    throw new ProjectAutomationRefusal("gmail_digest_owner_only", "This is a member's own rule on their mailbox: only they change it. A Project rule (set up on a mailbox offered to the Project) is managed by the Project's editors.");
}

/**
 * The locks of a command on a Project rule: the mailbox owner's (person → mutex → connection → rule, as their own commands
 * take them) while they are still a member, else the rule alone — a rule whose owner left can still be paused, stopped or
 * rescheduled, never resumed.
 */
async function lockRule(db: Queryable, row: DigestRow): Promise<boolean> {
  try { await authorizeGmailDigestCommand(db, { spaceId: row.space_id, userId: row.owner_user_id }, row.id); return true; } catch (error) {
    if (!(error instanceof OperationError && error.httpStatus === 404)) throw error;
    await db.query(`SELECT id FROM gmail_digests WHERE id=$1 FOR UPDATE`, [row.id]);
    return false;
  }
}

async function reread(db: Queryable, id: string): Promise<DigestRow> {
  return (await db.query<DigestRow>(`SELECT * FROM gmail_digests WHERE id=$1`, [id])).rows[0]!;
}

/**
 * Pause, resume or stop one rule of this Project. A Project rule: whoever the work authority lets manage it, as themselves
 * (`updated_by_user_id`; nothing runs as them). Resuming one whose offer ended needs a live offer covering it again; one
 * waiting for its mailbox becomes active and starts once the same account is back. Stopping ends it for good; everything it
 * recorded stays. A member's personal rule: its owner only, pause and resume under its live consent as before.
 * `lockAuthority` holds the Project and the caller's memberships `FOR SHARE` (a person's command); an Agent turn passes false.
 */
export async function setProjectApplicationAutomationStatus(db: Queryable, config: ServerConfig, person: Actor,
  input: { projectId: string; digestId: string; status: ProjectStatus | "stopped" }, options: { lockAuthority: boolean }): Promise<{ digest_id: string; project_id: string; status: ProjectStatus | "ended" }> {
  const { row, project } = await ruleOf(db, person, input.projectId, input.digestId);
  if (!project) {
    assertPersonalOwner(person, row);
    if (input.status === "stopped") throw new ProjectAutomationRefusal("gmail_digest_owner_card_required", "Your own rule is ended from your Gmail page or your own conversation.");
    return setPersonalStatus(db, config, person, row, input.status);
  }
  await assertManage(db, person, row, options.lockAuthority);
  const ownerPresent = await lockRule(db, row);
  const digest = await reread(db, row.id);
  const { gmailLockedNow } = await import("./gmailOwnerLock.js");
  const now = await gmailLockedNow(db);
  if (digest.status === "ended") throw new ProjectAutomationNotFound();
  if (input.status === "stopped") {
    const { PROJECT_RULE_STOPPED } = await import("./gmailProjectRules.js");
    const { endDigest } = await import("./gmailDigestLifecycle.js");
    const { stopDigestDelivery } = await import("./gmailDigestRunContract.js");
    await stopDigestDelivery(db, digest.id, PROJECT_RULE_STOPPED);
    if (digest.grant_id) await db.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),updated_at=now() WHERE id=$1 AND status='active'`, [digest.grant_id]);
    await endDigest(db, digest.id, PROJECT_RULE_STOPPED);
    await db.query(`UPDATE gmail_digests SET updated_by_user_id=$2 WHERE id=$1`, [digest.id, person.userId]);
    return { digest_id: digest.id, project_id: input.projectId, status: "ended" };
  }
  if (input.status === "paused") {
    if (digest.status === "active") {
      await db.query(`UPDATE gmail_digests SET status='paused',next_run_at=NULL,run_requested_at=NULL,mail_recovery_after=NULL,mail_recovery_message_ids=NULL,
          catch_up_next_at=NULL,catch_up_started_at=NULL,last_error_code=NULL,updated_by_user_id=$3,updated_at=$2 WHERE id=$1`, [digest.id, now, person.userId]);
          await (await import("./gmailApplicationCatchUp.js")).closeStoppedCatchUpRuns(db, [digest.id]);
      const { stopDigestDelivery } = await import("./gmailDigestRunContract.js");
      await stopDigestDelivery(db, digest.id);
    }
    return { digest_id: digest.id, project_id: input.projectId, status: "paused" };
  }
  if (digest.status === "active") return { digest_id: digest.id, project_id: input.projectId, status: "active" };
  const { rebindProjectRuleWith, projectRuleWaitCode } = await import("./gmailProjectRules.js");
  const { WAIT_AUTHORIZATION, WAIT_CONNECTION } = await import("./gmailProjectRuleAuthority.js");
  // A fault of its own runs outlives every wait, a lost connection included: no editor resumes past it, before or after
  // a reconnect (the mailbox owner chooses again on their offer).
  if (!projectRuleWaitCode(digest.last_error_code))
    throw new ProjectAutomationRefusal("gmail_digest_owner_card_required", `It was paused for a reason (${digest.last_error_code}): the mailbox owner chooses its Agent and model again on their offer.`);
  if (digest.waiting_on === WAIT_CONNECTION) {
    // Only a rule that still stands on its basis waits for the mailbox: an ended use is an ended authorization.
    const live = (await db.query(`SELECT 1 FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 AND status='active'`, [digest.id])).rows.length > 0;
    if (!live) throw new ProjectAutomationRefusal("gmail_resource_authorization_ended", "The mailbox owner's offer to this Project ended or no longer covers this rule. It resumes once they offer the mailbox again; it and its results are kept meanwhile.");
    // Active again; it starts by itself once its mailbox is back (nothing is read until then).
    const catchUp = catchUpColumns({ check: applicationDailyCheck(digest), previous: applicationDailyCheck(digest), status: "active", nowMs: Date.parse(now),
      coverageStartMs: Date.parse(now), checkedUntil: null, coverageRestarted: true });
    await db.query(`UPDATE gmail_digests SET status='active',covered_until=$2,catch_up_next_at=$3,catch_up_checked_until=$4,updated_by_user_id=$5,updated_at=$2 WHERE id=$1`,
      [digest.id, now, catchUp.catch_up_next_at, catchUp.catch_up_checked_until, person.userId]);
    return { digest_id: digest.id, project_id: input.projectId, status: "active" };
  }
  if (!ownerPresent) throw new ProjectAutomationRefusal("gmail_resource_owner_unavailable", "The mailbox owner is no longer a member, so this rule cannot run again. It and everything it recorded stay.");
  if (digest.waiting_on === WAIT_AUTHORIZATION) {
    const rebound = await rebindProjectRuleWith(db, config, digest.id, person.userId);
    if (!rebound.ok && rebound.code === "gmail_digest_execution_unavailable")
      throw new ProjectAutomationRefusal("gmail_digest_execution_unavailable", "The mailbox owner chose another Agent or model on their offer, and it cannot run this rule in their private conversation of this Project now (for example its Host is offline, or it is not one of the Project's Agents). Nothing changed; it resumes once that Agent can run it.");
    if (!rebound.ok)
      throw new ProjectAutomationRefusal("gmail_resource_authorization_ended", "The mailbox owner's offer to this Project ended or no longer covers this rule (its outputs, mail, Task, Agent or model, or its task limit). It resumes once they offer the mailbox again (Project → Shared resources) with Agent reads on; it and its results are kept meanwhile.");
  }
  // A fault of its own runs outlives any wait: it is not cleared by a resume or a new offer.
  const fault = (await reread(db, digest.id)).last_error_code;
  if (fault !== null)
    throw new ProjectAutomationRefusal("gmail_digest_owner_card_required", `It was paused for a reason (${fault}): the mailbox owner chooses its Agent and model again on their offer.`);
  await assertStillRunnable(db, config, await reread(db, digest.id));
  await resumeApplicationDigestIn(db, { spaceId: digest.space_id, userId: digest.owner_user_id }, digest.id);
  await db.query(`UPDATE gmail_digests SET updated_by_user_id=$2 WHERE id=$1`, [digest.id, person.userId]);
  return { digest_id: digest.id, project_id: input.projectId, status: "active" };
}

/** The owner's own rule posting to the Project: their pause, or their resume of a hand pause under its live consent. */
async function setPersonalStatus(db: Queryable, config: ServerConfig, person: Actor, row: DigestRow & { connection_status: string }, status: ProjectStatus) {
  const owner: Person = { spaceId: person.spaceId, userId: row.owner_user_id };
  try { await authorizeGmailDigestCommand(db, owner, row.id); } catch (error) {
    if (error instanceof OperationError && error.httpStatus === 404) throw consentEnded("gmail_digest_consent_ended");
    throw error;
  }
  const digest = (await db.query<DigestRow & { connection_status: string }>(
    `SELECT d.*,c.status AS connection_status FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id WHERE d.id=$1`, [row.id])).rows[0]!;
  if (digest.status === "ended" || !await applicationDigestConsentLive(db, digest, true))
    throw consentEnded(digest.connection_status === "reauth_required" ? "gmail_reauth_required" : "gmail_digest_consent_ended");
  if (status === "paused") {
    if (digest.status === "active") await setGmailDigestStatusIn(db, owner, digest.id, "paused");
    return { digest_id: digest.id, project_id: digest.project_id, status: "paused" as const };
  }
  if (digest.status === "paused") {
    if (digest.last_error_code !== null) throw new ProjectAutomationRefusal("gmail_digest_owner_card_required", `It was paused for a reason (${digest.last_error_code}). ${OWNER_CARD}`);
    await assertStillRunnable(db, config, digest);
  }
  await resumeApplicationDigestIn(db, owner, digest.id);
  return { digest_id: digest.id, project_id: digest.project_id, status: "active" as const };
}

/**
 * Changes only how one Project rule looks for missed mail (ADR 0039 §2–3, ADR 0040 §3): within the offer, so no card and no
 * new approval, also while it waits on its mailbox or offer (the change applies once it runs again). Never switches the
 * mailbox, its owner, the offer, the Agent and model or the destination; nobody's quota but the offer's is used. A personal
 * rule's owner changes theirs here the same way. Nothing of the mailbox is read or returned.
 */
export async function setProjectApplicationAutomationSchedule(db: Queryable, person: Actor,
  input: { projectId: string; digestId: string; fallbackCheck: GmailApplicationFallbackCheck }, options: { lockAuthority: boolean }):
  Promise<{ digest_id: string; project_id: string; status: ProjectStatus; changed: boolean; description: string }> {
  const { row, project } = await ruleOf(db, person, input.projectId, input.digestId);
  if (project) {
    await assertManage(db, person, row, options.lockAuthority);
    await lockRule(db, row);
  } else {
    assertPersonalOwner(person, row);
    try { await authorizeGmailDigestCommand(db, person, input.digestId); } catch (error) {
      if (error instanceof OperationError && error.httpStatus === 404) throw consentEnded("gmail_digest_consent_ended");
      throw error;
    }
  }
  const digest = (await db.query<DigestRow & { connection_status: string }>(
    `SELECT d.*,c.status AS connection_status FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id WHERE d.id=$1`, [input.digestId])).rows[0]!;
  if (project && digest.status === "ended") throw new ProjectAutomationNotFound();
  if (!project && (digest.status === "ended" || !await applicationDigestConsentLive(db, digest, true)))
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
  await db.query(`UPDATE gmail_digests SET updated_by_user_id=$2 WHERE id=$1`, [digest.id, person.userId]);
  return { digest_id: digest.id, project_id: input.projectId, status, changed: true, description: dailyCheckText(requested).slice(0, 400) };
}

/**
 * One check of a Project rule now, leaving its schedule where it is: a missed-mail check of its own window when it has a
 * schedule (`run_requested_at`, the next heartbeat), otherwise one mailbox check. A rule that is paused or waiting checks
 * nothing; the answer says why and who acts. It reports honestly how new mail reaches it otherwise (push or polling).
 */
export async function checkProjectApplicationAutomationNow(db: Queryable, config: ServerConfig, person: Actor,
  input: { projectId: string; digestId: string }, options: { lockAuthority: boolean }): Promise<{ digest_id: string; project_id: string; state: "requested" | "running" | "waiting"; push_configured: boolean; explanation: string }> {
  const { row, project } = await ruleOf(db, person, input.projectId, input.digestId);
  if (!project) assertPersonalOwner(person, row);
  else await assertManage(db, person, row, options.lockAuthority);
  await lockRule(db, row);
  const digest = (await db.query<DigestRow & { catch_up_started_at: string | null; mail_recovery_after: string | null }>(`SELECT * FROM gmail_digests WHERE id=$1`, [row.id])).rows[0]!;
  const push = config.gmailPush !== null;
  const pushText = push ? " New mail also reaches it through Gmail push." : " Gmail push is not configured on this server: new mail reaches it only through scheduled mailbox checks, not on arrival.";
  const base = { digest_id: digest.id, project_id: input.projectId, push_configured: push };
  if (digest.status !== "active") return { ...base, state: "waiting", explanation: "It is paused; an editor resumes it before anything is checked." };
  if (digest.waiting_on) return { ...base, state: "waiting", explanation: digest.waiting_on === "gmail_connection_unavailable"
    ? "It waits for the mailbox owner to reconnect the mailbox (Connectors → Gmail); nothing is checked until then." : "It waits for the mailbox owner to offer the mailbox again." };
  // A check by hand uses the same basis as any run: one that no longer holds is said so, and nothing is checked.
  if (project) {
    const { projectRuleBasis } = await import("./gmailProjectRuleAuthority.js");
    const basis = await projectRuleBasis(db, digest as DigestRow);
    if (!basis.ok && basis.reason === "project_not_active") return { ...base, state: "waiting", explanation: "Its Project is archived; nothing is checked until the Project is active again." };
    if (!basis.ok) return { ...base, state: "waiting", explanation: basis.reason === "resource_unavailable"
      ? "It waits for the mailbox owner to reconnect the mailbox (Connectors → Gmail); nothing is checked until then."
      : "The mailbox owner's offer no longer covers this rule (ended, expired or narrowed); nothing is checked. It resumes once they offer it again and an editor resumes it." };
  }
  if (applicationDailyCheck(digest)) {
    if (digest.catch_up_started_at !== null) return { ...base, state: "running", explanation: "A missed-mail check is already running." + pushText };
    await db.query(`UPDATE gmail_digests SET run_requested_at=clock_timestamp(),updated_by_user_id=$2,updated_at=clock_timestamp() WHERE id=$1`, [digest.id, person.userId]);
    return { ...base, state: "requested", explanation: "One missed-mail check starts at the next Sources heartbeat (about a minute); its scheduled checks stay exactly where they are." + pushText };
  }
  const { requestGmailMailboxSync } = await import("./gmailSyncRequests.js");
  const queued = await requestGmailMailboxSync(db, digest.gmail_connection_id, "monitor");
  return { ...base, state: queued ? "requested" : "waiting", explanation: (queued ? "One mailbox check was requested now; new mail it finds is processed as usual."
    : "The mailbox check could not be requested now (the mailbox waits after a failure); it is checked again on its own pace.") + pushText };
}

function consentEnded(code: "gmail_reauth_required" | "gmail_digest_consent_ended"): ProjectAutomationRefusal {
  return new ProjectAutomationRefusal(code, code === "gmail_reauth_required"
    ? "Google no longer accepts this mailbox. The mailbox owner must reconnect it under Connectors → Gmail first; once reconnected, only they set it up again on their own new card."
    : "This automation's Gmail permission has ended and cannot be changed in place. If it ended because an earlier Gmail authorization was lost and the mailbox is reconnected, only its owner sets it up again, on their own new card.");
}

/**
 * What the owner accepted must still hold before it runs again: the owner still edits the Project (the facts are recorded
 * as them), PhD Application is still enabled for them and bound to it, its Agent is still the Project's, and its execution
 * conversation still is the owner's private one of the Project. Otherwise only a new card can resume it.
 */
async function assertStillRunnable(db: Queryable, config: ServerConfig, digest: DigestRow): Promise<void> {
  const { operationPluginEnabled } = await import("../../plugins/operationEnablement.js");
  const { isPluginProjectBound } = await import("../../plugins/projectBindings.js");
  // A Project rule writes on the offer (ADR 0040 §2): its owner needs to read the Project; a personal rule writes as its owner.
  const ownerAllowed = digest.ownership === "project"
    ? await canReadProject(db, digest.space_id, digest.project_id, digest.owner_user_id)
    : await canWriteProject(db, digest.space_id, digest.project_id, digest.owner_user_id);
  if (!ownerAllowed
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
        const input = raw as { project_id: string; digest_id: string; status: ProjectStatus | "stopped" };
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
    {
      definition: definitions.get("source.gmail.application_updates.project_check_now")!,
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
      },
      async execute(db, raw, actor) {
        const input = raw as { project_id: string; digest_id: string };
        return checkProjectApplicationAutomationNow(db, config, person(actor), { projectId: input.project_id, digestId: input.digest_id }, { lockAuthority: true })
          .catch(asOperationError);
      },
    },
  ];
}
