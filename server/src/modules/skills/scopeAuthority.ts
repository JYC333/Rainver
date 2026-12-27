import type {SkillLocalOverlayScope} from '@rainver/protocol';
import type {Queryable,SpaceUserIdentity} from '../routeUtils/common.js';
import {lockSourceRetrievalRelease} from '../sources/retrievalReleaseLocks.js';
import { HttpError } from '../routeUtils/common.js';
import { canReadProject, canWriteProject } from '../projects/access.js';
import { canReadAgent, canConfigureLoadedAgent } from '../agents/agentAccess.js';
import { isSpaceOwnerOrAdmin } from '../access/roles.js';

/** The canonical content closure discovers Projects/shares/Folder placement,
 * locks in its global order, and rediscovers before the scope owner's check.
 * The same gate is used at proposal submission and at actual application. */
export async function lockSkillScopeAuthority(db:Queryable,person:SpaceUserIdentity,scope:SkillLocalOverlayScope,scopeId:string|null){
 await lockSourceRetrievalRelease(db,person.spaceId,person.userId,
  scope==='agent'&&scopeId?[{object_type:'agent',object_id:scopeId}]:[],
  scope==='project'&&scopeId?[scopeId]:[],undefined,
  scope==='project_folder'&&scopeId?[scopeId]:[]);
 await assertOverlayScopeAuthority(db,person,scope,scope==='user'?(scopeId??person.userId):scopeId,'write');
}

/**
 * Who may read and who may write an overlay, by the scope it configures.
 * Reading the object the scope names comes first, and an unreadable one is
 * answered as absent rather than as forbidden, so the overlay surface never
 * confirms an id its caller cannot see. Then the write authority of that
 * object: a Space overlay is the Space owner's or admin's; a Project or
 * Folder overlay is a Project writer's (read + write); a user overlay is
 * that person's; an ordinary Agent overlay is its manager's
 * (`canChangeAgent`); a managed Assistant's overlay follows the Assistant's
 * own configuration rule (`canConfigureAssistant`) — a Space admin's
 * general overlay authority does not reach the creator's Assistant.
 *
 * An overlay is configuration only: it grants no capability trust, no
 * egress, and no credential use; those are decided where they are spent.
 */
export async function assertOverlayScopeAuthority(
  db: Queryable,
  identity: SpaceUserIdentity,
  scopeType: SkillLocalOverlayScope,
  scopeId: string | null,
  mode: "read" | "write",
): Promise<void> {
  if (scopeType === "space") {
    if (mode === "read") return;
    const role = await membershipRole(db, identity);
    if (!isSpaceOwnerOrAdmin(role)) throw new HttpError(403, "Space skill overlays are set by a Space owner or admin");
    return;
  }
  if (!scopeId) throw new HttpError(422, "scope_id is required for this scope_type");
  if (scopeType === "user") {
    if (scopeId !== identity.userId) throw new HttpError(403, "skill overlay user scope must be the current user");
    return;
  }
  if (scopeType === "project" || scopeType === "project_folder") {
    const projectId = scopeType === "project" ? scopeId : await folderProjectId(db, identity.spaceId, scopeId);
    if (!projectId || !(await canReadProject(db, identity.spaceId, projectId, identity.userId))) {
      throw new HttpError(404, `${scopeType} not found`);
    }
    if (mode === "write" && !(await canWriteProject(db, identity.spaceId, projectId, identity.userId))) {
      throw new HttpError(403, `${scopeType} skill overlays are set by a Project writer`);
    }
    return;
  }
  const agent = await db.query<{ agent_kind: string; project_id: string | null }>(
    `SELECT agent_kind, project_id FROM agents WHERE id = $1 AND space_id = $2 LIMIT 1`,
    [scopeId, identity.spaceId],
  );
  const row = agent.rows[0];
  if (!row || !(await canReadAgent(db, identity, scopeId))) throw new HttpError(404, "agent not found");
  if (mode === "read") return;
  const allowed = await canConfigureLoadedAgent(db, identity, scopeId, row);
  if (!allowed) throw new HttpError(403, "agent skill overlays are set by the Agent's manager");
}

async function membershipRole(db: Queryable, identity: SpaceUserIdentity): Promise<string | null> {
  const result = await db.query<{ role: string }>(
    `SELECT role FROM space_memberships WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
    [identity.spaceId, identity.userId],
  );
  return result.rows[0]?.role ?? null;
}

async function folderProjectId(db: Queryable, spaceId: string, folderId: string): Promise<string | null> {
  const result = await db.query<{ project_id: string }>(
    `SELECT project_id FROM project_folders WHERE id = $1 AND space_id = $2 LIMIT 1`,
    [folderId, spaceId],
  );
  return result.rows[0]?.project_id ?? null;
}
