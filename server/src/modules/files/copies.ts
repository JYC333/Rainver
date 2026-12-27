import { randomUUID } from "node:crypto";
import type { FileTarget } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { personalReceiptSpace } from "../access/personalSpace.js";
import type { JobEnvelopeForHandler, JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { dbPool, HttpError, type Queryable } from "../routeUtils/common.js";
import { admitContent, newestVersion, storedContent } from "./additions.js";
import { admitToDisk, lockStorageAccount } from "./admission.js";
import { assertTargetWritable, UPLOAD_IDLE_SQL, uploadPath } from "./ingests.js";
import { LinkRefusedError, receiveLink, type LinkFetch } from "./linkDownload.js";
import { enterLockRank, findFiles, type AccessLock } from "./locks.js";
import { assertTypeAllowed, useNotFound } from "./placement.js";
import { describeUses } from "./reads.js";
import { placeReceived, refusalCode } from "./serverPlacement.js";
import { openAuthorized } from "./serving.js";
import { fileObjectStore } from "./store/index.js";
import { authorizeFileUse } from "./useSites.js";

/*
 * Copies a file a person holds in their Personal Space into a Project of
 * another Space (B4). Content is never shared between Spaces, so a job writes
 * the bytes again as an ingest there and gives it its place as that person,
 * whose rights in both Spaces are asked again at that moment.
 */

export const FILE_COPY_JOB = "file_space_copy";

export interface CopyInput {
  file_id: string;
  target_space_id: string;
  target: Exclude<FileTarget, { project_id: null }>;
}

interface CopySource {
  space_id: string;
  version_id: string;
}

/** The file outside the recycle bin that the person holds in their Personal Space, with a use through which they alone may read this version. */
async function ownVersion(db: Queryable, userId: string, versionId: string) {
  const reader = { spaceId: await personalReceiptSpace(db, userId), userId, includeOversight: false };
  const [file] = await findFiles(db, reader.spaceId, { versions: [versionId] });
  if (!file || file.holderUserId !== userId) throw useNotFound();
  for (const { ref } of file.uses) {
    const found = await authorizeFileUse(db, reader, ref, versionId);
    if (found) return { reader, file, authorized: found.authorized };
  }
  throw useNotFound();
}

/** Whether the person may ask for this copy. Placing it decides again, under locks. */
export async function authorizeCopy(db: Queryable, userId: string, input: CopyInput): Promise<{ versionId: string; spaceId: string; title: string }> {
  const spaceId = await personalReceiptSpace(db, userId), versionId = await newestVersion(db, spaceId, input.file_id);
  const { reader, file } = await ownVersion(db, userId, versionId);
  if (input.target_space_id === spaceId) {
    throw new HttpError(422, "The file is already in that Space", { code: "file_target_same_space" });
  }
  await assertTargetWritable(db, { spaceId: input.target_space_id, userId }, input.target);
  return { versionId, spaceId, title: (await describeUses(db, reader, [file])).get(file.id)![0]!.title };
}

/** Reserves the copy in the target Space and queues its job. Content the person pays for already needs room on the disk only. */
export async function beginCopy(tx: Queryable, config: ServerConfig, userId: string, input: CopyInput, mayPrepare: boolean) {
  const { versionId, spaceId, title } = await authorizeCopy(tx, userId, input);
  const content = await storedContent(tx, versionId, mayPrepare);
  if (input.target.kind === "reading") assertTypeAllowed(content.mediaType);
  enterLockRank(tx, "account");
  await lockStorageAccount(tx, userId);
  await admitContent(tx, config, userId, content);
  await admitToDisk(tx, fileObjectStore(config), content.byteSize);
  const id = randomUUID(), source: CopySource = { space_id: spaceId, version_id: versionId };
  await new PgJobQueueRepository(tx).enqueue({
    job_type: FILE_COPY_JOB, space_id: input.target_space_id, user_id: userId, payload: { ingest_id: id },
  });
  enterLockRank(tx, "ingest");
  await tx.query(
    `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, declared_bytes, reserved_bytes, received_bytes,
                               object_key, state, intent_json, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'copy', $4, $5, $5, 0, $6, 'receiving', $7::jsonb, now() + ${UPLOAD_IDLE_SQL}, now(), now())`,
    [id, input.target_space_id, userId, content.fileName, content.byteSize, `${input.target_space_id}/${randomUUID()}`,
      JSON.stringify({ target: input.target, title, source })]);
  return { upload_id: id, target_space_id: input.target_space_id, state_path: uploadPath(id), state: "receiving" as const };
}

/** Reads the person's own file into the ingest, once their right to it is confirmed again. */
const readOwnFile = (config: ServerConfig, userId: string): LinkFetch => async ({ intent }, sink, signal) => {
  const db = dbPool(config), { version_id } = intent.source as CopySource;
  const file = await ownVersion(db, userId, version_id).then(({ authorized }) => openAuthorized(config, db, authorized)).catch((error: unknown) => {
    throw error instanceof HttpError && error.statusCode < 500 ? new LinkRefusedError(refusalCode(error)) : error;
  });
  if (file.byteSize > 0) {
    for await (const chunk of await file.read(0, file.byteSize - 1) as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      await sink.chunk(chunk);
    }
  }
  return { finalUrl: "" };
};

/** Gives a received copy its place as the person who asked. */
const placeCopy = (config: ServerConfig, job: JobEnvelopeForHandler, lockAccess: AccessLock) => placeReceived(config, job, lockAccess, {
  kinds: ["copy"], failure: "copy_failed",
  async confirm(tx, actor, { intent_json }) {
    const { version_id } = intent_json.source as CopySource;
    // The source stays where it is until its copy is placed.
    await tx.query("SELECT f.id FROM files f JOIN file_versions v ON v.file_id = f.id WHERE v.id = $1 FOR SHARE OF f", [version_id]);
    await ownVersion(tx, actor.userId, version_id);
  },
});

/** One attempt at a copy. An earlier one may have received the bytes already; then only the place is missing. */
export async function runCopy(config: ServerConfig, job: JobEnvelopeForHandler, signal: AbortSignal, lockAccess: AccessLock) {
  const received = await receiveLink(config, job, signal, readOwnFile(config, String(job.user_id ?? "")));
  return received.state === "failed" ? received : placeCopy(config, job, lockAccess);
}

/** `lockAccess` is `lockSourceRetrievalRelease`, from the composition root. */
export function registerFileCopyJob(registry: JobHandlerRegistry, config: ServerConfig, lockAccess: AccessLock): void {
  registry.register(FILE_COPY_JOB, (job, signal) => runCopy(config, job, signal, lockAccess));
}
