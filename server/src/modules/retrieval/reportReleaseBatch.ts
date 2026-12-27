import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";

export type PinReportReleaseBatch = (db: Queryable, identity: SpaceUserIdentity, values: unknown[], seal?: boolean) => Promise<void>;

export const pinReportReleaseBatch: PinReportReleaseBatch = async (db, ...args) =>
  requireDatabaseReadAuthority(db).pinReportReleaseBatch(db, ...args);
