import { readableInternalOrigins } from "../sources/internalOriginAccess.js";
import { readableLineagesWith, readableObjectLineageWith } from "./objectLineageAccess.js";

export * from "./objectLineageRead.js";

export const readableObjectLineage = readableObjectLineageWith.bind(null, readableInternalOrigins);
export const readableLineages = readableLineagesWith.bind(null, readableInternalOrigins);
