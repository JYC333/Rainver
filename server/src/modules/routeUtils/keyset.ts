import { HttpError } from "./common.js";

export function encodeKeyset(values: readonly string[]): string {
  return Buffer.from(JSON.stringify(values)).toString("base64url");
}

export function decodeKeyset(cursor: string, size: number): string[] {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === size
      && value.every(key => typeof key === "string" && key.length > 0 && key.length <= 64)) return value;
  } catch {
    // Malformed and wrong-shaped cursors have the same client error.
  }
  throw new HttpError(422, "Invalid cursor");
}
