import { objectValue } from "../routeUtils/values.js";

/** What `fast-xml-parser` gives for an element that may repeat: one value, several, or none. */
export function xmlArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

/** An element's own text, whether it is plain, beside attributes, or CDATA. */
export function xmlText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const out = String(value).trim();
    return out || null;
  }
  const row = objectValue(value);
  return xmlText(row["#text"]) ?? xmlText(row["#cdata"]);
}
