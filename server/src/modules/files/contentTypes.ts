import { fileTypeFromBuffer } from "file-type";

/** What `file-type` wants to see of a file to tell its type. */
export const TYPE_SAMPLE_BYTES = 4100;

export const PDF_TYPE = "application/pdf";
const TEXT_TYPE = "text/plain";
const UNKNOWN_TYPE = "application/octet-stream";

/** pdf.js accepts a header within the first 1024 bytes; anything else is not a PDF whatever its declared type. */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024)).includes("%PDF-");
}

/** Whether bytes fed in order are UTF-8 text: no control byte but tab, line feed, form feed and carriage return. */
export class TextCheck {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private text = true;

  update(bytes: Uint8Array): void {
    if (!this.text) return;
    if (bytes.some((byte) => byte === 0x7f || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d))) {
      this.text = false;
      return;
    }
    try {
      this.decoder.decode(bytes, { stream: true });
    } catch {
      this.text = false;
    }
  }

  /** `complete: false` accepts a character cut off at the end of a sample. */
  isText({ complete }: { complete: boolean }): boolean {
    if (this.text && complete) {
      try {
        this.decoder.decode();
      } catch {
        this.text = false;
      }
    }
    return this.text;
  }
}

/**
 * The type of a file from its first bytes and whether it is text. Text is
 * decided first: HTML, SVG and XML are text here, never a type of their own.
 */
export async function detectMediaType(sample: Uint8Array, isText: boolean): Promise<string> {
  if (hasPdfHeader(sample)) return PDF_TYPE;
  if (isText) return TEXT_TYPE;
  const detected = await fileTypeFromBuffer(sample).catch(() => undefined);
  return detected?.mime.split(";")[0]!.trim() || UNKNOWN_TYPE;
}

/** The only types served as themselves, and shown inline when asked. None can run a script. */
const INLINE_TYPES: ReadonlyMap<string, string> = new Map([
  [TEXT_TYPE, "text/plain; charset=utf-8"],
  ...[
    PDF_TYPE,
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif",
    "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/ogg", "audio/flac", "audio/wav",
    "video/mp4", "video/webm", "video/ogg",
  ].map((type) => [type, type] as const),
]);

/** A type the first bytes do not tell from others and that only an application opens; served as itself for a download. */
const DOWNLOAD_TYPES: ReadonlySet<string> = new Set(["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]);

export function servedType(mediaType: string | null, downloadType?: string | null): { contentType: string; inline: boolean } {
  const contentType = INLINE_TYPES.get(mediaType ?? "");
  if (contentType) return { contentType, inline: true };
  return { contentType: downloadType && DOWNLOAD_TYPES.has(downloadType) ? downloadType : UNKNOWN_TYPE, inline: false };
}
