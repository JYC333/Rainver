import { lockProjectAudience } from "../projects/access.js";
import type { Queryable } from "../routeUtils/common.js";

/**
 * The synchronization boundary a decision resting on `roomAgentUseSql` takes,
 * in this order: the Project audience (Project row, its membership, people and
 * Space memberships `FOR SHARE`), then the Room row `FOR SHARE`. Room writers
 * that withdraw execution authority hold the Room row (`FOR NO KEY UPDATE` or
 * `FOR UPDATE`) and Project membership writers the Project
 * (`lockProjectAudienceForChange`), so each either commits before the decision
 * or waits for it. Ask the predicate in a later statement: under READ
 * COMMITTED it then reads a snapshot taken after these locks, not one taken
 * while it waited. Run claim (`claimRunExecution`), plugin entry/release
 * (`plugins/projectBindings.ts`) and a plugin companion Agent's command
 * (`plugins/agentRoleAdmission.ts`) share it.
 *
 * The same order, Project before Room, binds the Room writers: an Agent's
 * command holds its Project `FOR UPDATE` before it reaches this Room lock, and
 * a Room writer's first Agent add inserts a `project_agent_links` row whose
 * foreign key takes the Project `FOR KEY SHARE`, as does any other Project-scoped
 * row a Room write inserts. So every locked Room read (`PgRoomRepository`,
 * `lockRoomProjectKey`) takes that Project key lock before the Room row, never
 * after it.
 */
export async function lockRoomExecutionAuthority(db: Queryable, spaceId: string, projectId: string | null, roomId: string): Promise<void> {
  if (projectId) await lockProjectAudience(db, spaceId, projectId);
  await db.query("SELECT id FROM rooms WHERE space_id=$1 AND id=$2 FOR SHARE", [spaceId, roomId]);
}
