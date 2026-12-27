import { unreadableOriginCopies } from "../sources/normalizedSourceReads.js";
import { directContentRootGrantsWith } from "./directContentRootRead.js";

export {
  DIRECT_CONTENT_ROOT_TABLES, OWN_CONTENT_ROOT_TABLES, isDirectContentRootType, lockOwnGated, lockInternalOrigins, internalOriginGenerations, originsGeneration,
  type DirectContentRootType, type OwnContentRootType, type OriginLineage,
} from "./directContentRootRead.js";
export const directContentRootGrants = directContentRootGrantsWith.bind(null, unreadableOriginCopies);
