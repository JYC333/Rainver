/**
 * Gmail application updates a Project writer sets up on another member's mailbox under that owner's Project resource
 * grant (ADR 0039 §2, `projectResources/`).
 *
 * Each one is an ordinary *shared* application automation of the Project (`gmail_digests`, kind `application`): owned by
 * the mailbox owner, with its own per-task consent (written as the owner, derived from the grant, revoked with it), run
 * in the owner's private execution conversation on the Agent and model the owner froze on the grant, posting only its
 * structured results to the Project conversation it names (`notice_session_id`). Project consents carry no expiry of
 * their own: the grant's expiry is enforced at every run start and by the heartbeat, which ends the grant and revokes them. So the writer never reads the mail,
 * never acts as the owner, and every other path treats it as the Project's shared rule: the Project list, pause and
 * resume, the missed-mail schedule, `schedule.*` and the owner's own Gmail page. Its use row names the writer responsible
 * for it; every run is admitted against the grant again (`admitGrantedApplicationRun`).
 *
 * Its rule version (`proposal_id`) is its use id (in scope) or the owner's approved request (out of scope): unique per
 * automation, so no other card or rule version ever addresses it.
 */
import { randomUUID } from "node:crypto";
import {
  GMAIL_APPLICATION_UPDATE_EFFECTS, gmailDigestPurpose, type GmailApplicationFallbackCheck, type GmailApplicationUpdateEffect, type GmailDigestRuntimeBinding,
} from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { assertProjectReadableLocked, canReadProject } from "../../projects/access.js";
import type { Queryable } from "../../routeUtils/common.js";
import { InvalidScheduleError } from "../../scheduler/scheduleSpec.js";
import { ProjectResourceRefusal, type UseRow } from "../../projectResources/grantAuthority.js";
import type { DigestRow } from "./gmailDigests.js";
import { GMAIL_DIGEST_CONSENT_ID, gmailDigestConversationAdmits } from "./gmailDigestRunAdmission.js";
import { lockOwner } from "./gmailDigestOwnerAuthority.js";
import { endDigest } from "./gmailDigestLifecycle.js";
import { stopDigestDelivery } from "./gmailDigestRunContract.js";
import { catchUpColumns, fallbackCheckSetting, type DailyCheck } from "./gmailApplicationCatchUp.js";
import { gmailLockedNow } from "./gmailOwnerLock.js";
import { validGmailDigestTimeZone } from "./gmailDigestSchedule.js";

export const DEFAULT_GRANTED_EFFECTS: GmailApplicationUpdateEffect[] = GMAIL_APPLICATION_UPDATE_EFFECTS.filter((effect) => effect !== "item_progress");

/** What the owner's grant runs its tasks with: an Agent and confirmed runtime binding, chosen when it is offered. */
export interface GrantedExecution { agent_id: string; runtime_binding: GmailDigestRuntimeBinding }

const refuse = (code: string, detail: string, status: 409 | 422 = 409): never => { throw new ProjectResourceRefusal(status, code, detail); };

/**
 * The execution a new grant freezes: the owner's first configuration that can run application updates in their own
 * private conversation of the Project now (the same default a new card shows), or null when none can.
 */
export async function defaultGrantedExecution(db: Queryable, scope: { spaceId: string; ownerUserId: string; projectId: string }): Promise<GrantedExecution | null> {
  const { applicationExecutionConfigurations, defaultApplicationExecution } = await import("./gmailApplicationExecution.js");
  const execScope = { ...scope, draftingSessionId: null };
  const chosen = await defaultApplicationExecution(db, execScope, await applicationExecutionConfigurations(db, execScope), []);
  if (!chosen) return null;
  const { sent_from: _s, project_contacts: _c, correspondence_progress: _p, ...binding } = chosen.binding;
  return { agent_id: chosen.agentId, runtime_binding: { ...binding, conversation_launch: true } as GmailDigestRuntimeBinding };
}

/** The Project's mainline conversation (where results go when none is named), or null. */
export async function projectMainlineSession(db: Queryable, spaceId: string, projectId: string): Promise<string | null> {
  return (await db.query<{ id: string }>(
    `SELECT s.id FROM sessions s JOIN rooms r ON r.id=s.room_id AND r.space_id=s.space_id
      WHERE s.space_id=$1 AND s.project_id=$2 AND r.project_id=$2 AND r.is_mainline AND r.status='active' AND s.status='active'
      ORDER BY s.created_at,s.id LIMIT 1`, [spaceId, projectId])).rows[0]?.id ?? null;
}

/** A missed-mail check as the request names it (null: frequent checks only). */
export function grantedFallbackCheck(check: GmailApplicationFallbackCheck | null | undefined, now: Date): DailyCheck | null {
  if (!check) return null;
  let parsed: DailyCheck | null;
  try { parsed = fallbackCheckSetting(check, now, null); } catch (error) {
    if (error instanceof InvalidScheduleError) refuse("gmail_catch_up_schedule_invalid", error.message, 422);
    throw error;
  }
  if (parsed && !parsed.schedule && !validGmailDigestTimeZone(parsed.time_zone))
    refuse("gmail_digest_time_zone_invalid", "That time zone is not known: use an IANA time zone such as Asia/Shanghai.", 422);
  return parsed;
}

/**
 * Creates one application automation on the owner's mailbox for the Project, as the owner's grant (or approved request)
 * allows. The caller has checked the requester and the scope; this checks everything of the owner's side again, under the
 * owner's locks, exactly as the owner's own card's acceptance does: the owner still edits the Project, PhD Application
 * is bound to it, the mailbox is active, opted in and at the granted generation, the mailbox–Project
 * pairing, the result conversation every reader of which reads the Project (and the requester reads it too), and the
 * frozen Agent and model can still run it in the owner's private execution conversation.
 *
 * Lock order (a person's command): the core's pin of the requester → the Project and their memberships (`canWriteProject`
 * `lockAuthority`, the caller) → the Project read lock → the owner (person, Gmail mutex) → connection → pairing locks.
 */
export async function createGrantedApplicationUpdate(db: Queryable, config: ServerConfig, input: {
  spaceId: string; projectId: string; ownerUserId: string; requesterUserId: string; connectionId: string; generation: number;
  execution: GrantedExecution | null; effects: GmailApplicationUpdateEffect[]; includeSent: boolean; check: DailyCheck | null;
  noticeSessionId: string | null; ruleVersion: string;
}): Promise<string> {
  const owner = { spaceId: input.spaceId, userId: input.ownerUserId };
  try { await assertProjectReadableLocked(db, input.spaceId, input.projectId, input.ownerUserId); } catch { refuse("gmail_resource_owner_unavailable", "The mailbox owner no longer reads this Project, so their mailbox cannot be used here."); }
  // Offering a mailbox needs only reading the Project (ADR 0040 §2): the Project's editors set its rules up and the rule
  // writes the Project's results on the offer, never on the owner's own edit right.
  if (!await canReadProject(db, input.spaceId, input.projectId, input.ownerUserId))
    refuse("gmail_resource_owner_unavailable", "The mailbox owner no longer reads this Project, so their mailbox cannot be used here.");
  // As the owner's own card's acceptance: PhD Application bound to the Project (its fact writer checks the owner's
  // enablement again at every fact).
  const { isPluginProjectBound } = await import("../../plugins/projectBindings.js");
  if (!await isPluginProjectBound(db, "phd_application", input.spaceId, input.projectId))
    refuse("gmail_digest_applications_unavailable", "PhD Application is not bound to this Project.");
  await lockOwner(db, owner);
  const connection = (await db.query<{ status: string; agent_read_enabled: boolean; generation: number }>(
    `SELECT status,agent_read_enabled,generation FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
    [input.connectionId, input.spaceId, input.ownerUserId])).rows[0];
  if (!connection || connection.status !== "active" || !connection.agent_read_enabled || connection.generation !== input.generation)
    refuse("gmail_digest_connection_changed", "The mailbox offered to this Project is no longer connected as it was offered. Its owner reconnects it and offers it again.");
  // Where results are posted decides only the posting (ADR 0040 §1), never whether the rule may be set up or run: none
  // named, nothing is posted. One named is a Room or the mainline of the Project the owner and the requester read, every
  // reader of which reads the Project — so naming it never widens who learns the results.
  if (input.noticeSessionId) {
    const notice = await gmailDigestConversationAdmits(db, { spaceId: input.spaceId, ownerUserId: input.ownerUserId, projectId: input.projectId, sessionId: input.noticeSessionId });
    const requesterReads = await gmailDigestConversationAdmits(db, { spaceId: input.spaceId, ownerUserId: input.requesterUserId, projectId: input.projectId, sessionId: input.noticeSessionId });
    if (!notice?.roomId || !requesterReads)
      refuse("gmail_digest_audience_outside_project", "Results can only be posted to a Room or the mainline of this Project that you and the mailbox owner read and whose every reader reads the Project.");
  }
  if (!input.execution) refuse("gmail_digest_execution_unselected", "The mailbox owner's offer names no Agent and model that can run it. They offer it again once one is available.");
  const { applicationExecutionCheck, savedExecutionChoice, applicationExecutionReasonText } = await import("./gmailApplicationExecution.js");
  const checked = await applicationExecutionCheck(db, { spaceId: input.spaceId, ownerUserId: input.ownerUserId, projectId: input.projectId, draftingSessionId: null },
    savedExecutionChoice(input.execution!.agent_id, input.execution!.runtime_binding));
  if (!checked.binding)
    refuse("gmail_digest_execution_unavailable", `The Agent and model the mailbox owner chose cannot run it now: ${applicationExecutionReasonText(checked.reason ?? "not_offered")}. They offer it again with another one.`);
  const { ensureApplicationExecutionConversation } = await import("./gmailApplicationSharedConversation.js");
  const { applicationUpdateRuntimeMatches, ensureApplicationUpdateSync } = await import("./gmailApplicationUpdateRuns.js");
  const binding = checked.binding!;
  const sessionId = await ensureApplicationExecutionConversation(db, {
    spaceId: input.spaceId, ownerUserId: input.ownerUserId, projectId: input.projectId, agentId: input.execution!.agent_id, binding, reuseSessionId: null,
  });
  if (!await applicationUpdateRuntimeMatches(db, { space_id: input.spaceId, session_id: sessionId, agent_id: input.execution!.agent_id, runtime_binding: binding }))
    refuse("gmail_digest_execution_unavailable", "The Agent and model the mailbox owner chose could not be set up in their private conversation of this Project.");
  const now = new Date(await gmailLockedNow(db));
  const id = randomUUID();
  const { PluginDataGrantRepository } = await import("../../plugins/dataGrantRepository.js");
  const consentId = await new PluginDataGrantRepository(db, config).createCoreProjectConsent(owner, {
    consentId: GMAIL_DIGEST_CONSENT_ID, projectId: input.projectId, connectionId: input.connectionId, generation: input.generation,
    purpose: gmailDigestPurpose("application"), subjectId: id,
  });
  const stored = input.includeSent ? { ...binding, sent_from: now.toISOString() } : binding;
  const catchUp = catchUpColumns({ check: input.check, previous: null, status: "active", nowMs: now.getTime(), coverageStartMs: now.getTime(), checkedUntil: null, coverageRestarted: true });
  await db.query(
    `INSERT INTO gmail_digests (id,space_id,owner_user_id,gmail_connection_id,project_id,session_id,agent_id,grant_id,proposal_id,kind,local_time,time_zone,
       status,covered_until,next_run_at,failure_count,effects,runtime_binding,notice_session_id,catch_up_next_at,catch_up_checked_until,catch_up_schedule,
       ownership,created_by_user_id,updated_by_user_id,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'application',$10,$11,'active',$12,NULL,0,$13::jsonb,$14::jsonb,$15,$16,$17,$18::jsonb,'project',$19,$19,$12,$12)`,
    [id, input.spaceId, input.ownerUserId, input.connectionId, input.projectId, sessionId, input.execution!.agent_id, consentId, input.ruleVersion,
      input.check?.local_time ?? null, input.check?.time_zone ?? null, now.toISOString(), JSON.stringify(input.effects), JSON.stringify(stored), input.noticeSessionId,
      catchUp.catch_up_next_at, catchUp.catch_up_checked_until, input.check?.schedule ? JSON.stringify(input.check.schedule) : null,
      input.requesterUserId]);
  await ensureApplicationUpdateSync(db, { connectionId: input.connectionId, spaceId: input.spaceId, ownerUserId: input.ownerUserId, digestId: id, now: now.toISOString(),
    preserveCursor: false, monitored: false });
  return id;
}

/** A task's grant ended (revoked, expired, its owner or responsible writer left): its consent ends and it ends, now. */
export async function endGrantedApplicationDigest(db: Queryable, use: Pick<UseRow, "subject_id">, code = "gmail_digest_consent_ended"): Promise<void> {
  const digest = (await db.query<{ id: string; grant_id: string | null }>(`SELECT id,grant_id FROM gmail_digests WHERE id=$1 FOR UPDATE`, [use.subject_id])).rows[0];
  if (!digest) return;
  if (digest.grant_id) await db.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),updated_at=now() WHERE id=$1 AND status='active'`, [digest.grant_id]);
  await stopDigestDelivery(db, digest.id, code);
  await endDigest(db, digest.id, code);
}

/**
 * Run admission of one application automation (`startGmailDigestDelivery`, under the owner's locks and the digest's row
 * lock), before anything about the run is looked at: its grant must still admit it (`checkGrantedRun`). A refusal ends
 * it (its consent too). Nothing is counted here: a tick with no new mail, a recovery still due, a notice continuation
 * or a busy conversation starts nothing and takes none of the grant's daily runs.
 */
export async function admitGrantedApplicationRun(db: Queryable, digest: DigestRow): Promise<{ state: "admitted"; use: UseRow | null } | { state: "ended" }> {
  const { checkGrantedRun } = await import("../../projectResources/grantAuthority.js");
  const projectOwned = digest.ownership === "project";
  const admitted = await checkGrantedRun(db, "gmail_digest", digest.id, undefined, { projectOwned });
  if (admitted.ok) {
    // A Project rule without a live use stands on nothing (its offer ended): it waits for an editor (ADR 0040 §4).
    if (projectOwned && !admitted.use) {
      const { suspendProjectRule } = await import("./gmailProjectRules.js");
  const { WAIT_AUTHORIZATION } = await import("./gmailProjectRuleAuthority.js");
      await suspendProjectRule(db, digest.id, WAIT_AUTHORIZATION);
      return { state: "ended" };
    }
    // And the rest of its basis, by the one check every step uses (outputs, read scope, Task, Agent and model, expiry).
    if (projectOwned) {
      const { admitProjectRuleStep } = await import("./gmailProjectRules.js");
      if (!await admitProjectRuleStep(db, digest)) return { state: "ended" };
    }
    return { state: "admitted", use: admitted.use };
  }
  if (projectOwned && !admitted.permanent) {
    const { suspendProjectRule } = await import("./gmailProjectRules.js");
    await suspendProjectRule(db, digest.id, admitted.code);
    return { state: "ended" };
  }
  await endGrantedApplicationDigest(db, { subject_id: digest.id });
  return { state: "ended" };
}

/**
 * Just before the Run of an admitted automation is queued, once everything else holds: the grant's daily run cap
 * (`reserveGrantedRun`, serialized per grant to this transaction's commit). Reached, it waits for the window, visibly
 * and without counting towards the automation's failure pause.
 */
export async function reserveGrantedApplicationRun(db: Queryable, digest: DigestRow, use: UseRow, now: Date): Promise<boolean> {
  const { reserveGrantedRun } = await import("../../projectResources/grantAuthority.js");
  const reserved = await reserveGrantedRun(db, use);
  if (reserved.ok) {
    if (digest.last_error_code === GRANT_DAILY_LIMIT_CODE)
      await db.query(`UPDATE gmail_digests SET last_error_code=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
    return true;
  }
  await db.query(`UPDATE gmail_digests SET last_error_code=$4,retry_not_before=$2,updated_at=$3 WHERE id=$1`,
    [digest.id, reserved.retryAt.toISOString(), now.toISOString(), GRANT_DAILY_LIMIT_CODE]);
  return false;
}
const GRANT_DAILY_LIMIT_CODE = "gmail_resource_grant_daily_limit";
