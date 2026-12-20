/**
 * Where a monitoring proposal is placed so that the person who must decide it can read it.
 *
 * A proposal drafted in a conversation inherits that conversation's audience: a private chat's (`visibility`
 * private, owned by the drafter) or a Room's (`proposalReadSql` follows the creating Run's Room). When the drafter can
 * decide it themselves that is right: the card stays in their conversation. When they cannot (a Project writer asking
 * for a change only the Project owner approves), a conversation-bound card would be one nobody able to decide can
 * see, and it would still supersede the proposal they could. Such a proposal is placed in the Project instead: shared
 * with the Project's readers (its summary is the timing and limits, never conversation text) and not linked to the
 * creating Run, so it neither reveals nor depends on the private conversation. If no one who may decide it reads the
 * Project, nothing is drafted and the pending proposal is kept.
 */
import type { Queryable, SpaceUserIdentity } from "../../routeUtils/common.js";
import { canReadProject, isProjectOwnerLevel } from "../access.js";
import { MonitoringControlError } from "./operationErrors.js";

type Role = "owner" | "reviewer";
const RANK: Record<string, number> = { owner: 3, admin: 2, reviewer: 1 };

/** The role a Project-scoped decision is judged by (the same rule as the proposal decision path's `effectiveApproverRole`). */
async function decides(db: Queryable, spaceId: string, projectId: string, userId: string, required: Role): Promise<boolean> {
  const role = (await db.query<{ role: string }>(
    `SELECT role FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active' LIMIT 1`, [spaceId, userId])).rows[0]?.role;
  if (!role) return false;
  const effective = role !== "owner" && await isProjectOwnerLevel(db, spaceId, projectId, userId) ? "owner" : role;
  return (RANK[effective] ?? 0) >= RANK[required]! && await canReadProject(db, spaceId, projectId, userId);
}

export interface ReviewPlacement {
  visibility: "private" | "selected_users" | "space_shared";
  runId: string | null;
  /** Whether the drafter's conversation shows the card (otherwise the Project's proposals do). */
  inConversation: boolean;
}

export async function reviewPlacement(
  db: Queryable, identity: SpaceUserIdentity, projectId: string, required: Role,
  requested: { visibility?: ReviewPlacement["visibility"]; runId?: string | null },
): Promise<ReviewPlacement> {
  const visibility = requested.visibility ?? "space_shared";
  const runId = requested.runId ?? null;
  if (!runId && visibility === "space_shared") return { visibility, runId, inConversation: false };
  if (await decides(db, identity.spaceId, projectId, identity.userId, required)) return { visibility, runId, inConversation: true };
  const candidates = (await db.query<{ user_id: string }>(
    `SELECT owner_user_id AS user_id FROM projects WHERE id=$2 AND space_id=$1 AND owner_user_id IS NOT NULL
     UNION SELECT user_id FROM project_members WHERE space_id=$1 AND project_id=$2 AND status='active' AND role='owner'
     UNION SELECT user_id FROM space_memberships WHERE space_id=$1 AND status='active' AND role=ANY($3::text[])`,
    [identity.spaceId, projectId, required === "owner" ? ["owner", "admin"] : ["owner", "admin", "reviewer"]])).rows;
  for (const candidate of candidates) {
    if (candidate.user_id !== identity.userId && await decides(db, identity.spaceId, projectId, candidate.user_id, required)) {
      return { visibility: "space_shared", runId: null, inConversation: false };
    }
  }
  throw new MonitoringControlError(409, required === "owner"
    ? "No one who may approve this Project's monitoring (its owner, or a Space owner or admin) reads the Project, so the change cannot be drafted; the pending proposal is kept."
    : "No one who may review this monitoring change reads the Project, so it cannot be drafted; the pending proposal is kept.");
}
