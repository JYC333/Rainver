import yauzl, { type Entry, type ZipFile } from "yauzl";
import { Zip, ZipPassThrough } from "fflate";
import { HttpError } from "../routeUtils/common.js";

export const noteArchiveLimits = { notes: 2000, entries: 5000, archiveBytes: 224 * 1024 * 1024,
  unpackedBytes: 512 * 1024 * 1024, attachmentBytes: 6 * 1024 * 1024, markdownBytes: 512 * 1024 };

/** Nesting itself has no limit in the notes. These only keep a hostile archive from costing without bound. */
const longestPath = 4096, mostSegments = 256;
const invalid = (message: string) => new HttpError(422, message);
export function noteArchivePath(raw: string) {
  const path = raw.normalize("NFC");
  if (path.length > longestPath || /[\x00-\x1f\x7f\\:]/.test(path) ||
      path.split("/").some(part => !part || part === "." || part === ".." || part.length > 180) ||
      path.split("/").length > mostSegments) throw invalid("Unsafe archive path");
  return path;
}

export type NoteImportMember = { size: number; open: () => Promise<AsyncIterable<Uint8Array>> };
export type NoteImportFiles = {
  files: Map<string, NoteImportMember>;
  skipped: { path: string; reason: string }[];
  close: () => void;
};

function openArchive(source: Buffer | string) {
  const options = { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true };
  return new Promise<ZipFile>((resolve, reject) => {
    const ready = (error: Error | null, file: ZipFile) => error || !file ? reject(error) : resolve(file);
    if (typeof source === "string") yauzl.open(source, options, ready);
    else yauzl.fromBuffer(source, options, ready);
  });
}

/** Scan the central directory before inflating content. Keep only metadata and
 * open a member stream when the preview or the writer needs that member. */
export async function openNoteZip(source: string | Buffer): Promise<NoteImportFiles> {
  let zip: ZipFile | undefined;
  try {
    const archive = zip = await openArchive(source);
    if (archive.entryCount > noteArchiveLimits.entries) throw invalid("Archive exceeds 5000 entries");
    const files = new Map<string, NoteImportMember>();
    const skipped: NoteImportFiles["skipped"] = [];
    await new Promise<void>((resolve, reject) => {
      const seen = new Set<string>();
      let total = 0, notes = 0;
      archive.on("error", reject);
      archive.once("end", resolve);
      archive.on("entry", (entry: Entry) => {
        try {
          const directory = entry.fileName.endsWith("/");
          const rawPath = directory ? entry.fileName.slice(0, -1) : entry.fileName;
          if (/^(?:\/|[a-z]:)|(?:^|\/)\.\.(?:\/|$)|\\/i.test(rawPath)) throw invalid("Unsafe archive path");
          const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (mode && mode !== (directory ? 0o040000 : 0o100000) || entry.generalPurposeBitFlag & 1) {
            throw invalid("Archive contains encrypted files, links or special files");
          }
          total += entry.uncompressedSize;
          if (total > noteArchiveLimits.unpackedBytes ||
              (entry.uncompressedSize > 1024 * 1024 && entry.uncompressedSize > entry.compressedSize * 250)) {
            throw invalid("Archive exceeds size or expansion limits");
          }
          let path: string;
          try { path = noteArchivePath(rawPath); }
          catch {
            skipped.push({ path: rawPath.slice(0, 512), reason: "Unsupported archive path" });
            archive.readEntry();
            return;
          }
          const md = /\.(md|markdown)$/i.test(path);
          const max = md ? noteArchiveLimits.markdownBytes : noteArchiveLimits.attachmentBytes;
          const key = path.toLowerCase();
          if (seen.has(key)) skipped.push({ path, reason: "Duplicate archive path (ignoring case)" });
          else if (!directory && !path.startsWith("__MACOSX/") && !path.split("/").at(-1)?.startsWith(".")) {
            if (entry.uncompressedSize > max) skipped.push({ path, reason: md ? "Markdown exceeds 512 KiB" : "Attachment exceeds 6 MiB" });
            else if (md && ++notes > noteArchiveLimits.notes) skipped.push({ path, reason: "Import limit of 2000 Markdown notes reached" });
            else files.set(path, {
              size: entry.uncompressedSize,
              open: () => new Promise((done, fail) => archive.openReadStream(entry, (error, stream) =>
                error || !stream ? fail(invalid("Invalid or unsupported ZIP member")) : done(stream))),
            });
          }
          seen.add(key);
          archive.readEntry();
        } catch (error) { reject(error); }
      });
      archive.readEntry();
    });
    return { files, skipped, close: () => archive.close() };
  } catch (error) {
    zip?.close();
    if (error instanceof HttpError) throw error;
    throw invalid("Invalid or unsupported ZIP archive");
  }
}

export async function readNoteMember(member: NoteImportMember) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const data of await member.open()) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    size += chunk.length;
    if (size > member.size) throw invalid("Archive member expands beyond its declared size");
    chunks.push(chunk);
  }
  if (size !== member.size) throw invalid("Archive member is truncated");
  return Buffer.concat(chunks, size);
}

/** Small archive callers that already have the entire archive. Note intake uses
 * openNoteZip directly so it never retains the inflated collection. */
export async function readNoteZip(bytes: Buffer): Promise<Map<string, Buffer>> {
  const archive = await openNoteZip(bytes);
  try {
    const files = new Map<string, Buffer>();
    for (const [path, member] of archive.files) files.set(path, await readNoteMember(member));
    return files;
  } finally { archive.close(); }
}

export type NoteZipMember = { path: string; bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array> };

/** Stored entries write incrementally, allowing HTTP backpressure to pause
 * opening files and reading their bytes. */
export async function* streamNoteZip(members: AsyncIterable<NoteZipMember>) {
  let chunks: Uint8Array[] = [];
  const zip = new Zip((error, data) => {
    if (error) throw error;
    chunks.push(data);
  });
  function* flush() {
    yield* chunks;
    chunks = [];
  }
  try {
    for await (const { path, bytes } of members) {
      const entry = new ZipPassThrough(noteArchivePath(path));
      zip.add(entry);
      yield* flush();
      for await (const chunk of bytes) {
        entry.push(chunk, false);
        yield* flush();
      }
      entry.push(new Uint8Array(), true);
      yield* flush();
    }
    zip.end();
    yield* flush();
  } finally {
    zip.terminate();
  }
}
