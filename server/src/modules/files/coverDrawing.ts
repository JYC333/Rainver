import type { FileHandle } from "node:fs/promises";
import { pdfInvocation, runPdfProgram, type PdfInvocation } from "./pdfProgram.js";

/* Draws the cover of a PDF in a process of its own (`pdfProgram.ts`). */

export const COVER_LIMITS = {
  /**
   * Memory the process may write to. Its address space is no measure: V8 and one arena per processor reserve
   * several GiB of it that nobody uses.
   */
  memoryBytes: 2 * 1024 * 1024 * 1024,
  wallMs: 30_000,
};
const MAX_PICTURE_BYTES = 4 * 1024 * 1024, HEAD_BYTES = 4, MAX_SIDE = 4_096;
export interface CoverPicture {
  bytes: Buffer;
  width: number;
  height: number;
}

export type CoverInvocation = PdfInvocation;
export const coverInvocation = (parentEnv: NodeJS.ProcessEnv = process.env, limits = COVER_LIMITS): PdfInvocation =>
  pdfInvocation([], limits, parentEnv);

/** What the header of an extended WebP may say it holds, in the order in which that follows it. */
const COLOUR_PROFILE = 0x20, TRANSPARENCY = 0x10;

/**
 * The size of a WebP that is one still picture and nothing else, or null. Its parts must be the ones its header names, each
 * once and in the order of RFC 9649, and add up to the bytes that are there. The size the header states must be that of the
 * picture inside. What the format reserves must be zero, so that no reader finds another picture than this one does.
 */
function webpSize(bytes: Buffer): { width: number; height: number } | null {
  const name = (at: number) => bytes.toString("latin1", at, at + 4);
  if (bytes.length < 12 || name(0) !== "RIFF" || name(8) !== "WEBP" || bytes.readUInt32LE(4) !== bytes.length - 8) return null;
  const parts: { kind: string; body: number; size: number }[] = [];
  for (let at = 12; at < bytes.length;) {
    if (at + 8 > bytes.length || parts.length === 4) return null;
    const part = { kind: name(at), body: at + 8, size: bytes.readUInt32LE(at + 4) }, end = part.body + part.size;
    at = end + part.size % 2;
    if (at > bytes.length || at > end && bytes[end] !== 0) return null;
    parts.push(part);
  }
  const header = parts[0]?.kind === "VP8X" ? parts[0] : null, flags = header?.size === 10 ? bytes[header.body]! : 0;
  const named = [header && "VP8X", flags & COLOUR_PROFILE && "ICCP", flags & TRANSPARENCY && "ALPH", "VP8 "].filter(Boolean);
  if (parts.map((part) => part.kind).join() !== named.join()) return null;
  const { body, size } = parts.at(-1)!;
  // One whole picture that is shown, not a change to an earlier one, and with no wish to be scaled.
  if (size < 10 || (bytes[body]! & 0x11) !== 0x10 || bytes.readUIntBE(body + 3, 3) !== 0x9d012a) return null;
  const width = bytes.readUInt16LE(body + 6), height = bytes.readUInt16LE(body + 8);
  if (width > 0x3fff || height > 0x3fff) return null;
  if (header && (header.size !== 10 || flags & ~(COLOUR_PROFILE | TRANSPARENCY) || bytes.readUIntLE(header.body + 1, 3) !== 0
    || bytes.readUIntLE(header.body + 4, 3) + 1 !== width || bytes.readUIntLE(header.body + 7, 3) + 1 !== height)) return null;
  return { width, height };
}

/** The picture of an answer, or null when it is none. The process has read untrusted bytes, so nothing it says is taken on trust. */
function pictureOf(answer: Buffer): CoverPicture | null {
  if (answer.length <= HEAD_BYTES) return null;
  const bytes = answer.subarray(HEAD_BYTES), size = webpSize(bytes);
  if (!size || size.width !== answer.readUInt16BE(0) || size.height !== answer.readUInt16BE(2)) return null;
  return size.width > 0 && size.height > 0 && size.width <= MAX_SIDE && size.height <= MAX_SIDE ? { bytes, ...size } : null;
}

/**
 * Page 1 of the open PDF as a picture. Null when there is none to be had: no
 * PDF, an encrypted or empty one, or one that needs more than the limits.
 * Throws when the process could not be started, which says nothing of the PDF,
 * and the signal's reason once `signal` ends it.
 */
export async function drawCover(
  pdf: FileHandle, signal: AbortSignal, limits = COVER_LIMITS, { command, args, env }: CoverInvocation = coverInvocation(process.env, limits),
): Promise<CoverPicture | null> {
  const answer = await runPdfProgram(pdf, signal, { command, args, env }, { wallMs: limits.wallMs, answerBytes: MAX_PICTURE_BYTES });
  return answer && pictureOf(answer);
}
