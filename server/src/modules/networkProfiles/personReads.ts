import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { personReadEntry } from "../systemActions/personReadEntry.js";
import { networkProfileRepositoryIn } from "./repository.js";

/**
 * What the model receives of a network profile: which profile it is, its mode and whether it is enabled — never its
 * proxy address or bypass list (infrastructure addresses the profile routes through; the browser's settings card
 * shows them, the model has no task that needs them).
 */
const NETWORK_PROFILE_MODEL_FIELDS = ["id", "space_id", "name", "mode", "enabled", "created_at", "updated_at"] as const;

function networkProfileModelRow(row: unknown): unknown {
  const value = row && typeof row === "object" ? row as Record<string, unknown> : {};
  return Object.fromEntries(NETWORK_PROFILE_MODEL_FIELDS.filter(field => field in value).map(field => [field, value[field]]));
}

/**
 * The settings page's gate, as `requireSpaceOwnerOrAdmin` answers it: a Space the reader is not an active member of
 * is not found, and a member who is neither its owner nor an admin is refused.
 */
async function requireOwnerOrAdmin(db: Queryable, identity: { spaceId: string; userId: string }): Promise<void> {
  const membership = (await db.query<{ role: string }>(
    `SELECT m.role FROM spaces s JOIN space_memberships m ON m.space_id=s.id
      WHERE s.id=$1 AND m.user_id=$2 AND m.status='active' LIMIT 1`, [identity.spaceId, identity.userId],
  )).rows[0];
  if (!membership) throw new HttpError(404, "Space not found");
  if (!isSpaceOwnerOrAdmin(membership.role)) throw new HttpError(403, "Requires space owner or admin role");
}

const deps = (db: Queryable) => ({ db });

/**
 * The Space's network profiles, behind the settings page's owner/admin gate. A profile is Space configuration and
 * carries no Source content; the model receives `NETWORK_PROFILE_MODEL_FIELDS` of each.
 */
export const networkProfilePersonReads = {
  list: personReadEntry({
    id: "network_profiles.list", resource: "network_profile", url: "/api/v1/network-profiles", deps,
    modelRow: networkProfileModelRow,
    read: async ({ db }, identity) => {
      await requireOwnerOrAdmin(db, identity);
      return networkProfileRepositoryIn(db).list(identity.spaceId);
    },
  }),
  get: personReadEntry({
    id: "network_profiles.get", resource: "network_profile", url: "/api/v1/network-profiles/:profileId", deps,
    modelRow: networkProfileModelRow,
    read: async ({ db }, identity, { params }) => {
      await requireOwnerOrAdmin(db, identity);
      const profile = await networkProfileRepositoryIn(db).get(identity.spaceId, params.profileId ?? "");
      if (!profile) throw new HttpError(404, "Network profile not found");
      return profile;
    },
  }),
};
