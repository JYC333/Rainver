import { type Queryable } from "../routeUtils/common.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";

/** The advisory lock every writer of a Space's egress settings holds exclusively while it changes them. */
export function egressSettingsFence(spaceId: string): string {
  return `runtime-egress-settings:${spaceId}`;
}

/** Pins each Space's egress settings and the reader's membership, in the global lock order. */
export async function lockSourceSpaces(db: Queryable, userId: string, spaceIds: readonly string[]) {
  for (const id of [...new Set(spaceIds)].sort()) await lockSource(db, userId, id);
}

/** Pins one source Space's egress settings and the reader's membership until the transaction ends. */
export async function lockSource(db: Queryable, userId: string, spaceId: string, lock = true) {
  if (lock) await db.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [egressSettingsFence(spaceId)]);
  return (await db.query<{ type: string; egress_notifications_enabled: boolean }>(
    `SELECT s.type,s.egress_notifications_enabled FROM spaces s JOIN space_memberships m ON m.space_id=s.id
      WHERE s.id=$1 AND m.user_id=$2 AND m.status='active'${lock ? " FOR SHARE OF s,m" : ""}`, [spaceId, userId],
  )).rows[0];
}

/**
 * Why one source Space's rows may not reach the person's Assistant model now:
 * `not_space_member` when the person is no longer an active member,
 * `model_egress_disabled` when that Space's model egress setting is off.
 * Every Space type is judged alike, and nothing the composer showed is
 * consulted. (Receipts written before 2026-12-06 may still name the retired
 * `outside_personal_space`, `source_not_disclosed` or `source_not_eligible`.)
 */
export type SourceVerdict = "model_egress_disabled" | "not_space_member" | null;

/**
 * Whether one source Space's rows may reach this Run's model now, judged live:
 * the person's active membership and the Space's own model egress setting.
 * Returns the live notification setting for the egress record (never for the
 * Personal Space, whose only member is the person).
 */
export async function sourceVerdict(
  db: Queryable, userId: string, personalSpaceId: string, spaceId: string, lock = true,
): Promise<{ verdict: SourceVerdict; notify: boolean }> {
  const space = await lockSource(db, userId, spaceId, lock);
  if (!space) return { verdict: "not_space_member", notify: false };
  const egress = (await readSpaceRetrievalSettings(db, spaceId)).externalEgressEnabled;
  if (!egress) return { verdict: "model_egress_disabled", notify: false };
  return { verdict: null, notify: spaceId !== personalSpaceId && space.egress_notifications_enabled };
}
