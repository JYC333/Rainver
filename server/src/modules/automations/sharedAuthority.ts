/**
 * Who may manage an Automation: one rule for the REST operations, the schedule tools, the card read model and the
 * fire path, so every surface answers alike.
 *
 * - A personal (unbound) Automation, and a Project-bound one of a target other than an Agent task or Workflow (the
 *   system-provisioned Project digest), is its responsible person's alone (`owner_user_id`).
 * - A Project-bound Agent task or Workflow is the Project's shared work: every current Project writer (Project owner/member, the Project's
 *   owner, a Space owner/admin) may change, reschedule, pause, resume, run or archive it. A Project viewer only reads it.
 *   Who created it is provenance (`created_by_user_id`), never an authority.
 * - An explicit restriction (`manager_user_ids`) narrows that to the named writers; the Project's owner-level people
 *   (`isProjectOwnerLevel`) still manage it, so a restriction never locks the Project out of its own work.
 *
 * Authority is always read live: leaving the Project, a role change to viewer or removal from the restriction stops
 * the person's next change and the next fire that runs under them.
 */
import type { Queryable } from "../routeUtils/common.js";
import { HttpError } from "../routeUtils/common.js";
import { canReadProject, canWriteProject, isProjectOwnerLevel } from "../projects/access.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";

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
  return isProjectManager(db, row.space_id, row.project_id!, userId, row.manager_user_ids ?? null);
}

/** Reads and writes the Project, within the restriction unless owner-level. */
async function isProjectManager(
  db: Queryable, spaceId: string, projectId: string, userId: string, managers: string[] | null,
): Promise<boolean> {
  // Managing runs the Automation's content, so it needs reading it too: a Space admin of a restricted Project
  // writes there but only stops what they cannot read (the operations view).
  if (!(await canReadProject(db, spaceId, projectId, userId))) return false;
  if (!(await canWriteProject(db, spaceId, projectId, userId))) return false;
  if (!managers || managers.length === 0 || managers.includes(userId)) return true;
  return isProjectOwnerLevel(db, spaceId, projectId, userId);
}

/**
 * A new restriction: unique ids, each a current writer of the Project, at most 50. A person who is not owner-level
 * must keep themselves in it, so nobody restricts a shared Automation away from everyone who can still manage it.
 *
 * `existing` is the restriction in force. Only the Project's owner-level people lift it (`null` or an empty list) or
 * add anyone to it; a manager named in it may only narrow it further (a subset that keeps themselves), so the people
 * a Project owner allowed are never widened by someone the restriction itself admits.
 */
export async function normalizeManagerUserIds(
  db: Queryable,
  input: { spaceId: string; projectId: string | null; actorUserId: string; managerUserIds: unknown; existing?: string[] | null },
): Promise<string[] | null> {
  const existing = input.existing?.length ? input.existing : null;
  const ownerLevel = async () => Boolean(input.projectId)
    && isProjectOwnerLevel(db, input.spaceId, input.projectId!, input.actorUserId);
  const refuseWidening = async () => {
    if (existing && !(await ownerLevel())) {
      throw new HttpError(403, "Only the Project owner can lift or widen who manages this Automation; you may only narrow it");
    }
  };
  if (input.managerUserIds === null) {
    await refuseWidening();
    return null;
  }
  if (!Array.isArray(input.managerUserIds) || input.managerUserIds.some((id) => typeof id !== "string" || !id.trim())) {
    throw new HttpError(422, "manager_user_ids must be a list of person ids, or null for every Project writer");
  }
  if (!input.projectId) throw new HttpError(422, "manager_user_ids applies only to a Project-bound Automation");
  const ids = [...new Set((input.managerUserIds as string[]).map((id) => id.trim()))].sort();
  if (ids.length === 0) {
    await refuseWidening();
    return null;
  }
  if (existing && ids.some((id) => !existing.includes(id))) await refuseWidening();
  if (ids.length > 50) throw new HttpError(422, "manager_user_ids names at most 50 people");
  for (const id of ids) {
    if (!(await isProjectManager(db, input.spaceId, input.projectId, id, null))) {
      throw new HttpError(422, "Every person in manager_user_ids must currently read and write the Project");
    }
  }
  if (!ids.includes(input.actorUserId) && !(await isProjectOwnerLevel(db, input.spaceId, input.projectId, input.actorUserId))) {
    throw new HttpError(422, "Keep yourself in manager_user_ids, or ask the Project owner to set the restriction");
  }
  return ids;
}

/**
 * A Project's shared Automation carries the Project's content (its prompt, Workflow input) and its run history is the
 * Project's. Unbinding it or moving it to another Project would hand both to another audience, so only the Project's
 * owner-level people move it out, and only while it has never run; one with history stays, and the other Project
 * gets a new Automation instead. The mover becomes its responsible person.
 */
export async function assertMayLeaveProject(db: Queryable, row: AutomationAuthorityShape & { id: string }, actorUserId: string): Promise<void> {
  if (!isProjectSharedAutomation(row)) return;
  if (!(await isProjectOwnerLevel(db, row.space_id, row.project_id!, actorUserId))) {
    throw new HttpError(403, "Only the Project owner can move this Project's shared Automation out of the Project");
  }
  const history = await db.query(
    `SELECT 1 FROM automation_runs WHERE automation_id = $1
     UNION ALL SELECT 1 FROM workflow_executions WHERE automation_id = $1 LIMIT 1`, [row.id]);
  if (history.rowCount) {
    throw new HttpError(409, "This Automation's runs are the Project's history and stay with it; create a new Automation where you need it");
  }
}

/**
 * The same rule as `canManageAutomation`, as a SQL predicate for list reads. `userParam` is a bound parameter.
 * Reader: `projectReadAccessSql`. Writer: the Project's owner, an active Space owner/admin, or an active Project owner/member; owner-level: the
 * Project's owner, an active Project owner, or an active Space owner/admin.
 */
export function automationManageSql(alias: string, userParam: string): string {
  const spaceAdmin = `EXISTS (SELECT 1 FROM space_memberships manage_sm
      WHERE manage_sm.space_id = ${alias}.space_id AND manage_sm.user_id = ${userParam}
        AND manage_sm.status = 'active' AND manage_sm.role IN ('owner', 'admin'))`;
  const projectRole = (roles: string) => `EXISTS (SELECT 1 FROM project_members manage_pm
      WHERE manage_pm.space_id = ${alias}.space_id AND manage_pm.project_id = ${alias}.project_id
        AND manage_pm.user_id = ${userParam} AND manage_pm.status = 'active' AND manage_pm.role IN (${roles}))`;
  const projectOwner = `EXISTS (SELECT 1 FROM projects manage_p
      WHERE manage_p.space_id = ${alias}.space_id AND manage_p.id = ${alias}.project_id
        AND manage_p.deleted_at IS NULL AND manage_p.owner_user_id = ${userParam})`;
  const projectLive = `EXISTS (SELECT 1 FROM projects manage_live
      WHERE manage_live.space_id = ${alias}.space_id AND manage_live.id = ${alias}.project_id AND manage_live.deleted_at IS NULL)`;
  const writer = `(${projectLive} AND (${projectOwner} OR ${spaceAdmin} OR ${projectRole("'owner', 'member'")}))`;
  const ownerLevel = `(${projectOwner} OR ${spaceAdmin} OR ${projectRole("'owner'")})`;
  const shared = `(${alias}.project_id IS NOT NULL AND COALESCE(${alias}.config_json->>'target_type', 'agent_run') IN ('agent_run', 'workflow'))`;
  return `(CASE WHEN NOT ${shared} THEN ${alias}.owner_user_id = ${userParam}
    ELSE ${projectReadAccessSql(`${alias}.space_id`, `${alias}.project_id`, userParam)} AND ${writer} AND (${alias}.manager_user_ids IS NULL OR ${userParam} = ANY(${alias}.manager_user_ids) OR ${ownerLevel})
  END)`;
}
