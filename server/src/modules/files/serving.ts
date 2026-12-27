import type { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import rangeParser from "range-parser";
import type { ServerConfig } from "../../config.js";
import { dbPool, HttpError, type Queryable } from "../routeUtils/common.js";
import { detectMediaType, PDF_TYPE, servedType, TextCheck, TYPE_SAMPLE_BYTES } from "./contentTypes.js";
import { COVER_TYPE, coverObject } from "./covers.js";
import type { UploadRow } from "./ingests.js";
import { fileObjectStore, ObjectMissingError, StoreUnavailableError, type ObjectKey } from "./store/index.js";
import { authorizedVersion, type AuthorizedFileUse } from "./useSites.js";

const missing = () => new HttpError(410, "The file is no longer in storage", { detail: "The file is no longer in storage", code: "file_missing" });
const damaged = () => new HttpError(422, "The stored file is damaged", { detail: "The stored file is damaged", code: "file_damaged" });
const unavailable = () => new HttpError(503, "The file storage is not available", { detail: "The file storage is not available", code: "file_store_unavailable" });

/** Content a site has just authorized, found in storage. */
export interface OpenedFile {
  versionId: string;
  fileName: string;
  mediaType: string | null;
  byteSize: number;
  read(start: number, endInclusive: number): Promise<Readable>;
}

/**
 * Finds a good copy of an authorized version: each `available` location in
 * turn, by presence and size. Verification and the regular re-hashing vouch
 * for the bytes themselves.
 */
export async function openAuthorized(config: ServerConfig, db: Queryable, authorized: AuthorizedFileUse): Promise<OpenedFile> {
  const version = authorizedVersion(authorized), store = fileObjectStore(config);
  const { rows } = await db.query<{ bucket: ObjectKey["bucket"]; object_key: string; state: string }>(
    "SELECT bucket, object_key, state FROM file_blob_locations WHERE blob_id = $1 AND state <> 'deleting' ORDER BY created_at, id",
    [version.blobId],
  );
  let sawDamage = false;
  for (const location of rows) {
    if (location.state !== "available") {
      sawDamage ||= location.state === "damaged";
      continue;
    }
    const key: ObjectKey = { bucket: location.bucket, key: location.object_key };
    const found = await inStore(() => store.stat(key));
    if (found && (version.byteSize === null || found.size === version.byteSize)) {
      return {
        versionId: version.versionId, fileName: version.fileName, mediaType: version.mediaType, byteSize: found.size,
        read: (start, end) => inStore(() => store.openRange(key, start, end)),
      };
    }
    sawDamage ||= !!found;
  }
  throw sawDamage ? damaged() : missing();
}

async function inStore<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StoreUnavailableError) throw unavailable();
    if (error instanceof ObjectMissingError) throw missing();
    throw error;
  }
}

/** What keeps a stored file from acting as a page of this site. Set before anything can fail, so that a refusal has them too. */
export function setSafeHeaders(reply: FastifyReply): void {
  reply.headers({
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin",
  });
}

export interface ServeOptions {
  conditional?: boolean;
  /** Shows a PDF in place, also without `disposition=inline` in the request. What else can be shown in place waits to be asked. */
  pdfInline?: boolean;
  /** With `pdfInline`: refuses what would be a download, because this person may only look. */
  viewOnly?: boolean;
  /** Never shows it in place, and names the type of a download that its bytes alone do not tell (`downloadType`). */
  download?: { mediaType: string | null };
  /** Runs once the content is found and before any of it leaves. */
  beforeBytes?: () => Promise<void>;
}

/**
 * Answers a byte request for content a use's site has just authorized for this
 * request. Register `GET` and `HEAD` on one route: a `HEAD` that Fastify
 * derives reads the body to throw it away.
 */
export async function serveFile(
  reply: FastifyReply,
  request: FastifyRequest,
  config: ServerConfig,
  authorized: AuthorizedFileUse,
  options: ServeOptions = {},
): Promise<FastifyReply> {
  setSafeHeaders(reply);
  const file = await openAuthorized(config, dbPool(config), authorized);
  // Content from before files is served before a job has read it: its first bytes tell its type, never what was recorded.
  const mediaType = file.mediaType ?? await typeOfFirstBytes(file.read, file.byteSize, file.byteSize);
  return sendBytes(reply, request, {
    etag: file.versionId, fileName: file.fileName, mediaType,
    size: file.byteSize, stored: file.byteSize, read: file.read,
  }, options);
}

/** An original that could not join, which its owner has just authorized and opened. It is no stored file, and answers like one. */
export async function serveOutside(reply: FastifyReply, request: FastifyRequest, source: ByteSource, options: ServeOptions): Promise<FastifyReply> {
  setSafeHeaders(reply);
  return sendBytes(reply, request, source, options);
}

/** The picture of page 1 of a version, for whoever a use's site has just let read that version. 404 while there is none. */
export async function serveCover(reply: FastifyReply, config: ServerConfig, authorized: AuthorizedFileUse): Promise<FastifyReply> {
  setSafeHeaders(reply);
  const store = fileObjectStore(config), cover = await coverObject(dbPool(config), authorizedVersion(authorized).versionId);
  const size = cover && (await inStore(() => store.stat(cover.key)))?.size;
  if (!cover || !size) throw new HttpError(404, "There is no cover", { detail: "There is no cover", code: "file_cover_missing" });
  const picture = await inStore(() => store.openRange(cover.key, 0, size - 1));
  return reply.headers({ "content-type": COVER_TYPE, "content-disposition": "inline", "content-length": size, "x-accel-buffering": "no" }).send(picture);
}

/** The bytes of an unfinished upload that have arrived. `upload` is the caller's own open upload. */
export async function serveOwnUpload(
  reply: FastifyReply,
  request: FastifyRequest,
  config: ServerConfig,
  upload: UploadRow & { declared_bytes: number },
): Promise<FastifyReply> {
  const store = fileObjectStore(config), key: ObjectKey = { bucket: "files", key: upload.object_key! };
  const read = (start: number, end: number) => inStore(() => store.openRange(key, start, end));
  return sendBytes(reply, request, {
    etag: upload.id, fileName: upload.file_name,
    mediaType: upload.media_type ?? await typeOfFirstBytes(read, upload.declared_bytes, upload.received_bytes),
    size: upload.declared_bytes, stored: upload.received_bytes, read,
  });
}

/** The type the first bytes of a file of `size` show, once enough of them are there to decide. */
async function typeOfFirstBytes(read: ByteSource["read"], size: number, stored: number): Promise<string | null> {
  const wanted = Math.min(TYPE_SAMPLE_BYTES, size);
  if (stored < wanted) return null;
  const chunks: Buffer[] = [];
  if (wanted) for await (const chunk of await read(0, wanted - 1) as AsyncIterable<Buffer>) chunks.push(chunk);
  const sample = Buffer.concat(chunks), text = new TextCheck();
  text.update(sample);
  return detectMediaType(sample, text.isText({ complete: wanted === size }));
}

export interface ByteSource {
  etag: string;
  fileName: string;
  mediaType: string | null;
  /** The length of the whole file. */
  size: number;
  /** How much of it is there. */
  stored: number;
  read(start: number, endInclusive: number): Promise<Readable>;
}

async function sendBytes(reply: FastifyReply, request: FastifyRequest, source: ByteSource, options: ServeOptions = {}): Promise<FastifyReply> {
  const { contentType, inline } = servedType(source.mediaType, options.download?.mediaType), etag = `"${source.etag}"`;
  const range = requestedRange(request, etag, source.size);
  if (range !== "unsatisfiable" && range.end >= source.stored) {
    throw new HttpError(409, "These bytes have not arrived yet", { code: "file_bytes_not_received", received_bytes: source.stored });
  }
  const asked = (request.query as { disposition?: unknown } | undefined)?.disposition === "inline";
  const shown = inline && !options.download && (asked || (!!options.pdfInline && source.mediaType === PDF_TYPE));
  if (options.viewOnly && !shown) throw new HttpError(404, "Not found");
  reply.headers({
    "accept-ranges": "bytes",
    etag,
    "x-accel-buffering": "no",
  });
  if (options.conditional && request.headers["if-none-match"]?.split(",")
    .some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag)) {
    return reply.code(304).send();
  }
  if (range === "unsatisfiable") {
    return reply.code(416).header("content-range", `bytes */${source.size}`).send();
  }
  await options.beforeBytes?.();
  const body = request.method === "HEAD" || source.size === 0 ? undefined : await source.read(range.start, range.end);
  reply.code(range.partial ? 206 : 200).headers({
    "content-type": contentType,
    "content-disposition": contentDisposition(shown ? "inline" : "attachment", source.fileName),
    "content-length": range.end - range.start + 1,
    ...(range.partial ? { "content-range": `bytes ${range.start}-${range.end}/${source.size}` } : {}),
  });
  return reply.send(body);
}

type RequestedRange = { start: number; end: number; partial: boolean } | "unsatisfiable";

/** One satisfiable range, or the whole file for none, several, another unit, a malformed one or an outdated `If-Range`. */
function requestedRange(request: FastifyRequest, etag: string, size: number): RequestedRange {
  const whole = { start: 0, end: size - 1, partial: false };
  const header = request.headers.range, ifRange = request.headers["if-range"];
  if (!header || !/^bytes=[^,]*$/i.test(header) || (ifRange !== undefined && ifRange !== etag)) return whole;
  // `range-parser` calls a suffix longer than the file unsatisfiable; it means the whole file.
  const suffix = /^bytes=\s*-(\d+)\s*$/i.exec(header);
  if (suffix && size > 0 && Number(suffix[1]) >= size) return { ...whole, partial: true };
  const parsed = rangeParser(size, header);
  if (parsed === -1) return "unsatisfiable";
  if (parsed === -2) return whole;
  return { start: parsed[0]!.start, end: parsed[0]!.end, partial: true };
}

/** Both forms of the name, without anything that could end the header, the quotes or a directory, or half a character. */
export function contentDisposition(kind: "inline" | "attachment", fileName: string): string {
  const name = fileName.replace(/[\p{Cc}\p{Cs}"/\\]/gu, "_").trim() || "file";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/%/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
