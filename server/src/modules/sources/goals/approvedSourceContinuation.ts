import type { ProjectResourceRequestProposalPayload } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import type { Pool, Queryable } from "../../routeUtils/common.js";
import type { GrantRow } from "../../projectResources/grantAuthority.js";
import { insertGoalUse, type GoalRef } from "./grantedSources.js";
import { SourceGoalService } from "./service.js";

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
  const { ProjectResourceRefusal, recordGrantEvent } = await import("../../projectResources/grantAuthority.js");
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
  const service = new SourceGoalService(db as unknown as Pool, config, { async execute() { throw new Error("Source execution is never part of a goal command transaction"); } });
  const activated = await service.continueFollowAfterGrant(db, { spaceId: goal.space_id, userId: goal.owner_user_id }, goal.id, op.version_id, op.follow_key);
  return { goal_id: goal.id, project_id: payload.project_id, use_id: use.id, activated };
}
