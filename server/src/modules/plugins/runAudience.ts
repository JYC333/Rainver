import type { Queryable } from "../routeUtils/common.js";
import { canReadProject } from "../access/projectContentRead.js";
import { roomAudience } from "../access/roomAudience.js";

/**
 * Who can read a Run's output: its Room's actual audience (the Rooms owner's
 * `roomAudience` — a mainline is every Project reader, a limited Room its
 * roster that can still read the Project), explicit selected-user grantees
 * plus the owner, every active Space member for a Space-shared Run. Computed
 * identically before insert (from creation input) and at call/release time
 * (from the stored Run). An unknown visibility or an unreadable Room yields a
 * marker no person matches, which refuses every personal/sensitive tool.
 */
export async function runAudience(db: Queryable, input: {
  spaceId: string; visibility: string; ownerUserId: string | null; sessionId: string | null; runId?: string; granteeUserIds?: readonly string[];
}): Promise<string[]> {
  const people = new Set<string>();
  if (input.ownerUserId) people.add(input.ownerUserId);
  if (input.sessionId) {
    const room = (await db.query<{room_id: string | null; id: string | null; project_id: string | null; is_mainline: boolean | null}>(`SELECT s.room_id,r.id,r.project_id,r.is_mainline FROM sessions s LEFT JOIN rooms r ON r.id=s.room_id AND r.space_id=s.space_id
      WHERE s.id=$1 AND s.space_id=$2`, [input.sessionId, input.spaceId])).rows[0];
    if (room?.id && room.project_id) {
      for (const id of await roomAudience(db, input.spaceId, {id: room.id, project_id: room.project_id, is_mainline: !!room.is_mainline}, input.sessionId)) people.add(id);
    } else if (room?.room_id) people.add(UNKNOWN_AUDIENCE);
  }
  if (input.visibility === 'space_shared') {
    for (const row of (await db.query<{user_id: string}>(`SELECT user_id FROM space_memberships WHERE space_id=$1 AND status='active'`, [input.spaceId])).rows) people.add(row.user_id);
  } else if (input.visibility === 'selected_users') {
    for (const id of input.granteeUserIds ?? []) people.add(id);
    if (input.runId) for (const row of (await db.query<{grantee_user_id: string}>(`SELECT grantee_user_id FROM content_access_grants WHERE space_id=$1 AND resource_type='run' AND resource_id=$2 AND revoked_at IS NULL`, [input.spaceId, input.runId])).rows) people.add(row.grantee_user_id);
  } else if (input.visibility !== 'private') {
    people.add(UNKNOWN_AUDIENCE);
  }
  return [...people].sort();
}
export const UNKNOWN_AUDIENCE = '\u0000unknown-audience';

/**
 * Whether every reader of a Run's output reads `projectId` now (ADR 0033 §6): a Project-bound read is
 * released to the conversation's audience only while nobody outside that Project is in it. An unknown
 * audience never is.
 */
export async function audienceWithinProject(db: Queryable, spaceId: string, projectId: string, audience: readonly string[]): Promise<boolean> {
  if (!audience.length || audience.includes(UNKNOWN_AUDIENCE)) return false;
  for (const userId of audience) if (!await canReadProject(db, spaceId, projectId, userId)) return false;
  return true;
}
