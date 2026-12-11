import { HttpError, optionalString, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { lockActiveProjectForMutation } from "./access.js";
import { ProjectKernelService } from "./kernelService.js";

/** The text fields a definition proposal may state; a field it leaves out is inherited. */
export const DEFINITION_TEXT_FIELDS = [
  "scope_included",
  "scope_excluded",
  "success_definition",
  "constraints",
  "assumptions",
] as const;

/**
 * The Brief an accepted definition proposal publishes. A proposal records
 * only what its proposer supplied (the goal and any text fields it states),
 * the active Brief it was drafted on (`base_brief_version_id`) and an
 * import's additions; everything else is inherited from that base version
 * here, server-side, so the base Brief's text — which its reader may not be
 * allowed to read (`content_withheld`) — is never copied into a proposal, its
 * tool receipt, its reads or its review card. A proposal stored before this
 * shape (no `base_brief_version_id`) carries its whole Brief and is applied
 * as it is.
 *
 * The base must still be the Project's active Brief (or the Project must
 * still have none): a Brief published after the draft would otherwise be
 * overwritten by the older base's inherited fields, so a drifted proposal is
 * refused and has to be proposed again on the current Brief.
 */
export async function composeDefinitionBrief(
  db: Queryable,
  identity: SpaceUserIdentity,
  projectId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!Object.hasOwn(payload, "base_brief_version_id")) {
    const { summary_citation_expectations: _untrustedExpectations, expected_active_brief_version_id: _untrustedActiveVersion, ...legacyBrief } = payload;
    return legacyBrief;
  }
  const { base_brief_version_id: baseId, added_confirmed_decisions, added_source_refs, added_constraints, ...supplied } = payload;
  if (baseId !== null && typeof baseId !== "string") throw new HttpError(422, "Project definition base Brief is malformed");
  const decisions = optionalList(added_confirmed_decisions, "added_confirmed_decisions");
  const refs = optionalList(added_source_refs, "added_source_refs");
  const constraintLines = optionalList(added_constraints, "added_constraints");
  if (decisions.some(value => typeof value !== "string") || constraintLines.some(value => typeof value !== "string")) {
    throw new HttpError(422, "Project definition additions are malformed");
  }
  await lockActiveProjectForMutation(db, identity.spaceId, projectId);
  const active = await db.query<{ active_brief_version_id: string | null }>(
    "SELECT active_brief_version_id FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL",
    [projectId, identity.spaceId],
  );
  if ((active.rows[0]?.active_brief_version_id ?? null) !== baseId) {
    throw new HttpError(409, "The Project definition changed after this proposal was drafted; propose it again on the current definition");
  }
  const base = baseId === null ? null : await new ProjectKernelService(db).briefVersionForWrite(identity, projectId, baseId);
  if (baseId !== null && !base) throw new HttpError(409, "The Brief this Project definition was drafted on no longer exists");
  const baseDecisions = Array.isArray(base?.confirmed_decisions) ? base.confirmed_decisions : [];
  const brief: Record<string, unknown> = {
    ...(baseId !== null ? { base_brief_version_id: baseId } : {}),
    goal: optionalString(supplied.goal) ?? optionalString(base?.goal),
    confirmed_decisions: [...baseDecisions, ...(decisions as string[]).filter(text => !baseDecisions.includes(text))],
    workspace_identity: base?.workspace_identity ?? {},
    workspace_boundary: base?.workspace_boundary ?? {},
    source_refs: [...(Array.isArray(base?.source_refs) ? base.source_refs : []), ...refs],
  };
  for (const field of DEFINITION_TEXT_FIELDS) {
    const value = optionalString(supplied[field]) ?? optionalString(base?.[field]);
    if (value) brief[field] = value;
  }
  const lines = typeof brief.constraints === "string" ? brief.constraints.split("\n").map(line => line.trim()).filter(Boolean) : [];
  const fresh = [...new Set((constraintLines as string[]).map(line => line.trim()).filter(line => line && !lines.includes(line)))];
  if (fresh.length) brief.constraints = [...lines, ...fresh].join("\n");
  return brief;
}

function optionalList(value: unknown, field: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(422, `Project definition ${field} is malformed`);
  return value;
}
