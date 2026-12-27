import { offerShortfall, projectRuleBasis, projectRuleWorkSubject, WAIT_AUTHORIZATION, WAIT_CONNECTION, type OfferRow } from "./gmailProjectRuleAuthority.js";
export { offerChangedSince, offerCovers, offerShortfall, projectRuleBasis, projectRuleWorkSubject, WAIT_AUTHORIZATION, WAIT_CONNECTION } from "./gmailProjectRuleAuthority.js";
/**
 * Project-owned Gmail application rules (ADR 0040; `.agent/modules/sources.md`, "Project-owned application rules").
 *
 * A rule set up on a member's mailbox under that member's Project offer (`project_resource_grants`, purpose
 * `application_update`) is the Project's (`gmail_digests.ownership='project'`). It is:
 *
 * - **managed** by the Project's editors the offer covers (current and future by default, an explicit member list when the
 *   offer names one; owner-level people always), decided by `decideWorkAuthority` (`projectRuleWorkSubject`) — never by who
 *   created or last changed it, who are recorded for audit only (`created_by_user_id`, `updated_by_user_id`);
 * - **executed** on the offer itself: it runs while the offer is live, unexpired, on the offered mailbox, and its owner still
 *   reads the Project — never on its creator's, a manager's or a departed person's private permission. Mail stays the
 *   mailbox owner's: each run reads one mailbox for one Project in the owner's private execution conversation, with its own
 *   derived consent (`gmail_digests.grant_id`);
 * - **waiting** (`waiting_on`) instead of ending when something it depends on goes away, the rule and its results kept:
 *   - `gmail_connection_unavailable` — the mailbox was disconnected or Google refused it. Its schedule can still be changed;
 *     once the same account is connected again with Agent reads on, its offer is checked again and it resumes by itself on
 *     its latest configuration (`resumeProjectRulesOnConnection`), keeping a pause it had;
 *   - `gmail_resource_authorization_ended` — the offer was revoked, expired or ended (its owner left, turned Agent reads off
 *     or turned the Project's Gmail off). The rule pauses and never resumes by itself: an editor resumes it once a live offer
 *     covers it again (`rebindProjectRule`).
 *   Stopping it (`PROJECT_RULE_STOPPED`) is the only way it ends.
 */
import type { Queryable } from "../../routeUtils/common.js";
import type { ServerConfig } from "../../../config.js";
import type { DigestRow } from "./gmailDigests.js";

export const PROJECT_RULE_STOPPED = "gmail_project_rule_stopped";
/** The mailbox's owner forgot it: its Project rules end, detached from it, and nothing (a reconnect included) revives them. */
export const PROJECT_RULE_MAILBOX_FORGOTTEN = "gmail_mailbox_forgotten";

/** Codes that mean the mailbox is not reachable now (as opposed to its owner's authorization having ended). */
const CONNECTION_CODES = new Set(["gmail_reauth_required", WAIT_CONNECTION, "resource_disconnected", "resource_changed", "gmail_digest_connection_changed"]);
/** Codes that only say an authorization ended: they describe the wait, not a fault of the rule's own runs. */
const WAIT_FAULT_CODES = new Set([WAIT_AUTHORIZATION, "gmail_digest_consent_ended", "gmail_resource_grant_daily_limit"]);
/**
 * Whether a paused Project rule's code is only about a wait (an editor's resume may clear it), not a fault of its runs. A
 * round refused at settlement because the rule's basis was lost (`gmail_work_<reason>`) is such a wait, too.
 */
export const projectRuleWaitCode = (code: string | null) => code === null || CONNECTION_CODES.has(code) || WAIT_FAULT_CODES.has(code) || code.startsWith("gmail_work_");

export async function isProjectRule(db: Queryable, digestId: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM gmail_digests WHERE id=$1 AND ownership='project'`, [digestId])).rows.length > 0;
}

/**
 * A dependency of a Project rule went away: nothing more runs or is read, the rule and everything it recorded stay. A lost
 * connection keeps its status and schedule (it resumes by itself on reconnect); an ended authorization pauses it (an editor
 * resumes it under a live offer). Its derived consent ends now, so a Run in flight reads nothing more.
 */
export async function suspendProjectRule(db: Queryable, digestId: string, code: string): Promise<void> {
  const row = (await db.query<{ id: string; space_id: string; status: string; grant_id: string | null; waiting_on: string | null; connection_status: string | null }>(
    `SELECT d.id,d.space_id,d.status,d.grant_id,d.waiting_on,c.status AS connection_status FROM gmail_digests d
       LEFT JOIN gmail_connections c ON c.id=d.gmail_connection_id WHERE d.id=$1 AND d.ownership='project' FOR UPDATE OF d`, [digestId])).rows[0];
  if (!row || row.status === "ended") return;
  const lost = CONNECTION_CODES.has(code) || (code === "gmail_digest_consent_ended" && row.connection_status !== "active") ? WAIT_CONNECTION : WAIT_AUTHORIZATION;
  // An ended authorization outranks a lost connection: a revoked offer followed by a disconnect still waits for an
  // editor under a live offer, and the reconnect that follows never revives it (it only resumes connection waits).
  const waiting = row.waiting_on === WAIT_AUTHORIZATION ? WAIT_AUTHORIZATION : lost;
  const { stopDigestDelivery } = await import("./gmailDigestRunContract.js");
  await stopDigestDelivery(db, row.id, waiting);
  if (row.grant_id) await db.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),updated_at=now() WHERE id=$1 AND status='active'`, [row.grant_id]);
  if (waiting === WAIT_AUTHORIZATION) {
    const { endActiveUsesForSubjects } = await import("../../projectResources/grantAuthority.js");
    await endActiveUsesForSubjects(db, { spaceId: row.space_id, subjectKind: "gmail_digest", subjectIds: [row.id], reason: code.replace(/^gmail_/, "").slice(0, 64), actorUserId: null });
  }
  await db.query(
    `UPDATE gmail_digests SET waiting_on=$2::varchar,status=CASE WHEN $2::varchar=$3::varchar AND status='active' THEN 'paused' ELSE status END,
       next_run_at=NULL,retry_not_before=NULL,run_requested_at=NULL,mail_recovery_after=NULL,mail_recovery_message_ids=NULL,catch_up_started_at=NULL,
       catch_up_next_at=CASE WHEN $2::varchar=$3::varchar THEN NULL ELSE catch_up_next_at END,updated_at=now() WHERE id=$1`,
    [row.id, waiting, WAIT_AUTHORIZATION]);
  await (await import("./gmailApplicationCatchUp.js")).closeStoppedCatchUpRuns(db, [row.id]);
  // Newly waiting: whoever can fix it hears so once (the mailbox owner for its connection or offer, the rule's managers to
  // resume it), content-free (ADR 0040 stage 2). A wait it already had says nothing new.
  if (row.waiting_on !== waiting) {
    const { recordWorkFailure } = await import("../../access/workRuns.js");
    await recordWorkFailure(db, { spaceId: row.space_id, category: "gmail_application_update", itemId: row.id, code: waiting }, projectRuleWorkSubject);
  }
}

/**
 * The basis check where a run would use it unattended: refused for an ended, expired or narrowed authorization, the rule
 * waits for an editor now (`suspendProjectRule`), so it is not tried again on the next heartbeat; a lost mailbox makes it
 * wait for the same account. Returns whether it may go on.
 */
export async function admitProjectRuleStep(db: Queryable, digest: DigestRow): Promise<boolean> {
  const basis = await projectRuleBasis(db, digest);
  if (basis.ok) return true;
  // An archived or deleted Project is not a lost authorization: nothing runs, but the owner's consent and the rule's use
  // stay, nobody is told their mailbox's authorization ended, and an unarchived Project's editor resumes it as it was.
  if (basis.code === "not_project_rule" || basis.code === "project_not_active") return false;
  await suspendProjectRule(db, digest.id, basis.code === WAIT_CONNECTION ? WAIT_CONNECTION : WAIT_AUTHORIZATION);
  return false;
}

/**
 * Puts a waiting rule back on its mailbox's live offer: the offer covers it, the mailbox is connected as offered, its owner
 * reads the Project. A new derived consent (as the owner, for exactly this rule) and, when its use had ended, a new use
 * naming `actorUserId` (audit) are written; `waiting_on` clears. Returns false (nothing changed) when anything fails.
 */
export async function rebindProjectRule(db: Queryable, config: ServerConfig, digestId: string, actorUserId: string | null): Promise<boolean> {
  return (await rebindProjectRuleWith(db, config, digestId, actorUserId)).ok;
}

/**
 * `rebindProjectRule`, saying why not. On an editor's explicit resume (`actorUserId` set, never a reconnect's automatic
 * one), a rule whose only shortfall is that its owner chose another Agent or model on the offer takes that execution now
 * (`adoptOfferExecution`): the same rule, history, schedule and isolation, the mail read only in the owner's private
 * execution conversation by the Agent they chose.
 */
export async function rebindProjectRuleWith(db: Queryable, config: ServerConfig, digestId: string, actorUserId: string | null): Promise<{ ok: true } | { ok: false; code: string }> {
  const head = (await db.query<Pick<DigestRow, "space_id" | "project_id" | "gmail_connection_id" | "owner_user_id">>(
    `SELECT space_id,project_id,gmail_connection_id,owner_user_id FROM gmail_digests WHERE id=$1 AND ownership='project'`, [digestId])).rows[0];
  if (!head) return { ok: false, code: "not_project_rule" };
  // Locks in the order a new task on the offer takes them (the caller holds the owner's mutex): the mailbox, then the
  // offer `FOR UPDATE` — so its task cap and scope are read as a concurrent rebind, creation or revocation leaves them —
  // then the rule.
  const connection = (await db.query<{ status: string; agent_read_enabled: boolean; generation: number; owner_user_id: string; space_id: string }>(
    `SELECT status,agent_read_enabled,generation,owner_user_id,space_id FROM gmail_connections WHERE id=$1 FOR SHARE`, [head.gmail_connection_id])).rows[0];
  // The same account on the same connection row (an install refuses another Google account for it), the rule's owner's.
  if (!connection || connection.status !== "active" || !connection.agent_read_enabled || connection.owner_user_id !== head.owner_user_id || connection.space_id !== head.space_id) return { ok: false, code: WAIT_CONNECTION };
  const offer = (await db.query<OfferRow>(
    `SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND resource_kind='gmail_mailbox' AND resource_id=$3 AND status='active' FOR UPDATE`,
    [head.space_id, head.project_id, head.gmail_connection_id])).rows[0];
  let digest = (await db.query<DigestRow>(`SELECT * FROM gmail_digests WHERE id=$1 AND ownership='project' FOR UPDATE`, [digestId])).rows[0];
  if (!digest || digest.status === "ended") return { ok: false, code: "not_project_rule" };
  // Only the rule owner's own offer, never another person's (whose quota and authorization are theirs), covering the rule
  // as it is now: purpose, outputs, read scope, Task, Agent and model.
  if (!offer || offer.owner_user_id !== digest.owner_user_id) return { ok: false, code: "grant_ended" };
  const short = await offerShortfall(db, offer, digest);
  const adopt = short === "grant_execution_changed" && actorUserId !== null;
  if (short && !adopt) return { ok: false, code: short };
  const { canReadProject } = await import("../../projects/access.js");
  if (!await canReadProject(db, digest.space_id, digest.project_id, digest.owner_user_id)) return { ok: false, code: "owner_left_project" };
  const currentUse = (await db.query<{ grant_id: string | null }>(
    `SELECT grant_id FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 AND status='active' LIMIT 1`, [digest.id])).rows[0];
  if (!currentUse || currentUse.grant_id !== offer.id) {
    // A new use is a new task on the offer: its task cap holds, counted under the offer's lock.
    const { grantUsage } = await import("../../projectResources/grantAuthority.js");
    if (offer.max_tasks !== null && (await grantUsage(db, offer.id)).tasks >= offer.max_tasks) return { ok: false, code: "grant_max_tasks" };
  }
  if (adopt) {
    const adopted = await adoptOfferExecution(db, digest, offer, actorUserId!);
    if (!adopted.ok) return adopted;
    digest = (await db.query<DigestRow>(`SELECT * FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]!;
  }
  const { recordGrantEvent } = await import("../../projectResources/grantAuthority.js");
  if (offer.resource_generation !== connection.generation) {
    // The same connection row signed in again (an install refuses another Google account), so the offer is the owner's
    // offer of this same mailbox: it follows the reconnection. Recorded on the offer's history.
    await db.query(`UPDATE project_resource_grants SET resource_generation=$2,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [offer.id, connection.generation]);
    await recordGrantEvent(db, { spaceId: digest.space_id, projectId: digest.project_id, grantId: offer.id, actorUserId: null, event: "updated", code: "resource_reconnected" });
  }
  if (digest.grant_id) await db.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),updated_at=now() WHERE id=$1 AND status='active'`, [digest.grant_id]);
  const { PluginDataGrantRepository } = await import("../../plugins/dataGrantRepository.js");
  const { GMAIL_DIGEST_CONSENT_ID } = await import("./gmailDigestRunAdmission.js");
  const consentId = await new PluginDataGrantRepository(db, config).createCoreProjectConsent({ spaceId: digest.space_id, userId: digest.owner_user_id }, {
    consentId: GMAIL_DIGEST_CONSENT_ID, projectId: digest.project_id, connectionId: digest.gmail_connection_id, generation: connection.generation,
    purpose: "application_update", subjectId: digest.id,
  });
  const use = (await db.query<{ id: string; grant_id: string | null }>(
    `SELECT id,grant_id FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 AND status='active' FOR UPDATE`, [digest.id])).rows[0];
  if (use && use.grant_id !== offer.id) {
    await db.query(`UPDATE project_resource_grant_uses SET status='ended',end_reason='grant_replaced',ended_at=clock_timestamp() WHERE id=$1`, [use.id]);
  }
  if (!use || use.grant_id !== offer.id) {
    const previous = (await db.query<{ board_task_id: string | null; responsible_user_id: string }>(
      `SELECT board_task_id,responsible_user_id FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 ORDER BY created_at DESC LIMIT 1`, [digest.id])).rows[0];
    const { randomUUID } = await import("node:crypto");
    const useId = randomUUID();
    await db.query(`INSERT INTO project_resource_grant_uses (id,space_id,grant_id,project_id,owner_user_id,resource_kind,resource_id,purpose,subject_kind,subject_id,
        responsible_user_id,board_task_id,outputs,request_proposal_id,status,created_at)
      VALUES ($1,$2,$3,$4,$5,'gmail_mailbox',$6,'application_update','gmail_digest',$7,$8,$9,$10::varchar[],NULL,'active',clock_timestamp())`,
    [useId, digest.space_id, offer.id, digest.project_id, digest.owner_user_id, digest.gmail_connection_id, digest.id,
      actorUserId ?? previous?.responsible_user_id ?? digest.owner_user_id, previous?.board_task_id ?? null, digest.effects ?? []]);
    await recordGrantEvent(db, { spaceId: digest.space_id, projectId: digest.project_id, grantId: offer.id, useId, actorUserId, event: "task_created", code: "task_resumed" });
  }
  // What the wait was about clears; a fault of its own run (a changed runtime, a removed Agent, repeated failures) stays
  // with its pause, its count and its backoff — a reconnect is not a repair.
  const waitFault = projectRuleWaitCode(digest.last_error_code);
  await db.query(`UPDATE gmail_digests SET grant_id=$2,waiting_on=NULL,
      last_error_code=CASE WHEN $4 THEN NULL ELSE last_error_code END,failure_count=CASE WHEN $4 THEN 0 ELSE failure_count END,
      retry_not_before=CASE WHEN $4 THEN NULL ELSE retry_not_before END,
      updated_by_user_id=COALESCE($3,updated_by_user_id),updated_at=now() WHERE id=$1`, [digest.id, consentId, actorUserId, waitFault]);
  return { ok: true };
}

/**
 * The rule takes the Agent and model its owner now names on the offer: checked as a new rule's (`applicationExecutionCheck`
 * in the owner's private execution conversation of the Project, the Agent one of the Project's), as a new version
 * (`proposal_id`) so nothing of a round under the earlier one records anything. Its effects, sent-mail coverage, schedule,
 * destination, history and pause state stay. Nothing changes when that execution cannot run it now.
 */
async function adoptOfferExecution(db: Queryable, digest: DigestRow, offer: OfferRow, actorUserId: string): Promise<{ ok: true } | { ok: false; code: string }> {
  const execution = offer.execution as { agent_id?: string; runtime_binding?: import("@rainver/protocol").GmailDigestRuntimeBinding } | null;
  if (!execution?.agent_id || !execution.runtime_binding) return { ok: false, code: "grant_execution_changed" };
  const scope = { spaceId: digest.space_id, ownerUserId: digest.owner_user_id, projectId: digest.project_id, draftingSessionId: null };
  const { applicationExecutionCheck, savedExecutionChoice } = await import("./gmailApplicationExecution.js");
  const checked = await applicationExecutionCheck(db, scope, savedExecutionChoice(execution.agent_id, execution.runtime_binding));
  if (!checked.binding) return { ok: false, code: "gmail_digest_execution_unavailable" };
  const { ensureApplicationExecutionConversation } = await import("./gmailApplicationSharedConversation.js");
  const { applicationUpdateRuntimeMatches } = await import("./gmailApplicationUpdateRuns.js");
  let sessionId: string;
  try {
    sessionId = await ensureApplicationExecutionConversation(db, { spaceId: digest.space_id, ownerUserId: digest.owner_user_id, projectId: digest.project_id,
      agentId: execution.agent_id, binding: checked.binding, reuseSessionId: digest.session_id });
  } catch { return { ok: false, code: "gmail_digest_execution_unavailable" }; }
  if (!await applicationUpdateRuntimeMatches(db, { space_id: digest.space_id, session_id: sessionId, agent_id: execution.agent_id, runtime_binding: checked.binding }))
    return { ok: false, code: "gmail_digest_execution_unavailable" };
  // What the rule itself records and covers stays; only who reads the mail, and on which model, changes.
  const previous = (digest.runtime_binding ?? {}) as unknown as Record<string, unknown>;
  const kept = Object.fromEntries(["sent_from", "project_contacts", "correspondence_progress"].filter((key) => key in previous).map((key) => [key, previous[key]]));
  const { randomUUID } = await import("node:crypto");
  const { stopDigestDelivery } = await import("./gmailDigestRunContract.js");
  await stopDigestDelivery(db, digest.id, "gmail_digest_rule_changed");
  await db.query(`UPDATE gmail_digests SET agent_id=$2,session_id=$3,runtime_binding=$4::jsonb,proposal_id=$5,updated_by_user_id=$6,updated_at=clock_timestamp() WHERE id=$1`,
    [digest.id, execution.agent_id, sessionId, JSON.stringify({ ...checked.binding, ...kept }), randomUUID(), actorUserId]);
  return { ok: true };
}

/**
 * The mailbox is connected with Agent reads on again (a reconnect of the same account, or reads turned back on after one):
 * every Project rule on it waiting for the connection is put back on its live offer and resumes on its latest
 * configuration — its schedule as last changed, a pause it had kept. One whose offer ended meanwhile waits for an editor
 * instead. Nothing a pause or a revocation stopped resumes here.
 */
export async function resumeProjectRulesOnConnection(db: Queryable, config: ServerConfig, connectionId: string): Promise<number> {
  const waiting = (await db.query<{ id: string; status: string }>(
    `SELECT id,status FROM gmail_digests WHERE gmail_connection_id=$1 AND ownership='project' AND waiting_on=$2 AND status<>'ended' ORDER BY id`,
    [connectionId, WAIT_CONNECTION])).rows;
  let resumed = 0;
  for (const row of waiting) {
    if (await rebindProjectRule(db, config, row.id, null)) {
      resumed += 1;
      if (row.status === "active") {
        const { gmailLockedNow } = await import("./gmailOwnerLock.js");
        const { ensureApplicationUpdateSync } = await import("./gmailApplicationUpdateRuns.js");
        const digest = (await db.query<DigestRow>(`SELECT * FROM gmail_digests WHERE id=$1`, [row.id])).rows[0]!;
        await ensureApplicationUpdateSync(db, { connectionId, spaceId: digest.space_id, ownerUserId: digest.owner_user_id, digestId: digest.id,
          now: await gmailLockedNow(db), preserveCursor: true, monitored: false });
      }
    } else {
      await suspendProjectRule(db, row.id, WAIT_AUTHORIZATION);
    }
  }
  return resumed;
}

/**
 * Whether this Run is a delivery of a Project rule, and if so whether it may write the Project's results now (`write`, ADR
 * 0040 §1): the rule's own basis (`projectRuleBasis`), checked again at the write, for exactly the tenant and Project the
 * rule names. Its mailbox owner then needs to read the Project only; the results are the Project's on the offer.
 *
 * - `not_rule`: the Run delivers no Project rule — the ordinary command checks apply.
 * - `admitted`: the rule may write here now.
 * - `refused`: it is a Project rule's Run and may not write — never decided again on the mailbox owner's own edit right.
 */
export async function projectRuleWriteAdmitted(db: Queryable, actor: { space_id: string; run_id?: string | null; on_behalf_of_user_id?: string | null },
  projectId: string | null): Promise<"not_rule" | "admitted" | "refused"> {
  if (!actor.run_id || !actor.on_behalf_of_user_id) return "not_rule";
  const digest = (await db.query<DigestRow & { delivery_status: string }>(
    `SELECT d.*,dl.status AS delivery_status FROM gmail_digest_deliveries dl JOIN gmail_digests d ON d.id=dl.digest_id
      WHERE dl.run_id=$1 AND d.ownership='project' ORDER BY dl.created_at DESC LIMIT 1`, [actor.run_id])).rows[0];
  if (!digest) return "not_rule";
  if (digest.space_id !== actor.space_id || digest.owner_user_id !== actor.on_behalf_of_user_id || digest.delivery_status !== "running"
    || digest.status !== "active" || digest.waiting_on !== null || (projectId !== null && projectId !== digest.project_id)) return "refused";
  const { decideWorkAuthority } = await import("../../access/workAuthority.js");
  return (await decideWorkAuthority(db, { userId: null }, await projectRuleWorkSubject(db, digest), "write")).allowed ? "admitted" : "refused";
}

/**
 * A new version of one Project rule (ADR 0040 §6): which facts it records and whether it also covers sent mail. A round
 * still running under the earlier version ends here and records nothing more (every read, fact and post checks the version);
 * its messages wait for a round of this one. Schedule, pause state, coverage and destination stay. `use` is the basis it
 * runs on from now: the same use (within its offer, its outputs follow) or, on the owner's approval of the difference,
 * a new use naming that approval that replaces the earlier one. Caller holds the owner's locks and the rule's row lock.
 */
export async function applyProjectRuleChange(db: Queryable, input: {
  digestId: string; effects: string[]; includeSent: boolean; actorUserId: string; version: string;
  use: { id: string } | { replaces: string | null; requestProposalId: string; grantId: string | null; spaceId: string; projectId: string; ownerUserId: string; connectionId: string; boardTaskId: string | null };
}): Promise<void> {
  const { stopDigestDelivery } = await import("./gmailDigestRunContract.js");
  const row = (await db.query<{ runtime_binding: Record<string, unknown> | null }>(`SELECT runtime_binding FROM gmail_digests WHERE id=$1 FOR UPDATE`, [input.digestId])).rows[0];
  if (!row) return;
  await stopDigestDelivery(db, input.digestId, "gmail_digest_rule_changed");
  const { sent_from: sentFrom, ...binding } = row.runtime_binding ?? {};
  const now = new Date().toISOString();
  const stored = input.includeSent ? { ...binding, sent_from: typeof sentFrom === "string" ? sentFrom : now } : binding;
  await db.query(`UPDATE gmail_digests SET proposal_id=$2,effects=$3::jsonb,runtime_binding=$4::jsonb,next_run_at=NULL,updated_by_user_id=$5,updated_at=clock_timestamp() WHERE id=$1`,
    [input.digestId, input.version, JSON.stringify(input.effects), JSON.stringify(stored), input.actorUserId]);
  if ("id" in input.use) {
    await db.query(`UPDATE project_resource_grant_uses SET outputs=$2::varchar[] WHERE id=$1 AND status='active'`, [input.use.id, input.effects]);
    return;
  }
  const use = input.use;
  if (use.replaces) await db.query(`UPDATE project_resource_grant_uses SET status='ended',end_reason='rule_changed',ended_at=clock_timestamp() WHERE id=$1 AND status='active'`, [use.replaces]);
  const { randomUUID } = await import("node:crypto");
  await db.query(`INSERT INTO project_resource_grant_uses (id,space_id,grant_id,project_id,owner_user_id,resource_kind,resource_id,purpose,subject_kind,subject_id,
      responsible_user_id,board_task_id,outputs,request_proposal_id,status,created_at)
    VALUES ($1,$2,$3,$4,$5,'gmail_mailbox',$6,'application_update','gmail_digest',$7,$8,$9,$10::varchar[],$11,'active',clock_timestamp())`,
  [randomUUID(), use.spaceId, use.grantId, use.projectId, use.ownerUserId, use.connectionId, input.digestId, input.actorUserId, use.boardTaskId, input.effects, use.requestProposalId]);
}

/**
 * The owner forgets these mailbox connections (the caller holds the owner's mutex and the connection rows, and has ended
 * their offers, uses and consents): each Project rule on them ends for good (`PROJECT_RULE_MAILBOX_FORGOTTEN`), a round in
 * flight with it, and is detached from the connection so it outlives the row instead of going with it. What it kept of the
 * owner's mail — its per-message ledger, digest items, the message ids of its rounds, recovery ids — is deleted; the
 * Project keeps the rule's content-free record (effects, schedule, Agent and model, audit, its rounds' outcomes) and the
 * results it recorded (plugin facts, posted shared results). A later connection of the same account is a new row: nothing
 * points at it, so nothing resumes.
 */
export async function detachProjectRulesFromForgottenMailbox(db: Queryable, connectionIds: string[]): Promise<number> {
  if (!connectionIds.length) return 0;
  const rules = (await db.query<{ id: string; space_id: string; grant_id: string | null }>(
    `SELECT id,space_id,grant_id FROM gmail_digests WHERE gmail_connection_id=ANY($1::varchar[]) AND ownership='project' ORDER BY id FOR UPDATE`, [connectionIds])).rows;
  const { stopDigestDelivery } = await import("./gmailDigestRunContract.js");
  const { endActiveUsesForSubjects } = await import("../../projectResources/grantAuthority.js");
  for (const rule of rules) {
    await stopDigestDelivery(db, rule.id, PROJECT_RULE_MAILBOX_FORGOTTEN);
    if (rule.grant_id) await db.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),updated_at=now() WHERE id=$1 AND status='active'`, [rule.grant_id]);
    await endActiveUsesForSubjects(db, { spaceId: rule.space_id, subjectKind: "gmail_digest", subjectIds: [rule.id], reason: "mailbox_forgotten", actorUserId: null });
  }
  const ids = rules.map((rule) => rule.id);
  if (!ids.length) return 0;
  await db.query(`DELETE FROM gmail_digest_mail_items WHERE digest_id=ANY($1::varchar[])`, [ids]);
  await db.query(`DELETE FROM gmail_digest_items WHERE digest_id=ANY($1::varchar[])`, [ids]);
  await db.query(`UPDATE gmail_digest_deliveries SET message_ids=NULL WHERE digest_id=ANY($1::varchar[]) AND message_ids IS NOT NULL`, [ids]);
  await db.query(`UPDATE gmail_digests SET status='ended',ended_at=COALESCE(ended_at,now()),
      last_error_code=CASE WHEN status='ended' THEN last_error_code ELSE $2 END,gmail_connection_id=NULL,grant_id=NULL,waiting_on=NULL,
      next_run_at=NULL,retry_not_before=NULL,run_requested_at=NULL,mail_recovery_after=NULL,mail_recovery_message_ids=NULL,
      catch_up_next_at=NULL,catch_up_started_at=NULL,updated_at=now() WHERE id=ANY($1::varchar[])`, [ids, PROJECT_RULE_MAILBOX_FORGOTTEN]);
  await (await import("./gmailApplicationCatchUp.js")).closeStoppedCatchUpRuns(db, ids);
  return ids.length;
}
