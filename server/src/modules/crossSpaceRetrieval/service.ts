import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
import type { Queryable } from "../routeUtils/common.js";
import { CrossSpacePointerReaderWithRegistry } from "./pointerRead.js";

export const personalAggregatedRetrievalRegistry = (db: Queryable) =>
  requireDatabaseReadAuthority(db).personalRetrievalRegistry;
export { PERSONAL_AGGREGATED_RESOURCE_TYPES } from "./pointerRegistry.js";
export { groupResolved, sameSettingsSnapshot, type SpaceRow } from "./pointerRead.js";

export class CrossSpacePointerReader extends CrossSpacePointerReaderWithRegistry {
  constructor(pool: Queryable, auditReads = true) {
    super(pool, personalAggregatedRetrievalRegistry(pool), auditReads);
  }
}
