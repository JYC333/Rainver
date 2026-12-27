/**
 * Project work on another member's Project Source under that owner's Project resource grant (ADR 0039 §2): Project
 * information monitoring (purpose `project_monitoring`, use subject `project_monitoring`) and processing rules on its
 * collections (purpose `processing_rule`, use subject `source_processing_rule`).
 *
 * The Source's manager (its owner, or a Space owner/admin who reads it) manages this work as before. A Project writer
 * who is neither needs no management of the connection: the owner's live offer for that purpose stands in for it,
 * exactly for that purpose, the collection, the outputs it allows, its task cap and its expiry. Nothing else of the
 * owner's becomes theirs (its credential, recipe, settings and other rules), and nobody acts as the owner: the task is
 * the writer's own, recorded by one use naming them as the person responsible.
 *
 * - Setting a task up, changing it or turning it back on (`sourceWorkAuthority` then `ensureSourceWorkUse`): within the
 *   offer it proceeds and the use names this person from then on; a new task takes one of `max_tasks`, decided under
 *   the offer's lock. Outside it the caller asks the owner (`project_resource_request`, continued once approved) or
 *   refuses — an offer for Project topics never covers monitoring or rules.
 * - Every run (`admitSourceWorkRun`): the use still admitted (`checkGrantedRun`: offer live, unexpired, the person
 *   still covered and a writer, the Source unchanged) and covering the person the run is for. A refusal ends the use,
 *   so revoking, expiry, narrowing or leaving stops the next run without anyone else's authority.
 */
import type { ProjectResourceExceeded, ProjectResourceRequestProposalPayload } from "@rainver/protocol";
import { contentRowDecision } from "../access/contentRowAccess.js";
import { canWriteProject } from "../projects/access.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { assertSourceConnectionManageable } from "../sources/sourceConnectionAccess.js";
import { EXCEEDED_TEXT, checkGrantedRun, exceededBy, grantById, grantExpired, liveGrantOf, recordGrantEvent, recordGrantedRunStarted, reserveGrantedRun, resourceState, type GrantRow, type UseRow } from "./grantAuthority.js";

export type SourceWorkPurpose = "project_monitoring" | "processing_rule";
export const SOURCE_WORK_SUBJECT = { project_monitoring: "project_monitoring", processing_rule: "source_processing_rule" } as const;
type SubjectKind = (typeof SOURCE_WORK_SUBJECT)[SourceWorkPurpose];

export interface SourceWorkTarget { connectionId: string; channelId: string; ownerUserId: string; projectId: string | null }

export type SourceWorkAuthority =
  | { basis: "manager"; target: SourceWorkTarget }
  /** Within the offer (`use` null: no task of this subject on it yet), or on the owner's approval of this person's request. */
  | { basis: "grant"; target: SourceWorkTarget; grant: GrantRow | null; use: UseRow | null; approvedRequestId: string | null }
  | { basis: "outside"; target: SourceWorkTarget; grant: GrantRow | null; exceeded: ProjectResourceExceeded[]; generation: number };

/** A Project writer outside the Source owner's offer for this work: `source_grant_required`, naming what exceeded it. */
export class SourceGrantRequired extends HttpError {
  constructor(readonly exceeded: readonly string[], purpose: SourceWorkPurpose) {
    const what = purpose === "project_monitoring" ? "Project monitoring" : "processing rules";
    super(403, `This Source is another member's. Its owner has not offered it to this Project for ${what} as asked (${exceeded.map((code) => EXCEEDED_TEXT[code as ProjectResourceExceeded] ?? code).join("; ")}). They can offer it (Shared resources in the Project menu, or by asking the Agent in their own conversation); meanwhile nothing was changed.`,
      { code: "source_grant_required", exceeded });
  }
}

/** The connection a collection belongs to, with its owner and Project. */
export async function sourceWorkTarget(db: Queryable, spaceId: string, channelId: string): Promise<SourceWorkTarget | null> {
  const row = (await db.query<{ connection_id: string; owner_user_id: string; project_id: string | null }>(
    `SELECT sc.id AS connection_id,sc.owner_user_id,sc.project_id FROM source_channels ch JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id
      WHERE ch.id=$1 AND ch.space_id=$2 AND sc.deleted_at IS NULL`, [channelId, spaceId])).rows[0];
  return row ? { connectionId: row.connection_id, channelId, ownerUserId: row.owner_user_id, projectId: row.project_id } : null;
}

export async function activeSourceWorkUse(db: Queryable, subjectKind: SubjectKind, subjectId: string, connectionId: string, lock = false): Promise<UseRow | null> {
  return (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses WHERE subject_kind=$1 AND subject_id=$2 AND resource_id=$3 AND status='active'${lock ? " FOR UPDATE" : ""}`,
    [subjectKind, subjectId, connectionId])).rows[0] ?? null;
}

/**
 * Who may do this work as `identity` on the collection (see the module comment). `subjectId` names the existing task
 * (a monitoring, a rule), null for a new one. `approvedRequestId`: the owner just approved this person's request for it.
 * `projectId`: the Project the work is for — an offer covers only work for the Source's own Project. Throws the manager
 * check's own refusal for anyone who is not a full reader and writer of the Source's own Project.
 */
export async function sourceWorkAuthority(db: Queryable, identity: SpaceUserIdentity, input: {
  channelId: string; projectId?: string | null; purpose: SourceWorkPurpose; subjectId: string | null; outputs: readonly string[]; approvedRequestId?: string | null;
}): Promise<SourceWorkAuthority> {
  const target = await sourceWorkTarget(db, identity.spaceId, input.channelId);
  if (!target) throw new HttpError(404, "Source connection not found");
  let refusal: unknown;
  try {
    await assertSourceConnectionManageable(db, identity, target.connectionId);
    return { basis: "manager", target };
  } catch (error) {
    // Unreadable stays unknown; read but not managed may still be offered.
    if (!(error instanceof HttpError) || error.statusCode !== 403) throw error;
    refusal = error;
  }
  if (!target.projectId || (input.projectId && input.projectId !== target.projectId) || target.ownerUserId === identity.userId || !await canWriteProject(db, identity.spaceId, target.projectId, identity.userId)) throw refusal;
  if (await contentRowDecision(db, identity, "source_connection", target.connectionId, { includeOversight: false }) !== "full") throw refusal;
  const subjectKind = SOURCE_WORK_SUBJECT[input.purpose];
  const request = { requesterUserId: identity.userId, purpose: input.purpose, taskId: null, outputs: input.outputs, channelIds: [input.channelId] } as const;
  const use = input.subjectId ? await activeSourceWorkUse(db, subjectKind, input.subjectId, target.connectionId) : null;
  if (use) {
    const admitted = await checkGrantedRun(db, subjectKind, input.subjectId!, target.connectionId);
    if (admitted.ok) {
      // On the owner's approval of one person's request: that person, for what was approved.
      if (use.request_proposal_id && use.responsible_user_id === identity.userId && input.outputs.every((output) => (use.outputs ?? []).includes(output)))
        return { basis: "grant", target, grant: null, use, approvedRequestId: use.request_proposal_id };
      const grant = use.grant_id ? await grantById(db, identity.spaceId, use.grant_id) : null;
      const exceeded = await exceededBy(db, grant, { ...request, newTask: false });
      if (!exceeded.length) return { basis: "grant", target, grant, use, approvedRequestId: null };
    }
  }
  if (input.approvedRequestId) return { basis: "grant", target, grant: null, use: null, approvedRequestId: input.approvedRequestId };
  const grant = await liveGrantOf(db, { spaceId: identity.spaceId, projectId: target.projectId, kind: "source_connection", resourceId: target.connectionId });
  const exceeded = await exceededBy(db, grant, { ...request, newTask: true });
  const state = await resourceState(db, { spaceId: identity.spaceId, projectId: target.projectId, kind: "source_connection", resourceId: target.connectionId });
  if (grant && !exceeded.includes("no_grant") && (!state || !state.live || state.ownerUserId !== grant.owner_user_id || state.generation !== grant.resource_generation)) exceeded.push("no_grant");
  if (!exceeded.length) return { basis: "grant", target, grant, use: null, approvedRequestId: null };
  return { basis: "outside", target, grant, exceeded, generation: state?.generation ?? 0 };
}

/**
 * For a list read: whether `identity` may manage existing work of this purpose on the collection now without asking —
 * its manager, or a full reader and writer of the Source's own Project within the owner's live offer for these outputs
 * (an existing task holds its place, so `max_tasks` does not apply). Reads only: unlike `sourceWorkAuthority` it never
 * ends a use, so a list never changes anything.
 */
export async function sourceWorkManager(db: Queryable, identity: SpaceUserIdentity, channelId: string, purpose: SourceWorkPurpose): Promise<(outputs: readonly string[]) => Promise<boolean>> {
  const target = await sourceWorkTarget(db, identity.spaceId, channelId);
  if (!target) return async () => false;
  try {
    await assertSourceConnectionManageable(db, identity, target.connectionId);
    return async () => true;
  } catch (error) {
    if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error;
  }
  if (!target.projectId || target.ownerUserId === identity.userId || !await canWriteProject(db, identity.spaceId, target.projectId, identity.userId)
    || await contentRowDecision(db, identity, "source_connection", target.connectionId, { includeOversight: false }) !== "full") return async () => false;
  const grant = await liveGrantOf(db, { spaceId: identity.spaceId, projectId: target.projectId, kind: "source_connection", resourceId: target.connectionId });
  const state = await resourceState(db, { spaceId: identity.spaceId, projectId: target.projectId, kind: "source_connection", resourceId: target.connectionId });
  if (!grant || !state?.live || state.ownerUserId !== grant.owner_user_id || state.generation !== grant.resource_generation) return async () => false;
  return async (outputs) => !(await exceededBy(db, grant, { requesterUserId: identity.userId, purpose, taskId: null, outputs, channelIds: [channelId], newTask: false })).length;
}

/**
 * The task's use once it is set up, changed or turned back on by `responsibleUserId` (ADR 0039 §1–2), decided under the
 * offer's lock (`FOR UPDATE`, after which its status, scope and task cap are read again — the order a revocation takes):
 *
 * - A task already under the offer is re-read against it for this person and these outputs (`newTask` false: it holds
 *   its place); the use then names them and records exactly these outputs.
 * - A task the owner approved one person's request for stays on that approval only for that person and within what was
 *   approved. Anyone else taking it over, or more outputs, needs the offer itself: a new use within it supersedes the
 *   request's, so nobody runs on another person's approval.
 * - A new task takes one of `max_tasks` (one it replaces on the same offer holds its place), or stands on the owner's
 *   approval of this person's request, rechecked now (`approvedSourceWorkRequest`).
 *
 * A manager's own work has none. Throws `SourceGrantRequired` when the offer no longer covers it, and
 * `SourceWorkRequestChanged` when the approved request no longer holds.
 */
export async function ensureSourceWorkUse(db: Queryable, authority: SourceWorkAuthority, input: {
  spaceId: string; purpose: SourceWorkPurpose; subjectId: string; responsibleUserId: string; outputs: readonly string[];
}): Promise<UseRow | null> {
  if (authority.basis === "outside") throw new SourceGrantRequired(authority.exceeded, input.purpose);
  const subjectKind = SOURCE_WORK_SUBJECT[input.purpose];
  const { target } = authority;
  // A manager taking the task over runs it on their own authority: it is no longer under the offer (nor counts on it).
  if (authority.basis === "manager") {
    await supersedeUses(db, subjectKind, input.subjectId, target, input.spaceId, input.responsibleUserId);
    return null;
  }
  const outputs = [...new Set(input.outputs)].sort();
  const existing = authority.use;
  if (existing?.request_proposal_id && existing.request_proposal_id === authority.approvedRequestId) {
    // Still the person the owner approved, within what they approved (`sourceWorkAuthority` checked both).
    return existing;
  }
  if (existing && !existing.request_proposal_id) {
    const grant = existing.grant_id ? await grantById(db, input.spaceId, existing.grant_id, "update") : null;
    const exceeded = await exceededBy(db, grant, { requesterUserId: input.responsibleUserId, purpose: input.purpose, taskId: existing.board_task_id, outputs, channelIds: [target.channelId], newTask: false });
    if (exceeded.length) throw new SourceGrantRequired(exceeded, input.purpose);
    const current = (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses WHERE id=$1 FOR UPDATE`, [existing.id])).rows[0];
    if (!current || current.status !== "active") throw new SourceGrantRequired(["no_grant"], input.purpose);
    const sameOutputs = JSON.stringify([...(current.outputs ?? [])].sort()) === JSON.stringify(outputs);
    if (current.responsible_user_id === input.responsibleUserId && sameOutputs) return current;
    const updated = (await db.query<UseRow>(`UPDATE project_resource_grant_uses SET responsible_user_id=$2,outputs=$3::varchar[] WHERE id=$1 AND status='active' RETURNING *`,
      [current.id, input.responsibleUserId, outputs])).rows[0]!;
    await recordGrantEvent(db, { spaceId: input.spaceId, projectId: target.projectId!, grantId: current.grant_id, useId: current.id, actorUserId: input.responsibleUserId, event: "task_created",
      code: current.responsible_user_id !== input.responsibleUserId ? "responsible_changed" : "outputs_changed",
      detail: { previous_responsible_user_id: current.responsible_user_id, outputs } });
    return updated;
  }
  let grantId: string | null = null;
  let requestId: string | null = null;
  if (authority.approvedRequestId && !existing) {
    requestId = authority.approvedRequestId;
    grantId = (await approvedSourceWorkRequest(db, { spaceId: input.spaceId, requestId, requesterUserId: input.responsibleUserId, purpose: input.purpose, target })).grantId;
  } else {
    const grant = await liveGrantOf(db, { spaceId: input.spaceId, projectId: target.projectId!, kind: "source_connection", resourceId: target.connectionId, lock: "update" });
    // Replacing a request's use that already counts on this offer keeps its place; anything else is a new task.
    const replacing = !!existing && !!grant && existing.grant_id === grant.id;
    const exceeded = await exceededBy(db, grant, { requesterUserId: input.responsibleUserId, purpose: input.purpose, taskId: null, outputs, channelIds: [target.channelId], newTask: !replacing });
    if (exceeded.length || !grant) throw new SourceGrantRequired(exceeded.length ? exceeded : ["no_grant"], input.purpose);
    grantId = grant.id;
  }
  // One active use per task: an earlier one (another person's, or on a request) is superseded by this one.
  await supersedeUses(db, subjectKind, input.subjectId, target, input.spaceId, input.responsibleUserId);
  const use = (await db.query<UseRow>(`INSERT INTO project_resource_grant_uses (id,space_id,grant_id,project_id,owner_user_id,resource_kind,resource_id,purpose,subject_kind,subject_id,
      responsible_user_id,board_task_id,outputs,request_proposal_id,status,created_at)
    VALUES (gen_random_uuid()::text,$1,$2,$3,$4,'source_connection',$5,$6,$7,$8,$9,NULL,$10::varchar[],$11,'active',clock_timestamp()) RETURNING *`,
  [input.spaceId, grantId, target.projectId, target.ownerUserId, target.connectionId, input.purpose, subjectKind, input.subjectId, input.responsibleUserId,
    outputs, requestId])).rows[0]!;
  await recordGrantEvent(db, { spaceId: input.spaceId, projectId: target.projectId!, grantId, useId: use.id, actorUserId: input.responsibleUserId, event: "task_created" });
  return use;
}

/** The owner's approval of a request no longer holds for setting its task up now (409, `source_request_changed`). */
export class SourceWorkRequestChanged extends HttpError {
  constructor(readonly reason: string, detail: string) {
    super(409, `The Source owner's approval of this request no longer holds: ${detail} Nothing was set up; ask them again.`, { code: "source_request_changed", reason });
  }
}

/**
 * The owner's approval of one person's request for this work, rechecked when its task is actually set up (at once for a
 * rule, at the Project owner's later approval for a monitoring): the request is the owner's of this Source, approved
 * (`request_approved`) and not declined or expired, by this person, for this purpose, this Project and collection; the
 * Source is still theirs, live and at the requested generation; and the requester still an active writer. An approval
 * given on an offer (`request_approved.grant_id`) is an exception to that offer, so it lapses with it: revoked, ended or
 * expired, nothing is set up — while one given with no live offer stands on its own. Narrowing a live offer leaves an
 * approved request as approved (ADR 0039 §2). Returns the offer the use stands on (locked `FOR UPDATE`), or null.
 */
export async function approvedSourceWorkRequest(db: Queryable, input: {
  spaceId: string; requestId: string; requesterUserId: string; purpose: SourceWorkPurpose; target: SourceWorkTarget;
}): Promise<{ grantId: string | null }> {
  const { target } = input;
  const row = (await db.query<{ status: string; owner_user_id: string | null; payload_json: Record<string, unknown>; expired: boolean }>(
    `SELECT status,owner_user_id,payload_json,(expires_at IS NOT NULL AND expires_at<=now() AND status='pending') AS expired FROM proposals
      WHERE id=$1 AND space_id=$2 AND proposal_type='project_resource_request' FOR SHARE`, [input.requestId, input.spaceId])).rows[0];
  const payload = row?.payload_json as Partial<ProjectResourceRequestProposalPayload> | undefined;
  const operation = payload?.operation as { source_channel_id?: unknown } | undefined;
  if (!row || !payload || row.owner_user_id !== target.ownerUserId || payload.requested_by_user_id !== input.requesterUserId || payload.purpose !== input.purpose
    || payload.resource_kind !== "source_connection" || payload.resource_id !== target.connectionId || payload.project_id !== target.projectId
    || operation?.source_channel_id !== target.channelId) throw new SourceWorkRequestChanged("request_mismatch", "it was for another person, Source, collection or purpose.");
  if (!["pending", "accepted"].includes(row.status) || row.expired) throw new SourceWorkRequestChanged("request_not_approved", "it was declined, withdrawn or has expired.");
  const approved = (await db.query<{ grant_id: string | null }>(`SELECT grant_id FROM project_resource_grant_events WHERE event='request_approved' AND space_id=$1 AND detail->>'request_id'=$2
      ORDER BY created_at DESC LIMIT 1`, [input.spaceId, input.requestId])).rows[0];
  if (!approved) throw new SourceWorkRequestChanged("request_not_approved", "its owner has not approved it.");
  const state = await resourceState(db, { spaceId: input.spaceId, projectId: target.projectId!, kind: "source_connection", resourceId: target.connectionId, lock: true });
  if (!state || state.ownerUserId !== target.ownerUserId || !state.live || state.generation !== payload.resource_generation)
    throw new SourceWorkRequestChanged(state?.reason ?? "resource_changed", "the Source changed since it was approved.");
  if (!await canWriteProject(db, input.spaceId, target.projectId!, input.requesterUserId))
    throw new SourceWorkRequestChanged("member_left_project", "the person who asked no longer edits this Project.");
  if (!approved.grant_id) return { grantId: null };
  const grant = await grantById(db, input.spaceId, approved.grant_id, "update");
  if (!grant || grant.status !== "active" || grantExpired(grant))
    throw new SourceWorkRequestChanged(grant?.status === "active" ? "grant_expired" : "grant_ended", "the offer it was approved on has been revoked, has ended or has expired.");
  return { grantId: grant.id };
}

/** The offer's daily runs are all taken: the run waits until `retryAt` (not a refusal of the task). */
export class SourceGrantRunsReached extends HttpError {
  constructor(readonly retryAt: Date) {
    super(429, "The Source owner's daily runs for this Project are used up; the next run waits for the window.", { code: "grant_daily_runs_reached", retry_at: retryAt.toISOString() });
  }
}

async function supersedeUses(db: Queryable, subjectKind: SubjectKind, subjectId: string, target: SourceWorkTarget, spaceId: string, actorUserId: string): Promise<void> {
  const superseded = (await db.query<{ id: string; grant_id: string | null; project_id: string }>(`UPDATE project_resource_grant_uses SET status='ended',end_reason='superseded',ended_at=clock_timestamp()
      WHERE subject_kind=$1 AND subject_id=$2 AND resource_id=$3 AND status='active' RETURNING id,grant_id,project_id`, [subjectKind, subjectId, target.connectionId])).rows;
  for (const row of superseded) await recordGrantEvent(db, { spaceId, projectId: row.project_id, grantId: row.grant_id, useId: row.id, actorUserId, event: "task_ended", code: "superseded" });
}

/**
 * Whether a run of this task as `identity` may read the owner's Source now: a manager's, or its use still admitted and
 * covering this person (`checkGrantedRun` ends a use its offer no longer admits). Throws 403 otherwise. `start`: the run
 * actually starts here, so it takes and counts one of the offer's daily runs (serialized per offer), or throws
 * `SourceGrantRunsReached`.
 */
export async function admitSourceWorkRun(db: Queryable, identity: SpaceUserIdentity, input: { channelId: string; projectId?: string | null; purpose: SourceWorkPurpose; subjectId: string; outputs: readonly string[]; start?: boolean }): Promise<UseRow | null> {
  const authority = await sourceWorkAuthority(db, identity, input);
  if (authority.basis === "manager") return null;
  if (authority.basis === "grant" && authority.use) {
    if (input.start) {
      const reserved = await reserveGrantedRun(db, authority.use);
      if (!reserved.ok) throw new SourceGrantRunsReached(reserved.retryAt);
      await recordGrantedRunStarted(db, authority.use);
    }
    return authority.use;
  }
  throw new SourceGrantRequired(authority.basis === "outside" ? authority.exceeded : ["no_grant"], input.purpose);
}

const REQUEST_ACTION: Record<ProjectResourceRequestProposalPayload["operation"]["kind"], string> = {
  "project_monitoring.propose": "project.monitoring.propose", "project_monitoring.details": "project.monitoring.details.update",
  "project_monitoring.resume": "project.monitoring.state.update", "source_processing_rule.create": "source.processing.rule.create",
  "source_processing_rule.update": "source.processing.rule.update", "source_goal.bind": "source.goal.follow", "gmail_application_update.create": "source.gmail.application_updates.project_create",
  "gmail_application_update.change": "source.gmail.application_updates.project_change",
};

/**
 * The owner's request for work outside their offer: the frozen operation — a new task, or a change or resume of an
 * existing one at the version asked about — continued once if they approve it (`requests.ts`). Returns its id.
 */
export async function requestSourceWork(db: Queryable, authority: Extract<SourceWorkAuthority, { basis: "outside" }>, input: {
  spaceId: string; requesterUserId: string; purpose: SourceWorkPurpose; operation: ProjectResourceRequestProposalPayload["operation"];
  runId: string | null; agentId: string | null; key: string | null;
}): Promise<string> {
  const { createResourceRequest } = await import("./requests.js");
  return createResourceRequest(db, {
    spaceId: input.spaceId, ownerUserId: authority.target.ownerUserId, createdByRunId: input.runId, createdByAgentId: input.agentId, key: input.key,
    payload: { proposal_type: "project_resource_request", action_id: REQUEST_ACTION[input.operation.kind],
      project_id: authority.target.projectId!, resource_kind: "source_connection", resource_id: authority.target.connectionId, resource_generation: authority.generation,
      purpose: input.purpose, grant_id: authority.grant?.status === "active" ? authority.grant.id : null, requested_by_user_id: input.requesterUserId, board_task_id: null,
      exceeded: authority.exceeded, operation: input.operation },
  });
}

/**
 * A use's task ended (revoked, expired, narrowed, either person left): a rule on the Source is paused now unless a
 * command holds it (then that command, reading the offer under its lock afterwards, refuses), and a monitoring's next
 * collection is refused at its run check (`permission_changed`), so neither reads anything more of the owner's.
 */
export async function endSourceWorkTask(db: Queryable, use: Pick<UseRow, "subject_kind" | "subject_id" | "space_id">): Promise<void> {
  if (use.subject_kind !== "source_processing_rule") return;
  const free = (await db.query(`SELECT id FROM source_post_processing_rules WHERE id=$1 AND space_id=$2 AND status='active' FOR UPDATE SKIP LOCKED`, [use.subject_id, use.space_id])).rows.length;
  if (free) await db.query(`UPDATE source_post_processing_rules SET status='paused',updated_at=now() WHERE id=$1 AND space_id=$2`, [use.subject_id, use.space_id]);
}
