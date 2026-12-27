import { randomUUID } from "node:crypto";
import type { FileReceipt, FileTarget, FileUseRef } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { PDF_TYPE } from "./contentTypes.js";
import { requestCover } from "./covers.js";
import { findFilesInUse, projectOrigins, type FileInUse } from "./locks.js";
import { authorizeFileUse, fileUseSites, targetUseKind, type FileActor, type NewVersion } from "./useSites.js";

/*
 * Putting content in a place: a new file, a further version or a further use of
 * a file that is there, and who may do so. Everything here runs under the locks
 * of `lockForWrite`.
 */

export const useNotFound = () => new HttpError(404, "File not found");

export const notYours = () => new HttpError(403, "Only someone who manages this file can add it there", { code: "file_share_not_yours" });

/** What a version is made of. */
export interface VersionContent {
  blobId: string;
  sha256: string | null;
  mediaType: string;
  byteSize: number;
  fileName: string;
  /** What the person called it. */
  title: string | null;
  origin: { kind: "upload" | "copy" | "link" | "run_output"; versionId?: string; uri?: string | null; runId?: string | null };
}

export interface PlacedFile {
  fileId: string;
  versionId: string;
  ordinal: number;
  use: FileUseRef;
}

/** Whether the file belongs to the holder a target puts its files with. */
export function heldAt(file: FileInUse, actor: FileActor, target: FileTarget): boolean {
  return target.project_id === null ? file.holderUserId === actor.userId : file.projectId === target.project_id;
}

export function assertTypeAllowed(mediaType: string | null): void {
  if (mediaType !== PDF_TYPE) {
    throw new HttpError(422, "Reading takes PDF files only", { code: "file_type_not_allowed", media_type: mediaType });
  }
}

/** Whether the person may manage the object, by the site's own answer. */
export const mayManage = async (db: Queryable, actor: FileActor, use: FileUseRef): Promise<boolean> =>
  !!(await fileUseSites.find(use.kind)?.writes?.manageable(db, actor, [use.id]))?.length;

/** Whether the person may bring a file back or purge it: they manage every place it had when it went to the recycle bin. */
export async function mayManageTrashed(db: Queryable, actor: FileActor, uses: readonly FileUseRef[]): Promise<boolean> {
  for (const use of uses) if (!await mayManage(db, actor, use)) return false;
  return uses.length > 0;
}

/** A new version appears at every use, so the person needs the manage right on each. Uses they cannot read are not named. */
export async function assertMayAddVersion(tx: Queryable, actor: FileActor, file: FileInUse): Promise<void> {
  const uses: FileUseRef[] = [];
  let refused = false;
  for (const { ref } of file.uses) {
    if (await mayManage(tx, actor, ref)) continue;
    refused = true;
    if (await authorizeFileUse(tx, { ...actor, includeOversight: false }, ref)) uses.push(ref);
  }
  if (refused) throw new HttpError(409, "This file cannot take a new version from you", { code: "file_version_not_allowed", uses });
}

/** The uses through which this person alone can read the file's newest version in full. */
export async function usesReadAlone(db: Queryable, actor: FileActor, file: FileInUse): Promise<FileUseRef[]> {
  const readable: FileUseRef[] = [];
  for (const { ref } of file.uses) if (await authorizeFileUse(db, { ...actor, includeOversight: false }, ref, file.newest.id)) readable.push(ref);
  return readable;
}

/**
 * Everybody in the Space who will read a new version of the file that `use` shows, at any of its places, each as that
 * person alone. Each site answers for its places, once for all of them. The write's locks cover these people through the
 * rows that decide, not through each person's grant ("Who else reads" in DATABASE_AND_TRANSACTIONS.md, "Shared files").
 */
export async function fileReaders(tx: Queryable, spaceId: string, use: FileUseRef): Promise<string[]> {
  const [file] = await findFilesInUse(tx, spaceId, [use]);
  if (!file) throw useNotFound();
  const readers = new Set<string>();
  for (const kind of new Set(file.uses.map(({ ref }) => ref.kind))) {
    const places = file.uses.filter(({ ref }) => ref.kind === kind).map(({ ref }) => ref.id);
    for (const reader of await fileUseSites.get(kind).newVersionReaders(tx, spaceId, places)) readers.add(reader);
  }
  return [...readers].sort();
}

/**
 * Whether content may leave the Projects it is in for this person's own
 * Reading. They manage it here, and everywhere it was copied from back to where
 * it entered a Project: a private copy inside a Project is no way out of it.
 */
async function mayTakeOut(tx: Queryable, actor: FileActor, file: FileInUse, readable: readonly FileUseRef[]): Promise<boolean> {
  for (const uses of [readable, ...(await projectOrigins(tx, file.newest.id)).map((origin) => origin.uses)]) {
    let managed = false;
    for (const ref of uses) if (await mayManage(tx, actor, ref)) { managed = true; break; }
    if (!managed) return false;
  }
  return true;
}

/** Whether everybody who reads the Project now can already read the file's newest version in full, through one use or another. */
export async function coveredFor(tx: Queryable, spaceId: string, file: FileInUse, projectId: string): Promise<boolean> {
  let left: string[] | null = null;
  for (const { ref } of file.uses) {
    const uncovered = new Set(await fileUseSites.get(ref.kind).uncoveredReaders(tx, spaceId, ref.id, file.newest.id, projectId));
    left = left === null ? [...uncovered] : left.filter((user) => uncovered.has(user));
    if (!left.length) return true;
  }
  return false;
}

/**
 * Whether this person may put the file's newest version at a further place.
 * They must read it in full alone. A place that shows it to a Project's readers
 * widens access unless all of them read it already, and only someone who manages
 * it may do that. What belongs to somebody else is taken into one's own Reading
 * only by who manages it; otherwise it is read where it is.
 */
async function assertMayAdd(tx: Queryable, actor: FileActor, file: FileInUse, target: FileTarget): Promise<void> {
  const readable = await usesReadAlone(tx, actor, file);
  if (!readable.length) throw useNotFound();
  if (target.project_id === null) {
    if (file.holderUserId === actor.userId || await mayTakeOut(tx, actor, file, readable)) return;
  } else {
    if (!showsToProject(target) || await coveredFor(tx, actor.spaceId, file, target.project_id)) return;
    for (const ref of readable) if (await mayManage(tx, actor, ref)) return;
  }
  throw notYours();
}

/** Whether a version of the file was fetched from an address, which the file names to whoever reads it. */
const cameFromAddress = async (tx: Queryable, fileId: string): Promise<boolean> =>
  (await tx.query("SELECT 1 FROM file_versions WHERE file_id = $1 AND origin_uri IS NOT NULL AND purged_at IS NULL LIMIT 1", [fileId])).rows.length > 0;

/** The only target that shows a file to others at once. */
export const showsToProject = (target: FileTarget): boolean => target.kind === "reading" && target.project_id !== null && target.visibility === "space_shared";

/**
 * Where a file goes when this person adds it to a target. A place of that kind
 * which serves already is kept: for a shared target one that is shared for good
 * (`FileUseSite.sharedForGood`), for a private one the person's own.
 * A further place of the same file takes all its later versions, tells where
 * each came from and keeps the file out of the recycle bin. So only a file whose
 * every place is the person's own, which nobody but a person gives versions and
 * which came from no address, gets one. Otherwise the place gets a file of its
 * own that names the same content. Of several places that serve, the one the
 * person named is kept. Throws unless the person may add it at all.
 */
export async function placeAt(
  tx: Queryable, actor: FileActor, file: FileInUse, target: FileTarget, named?: FileUseRef,
): Promise<FileUseRef | "further_use" | "own_file"> {
  const here = heldAt(file, actor, target), kind = targetUseKind(target);
  const isNamed = ({ ref }: { ref: FileUseRef }) => ref.kind === named?.kind && ref.id === named.id;
  if (here) for (const { ref } of [...file.uses.filter(isNamed), ...file.uses.filter((use) => !isNamed(use))]) {
    const shown = ref.kind === kind && await authorizeFileUse(tx, { ...actor, includeOversight: false }, ref, file.newest.id);
    if (!shown) continue;
    if (showsToProject(target)
      ? (await fileUseSites.get(kind).sharedForGood(tx, actor.spaceId, [{ endpointId: ref.id, versionId: file.newest.id }], target.project_id!)).length
      : await fileUseSites.writes(kind).isOwn(tx, actor, ref.id)) return ref;
  }
  await assertMayAdd(tx, actor, file, target);
  if (!here || await cameFromAddress(tx, file.id)) return "own_file";
  for (const { ref } of file.uses) {
    const writes = fileUseSites.writes(ref.kind);
    if (!await writes.isOwn(tx, actor, ref.id) || await writes.isFetched?.(tx, actor.spaceId, ref.id)) return "own_file";
  }
  return "further_use";
}

/** The first version of a new file, held where the target says, and the object that shows it. */
export async function placeNewFile(tx: Queryable, actor: FileActor, target: FileTarget, content: VersionContent): Promise<PlacedFile> {
  const fileId = randomUUID();
  await tx.query(
    `INSERT INTO files (id, space_id, holder_user_id, project_id, created_by_user_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now(), now())`,
    [fileId, actor.spaceId, target.project_id === null ? actor.userId : null, target.project_id, actor.userId],
  );
  const version = await insertVersion(tx, actor, fileId, 1, content);
  return { fileId, versionId: version.version_id, ordinal: 1, use: await addUse(tx, actor, target, version) };
}

/** The next version of a file, shown at each of its uses. */
export async function placeVersion(tx: Queryable, actor: FileActor, file: FileInUse, use: FileUseRef, content: VersionContent): Promise<PlacedFile> {
  const version = await insertVersion(tx, actor, file.id, file.newest.ordinal + 1, content);
  await tx.query("UPDATE files SET updated_at = now() WHERE id = $1", [file.id]);
  for (const { ref } of file.uses) await fileUseSites.writes(ref.kind).versionAdded(tx, actor, ref.id, version);
  return { fileId: file.id, versionId: version.version_id, ordinal: version.ordinal, use };
}

/** The file as a place that shows it already has it. */
export const placedAt = (file: FileInUse, use: FileUseRef): PlacedFile => ({ fileId: file.id, versionId: file.newest.id, ordinal: file.newest.ordinal, use });

/** Shows a file at a further place of the same holder, when `placeAt` says so. */
export async function placeUse(
  tx: Queryable, actor: FileActor, file: FileInUse, target: FileTarget, content: Omit<VersionContent, "origin">,
): Promise<PlacedFile> {
  const version = newVersion({ file_id: file.id, version_id: file.newest.id, ordinal: file.newest.ordinal }, content);
  return placedAt(file, await addUse(tx, actor, target, version));
}

/** The receipt of what was placed, by the address its site gives this person. */
export async function receiptOf(tx: Queryable, actor: FileActor, placed: PlacedFile): Promise<FileReceipt> {
  const shown = await authorizeFileUse(tx, { ...actor, includeOversight: false }, placed.use, placed.versionId);
  if (!shown) throw useNotFound();
  return { file_id: placed.fileId, version_id: placed.versionId, ordinal: placed.ordinal, use: placed.use, open_path: shown.grant.open_path };
}

async function insertVersion(tx: Queryable, actor: FileActor, fileId: string, ordinal: number, content: VersionContent): Promise<NewVersion> {
  const versionId = randomUUID();
  await tx.query(
    `INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, origin_version_id, origin_uri, origin_run_id,
                                created_by_user_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $7, now())`,
    [versionId, actor.spaceId, fileId, ordinal, content.blobId, content.fileName, actor.userId, content.origin.kind, content.origin.versionId ?? null,
      content.origin.uri ?? null, content.origin.runId ?? null],
  );
  await requestCover(tx, actor.spaceId, content.mediaType);
  return newVersion({ file_id: fileId, version_id: versionId, ordinal }, content);
}

/** What the site is told of a version. */
const newVersion = (ids: Pick<NewVersion, "file_id" | "version_id" | "ordinal">, content: Omit<VersionContent, "origin">): NewVersion => ({
  ...ids, file_name: content.fileName, title: content.title, media_type: content.mediaType, byte_size: content.byteSize, sha256: content.sha256,
});

async function addUse(tx: Queryable, actor: FileActor, target: FileTarget, version: NewVersion): Promise<FileUseRef> {
  const kind = targetUseKind(target);
  const { endpointId } = await fileUseSites.writes(kind).attach(tx, actor, target, version);
  await tx.query(
    `INSERT INTO file_uses (id, space_id, file_id, use_kind, source_item_id, artifact_id, first_ordinal, added_by_user_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
    [randomUUID(), actor.spaceId, version.file_id, kind,
      kind === "source_item" ? endpointId : null, kind === "project_document" ? endpointId : null, version.ordinal, actor.userId],
  );
  return { kind, id: endpointId };
}
