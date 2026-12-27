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
import { randomUUID } from "node:crypto";
import type { GmailProjectApplicationChangeOutput, GmailProjectApplicationCreateOutput, ProjectResourceOperation } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { assertProjectReadableLocked, canReadProject, canWriteProject } from "../projects/access.js";
import { expireDueProjectResourceGrants } from "./grants.js";
import { EXCEEDED_TEXT, ProjectResourceNotFound, effectiveGrantOutputs, ProjectResourceRefusal, exceededBy, grantById, grantExpired, recordGrantEvent, resourceState, type GrantRow, type ResourceState } from "./grantAuthority.js";
import { createResourceRequest } from "./requests.js";

type Operation = Extract<ProjectResourceOperation, { kind: "gmail_application_update.create" }>;

type GmailRequestPayload = import("@rainver/protocol").ProjectResourceRequestProposalPayload;

/**
 * The owner approved one Gmail request (a new rule or a change beyond the offer): it lands only on what
 * it was asked against, rechecked under the locks a rule's creation takes, in the same order (`lockGrantForNewTask`: the
 * owner's side of the Project, the owner's person and Gmail mutex, the mailbox `FOR SHARE`, the offer `FOR UPDATE`), so a
 * revocation, narrowing or reconnect committing first is what it sees and one committing later sees what it set up.
 *
 * - The mailbox is the owner's, connected with Agent reads on at the generation asked about.
 * - The requester still edits the Project and is an active member; the Agent that made the request is still one of the
 *   Project's (ADR 0040 §1).
 * - **An exception to a real offer** (`grant_id`) stands only on that offer as it was: still active at the same
 *   generation and revision (a request naming an offer without its revision is refused), and nothing about it
 *   falls short beyond what the owner approved (`exceeded`: a later narrowing, a reached task cap, an expiry). A revoked,
 *   changed or newly narrowed offer is never turned into a standalone approval: nothing is applied. Only when the owner
 *   approved the expiry itself does it stand on its own.
 * - Asked with no offer at all (`grant_id` null), it stands on its own, as before.
 *
 * Returns the offer the use names (null: standing on the approval alone) and, past an approved expiry, the Agent and model
 * that offer named (never a fallback to the owner's default Agent).
 */
export async function lockApprovedGmailRequest(db: Queryable, input: { proposalId: string; spaceId: string; ownerUserId: string; payload: GmailRequestPayload }): Promise<{ grant: GrantRow | null; execution: Record<string, unknown> | null }> {
  const { proposalId, spaceId, ownerUserId, payload } = input;
  const projectId = payload.project_id;
  try { await assertProjectReadableLocked(db, spaceId, projectId, ownerUserId); } catch { throw new ProjectResourceNotFound(); }
  const { lockOwner } = await import("../sources/gmail/gmailDigestOwnerAuthority.js");
  await lockOwner(db, { spaceId, userId: ownerUserId });
  const state = await resourceState(db, { spaceId, projectId, kind: "gmail_mailbox", resourceId: payload.resource_id, lock: true });
  if (!state || state.ownerUserId !== ownerUserId) throw new ProjectResourceNotFound();
  if (!state.live || state.generation !== payload.resource_generation)
    throw new ProjectResourceRefusal(409, state.reason ?? "resource_changed", "The mailbox is not connected as it was when this was asked (disconnected, reconnected or Agent reads off), so nothing was applied. Decline it; they can ask again.");
  const { lockActivePerson } = await import("../access/activePerson.js");
  const requesterGone = () => new ProjectResourceRefusal(409, "project_resource_requester_unavailable", "The person who asked can no longer edit this Project, so nothing was applied. Decline the request.");
  try { await lockActivePerson(db, spaceId, payload.requested_by_user_id); } catch { throw requesterGone(); }
  if (!await canWriteProject(db, spaceId, projectId, payload.requested_by_user_id)) throw requesterGone();
  const proposal = (await db.query<{ created_by_agent_id: string | null }>(`SELECT created_by_agent_id FROM proposals WHERE id=$1`, [proposalId])).rows[0];
  if (proposal?.created_by_agent_id) {
    const { agentAdmittedToProject } = await import("../access/workAuthority.js");
    if (!await agentAdmittedToProject(db, spaceId, projectId, proposal.created_by_agent_id))
      throw new ProjectResourceRefusal(409, "work_agent_not_admitted", "The Agent that made this request is no longer one of this Project's Agents, so nothing was applied. Decline it; they can ask again.");
  }
  if (!payload.grant_id) return { grant: null, execution: null };
  const changed = () => new ProjectResourceRefusal(409, "project_resource_grant_changed", "Your offer this request was an exception to was revoked, expired or changed since it was made, so nothing was applied. Decline it; they can ask again against your offer as it is now.");
  const grant = await grantById(db, spaceId, payload.grant_id, "update");
  if (!grant || grant.owner_user_id !== ownerUserId || grant.project_id !== projectId || grant.resource_kind !== "gmail_mailbox" || grant.resource_id !== payload.resource_id) throw changed();
  const approvedExpiry = payload.exceeded.includes("expired");
  // Unchanged means the owner made no edit since the request: at the revision it recorded (an expiry never bumps it).
  // A request naming an offer always records it; one without is never approved on that offer.
  const unchanged = payload.grant_revision !== undefined && grant.revision === payload.grant_revision;
  const expiredNow = grant.status === "expired" ? grant.end_reason === "grant_expired" : grant.status === "active" && grantExpired(grant);
  // Past an approved expiry the approval is the basis, the expired offer is not; everything else about the offer still
  // has to be as asked (ADR 0040 §5): same generation, no edit, and no new shortfall besides the expiry (a task cap).
  if (!unchanged || grant.resource_generation !== state.generation || (approvedExpiry ? !expiredNow : grant.status !== "active" || grantExpired(grant))) throw changed();
  const op = payload.operation;
  if (op.kind === "gmail_application_update.create" || op.kind === "gmail_application_update.change") {
    const now = await exceededBy(db, approvedExpiry ? { ...grant, status: "active" } : grant, { requesterUserId: payload.requested_by_user_id, purpose: "application_update", taskId: payload.board_task_id,
      outputs: op.effects, includeSent: op.include_sent, newTask: op.kind === "gmail_application_update.create", allowOwner: payload.requested_by_user_id === ownerUserId });
    if (now.some((code) => !payload.exceeded.includes(code))) throw changed();
  }
  if (approvedExpiry) return { grant: null, execution: grant.execution };
  return { grant, execution: null };
}

/** Creates the automation and its use (within a grant, or on the owner's approval of one request). */
export async function createGmailUse(db: Queryable, config: ServerConfig, input: {
  spaceId: string; projectId: string; ownerUserId: string; requesterUserId: string; connectionId: string; generation: number;
  grant: GrantRow | null; operation: Operation; boardTaskId: string | null; requestProposalId: string | null;
  /** The Agent and model the owner chose on the offer an approval stands without (an approved expiry): never the default. */
  execution?: Record<string, unknown> | null;
}): Promise<{ useId: string; digestId: string }> {
  const gmail = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
  const { gmailLockedNow } = await import("../sources/gmail/gmailOwnerLock.js");
  type Execution = import("../sources/gmail/gmailGrantedApplicationUpdates.js").GrantedExecution;
  const execution = (input.execution as unknown as Execution | null | undefined) ?? (input.grant?.execution as unknown as Execution | null)
    ?? await gmail.defaultGrantedExecution(db, { spaceId: input.spaceId, ownerUserId: input.ownerUserId, projectId: input.projectId });
  const check = gmail.grantedFallbackCheck(input.operation.fallback_check, new Date(await gmailLockedNow(db)));
  const useId = randomUUID();
  const digestId = await gmail.createGrantedApplicationUpdate(db, config, {
    spaceId: input.spaceId, projectId: input.projectId, ownerUserId: input.ownerUserId, requesterUserId: input.requesterUserId,
    connectionId: input.connectionId, generation: input.generation, execution, effects: input.operation.effects, includeSent: input.operation.include_sent,
    check, noticeSessionId: input.operation.notice_session_id, ruleVersion: input.requestProposalId ?? useId,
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
  const { lockOwner } = await import("../sources/gmail/gmailDigestOwnerAuthority.js");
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
  const { spaceId, userId } = caller;
  const projectId = input.project_id;
  if (!await canReadProject(db, spaceId, projectId, userId)) throw new ProjectResourceNotFound();
  // Setting up or managing a Project rule is an editor's (ADR 0040 §2): a read-only member may offer their own mailbox
  // and read the approved results, never create a rule — not even on their own offer.
  if (!await canWriteProject(db, spaceId, projectId, userId, { lockAuthority: options.lockAuthority }))
    throw new ProjectResourceRefusal(409, "gmail_digest_project_edit_required", "Only people who can edit this Project can set up its Gmail application updates. A read-only member can offer their own mailbox (Project → Shared resources) and read the results; an editor sets up the rules on it.");
  // A person acting through an Agent gets the intersection (ADR 0040): the Agent must be one of the Project's now.
  if (caller.agentId) {
    const { agentAdmittedToProject } = await import("../access/workAuthority.js");
    if (!await agentAdmittedToProject(db, spaceId, projectId, caller.agentId))
      throw new ProjectResourceRefusal(409, "work_agent_not_admitted", "The Agent acting here is not one of this Project's Agents, so it cannot set up the Project's rules.");
  }
  await expireDueProjectResourceGrants(db, { spaceId, projectId });
  // The offer: the one named, or the only Gmail offer to this Project (read here unlocked only to learn whose mailbox it
  // is; everything about it is read again under its lock below).
  let candidate: GrantRow | null;
  if (input.grant_id) {
    candidate = await grantById(db, spaceId, input.grant_id);
    if (!candidate || candidate.project_id !== projectId || candidate.resource_kind !== "gmail_mailbox") throw new ProjectResourceNotFound();
  } else {
    // Mailboxes and Projects pair many-to-many (ADR 0040 §2): with several offers the caller names the one meant.
    const offers = (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND resource_kind='gmail_mailbox' AND status='active'
        ORDER BY created_at,id LIMIT 3`, [spaceId, projectId])).rows;
    if (offers.length > 1) throw new ProjectResourceRefusal(409, "project_resource_grant_ambiguous", "More than one member offered a Gmail mailbox to this Project: name the offer (grant_id from project.resource_grant.list).");
    candidate = offers[0] ?? null;
    if (!candidate) throw new ProjectResourceRefusal(409, "project_resource_no_grant", "No member has offered a Gmail mailbox to this Project for automatic updates. On-demand reads alone do not authorize unattended work. The mailbox owner can offer it once under Project → Shared resources or with project.resource_grant.propose. Covered editors can then create and manage updates without switching accounts.");
  }
  // An editor who owns the offer may set up a Project rule on it too: it is then the Project's like any other.
  const ownOffer = candidate.owner_user_id === userId;
  if (input.task_id && !(await db.query(`SELECT 1 FROM tasks WHERE id=$1 AND space_id=$2 AND project_id=$3`, [input.task_id, spaceId, projectId])).rows.length)
    throw new ProjectResourceRefusal(422, "project_resource_task_invalid", "That Task is not a Task of this Project.");
  const { grant, state } = await lockGrantForNewTask(db, candidate);
  // Revoked or ended while this waited for it: nothing is set up, and nobody is asked on an offer that just ended.
  if (candidate.status === "active" && grant.status !== "active")
    throw new ProjectResourceRefusal(409, "project_resource_grant_changed", "The mailbox owner's offer ended while this was being set up; nothing was set up. See project.resource_grant.list.");
  if (!state || !state.live || state.ownerUserId !== grant.owner_user_id || state.generation !== grant.resource_generation)
    throw new ProjectResourceRefusal(409, "gmail_digest_connection_changed", "The mailbox offered to this Project is not connected as it was offered. Its owner reconnects it and offers it again.");
  const { DEFAULT_GRANTED_EFFECTS, projectMainlineSession } = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
  const effects = [...new Set(input.effects ?? (grant.outputs as Operation["effects"] | null) ?? DEFAULT_GRANTED_EFFECTS)].sort() as Operation["effects"];
  const includeSent = input.include_sent ?? grant.read_scope.mail !== "inbox";
  // Results go to the Room or mainline named, the Agent's own Room or mainline conversation, or the Project mainline.
  let notice = input.notice_session_id ?? null;
  if (!notice && caller.sessionId) {
    const own = (await db.query(`SELECT 1 FROM sessions WHERE id=$1 AND space_id=$2 AND project_id=$3 AND room_id IS NOT NULL AND status='active'`, [caller.sessionId, spaceId, projectId])).rows.length;
    if (own) notice = caller.sessionId;
  }
  // No conversation to post to is no reason to refuse the rule (ADR 0040 §1): it runs and records its results all the same.
  notice ??= await projectMainlineSession(db, spaceId, projectId);
  const operation: Operation = {
    kind: "gmail_application_update.create", effects, fallback_check: input.fallback_check ?? null, notice_session_id: notice, include_sent: includeSent,
  };
  const exceeded = await exceededBy(db, grant, { requesterUserId: userId, purpose: "application_update", taskId: input.task_id ?? null, outputs: effects, includeSent, newTask: true, allowOwner: ownOffer });
  if (!exceeded.length) {
    const created = await createGmailUse(db, config, { spaceId, projectId, ownerUserId: grant.owner_user_id, requesterUserId: userId, connectionId: grant.resource_id,
      generation: grant.resource_generation, grant, operation, boardTaskId: input.task_id ?? null, requestProposalId: null });
    return { state: "created", project_id: projectId, digest_id: created.digestId, request_id: null, exceeded: [],
      explanation: "Set up within the mailbox owner's offer: it runs privately on their mailbox with the Agent and model they chose, records only the application facts listed, and posts its structured results to the conversation named. Nobody here reads the mail. Manage it like the Project's other shared application updates (pause, resume, missed-mail schedule, schedule.*); it stops by itself if the offer is revoked, expires or no longer covers you."
        + (config.gmailPush ? " Verify delivery with monitoring.status.list." : " Gmail push is not configured. Mail is discovered by scheduled checks, not immediately on arrival.") };
  }
  if (ownOffer) throw new ProjectResourceRefusal(409, "project_resource_own_offer_exceeded", `This is outside your own offer (${exceeded.map((code) => EXCEEDED_TEXT[code]).join("; ")}): widen your offer under Project → Shared resources first.`);
  // A malformed request is refused, not sent to the owner (the requester still has to be within everything that is theirs).
  const requestId = await createResourceRequest(db, {
    spaceId, ownerUserId: grant.owner_user_id, createdByRunId: caller.runId, createdByAgentId: caller.agentId, key: options.key,
    payload: { proposal_type: "project_resource_request", action_id: "source.gmail.application_updates.project_create", project_id: projectId,
      resource_kind: "gmail_mailbox", resource_id: grant.resource_id, resource_generation: grant.resource_generation, purpose: "application_update",
      grant_id: grant.status === "active" ? grant.id : null, ...(grant.status === "active" ? { grant_revision: grant.revision } : {}),
      requested_by_user_id: userId, board_task_id: input.task_id ?? null, exceeded, operation },
  });
  return { state: "requested", project_id: projectId, digest_id: null, request_id: requestId, exceeded,
    explanation: `Nothing was set up: this is outside what the mailbox owner offered (${exceeded.map((code) => EXCEEDED_TEXT[code]).join("; ")}). The request went to them to review; once they approve it, it is set up by itself exactly as asked. Declined or unanswered within 7 days, nothing happens. See its state in project.resource_grant.list (requests).` };
}

const sortedEffects = (effects: readonly string[]) => [...new Set(effects)].sort() as Operation["effects"];

/**
 * An editor changes which facts one Project rule records, or whether it covers sent mail (ADR 0040 §6). The same work
 * authority as every management command decides who may (`manage`: an editor the rule's offer covers, through an Agent
 * of the Project too). Within the offer the rule stands on (purpose, the offer's effective outputs, read scope, member,
 * Task, expiry), the new version applies at once. Beyond it, nothing changes: only the difference goes to the mailbox owner
 * as one request frozen at the rule's current version, and the current version keeps running. An approval applies only if
 * the rule is still at that version (`continueApprovedRequest`): a later change wins.
 *
 * Lock order as a rule's creation takes it: the owner's side (`lockGrantForNewTask`: Project, person and Gmail mutex,
 * mailbox `FOR SHARE`, offer `FOR UPDATE`), then the rule `FOR UPDATE`.
 */
export async function projectChangeApplicationUpdate(db: Queryable, config: ServerConfig, caller: ProjectCreateCaller, input: {
  project_id: string; digest_id: string; effects?: Operation["effects"]; include_sent?: boolean;
}, options: { lockAuthority: boolean; key: string | null }): Promise<GmailProjectApplicationChangeOutput> {
  const { spaceId, userId } = caller;
  const projectId = input.project_id;
  if (!await canReadProject(db, spaceId, projectId, userId)) throw new ProjectResourceNotFound();
  const digest = (await db.query<import("../sources/gmail/gmailDigests.js").DigestRow>(`SELECT * FROM gmail_digests WHERE id=$1`, [input.digest_id])).rows[0];
  if (!digest || digest.space_id !== spaceId || digest.project_id !== projectId || digest.kind !== "application" || digest.ownership !== "project" || digest.status === "ended")
    throw new ProjectResourceNotFound();
  const { decideWorkAuthority } = await import("../access/workAuthority.js");
  const { applyProjectRuleChange } = await import("../sources/gmail/gmailProjectRules.js");
  const { projectRuleWorkSubject } = await import("../sources/gmail/gmailProjectRuleAuthority.js");
  const decision = await decideWorkAuthority(db, { userId, agentId: caller.agentId }, await projectRuleWorkSubject(db, digest), "manage", { lockAuthority: options.lockAuthority });
  if (!decision.allowed) {
    if (decision.reason === "not_visible") throw new ProjectResourceNotFound();
    throw new ProjectResourceRefusal(409, decision.reason === "project_write_required" ? "gmail_digest_project_edit_required" : `work_${decision.reason}`,
      decision.reason === "project_write_required" ? "Only people who can edit this Project can change its Gmail application rules; a read-only member sees their status and results."
        : decision.reason === "agent_not_admitted" ? "The Agent acting here is not one of this Project's Agents, so it cannot change the Project's rules."
        : "The mailbox owner's offer names the editors who may manage rules on it, and you are not one of them. Ask the mailbox owner to include you.");
  }
  const use = (await db.query<{ id: string; grant_id: string | null; board_task_id: string | null; request_proposal_id: string | null }>(
    `SELECT id,grant_id,board_task_id,request_proposal_id FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 AND space_id=$2 AND project_id=$3 AND status='active'
      ORDER BY created_at DESC LIMIT 1`, [digest.id, spaceId, projectId])).rows[0];
  if (!use) throw new ProjectResourceRefusal(409, "gmail_resource_authorization_ended", "This rule's authorization ended, so it cannot be changed now. Once the mailbox owner offers the mailbox again, resume it first.");
  await expireDueProjectResourceGrants(db, { spaceId, projectId });
  const candidate = use.grant_id ? await grantById(db, spaceId, use.grant_id)
    : (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND resource_kind='gmail_mailbox' AND resource_id=$3 AND status='active'`,
      [spaceId, projectId, digest.gmail_connection_id])).rows[0] ?? null;
  let grant: GrantRow | null = null;
  if (candidate) {
    const locked = await lockGrantForNewTask(db, candidate);
    grant = locked.grant;
    if (!locked.state || !locked.state.live || locked.state.ownerUserId !== digest.owner_user_id)
      throw new ProjectResourceRefusal(409, "gmail_digest_connection_changed", "The mailbox this rule runs on is not connected as it was offered; nothing was changed.");
  }
  const current = (await db.query<{ proposal_id: string; effects: string[]; runtime_binding: Record<string, unknown> | null; status: string }>(
    `SELECT proposal_id,effects,runtime_binding,status FROM gmail_digests WHERE id=$1 FOR UPDATE`, [digest.id])).rows[0];
  if (!current || current.status === "ended") throw new ProjectResourceNotFound();
  // Read again under the locks: a revocation or another change that committed meanwhile is what this change sees.
  const lockedUse = (await db.query<{ id: string }>(`SELECT id FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 AND status='active'
      ORDER BY created_at DESC LIMIT 1`, [digest.id])).rows[0];
  if (!lockedUse || lockedUse.id !== use.id)
    throw new ProjectResourceRefusal(409, "gmail_digest_changed", "This rule's authorization changed while this was being applied (its offer was revoked or changed, or another change landed); nothing was changed. Check the rule and try again.");
  const effects = sortedEffects(input.effects ?? current.effects);
  const includeSent = input.include_sent ?? !!current.runtime_binding?.sent_from;
  const base = { project_id: projectId, digest_id: digest.id };
  if (JSON.stringify(effects) === JSON.stringify(sortedEffects(current.effects)) && includeSent === !!current.runtime_binding?.sent_from)
    return { ...base, state: "unchanged", request_id: null, exceeded: [], explanation: "The rule already records exactly that; nothing was changed." };
  const ownOffer = grant?.owner_user_id === userId;
  const exceeded = await exceededBy(db, grant, { requesterUserId: userId, purpose: "application_update", taskId: use.board_task_id, outputs: effects, includeSent, newTask: false, allowOwner: ownOffer });
  // Within the offer is within its effective outputs: an offer naming none allows the standard ones, never more.
  const effective = grant ? effectiveGrantOutputs(grant) : null;
  if (grant && effective && effects.some((effect) => !effective.includes(effect)) && !exceeded.includes("output")) exceeded.push("output");
  // What the owner already approved for this rule one by one stays approved: the same or less of it (facts it already
  // records, sent mail it already covers) is no new ask. Only what goes beyond both the offer and that approval is asked,
  // and nothing else of the offer (member, Task, cap, purpose) is waived by it.
  const currentSent = !!current.runtime_binding?.sent_from;
  const narrowing = effects.every((effect) => current.effects.includes(effect)) && (!includeSent || currentSent);
  if (use.request_proposal_id || !use.grant_id) {
    const approvedOutputs = new Set(current.effects);
    const beyondOffer = effective ? effects.filter((effect) => !effective.includes(effect)) : [];
    if (exceeded.includes("output") && beyondOffer.every((effect) => approvedOutputs.has(effect))) exceeded.splice(exceeded.indexOf("output"), 1);
    if (exceeded.includes("read_scope") && currentSent) exceeded.splice(exceeded.indexOf("read_scope"), 1);
  }
  // A rule standing on the owner's one-off approval alone has no offer to widen within: anything more is decided again,
  // the same or less is not.
  if (!use.grant_id && narrowing && exceeded.includes("no_grant")) exceeded.splice(exceeded.indexOf("no_grant"), 1);
  if (!use.grant_id && !exceeded.length && !narrowing) exceeded.push("no_grant");
  if (!exceeded.length) {
    await applyProjectRuleChange(db, { digestId: digest.id, effects, includeSent, actorUserId: userId, version: randomUUID(), use: { id: use.id } });
    return { ...base, state: "changed", request_id: null, exceeded: [],
      explanation: "Changed within the mailbox owner's offer: from now on it records only the facts listed" + (includeSent ? ", also from sent mail" : "") + ". A round still running under the earlier version records nothing more; its mail is taken up by the next round." };
  }
  if (ownOffer) throw new ProjectResourceRefusal(409, "project_resource_own_offer_exceeded", `This is outside your own offer (${exceeded.map((code) => EXCEEDED_TEXT[code]).join("; ")}): widen your offer under Project → Shared resources first.`);
  const requestId = await createResourceRequest(db, {
    spaceId, ownerUserId: digest.owner_user_id, createdByRunId: caller.runId, createdByAgentId: caller.agentId, key: options.key,
    payload: { proposal_type: "project_resource_request", action_id: "source.gmail.application_updates.project_change", project_id: projectId,
      resource_kind: "gmail_mailbox", resource_id: digest.gmail_connection_id, resource_generation: grant?.resource_generation ?? (await connectionGeneration(db, digest.gmail_connection_id)),
      purpose: "application_update", grant_id: grant?.status === "active" ? grant.id : null, ...(grant?.status === "active" ? { grant_revision: grant.revision } : {}),
      requested_by_user_id: userId, board_task_id: use.board_task_id, exceeded,
      operation: { kind: "gmail_application_update.change", digest_id: digest.id, expected_version: current.proposal_id, effects, include_sent: includeSent } },
  });
  return { ...base, state: "requested", request_id: requestId, exceeded,
    explanation: `Nothing changed yet: this is outside what the mailbox owner offered (${exceeded.map((code) => EXCEEDED_TEXT[code]).join("; ")}). Only this difference went to them to review; the rule keeps running as it is meanwhile. Once they approve, it applies by itself — unless the rule was changed again in between, then nothing is applied. Declined or unanswered within 7 days, nothing changes.` };
}

async function connectionGeneration(db: Queryable, connectionId: string): Promise<number> {
  return (await db.query<{ generation: number }>(`SELECT generation FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0]?.generation ?? 0;
}

/**
 * The owner approved one change beyond the offer (`gmail_application_update.change`): applied once, as the requester,
 * to exactly the rule version it was asked about. A rule changed, stopped or moved meanwhile refuses and nothing is
 * applied; a retried approval finds its own use (`request_proposal_id`) and applies nothing again.
 */
export async function applyApprovedProjectRuleChange(db: Queryable, input: {
  proposalId: string; spaceId: string; ownerUserId: string; projectId: string; connectionId: string; requesterUserId: string; liveGrantId: string | null;
  boardTaskId: string | null; operation: Extract<ProjectResourceOperation, { kind: "gmail_application_update.change" }>;
}): Promise<{ digest_id: string; project_id: string }> {
  // The caller holds the owner's side, mutex, mailbox and offer (`lockApprovedGmailRequest`); the rule comes last.
  const op = input.operation;
  const row = (await db.query<{ proposal_id: string; status: string; ownership: string; project_id: string; gmail_connection_id: string; owner_user_id: string; space_id: string }>(
    `SELECT proposal_id,status,ownership,project_id,gmail_connection_id,owner_user_id,space_id FROM gmail_digests WHERE id=$1 FOR UPDATE`, [op.digest_id])).rows[0];
  if (!row || row.space_id !== input.spaceId || row.ownership !== "project" || row.project_id !== input.projectId || row.gmail_connection_id !== input.connectionId
    || row.owner_user_id !== input.ownerUserId || row.status === "ended")
    throw new ProjectResourceRefusal(409, "gmail_digest_changed", "This rule was stopped or no longer runs on your mailbox for this Project, so nothing was applied. Decline the request.");
  if (row.proposal_id !== op.expected_version)
    throw new ProjectResourceRefusal(409, "gmail_digest_changed", "This rule was changed after the request was made, so nothing was applied: a later change is never overwritten. Decline it; they can ask again.");
  const current = (await db.query<{ id: string }>(`SELECT id FROM project_resource_grant_uses WHERE subject_kind='gmail_digest' AND subject_id=$1 AND status='active'`, [op.digest_id])).rows[0];
  // The change applies to a rule that still stands on its basis (or only waits for its mailbox): one whose authorization
  // ended is resumed by an editor under a live offer first — an approved change never revives it.
  const { projectRuleBasis, WAIT_CONNECTION } = await import("../sources/gmail/gmailProjectRuleAuthority.js");
  const digestRow = (await db.query<import("../sources/gmail/gmailDigests.js").DigestRow>(`SELECT * FROM gmail_digests WHERE id=$1`, [op.digest_id])).rows[0]!;
  if (!current || (digestRow.waiting_on !== WAIT_CONNECTION && !(await projectRuleBasis(db, digestRow)).ok))
    throw new ProjectResourceRefusal(409, "gmail_resource_authorization_ended", "This rule's authorization ended or no longer holds (offer revoked, expired or narrowed, or the mailbox's consent ended), so nothing was applied. Decline it; an editor resumes the rule under a live offer and asks again.");
  const { applyProjectRuleChange } = await import("../sources/gmail/gmailProjectRules.js");
  await applyProjectRuleChange(db, { digestId: op.digest_id, effects: op.effects, includeSent: op.include_sent, actorUserId: input.requesterUserId, version: input.proposalId,
    use: { replaces: current?.id ?? null, requestProposalId: input.proposalId, grantId: input.liveGrantId, spaceId: input.spaceId, projectId: input.projectId,
      ownerUserId: input.ownerUserId, connectionId: input.connectionId, boardTaskId: input.boardTaskId } });
  return { digest_id: op.digest_id, project_id: input.projectId };
}
