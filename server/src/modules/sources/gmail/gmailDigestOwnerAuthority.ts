import { lockActivePerson } from "../../access/activePerson.js";
import type { Queryable, SpaceUserIdentity } from "../../routeUtils/common.js";
import { hidden } from "../../systemActions/operations/errors.js";
import { lockGmailOwner } from "./gmailOwnerLock.js";

export async function lockOwner(db: Queryable, identity: SpaceUserIdentity): Promise<void> {
  try { await lockActivePerson(db, identity.spaceId, identity.userId); } catch { throw hidden(); }
  await lockGmailOwner(db, identity);
}
