/**
 * `source.gmail.application_updates.project_create`: a Project writer sets up a Gmail application automation for the
 * Project on a mailbox its owner offered to it (`gmail_mailbox` grant, purpose `application_update`).
 *
 * The offer is locked before anything about it is decided (`lockGrantForNewTask`): its status, scope and task cap are
 * read under its lock, and the automation and its use are written in that same transaction. Within the grant's scope
 * it is created at once (`createGrantedApplicationUpdate`, the owner's side rechecked under the owner's locks) with a
 * use naming the writer; outside it (another output, sent mail when the grant covers the inbox
 * only, a Task or person it does not cover, its task cap, expired) nothing is created and the frozen request goes to the
 * owner (`project_resource_request`). Without any offer of a mailbox to this Project there is nobody to ask: refused.
 */
import { createHash, randomUUID } from "node:crypto";
import type { GmailApplicationFallbackCheck, GmailProjectApplicationCreateOutput, ProjectResourceExceeded, ProjectResourceOperation } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { assertProjectReadableLocked, canReadProject, canWriteProject } from "../projects/access.js";
import {
  EXCEEDED_TEXT, ProjectResourceNotFound, ProjectResourceRefusal, endGrant, exceededBy, expireDueProjectResourceGrants, grantById, grantExpired, liveGrantOf, reapEndedGmailUses, recordGrantEvent, resourceState, type GrantRow, type ResourceState,
} from "./grants.js";
import { createResourceRequest } from "./requests.js";

type Operation = Extract<ProjectResourceOperation, { kind: "gmail_application_update.create" }>;

/** A board Task link survives the end of the grant use, as long as that Task still exists. */
const recoveryTaskSql = (digest: "d.id" | "$1") => `SELECT u.board_task_id FROM project_resource_grant_uses u
  JOIN tasks t ON t.id=u.board_task_id AND t.space_id=u.space_id AND t.project_id=u.project_id
  WHERE u.subject_kind='gmail_digest' AND u.subject_id=${digest} AND u.board_task_id IS NOT NULL
  ORDER BY u.created_at DESC,u.id DESC LIMIT 1`;

/** Read-only preview for already visible, unreplaced authorization losses. The command rechecks under lock. */
export async function coveredGmailRecoveries(db: Queryable, spaceId: string, projectId: string, userId: string, ids: string[]) {
  const covered = new Set<string>();
  if (!ids.length || !await canWriteProject(db, spaceId, projectId, userId)) return covered;
  const rows = (await db.query<{ id: string; offer: GrantRow; effects: string[]; sent: boolean; task: string | null; destination: string }>(
    `SELECT d.id,to_jsonb(g) AS offer,d.effects,coalesce(d.runtime_binding->>'sent_from','')<>'' AS sent,
            (${recoveryTaskSql("d.id")}) AS task,d.notice_session_id AS destination
       FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id AND c.space_id=d.space_id AND c.owner_user_id=d.owner_user_id
       JOIN project_resource_grants g ON g.space_id=d.space_id AND g.project_id=d.project_id AND g.owner_user_id=d.owner_user_id
        AND g.resource_kind='gmail_mailbox' AND g.resource_id=c.id AND g.resource_generation=c.generation AND g.status='active'
      WHERE d.space_id=$1 AND d.project_id=$2 AND d.id=ANY($3::varchar[]) AND d.kind='application' AND d.notice_session_id IS NOT NULL
        AND d.status='ended' AND d.last_error_code='gmail_reauth_required' AND c.status='active' AND c.agent_read_enabled`,
    [spaceId, projectId, ids])).rows;
  if (!rows.length) return covered;
  const { isPluginProjectBound } = await import("../plugins/projectBindings.js");
  if (!await isPluginProjectBound(db, "phd_application", spaceId, projectId)) return covered;
  const { gmailDigestConversationAdmits } = await import("../sources/gmail/gmailDigests.js");
  const destinations = new Map<string, boolean>();
  for (const { id, offer, effects, sent, task, destination } of rows) {
    const owner = offer.owner_user_id;
    if (!effects?.length || (await exceededBy(db, offer, { requesterUserId: userId, purpose: "application_update", taskId: task,
      outputs: effects, includeSent: sent, newTask: true, allowOwner: userId === owner })).length) continue;
    const key = owner + ":" + destination;
    if (!destinations.has(key)) {
      const admits = (ownerUserId: string) => gmailDigestConversationAdmits(db, { spaceId, projectId, ownerUserId, sessionId: destination });
      destinations.set(key, await canWriteProject(db, spaceId, projectId, owner) && !!(await admits(owner))?.roomId && (userId === owner || !!await admits(userId)));
    }
    if (destinations.get(key)) covered.add(id);
  }
  return covered;
}

/** Creates the automation and its use (within a grant, or on the owner's approval of one request). */
export async function createGmailUse(db: Queryable, config: ServerConfig, input: {
  spaceId: string; projectId: string; ownerUserId: string; requesterUserId: string; connectionId: string; generation: number;
  grant: GrantRow | null; operation: Operation; boardTaskId: string | null; requestProposalId: string | null;
}): Promise<{ useId: string; digestId: string }> {
  const gmail = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
  const { gmailLockedNow } = await import("../sources/gmail/gmailConnections.js");
  const execution = (input.grant?.execution as unknown as import("../sources/gmail/gmailGrantedApplicationUpdates.js").GrantedExecution | null)
    ?? await gmail.defaultGrantedExecution(db, { spaceId: input.spaceId, ownerUserId: input.ownerUserId, projectId: input.projectId });
  const check = gmail.grantedFallbackCheck(input.operation.fallback_check, new Date(await gmailLockedNow(db)));
  const useId = randomUUID();
  const digestId = await gmail.createGrantedApplicationUpdate(db, config, {
    spaceId: input.spaceId, projectId: input.projectId, ownerUserId: input.ownerUserId, requesterUserId: input.requesterUserId,
    connectionId: input.connectionId, generation: input.generation, execution, effects: input.operation.effects, includeSent: input.operation.include_sent,
    check, noticeSessionId: input.operation.notice_session_id, ruleVersion: input.requestProposalId ?? useId,
    rebuiltFromDigestId: input.operation.rebuilds_digest_id ?? null,
  });
  await db.query(`INSERT INTO project_resource_grant_uses (id,space_id,grant_id,project_id,owner_user_id,resource_kind,resource_id,purpose,subject_kind,subject_id,
      responsible_user_id,board_task_id,outputs,request_proposal_id,status,created_at)
    VALUES ($1,$2,$3,$4,$5,'gmail_mailbox',$6,'application_update','gmail_digest',$7,$8,$9,$10::varchar[],$11,'active',clock_timestamp())`,
  [useId, input.spaceId, input.grant?.id ?? null, input.projectId, input.ownerUserId, input.connectionId, digestId, input.requesterUserId, input.boardTaskId,
    input.operation.effects, input.requestProposalId]);
  await recordGrantEvent(db, { spaceId: input.spaceId, projectId: input.projectId, grantId: input.grant?.id ?? null, useId, actorUserId: input.requesterUserId, event: "task_created" });
  return { useId, digestId };
}

/**
 * The offer as it is now, locked for a new task on it. Lock order, the same as the owner's revocation
 * (`revokeOwnGrant`) and a run start take theirs: the owner's side of the Project (`assertProjectReadableLocked`), the
 * owner's person and Gmail mutex (`lockOwner`), the mailbox `FOR SHARE`, then the offer `FOR UPDATE`. Its status,
 * scope and task count are read under that lock, and the task and its use are written in the same transaction, so two
 * writers creating at once never both take its last task, and a revocation or narrowed scope that commits first is
 * what this creation sees (one committing after it sees the new task and ends it).
 */
async function lockGrantForNewTask(db: Queryable, candidate: GrantRow): Promise<{ grant: GrantRow; state: ResourceState | null }> {
  const owner = { spaceId: candidate.space_id, userId: candidate.owner_user_id };
  try { await assertProjectReadableLocked(db, candidate.space_id, candidate.project_id, candidate.owner_user_id); } catch (error) {
    if (error instanceof HttpError && error.statusCode !== 409) throw new ProjectResourceRefusal(409, "gmail_resource_owner_unavailable", "The mailbox owner no longer reads this Project, so their mailbox cannot be used here.");
    throw error;
  }
  const { lockOwner } = await import("../sources/gmail/gmailDigests.js");
  try { await lockOwner(db, owner); } catch {
    throw new ProjectResourceRefusal(409, "gmail_resource_owner_unavailable", "The mailbox owner is no longer an active member of this Space, so their mailbox cannot be used here.");
  }
  const state = await resourceState(db, { spaceId: candidate.space_id, projectId: candidate.project_id, kind: "gmail_mailbox", resourceId: candidate.resource_id, lock: true });
  return { grant: (await grantById(db, candidate.space_id, candidate.id, "update"))!, state };
}

export interface ProjectCreateCaller {
  spaceId: string; userId: string;
  /** An Agent turn: its Run, Agent and conversation (results go there when it is a Room or the mainline of the Project). */
  runId: string | null; agentId: string | null; sessionId: string | null;
}

export async function projectCreateApplicationUpdate(db: Queryable, config: ServerConfig, caller: ProjectCreateCaller, input: {
  project_id: string; grant_id?: string; effects?: Operation["effects"]; fallback_check?: Operation["fallback_check"]; include_sent?: boolean; task_id?: string; notice_session_id?: string;
}, options: { lockAuthority: boolean; key: string | null }): Promise<GmailProjectApplicationCreateOutput> {
  if ("rebuilds_digest_id" in input && (input as Record<string, unknown>).rebuilds_digest_id !== undefined) {
    throw new ProjectResourceRefusal(422, "project_resource_rebuild_unsupported", "source.gmail.application_updates.project_create only creates independent new automations; recover an ended shared rule with schedule.update.");
  }
  const { spaceId, userId } = caller;
  const projectId = input.project_id;
  if (!await canReadProject(db, spaceId, projectId, userId)) throw new ProjectResourceNotFound();
  if (!await canWriteProject(db, spaceId, projectId, userId, { lockAuthority: options.lockAuthority }))
    throw new ProjectResourceRefusal(409, "gmail_digest_project_edit_required", "Only people who can edit this Project can set up its Gmail application updates.");
  await expireDueProjectResourceGrants(db, { spaceId, projectId });
  // The offer: the one named, or the only Gmail offer of another member to this Project (read here unlocked only to
  // learn whose mailbox it is; everything about it is read again under its lock below).
  let candidate: GrantRow | null;
  if (input.grant_id) {
    candidate = await grantById(db, spaceId, input.grant_id);
    if (!candidate || candidate.project_id !== projectId || candidate.resource_kind !== "gmail_mailbox") throw new ProjectResourceNotFound();
  } else {
    const offers = (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND resource_kind='gmail_mailbox' AND status='active' AND owner_user_id<>$3
        ORDER BY created_at,id LIMIT 3`, [spaceId, projectId, userId])).rows;
    if (offers.length > 1) throw new ProjectResourceRefusal(409, "project_resource_grant_ambiguous", "More than one member offered a Gmail mailbox to this Project: name the offer (grant_id from project.resource_grant.list).");
    candidate = offers[0] ?? null;
    if (!candidate) throw new ProjectResourceRefusal(409, "project_resource_no_grant", "No member has offered a Gmail mailbox to this Project for automatic updates. On-demand reads alone do not authorize unattended work. The mailbox owner can offer it once under Project → Shared resources or with project.resource_grant.propose. Covered editors can then create and manage updates without switching accounts.");
  }
  if (candidate.owner_user_id === userId)
    throw new ProjectResourceRefusal(409, "project_resource_own", "This is your own mailbox: set up its application updates on your own card (source.gmail.application_updates.propose).");
  if (input.task_id && !(await db.query(`SELECT 1 FROM tasks WHERE id=$1 AND space_id=$2 AND project_id=$3`, [input.task_id, spaceId, projectId])).rows.length)
    throw new ProjectResourceRefusal(422, "project_resource_task_invalid", "That Task is not a Task of this Project.");
  const { grant, state } = await lockGrantForNewTask(db, candidate);
  // Revoked or ended while this waited for it: nothing is set up, and nobody is asked on an offer that just ended.
  if (candidate.status === "active" && grant.status !== "active")
    throw new ProjectResourceRefusal(409, "project_resource_grant_changed", "The mailbox owner's offer ended while this was being set up; nothing was set up. See project.resource_grant.list.");
  if (!state || !state.live || state.ownerUserId !== grant.owner_user_id || state.generation !== grant.resource_generation)
    throw new ProjectResourceRefusal(409, "gmail_digest_connection_changed", "The mailbox offered to this Project is not connected as it was offered. Its owner reconnects it and offers it again.");
  const { DEFAULT_GRANTED_EFFECTS, projectMainlineSession } = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
  await reapEndedGmailUses(db, grant.id);
  const effects = [...new Set(input.effects ?? (grant.outputs as Operation["effects"] | null) ?? DEFAULT_GRANTED_EFFECTS)].sort() as Operation["effects"];
  const includeSent = input.include_sent ?? grant.read_scope.mail !== "inbox";
  // Results go to the Room or mainline named, the Agent's own Room or mainline conversation, or the Project mainline.
  let notice = input.notice_session_id ?? null;
  if (!notice && caller.sessionId) {
    const own = (await db.query(`SELECT 1 FROM sessions WHERE id=$1 AND space_id=$2 AND project_id=$3 AND room_id IS NOT NULL AND status='active'`, [caller.sessionId, spaceId, projectId])).rows.length;
    if (own) notice = caller.sessionId;
  }
  notice ??= await projectMainlineSession(db, spaceId, projectId);
  if (!notice) throw new ProjectResourceRefusal(409, "gmail_digest_audience_outside_project", "This Project has no mainline conversation to post results to: name a Room of the Project (notice_session_id).");
  const operation: Operation = {
    kind: "gmail_application_update.create", effects, fallback_check: input.fallback_check ?? null, notice_session_id: notice, include_sent: includeSent,
  };
  const exceeded = await exceededBy(db, grant, { requesterUserId: userId, purpose: "application_update", taskId: input.task_id ?? null, outputs: effects, includeSent, newTask: true });
  if (!exceeded.length) {
    const created = await createGmailUse(db, config, { spaceId, projectId, ownerUserId: grant.owner_user_id, requesterUserId: userId, connectionId: grant.resource_id,
      generation: grant.resource_generation, grant, operation, boardTaskId: input.task_id ?? null, requestProposalId: null });
    return { state: "created", project_id: projectId, digest_id: created.digestId, request_id: null, exceeded: [],
      explanation: "Set up within the mailbox owner's offer: it runs privately on their mailbox with the Agent and model they chose, records only the application facts listed, and posts its structured results to the conversation named. Nobody here reads the mail. Manage it like the Project's other shared application updates (pause, resume, missed-mail schedule, schedule.*); it stops by itself if the offer is revoked, expires or no longer covers you." };
  }
  // A malformed request is refused, not sent to the owner (the requester still has to be within everything that is theirs).
  const requestId = await createResourceRequest(db, {
    spaceId, ownerUserId: grant.owner_user_id, createdByRunId: caller.runId, createdByAgentId: caller.agentId, key: options.key,
    payload: { proposal_type: "project_resource_request", action_id: "source.gmail.application_updates.project_create", project_id: projectId,
      resource_kind: "gmail_mailbox", resource_id: grant.resource_id, resource_generation: grant.resource_generation, purpose: "application_update",
      grant_id: grant.status === "active" ? grant.id : null, requested_by_user_id: userId, board_task_id: input.task_id ?? null, exceeded, operation },
  });
  return { state: "requested", project_id: projectId, digest_id: null, request_id: requestId, exceeded,
    explanation: `Nothing was set up: this is outside what the mailbox owner offered (${exceeded.map((code) => EXCEEDED_TEXT[code]).join("; ")}). The request went to them to review; once they approve it, it is set up by itself exactly as asked. Declined or unanswered within 7 days, nothing happens. See its state in project.resource_grant.list (requests).` };
}

export type EndedApplicationRecoveryResult =
  | { state: "created"; digestId: string; rebuiltFromDigestId: string; requestId: null; exceeded: []; ownerUserId: string }
  | { state: "requested"; digestId: null; rebuiltFromDigestId: string; requestId: string; exceeded: ProjectResourceExceeded[]; ownerUserId: string; explanation: string }
  | { state: "owner_card_required"; digestId: string; rebuiltFromDigestId: string; requestId: null; exceeded: ProjectResourceExceeded[]; ownerUserId: string };

/**
 * Recovers an ended, unreplaced shared Gmail application update whose earlier Gmail authorization was lost
 * (`gmail_reauth_required`), applying the requested `ScheduleSpec` in the original conversation without widening
 * source identity, effects, read scope, Task scope, quotas or delivery destination (ADR 0034, ADR 0039 §2–3).
 *
 * - **Within a live current-generation Project offer**: creates the replacement automation at once (`rebuilt_from_digest_id`
 *   set to the ended rule, keeping its history untouched) with the requested schedule and a use row naming the caller.
 * - **Without a covering current-generation offer (no offer, old-generation offer from before reconnect, expired or
 *   exceeded)**: when the mailbox is connected and all non-grant preconditions hold, sends a private `project_resource_request`
 *   to the mailbox owner (for a non-owner writer; approval rechecks and continues automatically without switching accounts),
 *   or returns `owner_card_required` (for the mailbox owner, so the caller drafts the owner's own rebuild card).
 * - **Not recoverable** (manually stopped, upgrade-retired, already replaced, mailbox disconnected/reauth_required/reads off,
 *   original destination unavailable to caller/owner, viewer): refuses accurately and changes nothing.
 *
 * Lock order matches `revokeOwnGrant` and `applyApplicationUpdateCard`: Project → owner person & Gmail mutex →
 * connection `FOR SHARE` → offer `FOR UPDATE` → pairing advisory locks → ended digest `FOR UPDATE`.
 */
export async function recoverEndedSharedApplicationUpdate(db: Queryable, config: ServerConfig, caller: ProjectCreateCaller, input: {
  projectId: string; digestId: string; fallbackCheck: GmailApplicationFallbackCheck;
}, options: { lockAuthority: boolean }): Promise<EndedApplicationRecoveryResult> {
  const { spaceId, userId } = caller;
  const { projectId, digestId } = input;
  if (!await canReadProject(db, spaceId, projectId, userId)) throw new ProjectResourceNotFound();
  if (!await canWriteProject(db, spaceId, projectId, userId, { lockAuthority: options.lockAuthority }))
    throw new ProjectResourceRefusal(409, "gmail_digest_project_edit_required", "Only people who can edit this Project can recover or reschedule its shared Gmail application updates.");
  const { grantedFallbackCheck } = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
  const { gmailLockedNow } = await import("../sources/gmail/gmailConnections.js");
  const parsedCheck = grantedFallbackCheck(input.fallbackCheck, new Date(await gmailLockedNow(db)));
  const head = (await db.query<{ id: string; owner_user_id: string; gmail_connection_id: string }>(
    `SELECT id,owner_user_id,gmail_connection_id FROM gmail_digests WHERE id=$1 AND space_id=$2 AND project_id=$3 AND kind='application' AND notice_session_id IS NOT NULL`,
    [digestId, spaceId, projectId])).rows[0];
  if (!head) throw new ProjectResourceNotFound();
  try { await assertProjectReadableLocked(db, spaceId, projectId, head.owner_user_id); } catch (error) {
    if (error instanceof HttpError && error.statusCode !== 409) throw new ProjectResourceRefusal(409, "gmail_resource_owner_unavailable", "The mailbox owner no longer reads this Project, so this automation cannot be recovered.");
    throw error;
  }
  if (!await canWriteProject(db, spaceId, projectId, head.owner_user_id))
    throw new ProjectResourceRefusal(409, "gmail_digest_applications_unavailable", "The mailbox owner can no longer edit this Project's applications, so this automation cannot be recovered.");
  const { isPluginProjectBound } = await import("../plugins/projectBindings.js");
  if (!await isPluginProjectBound(db, "phd_application", spaceId, projectId))
    throw new ProjectResourceRefusal(409, "gmail_digest_applications_unavailable", "PhD Application is not bound to this Project.");
  const { gmailDigestConversationAdmits, lockOwner } = await import("../sources/gmail/gmailDigests.js");
  try { await lockOwner(db, { spaceId, userId: head.owner_user_id }); } catch {
    throw new ProjectResourceRefusal(409, "gmail_resource_owner_unavailable", "The mailbox owner is no longer an active member of this Space, so this automation cannot be recovered.");
  }
  const conn = (await db.query<{ id: string; owner_user_id: string; status: string; agent_read_enabled: boolean; generation: number }>(
    `SELECT id,owner_user_id,status,agent_read_enabled,generation FROM gmail_connections WHERE id=$1 AND space_id=$2 FOR SHARE`,
    [head.gmail_connection_id, spaceId])).rows[0];
  let liveGrant = await liveGrantOf(db, { spaceId, projectId, kind: "gmail_mailbox", resourceId: head.gmail_connection_id, lock: "update" });
  let wasExpired = false;
  if (liveGrant && grantExpired(liveGrant)) {
    await endGrant(db, liveGrant, "expired", "grant_expired", null);
    liveGrant = null;
    wasExpired = true;
  }
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('application-connection:' || $1 || ':' || $2,0))", [spaceId, head.gmail_connection_id]);
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('application-mailbox:' || $1 || ':' || $2,0))", [spaceId, projectId]);
  const { GMAIL_ENDED_VISIBLE_DAYS } = await import("../sources/gmail/gmailMonitoringHealth.js");
  const ended = (await db.query<{
    id: string; owner_user_id: string; gmail_connection_id: string; status: string; last_error_code: string | null;
    effects: Operation["effects"] | null; runtime_binding: { sent_from?: string } | null; notice_session_id: string | null; recent: boolean;
  }>(
    `SELECT id,owner_user_id,gmail_connection_id,status,last_error_code,effects,runtime_binding,notice_session_id,
            (ended_at IS NOT NULL AND ended_at>clock_timestamp()-make_interval(days=>$6)) AS recent
       FROM gmail_digests WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 AND gmail_connection_id=$4 AND project_id=$5
         AND kind='application' AND notice_session_id IS NOT NULL FOR UPDATE`,
    [digestId, spaceId, head.owner_user_id, head.gmail_connection_id, projectId, GMAIL_ENDED_VISIBLE_DAYS])).rows[0];
  if (!ended) throw new ProjectResourceNotFound();
  const replaced = (await db.query(
    `SELECT 1 FROM gmail_digests later WHERE later.rebuilt_from_digest_id=$1 AND later.space_id=$2 AND later.owner_user_id=$3 AND later.notice_session_id IS NOT NULL LIMIT 1`,
    [ended.id, spaceId, ended.owner_user_id])).rows.length > 0;
  if (replaced)
    throw new ProjectResourceRefusal(409, "gmail_digest_already_replaced", "This ended automation has already been replaced by a newer automation. Check monitoring.status.list for the current one.");
  if (ended.status !== "ended" || ended.last_error_code !== "gmail_reauth_required" || !ended.recent)
    throw new ProjectResourceRefusal(409, "gmail_digest_consent_ended", "This automation was deliberately stopped, retired or expired and cannot be recovered. Set up a new automation instead.");
  if (!conn || conn.owner_user_id !== ended.owner_user_id)
    throw new ProjectResourceRefusal(409, "gmail_digest_connection_changed", "The mailbox behind this automation is no longer available.");
  if (conn.status === "reauth_required")
    throw new ProjectResourceRefusal(409, "gmail_reauth_required", "Google no longer accepts this mailbox connection. Nothing can be recovered or requested until the mailbox owner reconnects it under Connectors → Gmail.");
  if (conn.status !== "active")
    throw new ProjectResourceRefusal(409, "gmail_digest_connection_changed", "This mailbox is not connected. Nothing can be recovered or requested until the mailbox owner reconnects it under Connectors → Gmail.");
  if (!conn.agent_read_enabled)
    throw new ProjectResourceRefusal(409, "gmail_digest_connection_changed", "Agent reads are turned off for this mailbox. Nothing can be recovered or requested until the mailbox owner enables them under Connectors → Gmail.");
  if ((await db.query(`SELECT 1 FROM gmail_digests WHERE space_id=$1 AND kind='application' AND status<>'ended'
    AND ((project_id=$2 AND gmail_connection_id<>$3) OR (project_id<>$2 AND gmail_connection_id=$3)) LIMIT 1`,
  [spaceId, projectId, conn.id])).rows.length)
    throw new ProjectResourceRefusal(409, "gmail_application_mailbox_conflict", "This Project or mailbox already has application updates on another mailbox or Project; one Project reads one mailbox.");
  const notice = await gmailDigestConversationAdmits(db, { spaceId, ownerUserId: ended.owner_user_id, projectId, sessionId: ended.notice_session_id! });
  const requesterReads = userId === ended.owner_user_id ? notice : await gmailDigestConversationAdmits(db, { spaceId, ownerUserId: userId, projectId, sessionId: ended.notice_session_id! });
  if (!notice?.roomId || !requesterReads)
    throw new ProjectResourceRefusal(409, "gmail_digest_audience_outside_project", "The original shared results conversation is no longer available to both you and the mailbox owner (or its audience changed outside this Project), so this automation cannot be recovered without changing its destination.");
  const effects = [...new Set(ended.effects ?? [])].sort() as Operation["effects"];
  if (!effects.length) throw new ProjectResourceRefusal(409, "gmail_digest_changed", "This ended automation has no valid application effects to carry forward.");
  const includeSent = Boolean(ended.runtime_binding?.sent_from);
  const previousTask = (await db.query<{ board_task_id: string }>(
    recoveryTaskSql("$1"),
    [ended.id])).rows[0]?.board_task_id ?? null;
  const frozenFallback: GmailApplicationFallbackCheck = parsedCheck?.schedule
    ? { mode: "schedule", schedule: parsedCheck.schedule }
    : parsedCheck ? { mode: "daily", local_time: parsedCheck.local_time, time_zone: parsedCheck.time_zone } : { mode: "frequent" };
  const operation: Operation = {
    kind: "gmail_application_update.create", effects, fallback_check: frozenFallback, notice_session_id: ended.notice_session_id!,
    include_sent: includeSent, rebuilds_digest_id: ended.id,
  };
  const staleGeneration = Boolean(liveGrant && liveGrant.resource_generation !== conn.generation);
  const validGrant = liveGrant && liveGrant.status === "active" && liveGrant.resource_generation === conn.generation ? liveGrant : null;
  if (validGrant) await reapEndedGmailUses(db, validGrant.id);
  if (!validGrant && !wasExpired && !staleGeneration) {
    const expiredCurrent = (await db.query(
      `SELECT 1 FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND resource_kind='gmail_mailbox' AND resource_id=$3
         AND resource_generation=$4 AND status='expired' ORDER BY ended_at DESC,id LIMIT 1`,
      [spaceId, projectId, conn.id, conn.generation])).rows.length > 0;
    wasExpired = expiredCurrent;
  }
  const isOwner = userId === ended.owner_user_id;
  const exceeded: ProjectResourceExceeded[] = validGrant
    ? await exceededBy(db, validGrant, { requesterUserId: userId, purpose: "application_update", taskId: previousTask, outputs: effects, includeSent, newTask: true, allowOwner: isOwner })
    : [wasExpired ? "expired" : "no_grant"];
  if (!exceeded.length && validGrant) {
    const created = await createGmailUse(db, config, {
      spaceId, projectId, ownerUserId: ended.owner_user_id, requesterUserId: userId, connectionId: conn.id,
      generation: conn.generation, grant: validGrant, operation, boardTaskId: previousTask, requestProposalId: null,
    });
    return { state: "created", digestId: created.digestId, rebuiltFromDigestId: ended.id, requestId: null, exceeded: [], ownerUserId: ended.owner_user_id };
  }
  if (isOwner) {
    return { state: "owner_card_required", digestId: ended.id, rebuiltFromDigestId: ended.id, requestId: null, exceeded, ownerUserId: ended.owner_user_id };
  }
  const requestKey = `gmail_rebuild:${ended.id}:g${conn.generation}:${createHash("sha256").update(JSON.stringify(frozenFallback)).digest("hex").slice(0, 24)}`;
  const requestId = await createResourceRequest(db, {
    spaceId, ownerUserId: ended.owner_user_id, createdByRunId: caller.runId, createdByAgentId: caller.agentId, key: requestKey,
    payload: {
      proposal_type: "project_resource_request", action_id: "schedule.update", project_id: projectId,
      resource_kind: "gmail_mailbox", resource_id: conn.id, resource_generation: conn.generation, purpose: "application_update",
      grant_id: validGrant?.id ?? null, requested_by_user_id: userId, board_task_id: previousTask, exceeded, operation,
    },
  });
  const reasonText = staleGeneration
    ? "the mailbox owner's earlier offer was for the connection before it was reconnected, so it does not cover the current connection"
    : exceeded.map((code) => EXCEEDED_TEXT[code]).join("; ");
  return {
    state: "requested", digestId: null, rebuiltFromDigestId: ended.id, requestId, exceeded, ownerUserId: ended.owner_user_id,
    explanation: `Nothing was changed yet (${reasonText}). A private approval request was sent to the mailbox owner without switching accounts; once they approve it, the replacement automation will be created automatically with your requested schedule (preserving the old rule's history). Declined or unanswered within 7 days, nothing happens. See its state in project.resource_grant.list (requests).`,
  };
}
