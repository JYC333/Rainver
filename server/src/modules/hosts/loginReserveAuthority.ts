import { type Queryable } from "../routeUtils/common.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";

/**
 * Whether `userId` may spend past the reserve line on the login of `hostId`.
 * A login is its host owner's to spend; the built-in host's (a host with no
 * owner) belongs to the instance, and so to the Space's owners and admins.
 */
export async function mayContinueLogin(db: Queryable, spaceId: string, userId: string, hostId: string): Promise<boolean> {
  const row = (await db.query<{ owner_user_id: string | null; role: string | null }>(
    `SELECT host.owner_user_id, membership.role
       FROM hosts host
       LEFT JOIN space_memberships membership
         ON membership.space_id = $1 AND membership.user_id = $2 AND membership.status = 'active'
      WHERE host.id = $3`,
    [spaceId, userId, hostId],
  )).rows[0];
  if (!row) return false;
  return row.owner_user_id ? row.owner_user_id === userId : isSpaceOwnerOrAdmin(row.role);
}
