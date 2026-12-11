import { createHash } from "node:crypto";
import { HttpError } from "../routeUtils/common.js";
import { READER_BODY_TEXT_LIMIT, READER_BODY_TEXT_MAX, readerPassage } from "../reader/passage.js";
import { MODEL_NARROWED } from "./personReadEntry.js";

/**
 * One row of a list read whose text alone may be too large for the personal Assistant's model (a long Agent reply in a
 * direct chat, a long quote of an annotation): the model reads that row by its id (`PersonReadEntry.rowPassage`'s
 * `idQuery`, as a Room transcript's `message_id`) one passage of its text at a time — the same whole-character window as
 * a Reader document's or a Room message's (`readerPassage`, `text_offset` and `text_limit`, 8,000 by default and 16,000
 * at most) — each naming the version of the text it comes from (`text_version`), so a passage after the first is refused
 * (409) once that text changed rather than joined to another text's.
 */
export const ROW_TEXT_KEYS = ["text_offset", "text_limit", "text_version"] as const;

/** The passage the model asked for of one row's text. */
export interface RowTextWindow { offset: number; limit: number; version: string | null }

/** The version of a row's text a passage names: a digest of that text alone, the same for every passage of it. */
export const rowTextVersion = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);

const ROW_TEXT_CHANGED = "This text changed since the passage that gave this text_version: read it again from text_offset 0 without text_version";

/**
 * The passage window of a model read (`text_offset`, `text_limit`, `text_version`), only of the one row its `idQuery`
 * names, or null when it reads the list as usual. Refused (422) when malformed: whole numbers, a limit of 1 to
 * `READER_BODY_TEXT_MAX`, the row named, and — for a passage after the first — the `text_version` its previous passage gave.
 */
export function rowTextWindow(query: Readonly<Record<string, string | undefined>>, idQuery: string): RowTextWindow | null {
  const asked = ROW_TEXT_KEYS.some(key => query[key] !== undefined);
  if (!asked) return query[idQuery] ? { offset: 0, limit: READER_BODY_TEXT_LIMIT, version: null } : null;
  if (!query[idQuery]) throw new HttpError(422, `text_offset, text_limit and text_version read on one row: pass its ${idQuery}`);
  const value = (name: string, fallback: number, min: number, max: number) => {
    const raw = query[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new HttpError(422, `${name} must be a whole number from ${min} to ${max}`);
    return parsed;
  };
  const offset = value("text_offset", 0, 0, Number.MAX_SAFE_INTEGER), limit = value("text_limit", READER_BODY_TEXT_LIMIT, 1, READER_BODY_TEXT_MAX);
  const raw = query.text_version;
  const version = raw === undefined || raw === "" ? null : /^[0-9a-f]{32}$/.test(raw) ? raw : undefined;
  if (version === undefined) throw new HttpError(422, "text_version must be the text_version a previous passage gave, unchanged");
  if (offset > 0 && version === null) throw new HttpError(422, "text_version is required with a text_offset above 0: pass the text_version of the passage you read on from");
  return { offset, limit, version };
}

/** A row's text as the model reads it in passages: the field's string, or none. */
const textOf = (row: Record<string, unknown>, field: string) => typeof row[field] === "string" ? row[field] as string : "";

/** Why one row named by its id may not be given as this passage: its text changed since the `text_version` asked for. */
export function rowTextRefusal(row: unknown, field: string, window: RowTextWindow): { status: number; detail: string } | null {
  const value = row && typeof row === "object" ? row as Record<string, unknown> : {};
  return window.version !== null && window.version !== rowTextVersion(textOf(value, field)) ? { status: 409, detail: ROW_TEXT_CHANGED } : null;
}

/** How one list read gives a row by its id, one passage of its text at a time (`PersonReadEntry.rowPassage`). */
export interface RowPassage {
  /** The query key naming the row (`message_id`, `annotation_id`), honoured on the model path and the person's card alone. */
  idQuery: string;
  /** The row's text read in passages (`content`, `quote_text`). */
  field: string;
  /**
   * The only other fields of the row a passage carries, each of a bounded size (ids, a role or type, times, a short
   * label): never a field whose size the row's writer does not bound (a message's `metadata_json` with its action
   * previews, its input parts), so one passage of the text always fits the result budget beside them.
   */
  fields: readonly string[];
}

/**
 * The model's copy of one row given as a passage of its text (`passage.field`): the row's bounded fields alone
 * (`passage.fields`) with that field cut to the passage, where it starts and ends, the text's length, its `text_version`
 * and, while text remains, `next_text_offset`. A passage short of the whole text, or a row one of whose other fields is
 * left out, is marked given in part (`MODEL_NARROWED`) for the person's receipt alone.
 */
export function rowTextPassage(row: unknown, passage: RowPassage, window: RowTextWindow): unknown {
  if (!row || typeof row !== "object") return row;
  const value = row as Record<string, unknown>;
  const text = textOf(value, passage.field);
  const { start, end } = readerPassage(text, window.offset, window.limit);
  const kept = Object.fromEntries(passage.fields.flatMap(key => Object.hasOwn(value, key) ? [[key, value[key]]] : []));
  const dropped = Object.keys(value).some(key => key !== passage.field && !passage.fields.includes(key));
  return {
    ...kept, [passage.field]: text.slice(start, end),
    text_offset: start, text_end: end, text_length: text.length, text_version: rowTextVersion(text),
    ...(end < text.length && { next_text_offset: end }),
    ...((start > 0 || end < text.length || dropped) && { [MODEL_NARROWED]: true }),
  };
}

/**
 * The passage rows the model is given (`rowTextPassage` of each row at `window`), cut shorter where the whole result does
 * not fit its budget as actually serialized (`fits`): the largest `text_limit` up to the one asked whose result fits —
 * always whole characters, so `next_text_offset` tells where to read on. Null when not even one character fits.
 */
export function fittedRowPassages(
  rows: readonly unknown[], passage: RowPassage, window: RowTextWindow, fits: (rows: unknown[]) => boolean,
): unknown[] | null {
  const at = (limit: number) => rows.map(row => rowTextPassage(row, passage, { ...window, limit }));
  const asked = at(window.limit);
  if (fits(asked)) return asked;
  let best: unknown[] | null = null;
  for (let low = 1, high = window.limit - 1; low <= high;) {
    const middle = Math.floor((low + high) / 2);
    const candidate = at(middle);
    if (fits(candidate)) { best = candidate; low = middle + 1; } else high = middle - 1;
  }
  return best;
}
