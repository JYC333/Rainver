/**
 * A Project topic (Source goal) of one Project writer that binds a Source another member offered to the Project
 * (`source_connection` grant, purpose `project_topic`; ADR 0039 §2, `projectResources/`). The topic stays the writer's
 * own: its Agent, budget and schedule are theirs; the Source stays its owner's (only a Source shared with the Space at
 * full access and without a credential can be offered, so its collected items already belong to the Project's readers).
 * The grant stands in for exactly one thing — the Source owner's management of the Source's binding to the topic — and
 * nothing of the owner's is used to collect: no credential, Agent or budget of theirs.
 *
 * - Setup (catalog, preflight, preview): the live grant must cover the topic's owner — a Project writer it names, for
 *   Project topics, the collection within its read scope, under its task cap, unexpired, the Source at the granted
 *   generation (`grantedGoalSourceAdmits`).
 * - Activation creates one use per topic and offered Source (`ensureGrantedGoalUse`, `subject_kind` `source_goal`),
 *   naming the topic's owner as the person responsible; a topic may bind Sources of several owners.
 * - Every collection is admitted again (`grantedGoalSourceAdmits` through `requireGoalSource`), and the grant's daily
 *   run cap is taken just before the Source is actually read (`reserveGrantedGoalCollection`).
 * - Outside the grant's scope a follow is not refused but asked of the Source's owner (`requestGrantedSourcesBeyondScope`);
 *   their approval creates the use for exactly that topic, plan and collections, and continues that same follow
 *   (`continueApprovedGoalSourceRequest`) — the topic's owner never acts as the Source's owner, nor the other way round.
 * - Revoking, expiry, a narrowed scope, either person leaving or the Source changing ends the use; its bindings of the
 *   Source pause (`endGrantedGoalSource`), so nothing more is collected from it.
 */
import { randomUUID } from "node:crypto";
import { SourceGoalPlanSchema, type ProjectResourceExceeded, type ProjectResourceRequestProposalPayload, type SourceGoalBindingSpec } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { HttpError, withDbTransaction, type Pool, type Queryable } from "../../routeUtils/common.js";
import { canWriteProject } from "../../projects/access.js";
import type { GrantRow, UseRow } from "../../projectResources/grants.js";
import { sourceGoalError } from "./dispatchError.js";

type GoalRef = { id: string; space_id: string; owner_user_id: string; project_id: string | null };
type SourceRef = { id: string; owner_user_id: string; project_id: string | null };

/** Refusal of a Source outside an offer (code `source_grant_required`, the exceeded parts in `exceeded`). */
function grantRequired(exceeded: readonly string[]): HttpError {
  return new HttpError(403, "source_grant_required", { error: "source_grant_required", message: "source_grant_required", exceeded });
}

/** The topic's active use of this offered Source, if any. */
export async function activeGoalUse(db: Queryable, goalId: string, connectionId: string, lock = false): Promise<UseRow | null> {
  return (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses WHERE subject_kind='source_goal' AND subject_id=$1 AND resource_id=$2 AND status='active'${lock ? " FOR SHARE" : ""}`,
    [goalId, connectionId])).rows[0] ?? null;
}

/** The collections an approved request covers (its frozen operation), or null for a use within a grant. */
async function approvedChannels(db: Queryable, use: UseRow): Promise<string[] | null> {
  if (!use.request_proposal_id) return null;
  const payload = (await db.query<{ payload_json: ProjectResourceRequestProposalPayload }>(`SELECT payload_json FROM proposals WHERE id=$1 AND space_id=$2`,
    [use.request_proposal_id, use.space_id])).rows[0]?.payload_json;
  return payload?.operation.kind === "source_goal.bind" ? payload.operation.source_channel_ids : [];
}

/** What of binding this collection to the topic is outside the live grant (empty: within it, no use yet). */
async function exceededForGoal(db: Queryable, goal: GoalRef, source: SourceRef, channelIds: readonly string[], lock?: "update"): Promise<{ grant: GrantRow | null; exceeded: ProjectResourceExceeded[] }> {
  const { exceededBy, liveGrantOf, resourceState } = await import("../../projectResources/grants.js");
  const grant = await liveGrantOf(db, { spaceId: goal.space_id, projectId: goal.project_id!, kind: "source_connection", resourceId: source.id, lock });
  const exceeded = await exceededBy(db, grant, { requesterUserId: goal.owner_user_id, purpose: "project_topic", taskId: null, outputs: ["project_items"], channelIds, newTask: true });
  if (grant && !exceeded.includes("no_grant")) {
    const state = await resourceState(db, { spaceId: goal.space_id, projectId: goal.project_id!, kind: "source_connection", resourceId: source.id });
    if (!state || !state.live || state.ownerUserId !== grant.owner_user_id || state.generation !== grant.resource_generation) exceeded.push("no_grant");
  }
  return { grant, exceeded };
}

/**
 * Whether the topic may use another member's Source for this collection now (`requireGoalSource`, for a Source whose
 * owner is not the topic's). The Source must be of the topic's Project, the topic's owner still a writer of it. With a
 * use: the use (and the grant it stands on) must still admit it (`checkGrantedRun`; a refusal ends the use and pauses its
 * bindings), the collection within what it covers. Without one (setup, a preview, before activation): the live grant
 * must cover the topic for this collection. Throws a 403 (`source_grant_ended`, `source_grant_required`).
 */
export async function grantedGoalSourceAdmits(db: Queryable, goal: GoalRef, source: SourceRef, spec: Pick<SourceGoalBindingSpec, "source_channel_id">): Promise<void> {
  if (!goal.project_id || source.project_id !== goal.project_id) throw new HttpError(403, "Source context/owner mismatch");
  if (!await canWriteProject(db, goal.space_id, goal.project_id, goal.owner_user_id)) throw sourceGoalError(403, "source_grant_ended");
  const use = await activeGoalUse(db, goal.id, source.id);
  if (use) {
    const { checkGrantedRun, grantById } = await import("../../projectResources/grants.js");
    const admitted = await checkGrantedRun(db, "source_goal", goal.id, source.id);
    if (!admitted.ok) { await endGrantedGoalSource(db, { subject_id: goal.id, resource_id: source.id, space_id: goal.space_id }); throw sourceGoalError(403, "source_grant_ended"); }
    const channels = use.request_proposal_id ? await approvedChannels(db, use)
      : (use.grant_id ? (await grantById(db, use.space_id, use.grant_id))?.read_scope.source_channel_ids ?? null : null);
    if (channels && !channels.includes(spec.source_channel_id)) throw grantRequired(["read_scope"]);
    return;
  }
  const { exceeded } = await exceededForGoal(db, goal, source, [spec.source_channel_id]);
  if (exceeded.length) throw grantRequired(exceeded);
}

/**
 * Activation of a plan binding another member's Source (in the activating transaction, the goal locked): the topic's
 * use of it — the existing active one, or a new one within the live grant (`task_created`). Outside the grant nothing is
 * bound (`source_grant_required`): the follow asks the Source's owner first.
 */
export async function ensureGrantedGoalUse(db: Queryable, goal: GoalRef, source: SourceRef, channelIds: readonly string[]): Promise<UseRow> {
  const existing = await activeGoalUse(db, goal.id, source.id, true);
  if (existing) return existing;
  // The offer is locked first (its revocation and a narrowed scope take it `FOR UPDATE` too) and its scope and task cap
  // are read under that lock, so topics activating at once never both take its last task.
  const { grant, exceeded } = await exceededForGoal(db, goal, source, channelIds, "update");
  if (exceeded.length || !grant) throw grantRequired(exceeded.length ? exceeded : ["no_grant"]);
  const { recordGrantEvent } = await import("../../projectResources/grants.js");
  return insertGoalUse(db, goal, source, grant.id, null, recordGrantEvent);
}

async function insertGoalUse(db: Queryable, goal: GoalRef, source: SourceRef, grantId: string | null, requestId: string | null,
  record: typeof import("../../projectResources/grants.js").recordGrantEvent): Promise<UseRow> {
  const use = (await db.query<UseRow>(`INSERT INTO project_resource_grant_uses (id,space_id,grant_id,project_id,owner_user_id,resource_kind,resource_id,purpose,subject_kind,subject_id,
      responsible_user_id,board_task_id,outputs,request_proposal_id,status,created_at)
    VALUES ($1,$2,$3,$4,$5,'source_connection',$6,'project_topic','source_goal',$7,$8,NULL,ARRAY['project_items']::varchar[],$9,'active',clock_timestamp()) RETURNING *`,
  [randomUUID(), goal.space_id, grantId, goal.project_id, source.owner_user_id, source.id, goal.id, goal.owner_user_id, requestId])).rows[0]!;
  await record(db, { spaceId: goal.space_id, projectId: goal.project_id!, grantId, useId: use.id, actorUserId: goal.owner_user_id, event: "task_created" });
  return use;
}

/** Thrown when the grant's daily runs are taken: a temporary cooldown of the binding until the window frees one. */
export class GrantedCollectionWaiting extends Error {
  constructor(readonly retryAt: string) { super("source_grant_daily_limit"); }
}

/**
 * Just before a collection actually reads another member's Source (all its gates passed): the topic's use must exist,
 * and one of the grant's daily runs is taken and counted in one transaction, serialized per grant, so concurrent
 * collections never exceed it. A collection that never gets here (paused, superseded, leased elsewhere, refused) counts
 * nothing.
 */
export async function reserveGrantedGoalCollection(pool: Pool, goal: GoalRef, connectionId: string): Promise<void> {
  await withDbTransaction(pool, async (tx) => {
    const use = await activeGoalUse(tx, goal.id, connectionId, true);
    if (!use) throw sourceGoalError(403, "source_grant_ended");
    const { recordGrantedRunStarted, reserveGrantedRun } = await import("../../projectResources/grants.js");
    const reserved = await reserveGrantedRun(tx, use);
    if (!reserved.ok) return reserved.retryAt.toISOString();
    await recordGrantedRunStarted(tx, use);
    return null;
  }).then((retryAt) => { if (retryAt) throw new GrantedCollectionWaiting(retryAt); });
}

/**
 * A preview or inspection reading another member's Source (after its admission passed): the topic's use takes the run
 * when there is one, otherwise the live grant that admitted it does, counted like a collection (`reserveGrantedRead`).
 */
export async function reserveGrantedGoalRead(pool: Pool, goal: GoalRef, connectionId: string, code: "preview" | "inspect"): Promise<void> {
  if (!goal.project_id) return;
  if (await activeGoalUse(pool, goal.id, connectionId)) return reserveGrantedGoalCollection(pool, goal, connectionId);
  await withDbTransaction(pool, async (tx) => {
    const { liveGrantOf, reserveGrantedRead } = await import("../../projectResources/grants.js");
    const grant = await liveGrantOf(tx, { spaceId: goal.space_id, projectId: goal.project_id!, kind: "source_connection", resourceId: connectionId, lock: "share" });
    if (!grant) throw sourceGoalError(403, "source_grant_required");
    const reserved = await reserveGrantedRead(tx, grant, goal.owner_user_id, code);
    return reserved.ok ? null : reserved.retryAt.toISOString();
  }).then((retryAt) => { if (retryAt) throw new GrantedCollectionWaiting(retryAt); });
}

/** The grant ended or no longer covers the topic: its bindings of the Source pause, so nothing more is collected from it. */
export async function endGrantedGoalSource(db: Queryable, use: Pick<UseRow, "subject_id" | "resource_id" | "space_id">): Promise<void> {
  await db.query(`UPDATE source_goal_bindings SET status='paused',fixture_json=COALESCE(fixture_json,'{}'::jsonb)||jsonb_build_object('collection_error','source_grant_ended')
    WHERE goal_id=$1 AND source_connection_id=$2 AND space_id=$3 AND status<>'paused'`, [use.subject_id, use.resource_id, use.space_id]);
}

/** Whether every collection the topic binds of the Source is among `channelIds`. */
export async function grantedGoalChannelsCovered(db: Queryable, use: Pick<UseRow, "subject_id" | "resource_id">, channelIds: readonly string[]): Promise<boolean> {
  const rows = (await db.query<{ channel: string }>(`SELECT spec_json->>'source_channel_id' AS channel FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2`,
    [use.subject_id, use.resource_id])).rows;
  return rows.every((row) => channelIds.includes(row.channel));
}

/** Other members' Sources of the topic's Project a plan version binds, with the collections it binds of each. */
async function offeredSourcesOf(db: Queryable, goal: GoalRef, versionId: string): Promise<{ source: SourceRef; channels: string[] }[]> {
  if (!goal.project_id) return [];
  const plan = (await db.query<{ plan_json: unknown }>(`SELECT plan_json FROM source_goal_versions WHERE id=$1 AND goal_id=$2`, [versionId, goal.id])).rows[0];
  if (!plan) return [];
  const byConnection = new Map<string, string[]>();
  for (const spec of SourceGoalPlanSchema.parse(plan.plan_json).sources) byConnection.set(spec.source_connection_id, [...(byConnection.get(spec.source_connection_id) ?? []), spec.source_channel_id]);
  if (!byConnection.size) return [];
  const rows = (await db.query<SourceRef>(`SELECT id,owner_user_id,project_id FROM source_connections WHERE space_id=$1 AND id=ANY($2::varchar[]) AND deleted_at IS NULL AND owner_user_id<>$3`,
    [goal.space_id, [...byConnection.keys()], goal.owner_user_id])).rows;
  return rows.filter((row) => row.project_id === goal.project_id).map((source) => ({ source, channels: [...new Set(byConnection.get(source.id)!)].sort() }));
}

/**
 * Whether a plan version binds another member's Source the topic has no active use of (its offer was narrowed, revoked
 * or expired, or the request was never approved): confirming that version again must ask the owner, never answer as
 * already following while those bindings stay paused.
 */
export async function grantedSourcesWithoutUse(db: Queryable, goal: GoalRef, versionId: string): Promise<boolean> {
  for (const { source } of await offeredSourcesOf(db, goal, versionId)) if (!await activeGoalUse(db, goal.id, source.id)) return true;
  return false;
}

/**
 * A follow of a plan binding another member's Source beyond what their grant covers (or with none): instead of
 * activating, one request per such Source goes to its owner, carrying exactly this topic, plan version and follow
 * (idempotent per follow and Source). Nothing is bound or collected until they approve. Returns the requests (empty: every
 * offered Source is within its grant, or already in use by the topic).
 */
export async function requestGrantedSourcesBeyondScope(db: Queryable, goal: GoalRef, versionId: string, followKey: string,
  caller: { runId: string | null; agentId: string | null }): Promise<{ request_id: string; exceeded: ProjectResourceExceeded[] }[]> {
  const requests: { request_id: string; exceeded: ProjectResourceExceeded[] }[] = [];
  for (const { source, channels } of await offeredSourcesOf(db, goal, versionId)) {
    const use = await activeGoalUse(db, goal.id, source.id);
    if (use) {
      const covered = use.request_proposal_id ? await approvedChannels(db, use) : null;
      const grant = use.grant_id ? (await (await import("../../projectResources/grants.js")).grantById(db, goal.space_id, use.grant_id)) : null;
      const scope = covered ?? grant?.read_scope.source_channel_ids ?? null;
      if (!scope || channels.every((channel) => scope.includes(channel))) continue;
    }
    const { grant, exceeded } = await exceededForGoal(db, goal, source, channels);
    if (!exceeded.length) continue;
    const { resourceState } = await import("../../projectResources/grants.js");
    const state = await resourceState(db, { spaceId: goal.space_id, projectId: goal.project_id!, kind: "source_connection", resourceId: source.id });
    // A Source that cannot be offered at all (not shared at full access, credentialed, inactive) is not asked about.
    if (!state || !state.live) throw sourceGoalError(403, "source_authority_revoked");
    const { createResourceRequest } = await import("../../projectResources/requests.js");
    const requestId = await createResourceRequest(db, {
      spaceId: goal.space_id, ownerUserId: source.owner_user_id, createdByRunId: caller.runId, createdByAgentId: caller.agentId,
      key: `source_goal:${goal.id}:${versionId}:${followKey}:${source.id}`.slice(0, 255),
      payload: { proposal_type: "project_resource_request", action_id: "source.goal.follow", project_id: goal.project_id!, resource_kind: "source_connection",
        resource_id: source.id, resource_generation: state.generation, purpose: "project_topic", grant_id: grant?.status === "active" ? grant.id : null,
        requested_by_user_id: goal.owner_user_id, board_task_id: null, exceeded,
        operation: { kind: "source_goal.bind", goal_id: goal.id, version_id: versionId, follow_key: followKey, source_channel_ids: channels } },
    });
    requests.push({ request_id: requestId, exceeded });
  }
  return requests;
}

/**
 * The Source's owner approved one request: rechecked that the topic is still the requester's in this Project, its current
 * plan still the requested version and its follow still the requested confirmation, the requester still a Project
 * writer; then the use is created for exactly this topic and those collections, and the requester's own follow continues
 * (its activation, as the requester: their Agent, budget and schedule). A replay creates nothing twice.
 */
export async function continueApprovedGoalSourceRequest(db: Queryable, config: ServerConfig, proposalId: string, spaceId: string, payload: ProjectResourceRequestProposalPayload,
  grant: GrantRow | null): Promise<Record<string, unknown>> {
  const op = payload.operation;
  if (op.kind !== "source_goal.bind") throw new Error("not a Source topic request");
  const { ProjectResourceRefusal, recordGrantEvent } = await import("../../projectResources/grants.js");
  const already = (await db.query<{ id: string }>(`SELECT id FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [proposalId])).rows[0];
  if (already) return { goal_id: op.goal_id, project_id: payload.project_id };
  const goal = (await db.query<GoalRef & { status: string; current_version_id: string | null; follow_json: { idempotency_key?: string } | null }>(
    `SELECT id,space_id,owner_user_id,project_id,status,current_version_id,follow_json FROM source_goals WHERE id=$1 AND space_id=$2`, [op.goal_id, spaceId])).rows[0];
  if (!goal || goal.owner_user_id !== payload.requested_by_user_id || goal.project_id !== payload.project_id || goal.status === "deleted")
    throw new ProjectResourceRefusal(409, "project_resource_topic_changed", "That topic is no longer the requester's in this Project, so nothing was set up. Decline the request.");
  if (goal.current_version_id !== op.version_id || goal.follow_json?.idempotency_key !== op.follow_key)
    throw new ProjectResourceRefusal(409, "project_resource_topic_changed", "The requester changed that topic since they asked, so this request no longer matches it. Decline it; they can ask again.");
  const source = { id: payload.resource_id, owner_user_id: (await db.query<{ owner_user_id: string }>(`SELECT owner_user_id FROM source_connections WHERE id=$1 AND space_id=$2`, [payload.resource_id, spaceId])).rows[0]!.owner_user_id, project_id: payload.project_id };
  const use = await insertGoalUse(db, goal, source, grant?.status === "active" ? grant.id : null, proposalId, recordGrantEvent);
  // The requester's own follow continues from here (as they confirmed it); a refusal leaves it waiting, visibly.
  // A command transaction never executes a Source: the service is bound to this transaction with no executor.
  const { SourceGoalService } = await import("./service.js");
  const service = new SourceGoalService(db as unknown as Pool, config, { async execute() { throw new Error("Source execution is never part of a goal command transaction"); } });
  const activated = await service.continueFollowAfterGrant(db, { spaceId: goal.space_id, userId: goal.owner_user_id }, goal.id, op.version_id, op.follow_key);
  return { goal_id: goal.id, project_id: payload.project_id, use_id: use.id, activated };
}
