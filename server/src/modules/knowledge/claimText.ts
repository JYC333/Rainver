import { createHash } from "node:crypto";

/** A Claim's title when nobody gave it one. */
export function titleFromClaimText(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`;
}

/** What makes two Claims the same text: not their case or spacing. */
export function hashClaimText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  return createHash("sha256").update(normalized).digest("hex");
}
