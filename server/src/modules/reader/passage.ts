import { HttpError } from "../routeUtils/common.js";

/** One passage of a Reader document's plain text for the personal Assistant's model (`reader.documents.get`). */

/** The passage the model is given when it names no length, and the most it may ask for. */
export const READER_BODY_TEXT_LIMIT = 8_000, READER_BODY_TEXT_MAX = 16_000;
/**
 * The most a passage may take once serialized (`JSON.stringify`, its quotes included): an escaped character (a quote,
 * a backslash, a control character) counts as it is sent, so a passage of the asked length is cut shorter rather than
 * outgrow the model's result budget (`MAX_MODEL_RESULT_CHARS`, with room for the title and the selector).
 */
export const READER_BODY_SERIALIZED_MAX = 16_000;
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** What one code unit costs once serialized when it is not half of a pair: `JSON.stringify`'s escapes. */
function escapedLength(code: number): number {
  if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) return 2;
  // Another control character, or a lone surrogate, is sent as `\uXXXX`.
  return code < 0x20 || (code >= 0xd800 && code <= 0xdfff) ? 6 : 1;
}

/**
 * One passage of a document's plain text, in whole characters (a surrogate pair is one character of two code units):
 * from `offset` (an offset inside a character starts at that character), as many whole characters as fit in `limit` code
 * units and in `READER_BODY_SERIALIZED_MAX` once serialized — but always at least one, so a character of two code units
 * is given whole even when `limit` is 1. Only whole-character ends are measured, so a later end that fits is never
 * missed for an earlier one that would split a pair. Every passage before the end moves on (`end > offset`); an offset
 * at or past the end gives an empty passage at the end.
 */
export function readerPassage(text: string, offset: number, limit: number): { start: number; end: number } {
  let start = Math.min(offset, text.length);
  if (start > 0 && start < text.length && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) start--;
  let end = start, serialized = 2;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    const width = isHigh(code) && end + 1 < text.length && isLow(text.charCodeAt(end + 1)) ? 2 : 1;
    const cost = width === 2 ? 2 : escapedLength(code);
    if (end > start && (end + width - start > limit || serialized + cost > READER_BODY_SERIALIZED_MAX)) break;
    end += width;
    serialized += cost;
  }
  return { start, end };
}

/** A whole number a passage selector gives in `query[name]`, or `fallback` when it gives none; refused (422) otherwise. */
export function passageNumber(query: Readonly<Record<string, string | undefined>>, name: string, fallback: number, min: number, max: number): number {
  const raw = query[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new HttpError(422, `${name} must be a whole number from ${min} to ${max}`);
  return parsed;
}
