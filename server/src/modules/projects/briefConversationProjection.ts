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

/**
 * A Brief version row's semantic fields under their reference names (the
 * `*_json` columns as `confirmed_decisions`, `workspace_identity`, ...).
 */
export function projectBriefVersionFields(row: Record<string, unknown>): Record<string, unknown> {
  return {
    goal: row.goal, scope_included: row.scope_included, scope_excluded: row.scope_excluded,
    success_definition: row.success_definition, constraints: row.constraints, assumptions: row.assumptions,
    current_focus: row.current_focus, confirmed_decisions: row.confirmed_decisions_json,
    workspace_identity: row.workspace_identity_json, workspace_boundary: row.workspace_boundary_json,
    source_refs: row.source_refs_json,
  };
}

/**
 * The one model-visible text of a Project Brief version: its semantic
 * projection, serialized. Every Brief context item (the Run's direct Brief, a
 * pinned or one-off reference) carries exactly this text, and Delivery
 * compares the envelope with it byte for byte, so no field outside the
 * projection (status, project status, ids, reviewers, timestamps) reaches a
 * prompt, and none can drift past the check.
 */
export function projectBriefContextText(brief: Record<string, unknown>): string {
  return JSON.stringify(projectBriefConversationProjection(brief));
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
