import { randomUUID } from "node:crypto";
import { FILE_UPLOAD_CHUNK_BYTES, type FileTarget, type FileUploadState, type FileUseRef } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { assertProjectReadable, assertProjectWriter } from "../access/projectAuthority.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { admitToDisk, admitToQuota, BEGUN_BY_PERSON_SQL, lockStorageAccount } from "./admission.js";
import { enterLockRank } from "./locks.js";
import { fileObjectStore } from "./store/index.js";
import { authorizeFileUse, fileUseSites, targetUseKind, type FileActor } from "./useSites.js";

/** How long an upload waits after its last byte. */
export const UPLOAD_IDLE_SQL = "interval '72 hours'";

export const uploadPath = (uploadId: string) => `/api/v1/files/uploads/${uploadId}`;

/** An upload that does not exist, has ended or is someone else's; the three look the same. */
export const uploadNotFound = () => new HttpError(404, "Upload not found", { detail: "Upload not found", code: "file_upload_not_found" });

export interface UploadRow {
  id: string;
  /** Sent by the person, or brought by the server: from an address (`link`), an Artifact (`run_output`) or another Space (`copy`). */
  kind: "upload" | "copy" | "link" | "run_output";
  state: FileUploadState["state"];
  file_name: string;
  /** Null while nobody has said how large a file from an address is. */
  declared_bytes: number | null;
  received_bytes: number;
  object_key: string | null;
  sha256: string | null;
  media_type: string | null;
  failure_code: string | null;
  version_id: string | null;
  intent_json: { target: FileTarget; title?: string | null; source?: { space_id: string; version_id: string } | { artifact_id: string }; use?: FileUseRef;
    /** Set when an Agent asked for the import: the Project of the conversation it did so in, or null in the person's own Assistant. */
    agent?: { project_id: string | null; alone: boolean } };
  origin_uri: string | null;
  origin_run_id: string | null;
  expires_at: string;
  /** Still receiving, verifying or waiting for its place, and not past its time. */
  open: boolean;
}

/**
 * A person's own upload, or the copy or import they asked for, in the Space where it ends, whatever its state. The download
 * that a site began for an object of its own is not among them.
 */
export async function findUpload(db: Queryable, actor: FileActor, uploadId: string, options: { lock?: boolean } = {}): Promise<UploadRow | null> {
  const row = (await db.query<UploadRow & { declared_bytes: string | null; received_bytes: string; expires_at: string | Date }>(
    `SELECT id, kind, state, file_name, declared_bytes, received_bytes, object_key, sha256, media_type, failure_code,
            version_id, intent_json, origin_uri, origin_run_id, expires_at,
            state IN ('receiving', 'verifying', 'received') AND expires_at > now() AS open
       FROM file_ingests
      WHERE id = $1 AND space_id = $2 AND user_id = $3 AND ${BEGUN_BY_PERSON_SQL}${options.lock ? " FOR UPDATE" : ""}`,
    [uploadId, actor.spaceId, actor.userId],
  )).rows[0];
  return row ? {
    ...row,
    declared_bytes: row.declared_bytes === null ? null : Number(row.declared_bytes),
    received_bytes: Number(row.received_bytes),
    expires_at: new Date(row.expires_at).toISOString(),
  } : null;
}

/** An upload whose bytes the person sends now. */
export async function findOpenUpload(db: Queryable, actor: FileActor, uploadId: string): Promise<(UploadRow & { declared_bytes: number }) | null> {
  const row = await findUpload(db, actor, uploadId);
  return row?.open && row.kind === "upload" && row.declared_bytes !== null ? { ...row, declared_bytes: row.declared_bytes } : null;
}

/** Refuses a place that cannot take a file before any byte is sent. Commit decides again, under locks. */
export async function assertTargetWritable(db: Queryable, actor: FileActor, target: FileTarget): Promise<void> {
  if (!fileUseSites.find(targetUseKind(target))?.writes) {
    throw new HttpError(422, "Files cannot be added there", { code: "file_target_unavailable" });
  }
  if (target.project_id === null) return;
  await assertProjectReadable(db, actor.spaceId, target.project_id, actor.userId);
  await assertProjectWriter(db, actor.spaceId, target.project_id, actor.userId);
}

export async function beginUpload(
  tx: Queryable,
  config: ServerConfig,
  actor: FileActor,
  input: { fileName: string; byteSize: number; target: FileTarget },
): Promise<{ upload_id: string; upload_path: string; chunk_bytes: number; expires_at: string }> {
  enterLockRank(tx, "account");
  await lockStorageAccount(tx, actor.userId);
  await admitToQuota(tx, config, actor.userId, input.byteSize);
  await admitToDisk(tx, fileObjectStore(config), input.byteSize);
  const id = randomUUID();
  const { expires_at } = (await tx.query<{ expires_at: string | Date }>(
    `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, declared_bytes, reserved_bytes, received_bytes,
                               object_key, state, intent_json, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'upload', $4, $5, $5, 0, $6, 'receiving', $7::jsonb, now() + ${UPLOAD_IDLE_SQL}, now(), now())
     RETURNING expires_at`,
    [id, actor.spaceId, actor.userId, input.fileName, input.byteSize, `${actor.spaceId}/${randomUUID()}`, JSON.stringify({ target: input.target })],
  )).rows[0]!;
  return { upload_id: id, upload_path: uploadPath(id), chunk_bytes: FILE_UPLOAD_CHUNK_BYTES, expires_at: new Date(expires_at).toISOString() };
}

/**
 * Ends an upload and gives its reservation back. The row keeps its object key,
 * because the object is still there. Cancelling again changes nothing.
 */
export async function cancelUpload(tx: Queryable, actor: FileActor, uploadId: string): Promise<{ upload_id: string; state: "cancelled" }> {
  enterLockRank(tx, "ingest");
  const upload = await findUpload(tx, actor, uploadId, { lock: true });
  if (!upload || (!upload.open && upload.state !== "cancelled")) throw uploadNotFound();
  if (upload.state !== "cancelled") {
    await tx.query("UPDATE file_ingests SET state = 'cancelled', reserved_bytes = 0, updated_at = now() WHERE id = $1", [uploadId]);
  }
  return { upload_id: uploadId, state: "cancelled" };
}

/** What the uploader's client polls. After commit it names the result, while the person can still open it. */
export async function uploadState(db: Queryable, actor: FileActor, uploadId: string): Promise<FileUploadState> {
  const upload = await findUpload(db, actor, uploadId);
  if (!upload) throw uploadNotFound();
  const use = upload.intent_json.use;
  const shown = upload.version_id && use
    ? await authorizeFileUse(db, { ...actor, includeOversight: false }, use, upload.version_id)
    : null;
  return {
    upload_id: upload.id,
    state: upload.state,
    file_name: upload.file_name,
    // A size that the sender only announced gives way to what arrived.
    byte_size: (upload.sha256 ? upload.received_bytes : upload.declared_bytes) || null,
    received_bytes: upload.received_bytes,
    media_type: upload.media_type,
    failure_code: upload.failure_code,
    expires_at: upload.expires_at,
    receipt: shown && use
      ? { file_id: shown.fileId, version_id: shown.versionId, ordinal: shown.ordinal, use, open_path: shown.grant.open_path }
      : null,
  };
}
