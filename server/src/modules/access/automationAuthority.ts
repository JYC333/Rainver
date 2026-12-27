import type { Queryable } from "../routeUtils/common.js";

export interface AutomationAuthorityShape {
  space_id: string;
  owner_user_id: string;
  project_id: string | null;
  manager_user_ids?: string[] | null;
  config_json?: Record<string, unknown> | null;
}

/** The targets a Project shares among its writers. */
export const PROJECT_SHARED_AUTOMATION_TARGETS: readonly string[] = ["agent_run", "workflow"];

export function isProjectSharedAutomation(row: Pick<AutomationAuthorityShape, "project_id" | "config_json">): boolean {
  return Boolean(row.project_id) && PROJECT_SHARED_AUTOMATION_TARGETS.includes(String(row.config_json?.target_type ?? "agent_run"));
}

export async function canManageAutomation(db: Queryable, row: AutomationAuthorityShape, userId: string): Promise<boolean> {
  if (!isProjectSharedAutomation(row)) return row.owner_user_id === userId;
  // The one Project work rule (ADR 0040): reader, writer, within the restriction unless owner-level.
  const { decideWorkAuthority } = await import("./workAuthority.js");
  return (await decideWorkAuthority(db, { userId }, {
    spaceId: row.space_id, ownership: "project", projectId: row.project_id, ownerUserId: null,
    managerUserIds: row.manager_user_ids ?? null, status: "active",
  }, "manage")).allowed;
}
