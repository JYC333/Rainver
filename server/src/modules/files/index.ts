import type { ServerModule } from "../../gateway/routeRegistry.js";
import { registerRoutes } from "./routes.js";

export const filesModule: ServerModule = {
  name: "files",
  registerRoutes,
};

export { fileUseSites, authorizeFileUse } from "./useSites.js";
export type {
  AuthorizedFileUse, DescribedVersion, FileActor, FileReader, FileUseSite, FileUseWrites, LockRef, NewVersion, SettledIngest, ShownVersion, SiteReadGrant,
} from "./useSites.js";
export { openAuthorized, serveCover, serveFile, serveOutside, setSafeHeaders, type ServeOptions } from "./serving.js";
export { openPlace, sealPlace, type ListPlace } from "./listCursor.js";
export { lockForWrite, lockingTransaction, type AccessLock, type FileInUse, type GateClosure, type ProjectsElsewhere } from "./locks.js";
export {
  addOriginalUse, discardOriginal, keepVersion, originalFileName, placeOriginal, placeOriginals, receivedOriginal, recheckOriginalQuota, storeOriginal, versionContent,
  versionInStorage, versionsWithSameContent, type OriginalPlacement, type PlacedOriginal, type StoredOriginal,
} from "./originals.js";
export {
  beginLink, findLink, LINK_DOWNLOAD_JOB, LINK_DOWNLOAD_LANES, linkArrivingSql, LinkRefusedError, prepareLinkStorage, receiveLink, type LinkFetch,
} from "./linkDownload.js";
export { describeVersions, readableVersions, readVersion, type DescribedFileVersion, type ReadableVersion } from "./reads.js";
export { documentFileSql, documentKeys, lockVersionForUse, newestVersionSql, versionsShown, VERSIONS_SHOWN_LIMIT } from "./attachments.js";
export { PAGE_ENGINE, readPdfPages, type PdfPage, type PdfPages } from "./pageText.js";
export { restoreConflict } from "./removal.js";
export { FILE_COPY_JOB, registerFileCopyJob } from "./copies.js";
export { assertFileInTurn, type AgentTurns, type FileTurn } from "./agents.js";
export { registerFileShareApplier } from "./shareProposals.js";
export { FILE_IMPORT_JOB, registerFileImportJob, type ImportPlace, type ImportSources } from "./imports.js";
export { FILE_COVER_JOB, FILE_COVER_LANES, registerFileCoverJob } from "./covers.js";
export { prepareOlderOriginals, registerContentVerificationJob } from "./contentVerification.js";
export { registerVersionDependent, type VersionDependent } from "./purge.js";
export { fileMaintenanceTasks, StorageAlerts } from "./maintenance.js";
export { SCRUB_LIMITS } from "./scrub.js";
export { requestCheck, storedObjects, type StoredObject, type StoredObjects } from "./backup.js";
export { keepNoteAttachmentUses, recyclePurgedNoteFiles } from "./noteUses.js";
export { MAX_OPEN_INGESTS, pendingStorageBytes } from "./admission.js";

export { readableFileVersion } from "./readDocumentVersion.js";
