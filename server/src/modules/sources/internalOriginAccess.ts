import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
import type { ReadInternalOrigins } from "../retrieval/lineageReadTypes.js";

export type { InternalOrigin } from "./internalOriginRead.js";
export const readableInternalOrigins: ReadInternalOrigins = async (db, ...args) =>
  requireDatabaseReadAuthority(db).readableInternalOrigins(db, ...args);
