import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { isTransientDatabaseError } from "../../db/postgresErrors.js";
import { hasPdfHeader } from "../files/contentTypes.js";
import { beginLink, LINK_DOWNLOAD_JOB, LinkRefusedError, prepareLinkStorage, receiveLink, type LinkFetch } from "../files/index.js";
import type { JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { parseArxivReference } from "./connectors/arxiv.js";
import { acquireArxivRequestSlot } from "./connectors/arxivThrottle.js";
import { registerSourceItemFiles, type ItemFilePlace } from "./originalFiles.js";
import { fetchGuarded, OutboundBoundaryError, type OutboundGuard } from "./outboundUrlSafety.js";

/*
 * A PDF above the Space's download limit that a person asked for. Its
 * extraction job is parked while a download of its own receives the file, and
 * runs again to save it (`SourceExtractionWorker`).
 */

/** The key of `extraction_jobs.metadata_json` that names the download a parked job waits for. */
export const LINK_INGEST_KEY = "link_ingest_id";
/** How often a received download could not be placed yet, and when it is tried again: `{ times, at }`. */
const PLACE_RETRY_KEY = "link_place_retry";

/** SQL: whether the job waits before it tries again to place the file it received, so that it keeps no other job from its turn. */
export const placeRetryWaitsSql = (metadata: string): string => `COALESCE((${metadata}->'${PLACE_RETRY_KEY}'->>'at')::timestamptz > now(), false)`;

/** A named arXiv version: the address that finally answers must say it is that one. */
export interface ArxivVersion { base_id: string; version: string }

export interface LargePdf {
  address: string;
  contentMeta: Record<string, unknown>;
  arxiv: ArxivVersion | null;
}

/** What the first fetch settled about the capture. */
export interface LinkCapture {
  captureMethod: "full_text" | "snapshot";
  capturedAt: string;
  metadata: Record<string, unknown>;
}

const FAILURES: Record<string, { status: number; message: string }> = {
  storage_quota_exceeded: { status: 409, message: "The PDF does not fit into your storage" },
  file_too_many_uploads: { status: 429, message: "Too many unfinished uploads" },
  instance_storage_full: { status: 507, message: "The server's storage is full" },
  link_not_pdf: { status: 415, message: "The address no longer gives a PDF" },
  link_version_changed: { status: 502, message: "arXiv answered with another version" },
  link_too_slow: { status: 504, message: "The PDF arrived too slowly" },
  link_refused: { status: 502, message: "The address refused the download" },
  link_unavailable: { status: 502, message: "The PDF could not be downloaded" },
  link_download_ended: { status: 410, message: "The download did not finish in time" },
};

/** A download that ended without the file. Its code is the job's. */
export class LinkDownloadFailure extends HttpError {
  readonly code: string;
  constructor(code: string | null) {
    const known = code !== null && Object.hasOwn(FAILURES, code) ? code : "link_download_ended", { status, message } = FAILURES[known]!;
    super(status, message);
    this.name = "LinkDownloadFailure";
    this.code = known;
  }
}

const PARKED_SQL = "status = 'pending', started_at = NULL";

/** Begins the download and puts the extraction job back until it ended. */
export async function parkForDownload(
  db: Queryable, config: ServerConfig, job: { id: string; space_id: string }, place: ItemFilePlace, pdf: LargePdf, capture: LinkCapture,
): Promise<void> {
  const ingestId = randomUUID();
  await prepareLinkStorage(db, config);
  await withQueryableTransaction(db, async (tx) => {
    const parked = await tx.query(
      `UPDATE extraction_jobs SET ${PARKED_SQL}, metadata_json = (COALESCE(metadata_json, '{}'::jsonb) - '${PLACE_RETRY_KEY}') || jsonb_build_object('${LINK_INGEST_KEY}', $3::text)
        WHERE id = $1 AND space_id = $2 AND status = 'running'`, [job.id, job.space_id, ingestId]);
    if (!parked.rowCount) throw new HttpError(409, "The extraction job is no longer running");
    await beginLink(tx, {
      id: ingestId, spaceId: job.space_id, use: { kind: "source_item", id: place.itemId }, chargedUserId: place.payerUserId,
      fileName: place.fileName, address: pdf.address, intent: { extraction_job_id: job.id, capture, arxiv: pdf.arxiv },
    });
  });
}

/** Puts a job back whose download is still under way. */
export async function parkAgain(db: Queryable, job: { id: string; space_id: string }): Promise<void> {
  await db.query(`UPDATE extraction_jobs SET ${PARKED_SQL} WHERE id = $1 AND space_id = $2 AND status = 'running'`, [job.id, job.space_id]);
}

/** Puts a job back whose received file could not be placed. The wait starts at a minute and doubles up to an hour. */
export async function parkForPlaceRetry(db: Queryable, job: { id: string; space_id: string }): Promise<void> {
  await db.query(
    `UPDATE extraction_jobs SET ${PARKED_SQL}, metadata_json = metadata_json || jsonb_build_object('${PLACE_RETRY_KEY}', jsonb_build_object(
              'times', tried.times + 1, 'at', now() + least(interval '1 minute' * power(2, least(tried.times, 10)), interval '1 hour')))
       FROM (SELECT COALESCE((metadata_json->'${PLACE_RETRY_KEY}'->>'times')::int, 0) AS times FROM extraction_jobs WHERE id = $1) tried
      WHERE id = $1 AND space_id = $2 AND status = 'running'`, [job.id, job.space_id]);
}

/** Whether placing a received file may succeed later as it is: the storage or the database failed, or something else held or changed the file. */
export function mayPlaceLater(error: unknown): boolean {
  if (isTransientDatabaseError(error)) return true;
  if (!(error instanceof HttpError)) return false;
  // The ingest itself has ended or lost its object: nothing brings it back.
  const code = (error.responseBody as { code?: unknown } | undefined)?.code;
  return error.statusCode === 503 || (error.statusCode === 409 && code !== "file_upload_not_ready");
}

/** A named version is only that version when the address that finally answered says so. */
export function namesArxivVersion(finalUrl: string | undefined, wanted: ArxivVersion): boolean {
  const served = finalUrl ? parseArxivReference(finalUrl) : null;
  return served?.baseId === wanted.base_id && served.version === wanted.version;
}

const PASSING_STATUS = new Set([408, 425, 429]);

/** Fetches the exact address through the outbound boundary, without a size limit of its own, and lets nothing but a PDF through. */
export const fetchLargePdf = (guard?: OutboundGuard): LinkFetch => async ({ address, intent }, sink, signal) => {
  const arxiv = intent.arxiv as ArxivVersion | null | undefined;
  if (parseArxivReference(address)) await acquireArxivRequestSlot();
  signal.throwIfAborted();
  // The first bytes wait until they show what the body is.
  let head: Uint8Array | null = new Uint8Array(0), announced = 0;
  const check = async () => {
    const first = head!;
    if (!hasPdfHeader(first)) throw new LinkRefusedError("link_not_pdf");
    head = null;
    // Room is asked for once it is a PDF: a web page is none, whatever its size, and that is what the person must hear.
    if (announced) await sink.expect(announced);
    await sink.chunk(first);
  };
  const response = await fetchGuarded({
    url: address, headers: { "accept-encoding": "identity" }, maxDownloadBytes: Number.MAX_SAFE_INTEGER, deadlineMs: 3 * 60 * 60_000, signal,
  }, guard, {
    onResponse: async ({ url, headers }) => {
      // A coded body is another file than the one its announced size and the limits are about.
      if ((headers.get("content-encoding") ?? "identity").trim().toLowerCase() !== "identity") throw new LinkRefusedError("link_not_pdf");
      if (arxiv && !namesArxivVersion(url, arxiv)) throw new LinkRefusedError("link_version_changed");
      const declared = Number(headers.get("content-length"));
      if (Number.isSafeInteger(declared) && declared > 0) announced = declared;
    },
    onChunk: async (chunk) => {
      if (!head) return sink.chunk(chunk);
      head = Buffer.concat([head, chunk]);
      if (head.byteLength >= 1024 || hasPdfHeader(head)) await check();
    },
  }).catch((error: unknown) => {
    // Every refusal ends the link at once, also a lookup that failed only for now: trying again would tell which it was.
    if (error instanceof OutboundBoundaryError) throw new LinkRefusedError("link_refused");
    throw error;
  });
  if (!response.ok) {
    if (response.status < 500 && !PASSING_STATUS.has(response.status)) throw new LinkRefusedError("link_refused");
    throw new Error(`The address answered ${response.status}`);
  }
  if (head) await check();
  return { finalUrl: response.url };
};

export function registerLinkDownloadHandler(registry: JobHandlerRegistry, config: ServerConfig): void {
  registry.registerWorkerSetup(registerSourceItemFiles);
  registry.register(LINK_DOWNLOAD_JOB, (job, signal) => receiveLink(config, job, signal, fetchLargePdf()));
}
