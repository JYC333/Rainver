/**
 * Reading a value of unknown shape: a JSON column, a parsed body, a runtime or vendor payload. Each reader gives the
 * value when it already is what is asked for, and nothing else otherwise; none converts or throws. A module does not
 * write its own copy: the names say the differences that matter (blank text kept or not, trimmed or not).
 */

/** An object that is not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The object, or null. */
export function optionalObject(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/** The object, or an empty one. */
export function objectValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Any string, blank ones included, or null. */
export function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A string of at least one character, as it is, or null. */
export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A string that says something, as it is (not trimmed), or null. */
export function nonBlankString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** A string that says something, trimmed, or null. */
export function optionalString(value: unknown): string | null {
  return nonBlankString(value)?.trim() ?? null;
}

/** The array, or an empty one. */
export function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The strings of an array, blank ones included. */
export function stringArray(value: unknown): string[] {
  return arrayValue(value).filter((item) => typeof item === "string");
}

/** The strings of an array that say something, as they are (not trimmed). */
export function nonBlankStrings(value: unknown): string[] {
  return stringArray(value).filter((item) => item.trim().length > 0);
}

/** The strings of an array that say something, each trimmed. */
export function trimmedStrings(value: unknown): string[] {
  return nonBlankStrings(value).map((item) => item.trim());
}

export function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** A finite number, or null; text is not read as one (see `numberValue`). */
export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function nonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** A finite number, also when written as text (a Postgres `numeric`, a form field), or null. */
export function numberValue(value: unknown): number | null {
  const text = nonBlankString(value);
  return finiteNumber(text === null ? value : Number(text));
}

/** A moment (a pg `timestamptz` as a Date or text), or null when it is not one. */
export function dateOrNull(value: unknown): Date | null {
  if (!(value instanceof Date) && nonBlankString(value) === null) return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isoOrNull(value: unknown): string | null {
  return dateOrNull(value)?.toISOString() ?? null;
}
