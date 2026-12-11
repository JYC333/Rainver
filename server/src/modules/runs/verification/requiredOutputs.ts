export const KNOWN_VERIFIER_TYPES = new Set<string>([
  "command",
  "test",
  "lint",
  "typecheck",
  "file_exists",
  "file_changed",
  "diff_scope",
  "artifact_exists",
  "artifact_schema",
  "output_schema",
  "proposal_created",
  "no_forbidden_change",
  "recipe_ref",
  "manual_review",
  "model_judge",
]);

/** Explicit Run checks historically stored alongside Task artifact types. */
export function isRunOutputCheck(item: unknown): boolean {
  if (typeof item === "string") {
    return item.startsWith("file:") || item.startsWith("proposal:");
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const entry = item as Record<string, unknown>;
  if (typeof entry.verifier_type === "string" && entry.verifier_type.trim()) return true;
  const type = [entry.type, entry.kind].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  return type !== undefined && KNOWN_VERIFIER_TYPES.has(type.trim());
}
