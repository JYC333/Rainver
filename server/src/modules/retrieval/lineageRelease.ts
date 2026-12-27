import { readableInternalOrigins } from "../sources/internalOriginAccess.js";
import { lineageReleaseWith, lineagesReleaseWith } from "./lineageReleaseAccess.js";

export { releasedConnectionIds, type LineageReleaseRecipient, type LineageWithheld } from "./lineageReleaseAccess.js";
export { modelOutputLineagesReadable } from "./modelOutputLineageRead.js";

export const lineageRelease = lineageReleaseWith.bind(null, readableInternalOrigins);
export const lineagesRelease = lineagesReleaseWith.bind(null, readableInternalOrigins);
