/**
 * Project resource grants (ADR 0039 §2; `.agent/architecture/PROJECTS.md`, "Project resource grants").
 *
 * A grant is a person's explicit offer of one of their own connected resources to one Project: their Gmail mailbox for
 * application updates (`gmail_mailbox`), or a Source of that Project they own (`source_connection`) for Project topics,
 * Project information monitoring and/or processing rules — each purpose named explicitly (`sourceWork.ts`).
 * Only that owner writes, changes or revokes it (the Project settings, or their own card drafted by
 * `project.resource_grant.propose`); Project membership never creates one, joining never widens one, and no other
 * grant, consent or delegation is changed by it.
 *
 * Within its scope a Project writer it covers sets up tasks on the resource without asking the owner again. Each task
 * is an ordinary task of its kind (a Gmail application update owned by the mailbox owner and running privately on
 * their mailbox, a Project topic's binding of the Source) plus one use row naming the person responsible for it; every
 * run of it is admitted here again (`checkGrantedRun`, and the daily cap at its actual start, `reserveGrantedRun`): the grant still live and unexpired, the resource still live at
 * the granted generation, the responsible person still a Project writer it covers, and the daily run cap. Outside the
 * scope nothing is created: the original request goes to the owner (`requests.ts`).
 *
 * Revoking, expiry, the owner leaving the Project or the resource changing ends it; its tasks end with it (their derived
 * per-task consents are revoked in the same transaction, so a Run in flight reads nothing more). A responsible person
 * who leaves ends their own tasks the same way.
 */
import { readableTaskIds } from "../tasks/releaseGate.js";
import { randomUUID } from "node:crypto";
import {
  GMAIL_APPLICATION_UPDATE_EFFECTS, PROJECT_RESOURCE_KIND_PURPOSES, ProjectResourceGrantLimitsSchema, type ProjectResourceExceeded, type ProjectResourceGrant,
  type ProjectResourceGrantLimits, type ProjectResourceKind, type ProjectResourcePurpose, type ProjectResourceReadScope,
} from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { canReadProject, canWriteProject, projectReaderIds } from "../projects/access.js";

export interface GrantRow {
  id: string; space_id: string; project_id: string; owner_user_id: string; resource_kind: ProjectResourceKind; resource_id: string;
  resource_generation: number; purposes: ProjectResourcePurpose[]; member_scope: "current" | "future" | "selected";
  member_user_ids: string[] | null; task_ids: string[] | null; read_scope: ProjectResourceReadScope; outputs: string[] | null;
  max_tasks: number | null; max_runs_per_day: number | null; execution: Record<string, unknown> | null; expires_at: string | Date | null;
  status: "active" | "revoked" | "expired" | "ended"; end_reason: string | null; ended_at: string | Date | null; proposal_id: string | null;
  revision: number; created_at: string | Date; updated_at: string | Date;
}

export interface UseRow {
  id: string; space_id: string; grant_id: string | null; project_id: string; owner_user_id: string; resource_kind: ProjectResourceKind;
  resource_id: string; purpose: ProjectResourcePurpose; subject_kind: "gmail_digest" | "source_goal" | "project_monitoring" | "source_processing_rule"; subject_id: string;
  responsible_user_id: string; board_task_id: string | null; outputs: string[] | null; request_proposal_id: string | null;
  status: "active" | "ended"; end_reason: string | null;
}

/** A refusal with a fixed public code (409, or 422 for an input that cannot work, 429 for a cap). */
export class ProjectResourceRefusal extends Error {
  constructor(readonly status: 409 | 422 | 429, readonly code: string, readonly detail: string) { super(code); }
}
/** Not visible to the caller: the hidden 404. */
export class ProjectResourceNotFound extends Error {}

const iso = (value: string | Date) => new Date(value).toISOString();
const isoOrNull = (value: string | Date | null) => value === null ? null : iso(value);
const DAY_MS = 86_400_000;
/** Standard Gmail application outputs when an offer leaves `outputs` null (ADR 0034 §5a: `item_progress` requires explicit approval). */
const DEFAULT_GMAIL_OUTPUTS: readonly string[] = GMAIL_APPLICATION_UPDATE_EFFECTS.filter((effect) => effect !== "item_progress");
export function effectiveGrantOutputs(grant: Pick<GrantRow, "resource_kind" | "outputs">): readonly string[] | null {
  return grant.outputs ?? (grant.resource_kind === "gmail_mailbox" ? DEFAULT_GMAIL_OUTPUTS : null);
}

// ---------------------------------------------------------------------------
// The resource itself: what each kind is, whose it is and whether it is live
// ---------------------------------------------------------------------------

export interface ResourceState {
  ownerUserId: string; generation: number; live: boolean; reason: string | null;
  /** The owner's label (a mailbox address is the owner's only); `publicLabel` is what the Project reads. */
  label: string; publicLabel: string;
  channels: { id: string; label: string }[];
}

/**
 * The resource as it is now, or null when it does not exist in this Space. `lock` takes it `FOR SHARE` (a revocation or
 * a disconnect takes it `FOR UPDATE`). A Source qualifies only while it is bound to this Project, active, shared with the
 * Space at full access and uses no credential: its collected items then already belong to the Project's readers, and
 * nothing a grant admits reads anything of the owner's beyond it.
 */
export async function resourceState(db: Queryable, input: { spaceId: string; projectId: string; kind: ProjectResourceKind; resourceId: string; lock?: boolean }): Promise<ResourceState | null> {
  const lock = input.lock ? " FOR SHARE" : "";
  if (input.kind === "gmail_mailbox") {
    const row = (await db.query<{ owner_user_id: string; status: string; agent_read_enabled: boolean; generation: number; mailbox_email: string }>(
      `SELECT owner_user_id,status,agent_read_enabled,generation,mailbox_email FROM gmail_connections WHERE id=$1 AND space_id=$2${lock}`,
      [input.resourceId, input.spaceId])).rows[0];
    if (!row) return null;
    const reason = row.status !== "active" ? "resource_disconnected" : !row.agent_read_enabled ? "resource_agent_read_off" : null;
    return { ownerUserId: row.owner_user_id, generation: row.generation, live: reason === null, reason,
      label: `Gmail (${row.mailbox_email})`.slice(0, 200), publicLabel: "Gmail mailbox", channels: [] };
  }
  const row = (await db.query<{ owner_user_id: string; project_id: string | null; status: string; visibility: string; access_level: string;
    credential_id: string | null; access_revision: number; name: string; deleted_at: string | null }>(
    `SELECT owner_user_id,project_id,status,visibility,access_level,credential_id,access_revision,name,deleted_at FROM source_connections WHERE id=$1 AND space_id=$2${lock}`,
    [input.resourceId, input.spaceId])).rows[0];
  if (!row || row.deleted_at) return null;
  const reason = row.project_id !== input.projectId ? "resource_other_project"
    : row.status !== "active" ? "resource_inactive"
    : row.visibility !== "space_shared" || row.access_level !== "full" ? "resource_not_shared"
    : row.credential_id ? "resource_credentialed" : null;
  const channels = (await db.query<{ id: string; name: string }>(
    `SELECT id,name FROM source_channels WHERE source_connection_id=$1 AND space_id=$2 AND status<>'archived' ORDER BY created_at,id LIMIT 50`,
    [input.resourceId, input.spaceId])).rows.map((c) => ({ id: c.id, label: c.name.slice(0, 200) }));
  return { ownerUserId: row.owner_user_id, generation: row.access_revision, live: reason === null, reason,
    label: row.name.slice(0, 200), publicLabel: row.name.slice(0, 200), channels };
}

const REASON_TEXT: Record<string, string> = {
  resource_disconnected: "the mailbox is not connected",
  resource_agent_read_off: "Agent reads are off for this mailbox (Connectors → Gmail)",
  resource_other_project: "the Source belongs to another Project or to none",
  resource_inactive: "the Source is not active",
  resource_not_shared: "only a Source shared with the Space at full access can be offered (its items are the Project's already)",
  resource_credentialed: "a Source that signs in with a credential cannot be offered",
  resource_changed: "the resource was reconnected or changed since it was offered",
};
export const resourceReasonText = (code: string) => REASON_TEXT[code] ?? code;

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export async function grantById(db: Queryable, spaceId: string, grantId: string, lock: "" | "share" | "update" = ""): Promise<GrantRow | null> {
  return (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE id=$1 AND space_id=$2${lock === "share" ? " FOR SHARE" : lock === "update" ? " FOR UPDATE" : ""}`,
    [grantId, spaceId])).rows[0] ?? null;
}

export async function liveGrantOf(db: Queryable, input: { spaceId: string; projectId: string; kind: ProjectResourceKind; resourceId: string; lock?: "share" | "update" }): Promise<GrantRow | null> {
  return (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE space_id=$1 AND project_id=$2 AND resource_kind=$3 AND resource_id=$4 AND status='active'
      ${input.lock === "share" ? "FOR SHARE" : input.lock === "update" ? "FOR UPDATE" : ""}`, [input.spaceId, input.projectId, input.kind, input.resourceId])).rows[0] ?? null;
}

export async function recordGrantEvent(db: Queryable, input: {
  spaceId: string; projectId: string; grantId: string | null; useId?: string | null; actorUserId: string | null; event: string; code?: string | null; detail?: Record<string, unknown>;
}): Promise<void> {
  await db.query(`INSERT INTO project_resource_grant_events (id,space_id,project_id,grant_id,use_id,actor_user_id,event,code,detail,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,clock_timestamp())`,
  [randomUUID(), input.spaceId, input.projectId, input.grantId, input.useId ?? null, input.actorUserId, input.event, input.code ?? null, input.detail ? JSON.stringify(input.detail) : null]);
}

export const grantExpired = (grant: Pick<GrantRow, "expires_at">, now = Date.now()) => grant.expires_at !== null && new Date(grant.expires_at).getTime() <= now;

/** The grant's tasks in use now (its active uses, excluding legacy uses whose Gmail digest already ended) and its admitted runs in the last 24 hours. */
export async function grantUsage(db: Queryable, grantId: string): Promise<{ tasks: number; runs: number }> {
  const row = (await db.query<{ tasks: string; runs: string }>(
    `SELECT (SELECT count(*) FROM project_resource_grant_uses u
              WHERE u.grant_id=$1 AND u.status='active'
                AND NOT (u.subject_kind='gmail_digest'
                         AND EXISTS (SELECT 1 FROM gmail_digests d WHERE d.id=u.subject_id AND d.space_id=u.space_id AND d.status='ended'))) AS tasks,
            (SELECT count(*) FROM project_resource_grant_events WHERE grant_id=$1 AND event='run_admitted' AND created_at>clock_timestamp()-interval '1 day') AS runs`,
    [grantId])).rows[0]!;
  return { tasks: Number(row.tasks), runs: Number(row.runs) };
}

/** Ends active grant uses for tasks that already ended in their own domain, preserving `board_task_id` and audit history. */
export async function endActiveUsesForSubjects(db: Queryable, input: {
  spaceId: string; subjectKind: UseRow["subject_kind"]; subjectIds: readonly string[]; reason: string; actorUserId: string | null;
}): Promise<number> {
  if (!input.subjectIds.length) return 0;
  const ended = (await db.query<Pick<UseRow, "id" | "space_id" | "project_id" | "grant_id">>(
    `UPDATE project_resource_grant_uses
        SET status='ended',end_reason=$4,ended_at=clock_timestamp()
      WHERE space_id=$1 AND subject_kind=$2 AND subject_id=ANY($3::varchar[]) AND status='active'
      RETURNING id,space_id,project_id,grant_id`,
    [input.spaceId, input.subjectKind, [...new Set(input.subjectIds)], input.reason])).rows;
  for (const use of ended) {
    await recordGrantEvent(db, {
      spaceId: use.space_id, projectId: use.project_id, grantId: use.grant_id, useId: use.id,
      actorUserId: input.actorUserId, event: "task_ended", code: input.reason,
    });
  }
  return ended.length;
}

/**
 * Releases legacy active `gmail_digest` uses on `grantId` whose digest already has `status='ended'`.
 * Active and paused digests are never released; `board_task_id` and audit history stay intact.
 */
export async function reapEndedGmailUses(db: Queryable, grantId: string): Promise<number> {
  const stale = (await db.query<Pick<UseRow, "id" | "space_id" | "project_id" | "grant_id"> & { digest_reason: string | null }>(
    `SELECT u.id,u.space_id,u.project_id,u.grant_id,d.last_error_code AS digest_reason
       FROM project_resource_grant_uses u
       JOIN gmail_digests d ON d.id=u.subject_id AND d.space_id=u.space_id
      WHERE u.grant_id=$1 AND u.status='active' AND u.subject_kind='gmail_digest' AND d.status='ended'
      ORDER BY u.id FOR UPDATE OF u`,
    [grantId])).rows;
  let count = 0;
  for (const row of stale) {
    const reason = row.digest_reason || "gmail_digest_consent_ended";
    const changed = (await db.query(
      `UPDATE project_resource_grant_uses SET status='ended',end_reason=$2,ended_at=clock_timestamp() WHERE id=$1 AND status='active'`,
      [row.id, reason])).rowCount;
    if (!changed) continue;
    count += 1;
    await recordGrantEvent(db, {
      spaceId: row.space_id, projectId: row.project_id, grantId: row.grant_id, useId: row.id,
      actorUserId: null, event: "task_ended", code: reason,
    });
  }
  return count;
}

// ---------------------------------------------------------------------------
// Who it covers, and whether a request is within it
// ---------------------------------------------------------------------------

/** The Project's writers now, other than `exceptUserId` (the snapshot a `current` grant names). */
export async function projectWriterIds(db: Queryable, spaceId: string, projectId: string, exceptUserId: string): Promise<string[]> {
  const writers: string[] = [];
  for (const id of await projectReaderIds(db, spaceId, projectId)) {
    if (id !== exceptUserId && await canWriteProject(db, spaceId, projectId, id)) writers.push(id);
  }
  return writers.sort();
}

/** Whether the grant names this person (never its owner, who uses their resource on their own). Write access is checked apart. */
export function grantNamesMember(grant: Pick<GrantRow, "member_scope" | "member_user_ids" | "owner_user_id">, userId: string): boolean {
  if (userId === grant.owner_user_id) return false;
  return grant.member_scope === "future" || (grant.member_user_ids ?? []).includes(userId);
}

export interface UseRequest {
  requesterUserId: string; purpose: ProjectResourcePurpose; taskId: string | null; outputs: readonly string[];
  /** Gmail: whether sent mail is covered too. Source: the collections it binds. */
  includeSent?: boolean; channelIds?: readonly string[];
  /** A new task (counted against `max_tasks`), not a run of an existing one. */
  newTask: boolean;
  /** The resource owner recovering a shared Project task under their own live Project offer. */
  allowOwner?: boolean;
}

/** What of a request is outside the grant (empty: within it). The requester's Project write access is the caller's check. */
export async function exceededBy(db: Queryable, grant: GrantRow | null, request: UseRequest): Promise<ProjectResourceExceeded[]> {
  if (!grant || grant.status !== "active") return ["no_grant"];
  const exceeded: ProjectResourceExceeded[] = [];
  if (grantExpired(grant)) exceeded.push("expired");
  if (!grant.purposes.includes(request.purpose)) exceeded.push("purpose");
  if (!(request.allowOwner && request.requesterUserId === grant.owner_user_id) && !grantNamesMember(grant, request.requesterUserId)) exceeded.push("member");
  if (grant.task_ids && (!request.taskId || !grant.task_ids.includes(request.taskId))) exceeded.push("task");
  const allowedOutputs = request.newTask ? effectiveGrantOutputs(grant) : grant.outputs;
  if (allowedOutputs && request.outputs.some((output) => !allowedOutputs.includes(output))) exceeded.push("output");
  if ((request.includeSent && grant.read_scope.mail === "inbox")
    || (request.channelIds && grant.read_scope.source_channel_ids && request.channelIds.some((id) => !grant.read_scope.source_channel_ids!.includes(id)))) exceeded.push("read_scope");
  if (request.newTask && grant.max_tasks !== null && (await grantUsage(db, grant.id)).tasks >= grant.max_tasks) exceeded.push("max_tasks");
  return exceeded;
}

export const EXCEEDED_TEXT: Record<ProjectResourceExceeded, string> = {
  no_grant: "its owner has not offered it to this Project",
  member: "the offer does not cover you",
  task: "the offer is limited to other Project Tasks",
  purpose: "the offer is for another purpose",
  output: "it would record more than the offer allows",
  read_scope: "it would read more than the offer allows",
  max_tasks: "the offer's task limit is reached",
  expired: "the offer has expired",
};

// ---------------------------------------------------------------------------
// DTO
// ---------------------------------------------------------------------------

export async function grantDto(db: Queryable, grant: GrantRow, viewerUserId: string): Promise<ProjectResourceGrant> {
  const [owner, state, usage, canWrite] = await Promise.all([
    db.query<{ display_name: string | null }>(`SELECT display_name FROM users WHERE id=$1`, [grant.owner_user_id]),
    resourceState(db, { spaceId: grant.space_id, projectId: grant.project_id, kind: grant.resource_kind, resourceId: grant.resource_id }),
    grantUsage(db, grant.id),
    canWriteProject(db, grant.space_id, grant.project_id, viewerUserId),
  ]);
  const mine = grant.owner_user_id === viewerUserId;
  // A Task named by the offer that this reader cannot read is counted, never shown (ids or titles).
  const readable = grant.task_ids ? await readableTaskIds(db, grant.space_id, viewerUserId, grant.task_ids, false) : null;
  const visibleTasks = grant.task_ids ? grant.task_ids.filter((taskId) => readable!.has(taskId)) : null;
  const hiddenTasks = grant.task_ids ? grant.task_ids.length - visibleTasks!.length : 0;
  let unavailable: string | null = null;
  if (grant.status !== "active") unavailable = `grant_${grant.status}`;
  else if (grantExpired(grant)) unavailable = "grant_expired";
  else if (!state || !state.live || state.generation !== grant.resource_generation) unavailable = state?.reason ?? "resource_changed";
  else if (mine) unavailable = "grant_own";
  else if (!canWrite) unavailable = "project_write_required";
  else if (!grantNamesMember(grant, viewerUserId)) unavailable = "member";
  else if (grant.max_tasks !== null && usage.tasks >= grant.max_tasks) unavailable = "max_tasks";
  const execution = grant.execution as { runtime_binding?: { agent_name?: string; model_label?: string } } | null;
  return {
    grant_id: grant.id, project_id: grant.project_id, owner_user_id: grant.owner_user_id, owner_name: owner.rows[0]?.display_name?.slice(0, 200) ?? null, mine,
    resource_kind: grant.resource_kind, resource_id: grant.resource_id,
    resource_label: (mine ? state?.label : state?.publicLabel) ?? (grant.resource_kind === "gmail_mailbox" ? "Gmail mailbox" : "Source"),
    purposes: grant.purposes, member_scope: grant.member_scope, member_user_ids: grant.member_user_ids, task_ids: visibleTasks, hidden_task_count: hiddenTasks,
    read_scope: grant.read_scope ?? {}, outputs: grant.outputs, max_tasks: grant.max_tasks, max_runs_per_day: grant.max_runs_per_day,
    expires_at: isoOrNull(grant.expires_at), status: grant.status === "active" && grantExpired(grant) ? "expired" : grant.status,
    end_reason: grant.status === "active" && grantExpired(grant) ? "grant_expired" : grant.end_reason, revision: grant.revision,
    created_at: iso(grant.created_at), updated_at: iso(grant.updated_at),
    can_use: unavailable === null, unavailable_reason: unavailable, tasks_in_use: usage.tasks, runs_last_day: usage.runs,
    execution_label: execution?.runtime_binding ? `${execution.runtime_binding.agent_name ?? ""} · ${execution.runtime_binding.model_label ?? ""}`.slice(0, 400) : null,
  };
}

// ---------------------------------------------------------------------------
// The owner's writes
// ---------------------------------------------------------------------------

export interface GrantDraft extends ProjectResourceGrantLimits { projectId: string; kind: ProjectResourceKind; resourceId: string }

/**
 * The owner's scope as stored: the purposes the kind allows, members (a `current` grant names the Project's writers now;
 * `future` names none and covers later writers too; `selected` only Project writers), Tasks of this Project, the kind's
 * read scope and outputs. Throws a 422 refusal for a scope that cannot work.
 */
export async function normalizeDraft(db: Queryable, spaceId: string, ownerUserId: string, draft: GrantDraft, channels: { id: string }[]): Promise<{
  purposes: ProjectResourcePurpose[]; member_scope: GrantRow["member_scope"]; member_user_ids: string[] | null; task_ids: string[] | null;
  read_scope: ProjectResourceReadScope; outputs: string[] | null; max_tasks: number | null; max_runs_per_day: number | null; expires_at: string | null;
}> {
  const { projectId: _project, kind: _kind, resourceId: _resource, ...given } = draft;
  const limits = ProjectResourceGrantLimitsSchema.parse(Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)));
  const allowed = PROJECT_RESOURCE_KIND_PURPOSES[draft.kind];
  const purposes = [...new Set(limits.purposes)].sort() as ProjectResourcePurpose[];
  if (purposes.some((purpose) => !allowed.includes(purpose)))
    throw new ProjectResourceRefusal(422, "project_resource_purpose_invalid", `This resource can only be offered for: ${allowed.join(", ")}.`);
  let members: string[] | null = null;
  if (limits.member_scope === "selected") {
    if (!limits.member_user_ids?.length) throw new ProjectResourceRefusal(422, "project_resource_members_required", "Name the Project writers it covers (member_user_ids).");
    members = [...new Set(limits.member_user_ids)].sort();
    for (const id of members) {
      if (id === ownerUserId || !await canWriteProject(db, spaceId, draft.projectId, id))
        throw new ProjectResourceRefusal(422, "project_resource_member_invalid", "Only other people who can edit this Project can be named.");
    }
  } else if (limits.member_user_ids?.length) {
    throw new ProjectResourceRefusal(422, "project_resource_members_invalid", "member_user_ids goes only with member_scope selected.");
  } else if (limits.member_scope === "current") {
    members = await projectWriterIds(db, spaceId, draft.projectId, ownerUserId);
  }
  let tasks: string[] | null = null;
  if (limits.task_ids?.length) {
    tasks = [...new Set(limits.task_ids)].sort();
    const found = (await db.query<{ id: string }>(`SELECT id FROM tasks WHERE space_id=$1 AND project_id=$2 AND id=ANY($3::varchar[])`, [spaceId, draft.projectId, tasks])).rows;
    // Only Tasks the owner reads: an id they cannot see is refused like one that is not there.
    const readable = await readableTaskIds(db, spaceId, ownerUserId, tasks, false);
    if (found.length !== tasks.length || tasks.some((taskId) => !readable.has(taskId)))
      throw new ProjectResourceRefusal(422, "project_resource_task_invalid", "Every Task named must be a Task of this Project that you can read.");
  }
  const read = limits.read_scope ?? {};
  if (draft.kind === "gmail_mailbox" && read.source_channel_ids) throw new ProjectResourceRefusal(422, "project_resource_read_scope_invalid", "A mailbox has no Source collections.");
  if (draft.kind === "source_connection") {
    if (read.mail) throw new ProjectResourceRefusal(422, "project_resource_read_scope_invalid", "A Source has no mail scope.");
    if (read.source_channel_ids && read.source_channel_ids.some((id) => !channels.some((c) => c.id === id)))
      throw new ProjectResourceRefusal(422, "project_resource_read_scope_invalid", "Every collection named must be one of this Source's.");
  }
  let outputs: string[] | null = null;
  if (limits.outputs?.length) {
    const { GMAIL_APPLICATION_UPDATE_EFFECTS, PROJECT_SOURCE_PURPOSE_OUTPUTS } = await import("@rainver/protocol");
    // A Source's outputs are those of the purposes it is offered for (a topic's items, a monitoring's recommendations, a rule's actions).
    const vocabulary: readonly string[] = draft.kind === "gmail_mailbox" ? GMAIL_APPLICATION_UPDATE_EFFECTS
      : purposes.flatMap((purpose) => PROJECT_SOURCE_PURPOSE_OUTPUTS[purpose as keyof typeof PROJECT_SOURCE_PURPOSE_OUTPUTS] ?? []);
    outputs = [...new Set(limits.outputs)].sort();
    if (outputs.some((o) => !vocabulary.includes(o))) throw new ProjectResourceRefusal(422, "project_resource_output_invalid", `Outputs must be among: ${vocabulary.join(", ")}.`);
  }
  if (limits.expires_at && Date.parse(limits.expires_at) <= Date.now()) throw new ProjectResourceRefusal(422, "project_resource_expiry_invalid", "The expiry must be in the future.");
  const readScope: ProjectResourceReadScope = {
    ...(read.mail ? { mail: read.mail } : {}),
    ...(read.source_channel_ids ? { source_channel_ids: [...new Set(read.source_channel_ids)].sort() } : {}),
  };
  return { purposes, member_scope: limits.member_scope, member_user_ids: members, task_ids: tasks, read_scope: readScope, outputs,
    max_tasks: limits.max_tasks ?? null, max_runs_per_day: limits.max_runs_per_day ?? null, expires_at: limits.expires_at ? new Date(limits.expires_at).toISOString() : null };
}
export type NormalizedScope = Awaited<ReturnType<typeof normalizeDraft>>;

/**
 * The owner offers the resource: checks they are an active Project reader who owns the live resource, then creates the
 * one live grant of this resource and Project, or changes it in place (a new revision; `expectedRevision` refuses an
 * edit drafted against an older one). A narrowed scope is applied to the tasks already set up under it at their next
 * run (each run is admitted against the grant as it is then); tasks no longer covered stop there.
 */
export async function saveGrant(db: Queryable, input: {
  spaceId: string; ownerUserId: string; draft: GrantDraft; grantId?: string | null; expectedRevision?: number | null; proposalId?: string | null;
  expectedGeneration?: number | null; execution: (state: ResourceState) => Promise<Record<string, unknown> | null>;
}): Promise<{ grant: GrantRow; created: boolean }> {
  const { spaceId, ownerUserId, draft } = input;
  if (!await canReadProject(db, spaceId, draft.projectId, ownerUserId)) throw new ProjectResourceNotFound();
  if (draft.kind === "gmail_mailbox") {
    const { lockGmailOwner } = await import("../sources/gmail/gmailConnections.js");
    await lockGmailOwner(db, { spaceId, userId: ownerUserId });
  }
  const state = await resourceState(db, { spaceId, projectId: draft.projectId, kind: draft.kind, resourceId: draft.resourceId, lock: true });
  if (!state || state.ownerUserId !== ownerUserId) throw new ProjectResourceNotFound();
  if (!state.live) throw new ProjectResourceRefusal(409, state.reason ?? "resource_changed", `It cannot be offered: ${resourceReasonText(state.reason ?? "resource_changed")}.`);
  if (input.expectedGeneration != null && input.expectedGeneration !== state.generation)
    throw new ProjectResourceRefusal(409, "resource_changed", `It cannot be offered: ${resourceReasonText("resource_changed")}. Ask again.`);
  const scope = await normalizeDraft(db, spaceId, ownerUserId, draft, state.channels);
  const current = await liveGrantOf(db, { spaceId, projectId: draft.projectId, kind: draft.kind, resourceId: draft.resourceId, lock: "update" });
  // A new offer card cannot replace a narrower offer made while it was awaiting approval.
  if (input.proposalId && !input.grantId && current)
    throw new ProjectResourceRefusal(409, "project_resource_grant_changed", "An offer was made since this card was drafted. Review it in Shared resources.");
  if (input.grantId && current?.id !== input.grantId)
    throw new ProjectResourceRefusal(409, "project_resource_grant_changed", "That offer was revoked or replaced since. Reload and try again.");
  if (current && input.expectedRevision != null && current.revision !== input.expectedRevision)
    throw new ProjectResourceRefusal(409, "project_resource_grant_changed", "That offer was changed since. Reload and try again.");
  // Tasks the current offer names that the owner can no longer read stay named: the owner never saw them on the form,
  // and dropping them could only turn a Task-limited offer into one for any of the Project's work.
  if (current?.task_ids?.length) {
    const readable = await readableTaskIds(db, spaceId, ownerUserId, current.task_ids, false);
    const kept = current.task_ids.filter((taskId) => !readable.has(taskId));
    if (kept.length) scope.task_ids = [...new Set([...(scope.task_ids ?? []), ...kept])].sort();
  }
  const execution = await input.execution(state);
  const values = [scope.purposes, scope.member_scope, scope.member_user_ids, scope.task_ids, JSON.stringify(scope.read_scope), scope.outputs,
    scope.max_tasks, scope.max_runs_per_day, scope.expires_at];
  if (current) {
    // Its resource was reconnected since: the earlier offer admits nothing more, and this one is the new offer.
    const regenerated = current.resource_generation !== state.generation;
    const grant = (await db.query<GrantRow>(`UPDATE project_resource_grants SET purposes=$2::varchar[],member_scope=$3,member_user_ids=$4::varchar[],task_ids=$5::varchar[],
        read_scope=$6::jsonb,outputs=$7::varchar[],max_tasks=$8,max_runs_per_day=$9,expires_at=$10,resource_generation=$11,
        execution=COALESCE($12::jsonb,execution),proposal_id=COALESCE($13,proposal_id),revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
    [current.id, ...values, state.generation, execution ? JSON.stringify(execution) : null, input.proposalId ?? null])).rows[0]!;
    await recordGrantEvent(db, { spaceId, projectId: draft.projectId, grantId: grant.id, actorUserId: ownerUserId, event: "updated", code: regenerated ? "resource_reconnected" : null });
    const { applyGrantScopeToTasks } = await import("./kinds.js");
    await applyGrantScopeToTasks(db, grant);
    return { grant, created: false };
  }
  const grant = (await db.query<GrantRow>(`INSERT INTO project_resource_grants (id,space_id,project_id,owner_user_id,resource_kind,resource_id,resource_generation,
      purposes,member_scope,member_user_ids,task_ids,read_scope,outputs,max_tasks,max_runs_per_day,expires_at,execution,status,proposal_id,revision,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::varchar[],$9,$10::varchar[],$11::varchar[],$12::jsonb,$13::varchar[],$14,$15,$16,$17::jsonb,'active',$18,0,clock_timestamp(),clock_timestamp()) RETURNING *`,
  [randomUUID(), spaceId, draft.projectId, ownerUserId, draft.kind, draft.resourceId, state.generation, ...values, execution ? JSON.stringify(execution) : null, input.proposalId ?? null])).rows[0]!;
  await recordGrantEvent(db, { spaceId, projectId: draft.projectId, grantId: grant.id, actorUserId: ownerUserId, event: "granted" });
  return { grant, created: true };
}

/**
 * Ends one grant (`revoked` by its owner, `expired`, or `ended` with the resource or the owner's access) and every task set
 * up under it, in this transaction. Returns how many tasks ended.
 */
export async function endGrant(db: Queryable, grant: GrantRow, status: "revoked" | "expired" | "ended", reason: string, actorUserId: string | null): Promise<number> {
  const ended = (await db.query(`UPDATE project_resource_grants SET status=$2,end_reason=$3,ended_at=clock_timestamp(),ended_by_user_id=$4,updated_at=clock_timestamp()
    WHERE id=$1 AND status='active'`, [grant.id, status, reason, actorUserId])).rowCount;
  if (!ended) return 0;
  await recordGrantEvent(db, { spaceId: grant.space_id, projectId: grant.project_id, grantId: grant.id, actorUserId, event: status === "revoked" ? "revoked" : status === "expired" ? "expired" : "ended", code: reason });
  const uses = (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses WHERE grant_id=$1 AND status='active' ORDER BY id FOR UPDATE`, [grant.id])).rows;
  const { endUseTask } = await import("./kinds.js");
  for (const use of uses) await endUse(db, use, reason, actorUserId, endUseTask);
  return uses.length;
}

export async function endUse(db: Queryable, use: UseRow, reason: string, actorUserId: string | null,
  endTask: (db: Queryable, use: UseRow, reason: string) => Promise<void>): Promise<void> {
  const changed = (await db.query(`UPDATE project_resource_grant_uses SET status='ended',end_reason=$2,ended_at=clock_timestamp() WHERE id=$1 AND status='active'`, [use.id, reason])).rowCount;
  if (!changed) return;
  await endTask(db, use, reason);
  await recordGrantEvent(db, { spaceId: use.space_id, projectId: use.project_id, grantId: use.grant_id, useId: use.id, actorUserId, event: "task_ended", code: reason });
}

/**
 * A person's access to a Project ended (`endProjectDataConsents`): the grants they gave there end, and so do the tasks
 * they were responsible for under others' grants. Someone re-admitted later is offered nothing again until the owner
 * says so; joining never restores a grant.
 */
export async function endProjectResourceGrantsOf(db: Queryable, input: { spaceId?: string; projectId?: string; userId: string; endedByUserId: string }): Promise<void> {
  const grants = (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE owner_user_id=$1 AND status='active' AND ($2::varchar IS NULL OR space_id=$2)
      AND ($3::varchar IS NULL OR project_id=$3) ORDER BY id FOR UPDATE`, [input.userId, input.spaceId ?? null, input.projectId ?? null])).rows;
  for (const grant of grants) await endGrant(db, grant, "ended", "owner_left_project", input.endedByUserId);
  const uses = (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses WHERE responsible_user_id=$1 AND status='active' AND ($2::varchar IS NULL OR space_id=$2)
      AND ($3::varchar IS NULL OR project_id=$3) ORDER BY id FOR UPDATE`, [input.userId, input.spaceId ?? null, input.projectId ?? null])).rows;
  if (uses.length) {
    const { endUseTask } = await import("./kinds.js");
    for (const use of uses) await endUse(db, use, "member_left_project", input.endedByUserId, endUseTask);
  }
}

// ---------------------------------------------------------------------------
// Every run of a task set up under a grant
// ---------------------------------------------------------------------------

export type RunAdmission = { ok: true; use: UseRow | null } | { ok: false; use: UseRow; code: string; permanent: boolean; retryAt: Date | null };

/**
 * Whether a task set up under a grant (`subjectKind`, `subjectId`) may still run at all, checked before anything about
 * the run itself (its mail, its window, its conversation) is looked at: the use still active, its grant (when it stands
 * on one) still active, unexpired and on the resource at the granted generation, its responsible person still a Project
 * writer the grant covers (or whose request the owner approved). Counts nothing: the daily run cap is checked and a run
 * counted only when one actually starts (`reserveGrantedRun`, `recordGrantedRunStarted`).
 *
 * The use is locked `FOR SHARE`; the grant is read unlocked, so a revocation never waits on a run start nor the other way
 * round: one that commits first is seen by the other, and a run admitted just before a revocation reads nothing more once
 * it commits (the task's own consent or binding ends with it). A refusal is recorded (`run_refused`, with its code) and
 * ends the use; the caller ends its task under its own locks. A task without a use is its owner's own and is not
 * concerned (`{ok: true, use: null}`).
 */
export async function checkGrantedRun(db: Queryable, subjectKind: UseRow["subject_kind"], subjectId: string, resourceId?: string): Promise<RunAdmission> {
  // The live use when there is one; otherwise the latest ended one (a task whose use ended does not run).
  const use = (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses WHERE subject_kind=$1 AND subject_id=$2 AND ($3::varchar IS NULL OR resource_id=$3)
      ORDER BY (status='active') DESC,created_at DESC,id LIMIT 1 FOR SHARE`,
    [subjectKind, subjectId, resourceId ?? null])).rows[0];
  if (!use) return { ok: true, use: null };
  const refuse = async (code: string): Promise<RunAdmission> => {
    await recordGrantEvent(db, { spaceId: use.space_id, projectId: use.project_id, grantId: use.grant_id, useId: use.id, actorUserId: null, event: "run_refused", code });
    await endUse(db, use, code, null, async () => {});
    return { ok: false, use, code, permanent: true, retryAt: null };
  };
  if (use.status !== "active") return { ok: false, use, code: use.end_reason ?? "use_ended", permanent: true, retryAt: null };
  const grant = use.grant_id ? await grantById(db, use.space_id, use.grant_id) : null;
  // Expiry ends the whole grant in the sweep (`expireDueProjectResourceGrants`); here only this task stops.
  if (grant && grant.status === "active" && grantExpired(grant)) return refuse("grant_expired");
  if (use.grant_id && !use.request_proposal_id) {
    if (!grant || grant.status !== "active") return refuse("grant_ended");
    if (use.responsible_user_id !== grant.owner_user_id && !grantNamesMember(grant, use.responsible_user_id)) return refuse("member_not_covered");
    if (grant.task_ids && (!use.board_task_id || !grant.task_ids.includes(use.board_task_id))) return refuse("task_not_covered");
  }
  const state = await resourceState(db, { spaceId: use.space_id, projectId: use.project_id, kind: use.resource_kind, resourceId: use.resource_id });
  if (!state || !state.live || state.ownerUserId !== use.owner_user_id || (grant && grant.status === "active" && state.generation !== grant.resource_generation))
    return refuse(state?.reason ?? "resource_changed");
  if (!await canWriteProject(db, use.space_id, use.project_id, use.responsible_user_id)) return refuse("member_left_project");
  return { ok: true, use };
}

/**
 * The grant's daily run cap, checked once everything else about a run holds and just before it starts. Starts under one
 * grant are serialized from here to their commit (a transaction advisory lock on the grant), so two tasks starting at
 * once never both take the last run of the day. A refusal is recorded (`run_refused`) and is not permanent: the task
 * waits until the oldest counted run of the last day falls out of the window. A use on no live grant (an approved
 * request whose grant has since gone) has no cap.
 */
export async function reserveGrantedRun(db: Queryable, use: UseRow): Promise<{ ok: true } | { ok: false; code: string; retryAt: Date }> {
  const grant = use.grant_id ? await grantById(db, use.space_id, use.grant_id) : null;
  return reserveGrantRun(db, grant, use.id);
}

/** One of the grant's daily runs for a read of the resource (a task's run, or a read outside any task), serialized per grant. */
async function reserveGrantRun(db: Queryable, grant: GrantRow | null, useId: string | null): Promise<{ ok: true } | { ok: false; code: string; retryAt: Date }> {
  if (!grant || grant.status !== "active" || grant.max_runs_per_day === null) return { ok: true };
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('project_resource_grant_runs:' || $1, 0))`, [grant.id]);
  const counted = (await db.query<{ oldest: string | null; count: string }>(
    `SELECT min(created_at)::text AS oldest,count(*) AS count FROM project_resource_grant_events
      WHERE grant_id=$1 AND event='run_admitted' AND created_at>clock_timestamp()-interval '1 day'`, [grant.id])).rows[0]!;
  if (Number(counted.count) < grant.max_runs_per_day) return { ok: true };
  await recordGrantEvent(db, { spaceId: grant.space_id, projectId: grant.project_id, grantId: grant.id, useId, actorUserId: null, event: "run_refused", code: "grant_daily_runs_reached" });
  return { ok: false, code: "grant_daily_runs_reached", retryAt: new Date(Date.parse(counted.oldest!) + DAY_MS) };
}

/**
 * A read of a granted resource by a Project writer before any task of theirs uses it — a preview or the planning
 * Agent's inspection (`code` names which): it takes and counts one of the grant's daily runs exactly as a task's run
 * does, so trying a plan never reads past the owner's cap. The caller has already checked the grant covers them.
 */
export async function reserveGrantedRead(db: Queryable, grant: GrantRow, actorUserId: string, code: string): Promise<{ ok: true } | { ok: false; code: string; retryAt: Date }> {
  const reserved = await reserveGrantRun(db, grant, null);
  if (reserved.ok) await recordGrantEvent(db, { spaceId: grant.space_id, projectId: grant.project_id, grantId: grant.id, useId: null, actorUserId, event: "run_admitted", code });
  return reserved;
}

/** A run of a task under a grant actually started (in the transaction that started it): what the daily cap counts. */
export async function recordGrantedRunStarted(db: Queryable, use: UseRow): Promise<void> {
  await recordGrantEvent(db, { spaceId: use.space_id, projectId: use.project_id, grantId: use.grant_id, useId: use.id, actorUserId: null, event: "run_admitted" });
}

/**
 * Grants whose expiry passed, ended with their tasks — of one Project (a list read), or any (the Sources heartbeat),
 * each in its own savepoint-free statement order: grant `FOR UPDATE SKIP LOCKED`, then its uses and tasks.
 */
export async function expireDueProjectResourceGrants(db: Queryable, scope: { spaceId: string; projectId: string } | null = null, limit = 50): Promise<number> {
  const due = (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE status='active' AND expires_at<=clock_timestamp()
      AND ($1::varchar IS NULL OR (space_id=$1 AND project_id=$2)) ORDER BY expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED`,
  [scope?.spaceId ?? null, scope?.projectId ?? null, limit])).rows;
  for (const grant of due) await endGrant(db, grant, "expired", "grant_expired", null);
  return due.length;
}
