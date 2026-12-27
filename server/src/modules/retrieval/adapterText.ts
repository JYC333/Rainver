/** The parts of an object that say something, one per line, as they are indexed. */
export function joinText(parts: ReadonlyArray<string | null>): string {
  return parts.filter((part) => typeof part === "string" && part.trim().length > 0).join("\n");
}
