const PROJECT_BRIEF_CONFIGURATION_FIELDS = [
  "goal",
  "scope_included",
  "scope_excluded",
  "success_definition",
  "constraints",
  "assumptions",
  "current_focus",
] as const;

const PROJECT_BRIEF_CONVERSATION_FIELDS = [
  ...PROJECT_BRIEF_CONFIGURATION_FIELDS,
  "confirmed_decisions",
  "workspace_identity",
  "workspace_boundary",
  "source_refs",
] as const;

/** Semantic Project Brief view safe to place in model-visible context text. */
export function projectBriefConversationProjection(
  brief: Record<string, unknown>,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const field of PROJECT_BRIEF_CONVERSATION_FIELDS) {
    const value = brief[field];
    if (hasConversationValue(value)) projected[field] = value;
  }
  return projected;
}

function hasConversationValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

/** Room reply evidence covers authored configuration fields only. */
export function roomReplyBriefProjection(brief: Record<string, unknown>): Record<string, unknown> | null {
  const projection = projectBriefConversationProjection(brief);
  return Object.entries(projection).every(([field, value]) =>
    PROJECT_BRIEF_CONFIGURATION_FIELDS.some((allowed) => allowed === field) && typeof value === "string") ? projection : null;
}
