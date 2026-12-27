import { randomUUID } from "node:crypto";
import { canReadProject } from "../projects/access.js";
import type { Queryable } from "../routeUtils/common.js";
import { readableTaskIds } from "../tasks/releaseGate.js";
import {
  endUse, liveGrantOf, normalizeDraft, ProjectResourceNotFound, ProjectResourceRefusal, recordGrantEvent, resourceReasonText,
  resourceState, sameLiveGrant, type GrantDraft, type GrantRow, type ResourceState, type UseRow,
} from "./grantAuthority.js";

export * from "./grantAuthority.js";

/**
 * The owner offers the resource: checks they are an active Project reader who owns the live resource, then creates the
 * one live grant of this resource and Project, or changes it in place (a new revision; `expectedRevision` refuses an
 * edit drafted against an older one). A narrowed scope is applied to the tasks already set up under it at their next
 * run (each run is admitted against the grant as it is then); tasks no longer covered stop there.
 */
export async function saveGrant(db: Queryable, input: {
  spaceId: string; ownerUserId: string; draft: GrantDraft; grantId?: string | null; expectedRevision?: number | null; proposalId?: string | null;
  expectedGeneration?: number | null; createOnly?: boolean; execution: (state: ResourceState) => Promise<Record<string, unknown> | null>;
}): Promise<{ grant: GrantRow; created: boolean }> {
  const { spaceId, ownerUserId, draft } = input;
  if (!await canReadProject(db, spaceId, draft.projectId, ownerUserId)) throw new ProjectResourceNotFound();
  if (draft.kind === "gmail_mailbox") {
    const { lockGmailOwner } = await import("../sources/gmail/gmailOwnerLock.js");
    await lockGmailOwner(db, { spaceId, userId: ownerUserId });
  }
  const state = await resourceState(db, { spaceId, projectId: draft.projectId, kind: draft.kind, resourceId: draft.resourceId, lock: true });
  if (!state || state.ownerUserId !== ownerUserId) throw new ProjectResourceNotFound();
  if (!state.live) throw new ProjectResourceRefusal(409, state.reason ?? "resource_changed", `It cannot be offered: ${resourceReasonText(state.reason ?? "resource_changed")}.`);
  if (input.expectedGeneration != null && input.expectedGeneration !== state.generation)
    throw new ProjectResourceRefusal(409, "resource_changed", `It cannot be offered: ${resourceReasonText("resource_changed")}. Ask again.`);
  const scope = await normalizeDraft(db, spaceId, ownerUserId, draft, state.channels);
  const current = await liveGrantOf(db, { spaceId, projectId: draft.projectId, kind: draft.kind, resourceId: draft.resourceId, lock: "update" });
  // A retry of the same explicit settings save is a no-op. A pending card still conflicts
  // with any offer made after it was drafted, even if the two scopes match.
  if (input.createOnly && !input.proposalId && current && sameLiveGrant(current, state.generation, scope))
    return { grant: current, created: false };
  if ((input.createOnly || (input.proposalId && !input.grantId)) && current)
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

/**
 * A person's access to a Project ended (`endProjectDataConsents`): the grants they gave there end, and so do the tasks
 * they were responsible for under others' grants. Someone re-admitted later is offered nothing again until the owner
 * says so; joining never restores a grant.
 */
export async function endProjectResourceGrantsOf(db: Queryable, input: { spaceId?: string; projectId?: string; userId: string; endedByUserId: string }): Promise<void> {
  const grants = (await db.query<GrantRow>(`SELECT * FROM project_resource_grants WHERE owner_user_id=$1 AND status='active' AND ($2::varchar IS NULL OR space_id=$2)
      AND ($3::varchar IS NULL OR project_id=$3) ORDER BY id FOR UPDATE`, [input.userId, input.spaceId ?? null, input.projectId ?? null])).rows;
  for (const grant of grants) await endGrant(db, grant, "ended", "owner_left_project", input.endedByUserId);
  // A Project-owned Gmail rule is not its creator's (ADR 0040 §1): their leaving ends only their own rights; the rule keeps
  // running on its mailbox owner's offer. Their name stays on its use as history.
  const uses = (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses u WHERE u.responsible_user_id=$1 AND u.status='active' AND ($2::varchar IS NULL OR u.space_id=$2)
      AND ($3::varchar IS NULL OR u.project_id=$3)
      AND NOT (u.subject_kind='gmail_digest' AND EXISTS (SELECT 1 FROM gmail_digests d WHERE d.id=u.subject_id AND d.ownership='project'))
      ORDER BY u.id FOR UPDATE`, [input.userId, input.spaceId ?? null, input.projectId ?? null])).rows;
  if (uses.length) {
    const { endUseTask } = await import("./kinds.js");
    for (const use of uses) await endUse(db, use, "member_left_project", input.endedByUserId, endUseTask);
  }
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
