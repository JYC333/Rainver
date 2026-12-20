import type { Queryable } from "../routeUtils/common.js";

/**
 * When a person leaves a Project or loses its write access, every live supply they give that rests on it (into that
 * Project, or of a topic in that Project) stops at once (`repository.ts` reports it `paused_access`). This tells the
 * people who can act on it, without widening what anyone sees:
 *
 * - the giver: their supply stopped and why (they may revoke it, or regain access);
 * - the Project's managers (its owner and owner-role members, not the giver): a supply into their Project stopped.
 *
 * Neither notice names the topic, its Sources or any item — Project members already see only each supply's giver,
 * rule and state. Called inside the membership change's transaction after the change is written, and only when the
 * person really lost Project write (`canWriteProject` re-read: a Project owner or Space owner/admin whose member row
 * is removed still writes and is not told anything stopped), so it is recorded exactly when the change is.
 *
 * The giver's notice is theirs alone (private, no Project on the Activity record): they have just lost the Project, so
 * a Project-bound record would be hidden from them by the very change it reports. It names only the grant. A manager's
 * notice stays bound to the Project, so it is read only while they still read that Project.
 */
export async function noticeSuppliesStoppedByProjectAccess(tx: Queryable, input: { spaceId: string; projectId: string; userId: string }) {
  const grants = (await tx.query<{ id: string; target_project_id: string }>(
    `SELECT g.id,g.target_project_id FROM information_supply_grants g JOIN source_goals sg ON sg.id=g.goal_id AND sg.space_id=g.space_id
      WHERE g.space_id=$1 AND g.owner_user_id=$3 AND g.status='active' AND (g.target_project_id=$2 OR sg.project_id=$2) ORDER BY g.id`,
    [input.spaceId, input.projectId, input.userId],
  )).rows;
  if (!grants.length) return 0;
  const { OperationalAlertService } = await import("../notifications/index.js");
  const alerts = new OperationalAlertService(tx);
  const managers = async (projectId: string) => (await tx.query<{ user_id: string }>(
    `SELECT p.owner_user_id AS user_id FROM projects p WHERE p.id=$1 AND p.space_id=$2 AND p.owner_user_id IS NOT NULL
     UNION SELECT m.user_id FROM project_members m WHERE m.project_id=$1 AND m.space_id=$2 AND m.role='owner' AND m.status='active'`,
    [projectId, input.spaceId],
  )).rows.map(r => r.user_id).filter(id => id !== input.userId);
  for (const grant of grants) {
    const reason = "supplier_access_lost";
    await alerts.emit({
      kind: "information_supply_stopped", spaceId: input.spaceId, userId: input.userId, projectId: null,
      title: "Your supply to a Project stopped", message: "You no longer have the access it needs, so nothing more reaches the Project from it. Revoke it in Information Center → My follows, or regain access to resume it.",
      dedupeKey: `information-supply-stopped:${grant.id}:${input.userId}`,
      payload: { pointer_type: "information_supply_stopped", grant_id: grant.id, reason, audience: "giver" },
    });
    for (const manager of await managers(grant.target_project_id)) await alerts.emit({
      kind: "information_supply_stopped", spaceId: input.spaceId, userId: manager, projectId: grant.target_project_id,
      title: "A supply to your Project stopped", message: "Its giver no longer has access to this Project, so nothing more is supplied from it. Earlier Project material is unchanged.",
      dedupeKey: `information-supply-stopped:${grant.id}:${manager}`,
      payload: { pointer_type: "information_supply_stopped", grant_id: grant.id, project_id: grant.target_project_id, reason, audience: "project_manager" },
    });
  }
  return grants.length;
}
