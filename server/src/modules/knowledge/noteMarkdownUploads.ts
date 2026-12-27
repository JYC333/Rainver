import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyRequest } from "fastify";
import { noteArchiveLimits as limits, noteArchivePath, openNoteZip, type NoteImportFiles } from "../archives/noteZip.js";
import { HttpError } from "../routeUtils/common.js";

export const noteUploadLifetime = 60 * 60 * 1000;
const uploadIdleTimeout = 60_000;
const markdown = /\.(?:md|markdown)$/i;
const zipName = /\.zip$/i;

export async function receiveNoteUpload(root: string, request: FastifyRequest) {
  if (!request.isMultipart()) throw new HttpError(415, "Send Markdown files as multipart/form-data");
  const raw = request.raw;
  const disconnected = () => raw.aborted || (raw.destroyed && !raw.readableEnded);
  const truncated = new HttpError(422, "Incomplete multipart upload");
  if (disconnected()) throw truncated;
  await mkdir(root, { mode: 0o700, recursive: true });
  const directory = await mkdtemp(join(root, "upload-"));
  const dispose = () => rm(directory, { recursive: true, force: true });
  const uploads: { name: string; path: string; size: number }[] = [];
  const abort = new AbortController();
  const closed = () => { if (!raw.readableEnded) abort.abort(truncated); };
  const idle = setTimeout(() => {
    abort.abort(new HttpError(408, "Markdown upload stopped making progress"));
    raw.destroy();
  }, uploadIdleTimeout);
  idle.unref();
  const progress = () => idle.refresh();
  raw.once("close", closed);
  let total = 0, folder: string | null = null, receivedFolder = false;
  try {
    if (disconnected()) throw truncated;
    const parts = request.parts({ limits: {
      files: limits.notes, fields: 1, parts: limits.notes + 2, fieldSize: 64, fileSize: limits.archiveBytes + 1,
    } });
    // Start multipart parsing before observing raw progress. On abort, the
    // parser's pending next part or its current file may never finish.
    let next = parts.next();
    const stopped = new Promise<never>((_resolve, reject) => {
      abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
    });
    raw.on("data", progress);
    for (;;) {
      const { value: part, done } = await Promise.race([next, stopped]);
      abort.signal.throwIfAborted();
      if (done) break;
      if (part.type === "field") {
        if (receivedFolder || part.fieldname !== "folder_id" || part.valueTruncated || typeof part.value !== "string" ||
            part.value && !/^[a-z0-9_-]{1,36}$/i.test(part.value)) throw new HttpError(422, "Invalid import destination");
        receivedFolder = true;
        folder = part.value || null;
        next = parts.next();
        continue;
      }
      const path = join(directory, String(uploads.length));
      let size = 0;
      const max = zipName.test(part.filename) ? limits.archiveBytes : limits.markdownBytes;
      const meter = new Transform({ transform(chunk, _encoding, done) {
        total += chunk.length;
        size += chunk.length;
        if (total > limits.archiveBytes) done(new HttpError(413, "Upload exceeds 224 MiB"));
        else done(null, size <= max ? chunk : undefined);
      } });
      await pipeline(part.file, meter, createWriteStream(path, { mode: 0o600, flags: "wx" }), { signal: abort.signal });
      if (part.file.truncated) throw new HttpError(413, "Upload exceeds 224 MiB");
      uploads.push({ name: part.filename, path, size });
      next = parts.next();
    }
    if (!uploads.length || uploads.length > limits.notes) throw new HttpError(422, "Choose up to 2000 Markdown files or one ZIP");
    if (uploads.some(upload => zipName.test(upload.name)) && uploads.length !== 1) {
      throw new HttpError(422, "Select a ZIP by itself");
    }
    async function open(): Promise<NoteImportFiles> {
      const first = uploads[0]!;
      if (zipName.test(first.name)) return openNoteZip(first.path);
      const files: NoteImportFiles["files"] = new Map(), skipped: NoteImportFiles["skipped"] = [];
      const seen = new Set<string>();
      for (const upload of uploads) {
        let name: string;
        try { name = noteArchivePath(upload.name); }
        catch { skipped.push({ path: upload.name.slice(0, 512), reason: "Unsupported filename" }); continue; }
        const key = name.toLowerCase();
        if (seen.has(key)) skipped.push({ path: name, reason: "Duplicate filename (ignoring case)" });
        else if (!markdown.test(name)) skipped.push({ path: name, reason: "Not a Markdown file" });
        else if (upload.size > limits.markdownBytes) skipped.push({ path: name, reason: "Markdown exceeds 512 KiB" });
        else files.set(name, { size: upload.size, open: async () => createReadStream(upload.path) });
        seen.add(key);
      }
      return { files, skipped, close: () => {} };
    }
    return { folder, directory, open, dispose };
  } catch (error) {
    await dispose();
    abort.signal.throwIfAborted();
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, "Invalid multipart upload or upload limit exceeded");
  } finally {
    clearTimeout(idle);
    raw.off("close", closed);
    raw.off("data", progress);
  }
}

/** A restart invalidates the preview. Remove abandoned upload directories
 * after a grace period, including after a process died before its timer ran. */
export async function sweepNoteUploads(root: string, active: Set<string>) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^upload-[a-z0-9]{6}$/i.test(entry.name)) continue;
    const path = join(root, entry.name);
    if (active.has(path)) continue;
    const info = await stat(path).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 2 * noteUploadLifetime) await rm(path, { recursive: true, force: true });
  }
}
