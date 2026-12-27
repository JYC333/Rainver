import { randomUUID } from "node:crypto";
import type { FileTarget } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { JobEnvelopeForHandler, JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { dbPool, HttpError, type Queryable } from "../routeUtils/common.js";
import { admitToDisk, admitToQuota, lockStorageAccount } from "./admission.js";
import { authorizeCommit, type CommitInput } from "./commit.js";
import { assertTargetWritable, findUpload, UPLOAD_IDLE_SQL, uploadPath, type UploadRow } from "./ingests.js";
import { LinkRefusedError, receiveLink, type LinkFetch, type LINK_TIMING } from "./linkDownload.js";
import { enterLockRank, type AccessLock, type GateClosure } from "./locks.js";
import { fileReaders } from "./placement.js";
import { uploadMatches } from "./reads.js";
import { placeReceived, refusalCode } from "./serverPlacement.js";
import { fileObjectStore } from "./store/index.js";
import type { FileActor } from "./useSites.js";

/*
 * Imports a file a person names: the PDF at an address, or the stored file of
 * an Artifact they can read. A job receives the bytes and gives them their
 * place as that person, unless the target already holds a file of the same
 * content or name: then the file waits as `received` for the person to decide
 * with `file.upload.commit`, as an upload does.
 */

export const FILE_IMPORT_JOB = "file_import";

export interface ImportInput {
  from: { url: string } | { artifact_id: string };
  target: FileTarget;
  title?: string;
}

export interface ImportableArtifact {
  fileName: string;
  byteSize: number;
  runId: string | null;
}

/** Where the bytes of an import go. */
export interface ImportPlace {
  target: FileTarget;
  /**
   * The people who read the file that takes the bytes as its new version. It shows them at every place it has, whatever
   * the target says, so these are the ones the import must not tell anything new. Null when it becomes a file of its own.
   */
  versionReaders: readonly string[] | null;
  /**
   * Set when an Agent asks. It takes Artifacts of that Project only (null: of no Project), and shares only what is shared
   * already. Unless the person is `alone` in the conversation, now and later, it knows no other Artifact either.
   */
  agent?: { project_id: string | null; alone: boolean };
}

/** The modules that hold what can be imported answer for it. They use files, not the reverse, so the composition root passes them in. */
export interface ImportSources {
  /** Fetches an address through the outbound boundary. */
  fetchLink: LinkFetch;
  artifacts: {
    /** Refuses unless this person, alone, may put the Artifact's file at that place now. */
    authorize(db: Queryable, actor: FileActor, artifactId: string, place: ImportPlace): Promise<void>;
    /** The stored file, or a refusal that says why there is none to import. */
    describe(config: ServerConfig, db: Queryable, actor: FileActor, artifactId: string): Promise<ImportableArtifact>;
    /** Its bytes, or null when they are gone. */
    read(config: ServerConfig, db: Queryable, actor: FileActor, artifactId: string): Promise<AsyncIterable<Uint8Array> | null>;
    /** Everything that decides who reads the Artifact, for the locks of the write that asks `authorize`. */
    closure(tx: Queryable, actor: FileActor, artifactId: string): Promise<GateClosure>;
  };
}

/** What the last part of the address calls the file. */
function linkFileName(url: string): string {
  const { hostname, pathname } = new URL(url), last = pathname.split("/").filter(Boolean).at(-1) ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // An address may hold a lone percent sign.
  }
  name = name.replace(/[\p{Cc}/\\]+/gu, " ").trim().slice(0, 500) || hostname;
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

/** Whether the person may ask for this import. Placing it decides again, under locks. */
export async function authorizeImport(db: Queryable, actor: FileActor, input: ImportInput, sources: ImportSources, agent?: ImportPlace["agent"]): Promise<void> {
  await assertTargetWritable(db, actor, input.target);
  if ("artifact_id" in input.from) await sources.artifacts.authorize(db, actor, input.from.artifact_id, { target: input.target, versionReaders: null, agent });
}

/** Records the import and queues its job. The size of an Artifact is reserved now, that of a link when its address says it. */
export async function beginImport(tx: Queryable, config: ServerConfig, actor: FileActor, input: ImportInput, sources: ImportSources, agent?: ImportPlace["agent"]) {
  const { from, target, title } = input, id = randomUUID();
  const artifact = "artifact_id" in from ? await sources.artifacts.describe(config, tx, actor, from.artifact_id) : null;
  enterLockRank(tx, "account");
  await lockStorageAccount(tx, actor.userId);
  // An address may turn out to be a web page, which is no file and needs no room: what arrives is admitted as it comes.
  const known = artifact?.byteSize ?? 0;
  await admitToQuota(tx, config, actor.userId, known);
  await admitToDisk(tx, fileObjectStore(config), known);
  await new PgJobQueueRepository(tx).enqueue({
    job_type: FILE_IMPORT_JOB, space_id: actor.spaceId, user_id: actor.userId, payload: { ingest_id: id },
  });
  enterLockRank(tx, "ingest");
  await tx.query(
    `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, declared_bytes, reserved_bytes, received_bytes, object_key, state,
                               intent_json, origin_uri, origin_run_id, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::bigint, COALESCE($6::bigint, 0), 0, $7, 'receiving', $8::jsonb, $9, $10, now() + ${UPLOAD_IDLE_SQL}, now(), now())`,
    [id, actor.spaceId, actor.userId, artifact ? "run_output" : "link", artifact?.fileName ?? linkFileName((from as { url: string }).url),
      artifact?.byteSize ?? null, `${actor.spaceId}/${randomUUID()}`,
      JSON.stringify({ target, ...(title ? { title } : {}), ...("artifact_id" in from ? { source: { artifact_id: from.artifact_id } } : {}), ...(agent ? { agent } : {}) }),
      "url" in from ? from.url : null, artifact?.runId ?? null]);
  return { upload_id: id, state_path: uploadPath(id), state: "receiving" as const };
}

const artifactOf = (intent: UploadRow["intent_json"]): string | null =>
  intent.source && "artifact_id" in intent.source ? intent.source.artifact_id : null;

/** What an import still under way takes from an Artifact, as something to lock. */
async function sourceClosure(tx: Queryable, actor: FileActor, ingest: UploadRow, sources: ImportSources): Promise<GateClosure | undefined> {
  const artifactId = artifactOf(ingest.intent_json);
  return artifactId ? sources.artifacts.closure(tx, actor, artifactId) : undefined;
}

/** The right to the Artifact that a received file came from, for the place it goes to now. Called with the locks of `sourceClosure` held. */
async function confirmSource(
  tx: Queryable, actor: FileActor, ingest: UploadRow, { target, resolution }: CommitInput, sources: ImportSources, agent?: ImportPlace["agent"],
): Promise<void> {
  const artifactId = artifactOf(ingest.intent_json);
  if (!artifactId) return;
  await sources.artifacts.authorize(tx, actor, artifactId, {
    target, versionReaders: resolution.kind === "new_version" ? await fileReaders(tx, actor.spaceId, resolution.use) : null, agent,
  });
}

/** `authorizeCommit` for a place the person names themselves with `file.upload.commit`, which may be that of an import. */
export async function authorizePlacement(
  tx: Queryable, actor: FileActor, input: CommitInput, lockAccess: AccessLock, sources: ImportSources,
): Promise<void> {
  const ingest = await findUpload(tx, actor, input.upload_id), open = ingest?.open ? ingest : null;
  await authorizeCommit(tx, actor, input, lockAccess, open ? await sourceClosure(tx, actor, open, sources) : undefined);
  if (open) await confirmSource(tx, actor, open, input, sources);
}

const readArtifact = (config: ServerConfig, actor: FileActor, sources: ImportSources): LinkFetch => async ({ intent }, sink, signal) => {
  const db = dbPool(config), { target, agent } = intent as unknown as UploadRow["intent_json"], id = artifactOf(intent as unknown as UploadRow["intent_json"])!;
  const bytes = await sources.artifacts.authorize(db, actor, id, { target, versionReaders: null, agent }).then(() => sources.artifacts.read(config, db, actor, id)).catch((error: unknown) => {
    throw error instanceof HttpError && error.statusCode < 500 ? new LinkRefusedError(refusalCode(error)) : error;
  });
  if (!bytes) throw new LinkRefusedError("file_missing");
  for await (const chunk of bytes) {
    signal.throwIfAborted();
    await sink.chunk(chunk);
  }
  return { finalUrl: "" };
};

/** One attempt at an import. An earlier one may have received the bytes already; then only the place is missing. */
export async function runImport(
  config: ServerConfig, job: JobEnvelopeForHandler, signal: AbortSignal, lockAccess: AccessLock, sources: ImportSources, timing?: typeof LINK_TIMING,
) {
  const actor = { spaceId: job.space_id, userId: String(job.user_id ?? "") };
  const fetch: LinkFetch = (link, sink, stop) => (link.address ? sources.fetchLink : readArtifact(config, actor, sources))(link, sink, stop);
  const received = await receiveLink(config, job, signal, fetch, timing);
  return received.state === "failed" ? received : placeReceived(config, job, lockAccess, {
    kinds: ["link", "run_output"], failure: "import_failed",
    source: (tx, by, ingest) => sourceClosure(tx, by, ingest, sources),
    // What the person decides themselves is asked as theirs (`authorizePlacement`); this is still what the Agent asked for.
    confirm: (tx, by, ingest, input) => confirmSource(tx, by, ingest, input, sources, ingest.intent_json.agent),
    leftToPerson: async (tx, by, { id, intent_json }) =>
      (await uploadMatches(tx, by, { upload_ids: [id], target: intent_json.target })).uploads[0]!.matches.length > 0,
  });
}

/** `lockAccess` is `lockSourceRetrievalRelease`; it and the sources come from the composition root. */
export function registerFileImportJob(registry: JobHandlerRegistry, config: ServerConfig, lockAccess: AccessLock, sources: ImportSources): void {
  registry.register(FILE_IMPORT_JOB, (job, signal) => runImport(config, job, signal, lockAccess, sources));
}
