import { randomUUID } from "node:crypto";
import type { FileReceipt, FileResolution, FileTarget, FileUseRef } from "@rainver/protocol";
import { assertProjectReadableLocked, assertProjectWriterForMutation } from "../access/projectAuthority.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { assertTargetWritable, findUpload, uploadNotFound, type UploadRow } from "./ingests.js";
import type { ObjectKey } from "./store/index.js";
import { enterLockRank, findFilesInUse, lockForWrite, type AccessLock, type FileWritePlan, type GateClosure } from "./locks.js";
import {
  assertMayAddVersion, assertTypeAllowed, heldAt, placeAt, placedAt, placeNewFile, placeUse, placeVersion, receiptOf, useNotFound, type PlacedFile, type VersionContent,
} from "./placement.js";
import { authorizeFileUse, fileUseSites, type FileActor } from "./useSites.js";
import { DELETE_DELAY_SQL } from "./blobRetention.js";

export interface CommitInput {
  upload_id: string;
  target: FileTarget;
  title?: string;
  resolution: FileResolution;
}

const namedUse = (resolution: FileResolution): FileUseRef | null => resolution.kind === "new_file" ? null : resolution.use;

/** Locks a write that puts content at `target` (ranks 2 to 5) and decides the person's right to that place. */
export async function lockForTarget(
  tx: Queryable, actor: FileActor, target: FileTarget, plan: Pick<FileWritePlan, "uses" | "reads" | "originsOf" | "source" | "changesEndpoints">, lockAccess: AccessLock,
): Promise<void> {
  await assertTargetWritable(tx, actor, target);
  const { length: found } = await lockForWrite(tx, {
    ...plan, spaceId: actor.spaceId, userId: actor.userId, projects: target.project_id ? [target.project_id] : [], chargedUserId: actor.userId,
  }, lockAccess);
  if (target.project_id) {
    await assertProjectReadableLocked(tx, actor.spaceId, target.project_id, actor.userId);
    await assertProjectWriterForMutation(tx, actor.spaceId, target.project_id, actor.userId);
  }
  if (!found && (plan.uses.length || plan.reads?.length)) throw useNotFound();
}

/** Locks everything a commit writes above the ingest, and what decides about `source`, and decides the person's right to the place. */
export async function authorizeCommit(tx: Queryable, actor: FileActor, input: CommitInput, lockAccess: AccessLock, source?: GateClosure): Promise<void> {
  const { target, resolution } = input, use = namedUse(resolution);
  if (use && !fileUseSites.find(use.kind)?.writes) throw useNotFound();
  await lockForTarget(tx, actor, target, { uses: use ? [use] : [], changesEndpoints: resolution.kind === "new_version", source }, lockAccess);
  // A use the person cannot read is not there for them, whatever else is wrong with it.
  if (use && !await authorizeFileUse(tx, { ...actor, includeOversight: false }, use)) throw useNotFound();
}

/** What the person places themselves. A copy between Spaces is placed by its job alone. */
const PLACED_BY_PERSON: readonly UploadRow["kind"][] = ["upload", "link", "run_output"];

/**
 * Gives a verified ingest its place, under the locks of `authorizeCommit`. It
 * does no file IO and runs the same statements whether or not the Space
 * already stores this content, so nothing tells the two apart.
 */
export async function commitUpload(tx: Queryable, actor: FileActor, input: CommitInput, kinds = PLACED_BY_PERSON): Promise<FileReceipt> {
  const { target, resolution } = input, use = namedUse(resolution);
  const file = use ? (await findFilesInUse(tx, actor.spaceId, [use]))[0] : undefined;
  if (use && !file) throw useNotFound();
  enterLockRank(tx, "ingest");
  const upload = await findUpload(tx, actor, input.upload_id, { lock: true });
  if (!upload || !kinds.includes(upload.kind) || (!upload.open && upload.state !== "committed")) throw uploadNotFound();
  if (upload.state !== "received" || !upload.sha256 || !upload.media_type || !upload.object_key) {
    throw new HttpError(409, "The upload is not ready to be placed", { code: "file_upload_not_ready", state: upload.state });
  }
  if (file && !heldAt(file, actor, target)) {
    throw new HttpError(409, "That file belongs somewhere else", { code: "file_target_mismatch" });
  }
  if (file && resolution.kind === "new_version") await assertMayAddVersion(tx, actor, file);
  // Only after that: the refusal of a type tells that the file is in Reading somewhere.
  const shownInReading = target.kind === "reading"
    || (resolution.kind === "new_version" && !!file?.uses.some((shown) => shown.ref.kind === "source_item"));
  if (shownInReading) assertTypeAllowed(upload.media_type);

  const known = { sha256: upload.sha256, mediaType: upload.media_type, byteSize: upload.received_bytes };
  const blobId = await takeBlob(tx, actor.spaceId, known);
  await recordLocation(tx, actor.spaceId, blobId, { bucket: "files", key: upload.object_key });
  const content: VersionContent = { ...known, blobId, fileName: upload.file_name, title: input.title ?? upload.intent_json.title ?? null,
    origin: { kind: upload.kind, uri: upload.origin_uri, runId: upload.origin_run_id } };

  let placed: PlacedFile;
  if (!file || !use) placed = await placeNewFile(tx, actor, target, content);
  else if (resolution.kind === "new_version") placed = await placeVersion(tx, actor, file, use, content);
  else if (file.newest.blobId !== blobId) throw new HttpError(409, "That file has other content", { code: "file_content_differs" });
  else {
    const place = await placeAt(tx, actor, file, target, use);
    placed = place === "own_file" ? await placeNewFile(tx, actor, target, content)
      : place === "further_use" ? await placeUse(tx, actor, file, target, content) : placedAt(file, place);
  }
  await tx.query(
    `UPDATE file_ingests
        SET state = 'committed', reserved_bytes = 0, object_key = NULL, version_id = $2,
            intent_json = (intent_json - 'source') || jsonb_build_object('use', $3::jsonb), updated_at = now()
      WHERE id = $1`,
    [upload.id, placed.versionId, JSON.stringify(placed.use)],
  );
  return receiptOf(tx, actor, placed);
}

/** A replayed receipt is shown only while the person can still read what it names. */
export async function authorizeReceipt(db: Queryable, actor: FileActor, receipt: FileReceipt): Promise<void> {
  if (!await authorizeFileUse(db, { ...actor, includeOversight: false }, receipt.use, receipt.version_id)) throw useNotFound();
}

/** The Space's one row for this content, locked. A row deleted while we waited is made again. */
export async function takeBlob(tx: Queryable, spaceId: string, content: { sha256: string; mediaType: string; byteSize: number }): Promise<string> {
  enterLockRank(tx, "blob");
  for (;;) {
    await tx.query(
      `INSERT INTO file_blobs (id, space_id, sha256, byte_size, media_type, verified_at, created_at)
       VALUES ($1, $2, $3, $4, $5, now(), now())
       ON CONFLICT (space_id, sha256) WHERE verified_at IS NOT NULL DO NOTHING`,
      [randomUUID(), spaceId, content.sha256, content.byteSize, content.mediaType],
    );
    const row = (await tx.query<{ id: string }>(
      "SELECT id FROM file_blobs WHERE space_id = $1 AND sha256 = $2 AND verified_at IS NOT NULL FOR UPDATE", [spaceId, content.sha256],
    )).rows[0];
    if (row) return row.id;
  }
}

/** The received object becomes the good copy of the content, or a surplus one for the sweep when there already is one. */
export async function recordLocation(tx: Queryable, spaceId: string, blobId: string, object: ObjectKey): Promise<void> {
  await tx.query(
    `INSERT INTO file_blob_locations (id, space_id, blob_id, backend, bucket, object_key, state, checked_at, delete_after, created_at)
     SELECT $1, $2, $3, 'server_local', $5, $4, CASE WHEN stored.good THEN 'deleting' ELSE 'available' END,
            now(), CASE WHEN stored.good THEN now() + ${DELETE_DELAY_SQL} END, now()
       FROM (SELECT EXISTS (SELECT 1 FROM file_blob_locations WHERE blob_id = $3 AND state = 'available') AS good) stored`,
    [randomUUID(), spaceId, blobId, object.key, object.bucket],
  );
}
