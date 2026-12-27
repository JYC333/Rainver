import { EvolutionAssetRefusal } from "./assetRefusal.js";
import { HttpError, objectValue, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { assertProjectWriter, canWriteProject } from "../projects/access.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { canConfigureLoadedAgent } from "../agents/agentAccess.js";
import { sha256, sha256Json } from "./hash.js";

export interface EvolvableAssetAccessRow {
  id: string;
  space_id: string | null;
  owner_scope_type: string;
  owner_scope_id: string | null;
  metadata_json?: unknown;
}

interface NormalizedOwnerScope {
  ownerScopeType: string;
  ownerScopeId: string | null;
}

export async function normalizeAssetOwnerScopeForCreate(
  db: Queryable,
  identity: SpaceUserIdentity,
  ownerScopeType: string,
  ownerScopeId: string | null,
): Promise<NormalizedOwnerScope> {
  if (ownerScopeType === "system") {
    throw new EvolutionAssetRefusal(422, "system-owned assets are reserved for built-in catalog sync");
  }
  if (ownerScopeType === "space") {
    if (ownerScopeId && ownerScopeId !== identity.spaceId) {
      throw new EvolutionAssetRefusal(422, "space-owned asset owner_scope_id must match the active space_id when provided");
    }
    await assertSpaceOwnerOrAdmin(db, identity, "Requires space owner/admin role to create a space-owned asset");
    return { ownerScopeType, ownerScopeId: null };
  }
  if (ownerScopeType === "project") {
    if (!ownerScopeId) throw new EvolutionAssetRefusal(422, "owner_scope_id is required for project-owned assets");
    await assertProjectWriter(db, identity.spaceId, ownerScopeId, identity.userId);
    return { ownerScopeType, ownerScopeId };
  }
  if (ownerScopeType === "user") {
    if (ownerScopeId && ownerScopeId !== identity.userId) {
      throw new HttpError(403, "User-owned assets can only target the calling user");
    }
    return { ownerScopeType, ownerScopeId: identity.userId };
  }
  if (ownerScopeType === "agent") {
    if (!ownerScopeId) throw new EvolutionAssetRefusal(422, "owner_scope_id is required for agent-owned assets");
    await assertCanManageAgentScope(db, identity, ownerScopeId, "Requires permission to configure this Agent to create an agent-owned asset");
    return { ownerScopeType, ownerScopeId };
  }
  throw new EvolutionAssetRefusal(422, "owner_scope_type must be one of space, project, user, agent");
}

export async function canReadAssetOwnerScope(
  db: Queryable,
  identity: SpaceUserIdentity,
  asset: EvolvableAssetAccessRow,
): Promise<boolean> {
  if (asset.space_id !== null && asset.space_id !== identity.spaceId) return false;
  if (asset.owner_scope_type === "system" || asset.owner_scope_type === "space") return true;
  if (!asset.owner_scope_id) return false;
  if (asset.owner_scope_type === "project") return canWriteProject(db, identity.spaceId, asset.owner_scope_id, identity.userId);
  if (asset.owner_scope_type === "user") return asset.owner_scope_id === identity.userId;
  if (asset.owner_scope_type === "agent") return canManageAgentScope(db, identity, asset.owner_scope_id, { missingAsFalse: true });
  return false;
}

export async function assertCanReadAssetOwnerScope(
  db: Queryable,
  identity: SpaceUserIdentity,
  asset: EvolvableAssetAccessRow,
): Promise<void> {
  if (!(await canReadAssetOwnerScope(db, identity, asset))) {
    throw new HttpError(404, "Evolvable asset not found");
  }
}

export async function assertCanWriteAssetOwnerScope(
  db: Queryable,
  identity: SpaceUserIdentity,
  asset: EvolvableAssetAccessRow,
  message = "Requires permission to manage this asset",
): Promise<void> {
  if (asset.space_id !== null && asset.space_id !== identity.spaceId) {
    throw new HttpError(404, "Evolvable asset not found");
  }
  if (asset.owner_scope_type === "system" || asset.owner_scope_type === "space") {
    await assertSpaceOwnerOrAdmin(db, identity, message);
    return;
  }
  if (!asset.owner_scope_id) throw new HttpError(404, "Evolvable asset not found");
  if (asset.owner_scope_type === "project") {
    await assertProjectWriter(db, identity.spaceId, asset.owner_scope_id, identity.userId);
    return;
  }
  if (asset.owner_scope_type === "user") {
    if (asset.owner_scope_id !== identity.userId) throw new HttpError(404, "Evolvable asset not found");
    return;
  }
  if (asset.owner_scope_type === "agent") {
    await assertCanManageAgentScope(db, identity, asset.owner_scope_id, message);
    return;
  }
  throw new HttpError(404, "Evolvable asset not found");
}

export async function normalizeVersionScopeForWrite(
  db: Queryable,
  identity: SpaceUserIdentity,
  scopeType: string,
  scopeId: string | null,
): Promise<string | null> {
  if (scopeType === "system") {
    // The system baseline is release content, synced from the built-in
    // catalog at startup. No Space role writes it; customize at Space,
    // Project, Agent or personal scope instead.
    throw new HttpError(403, "The built-in baseline comes from the release catalog; customize it at Space, Project, Agent or personal scope");
  }
  if (scopeType === "space") {
    if (scopeId && scopeId !== identity.spaceId) {
      throw new EvolutionAssetRefusal(422, "space-scoped asset version scope_id must match the active space_id");
    }
    await assertSpaceOwnerOrAdmin(db, identity, "Requires space owner/admin role to create a space-scoped asset version");
    return identity.spaceId;
  }
  if (!scopeId) throw new EvolutionAssetRefusal(422, `scope_id is required for ${scopeType}-scoped asset versions`);
  if (scopeType === "project") {
    await assertProjectWriter(db, identity.spaceId, scopeId, identity.userId);
    return scopeId;
  }
  if (scopeType === "user") {
    if (scopeId !== identity.userId) {
      throw new HttpError(403, "User-scoped asset versions can only target the calling user");
    }
    return scopeId;
  }
  if (scopeType === "agent") {
    await assertCanManageAgentScope(db, identity, scopeId, "Requires permission to configure this Agent to create an agent-scoped asset version");
    return scopeId;
  }
  throw new EvolutionAssetRefusal(422, "scope_type must be one of system, space, project, user, agent");
}

/**
 * Whether a version may serve a target scope (a pin, a deployment ref, or a
 * resolution for that scope). A built-in version serves every Space; a
 * Space version serves anything in its Space; a Project, Agent or personal
 * version serves only its own scope. A version never changes scope: to use
 * other content elsewhere, create a version in that scope.
 */
export function versionServesScope(
  identity: SpaceUserIdentity,
  target: { scopeType: string; scopeId: string | null },
  version: { space_id: string | null; scope_type: string; scope_id: string | null },
): boolean {
  if (version.space_id === null) return version.scope_type === "system";
  if (version.space_id !== identity.spaceId) return false;
  if (version.scope_type === "space") return version.scope_id === identity.spaceId;
  if (version.scope_type === "project" || version.scope_type === "agent") {
    return target.scopeType === version.scope_type && target.scopeId === version.scope_id;
  }
  if (version.scope_type === "user") {
    return target.scopeType === "user" && target.scopeId === identity.userId && version.scope_id === identity.userId;
  }
  return false;
}

/** The identity of a version's content: its JSON body, or the reference it names. */
export function assetVersionContentHash(contentJson: unknown, contentRef: string | null): string {
  if (contentJson !== null && contentJson !== undefined) return sha256Json(contentJson);
  if (!contentRef) throw new EvolutionAssetRefusal(422, "content_json or content_ref is required");
  return sha256(`content_ref:${contentRef}`);
}

export function assertAssetAllowsTargetScope(
  asset: EvolvableAssetAccessRow,
  identity: SpaceUserIdentity,
  scopeType: string,
  scopeId: string | null,
): void {
  if (asset.owner_scope_type === "user") {
    if (scopeType !== "user" || asset.owner_scope_id !== identity.userId || scopeId !== identity.userId) {
      throw new HttpError(403, "User-owned assets can only create user-scoped versions and pins for the owner");
    }
    return;
  }
  if (scopeType === "user" && !assetAllowsUserScope(asset, identity.userId)) {
    throw new HttpError(403, "User-scoped overrides are not allowed for this asset");
  }
}

export function assetAllowsUserScope(asset: EvolvableAssetAccessRow, userId: string): boolean {
  if (asset.owner_scope_type === "user" && asset.owner_scope_id === userId) return true;
  return objectValue(asset.metadata_json).allow_user_override === true;
}

export async function canViewScopedRef(
  db: Queryable,
  identity: SpaceUserIdentity,
  scopeType: string,
  scopeId: string | null,
): Promise<boolean> {
  if (scopeType === "system" || scopeType === "space") return true;
  if (!scopeId) return false;
  if (scopeType === "project") return canWriteProject(db, identity.spaceId, scopeId, identity.userId);
  if (scopeType === "user") return scopeId === identity.userId;
  if (scopeType === "agent") return canManageAgentScope(db, identity, scopeId, { missingAsFalse: true });
  return false;
}

export type ReadGeneratedVersion = (db: Queryable, identity: SpaceUserIdentity, content: unknown) => Promise<boolean>;

/**
 * Whether the caller may see one version row: a built-in version is shared by
 * every Space, anything else only inside its own Space and scope.
 */
export async function canViewVersionScope(
  db: Queryable,
  identity: SpaceUserIdentity,
  row: { space_id: string | null; scope_type: string; scope_id: string | null; content_json?:unknown;status?:string },
  readGeneratedVersion: ReadGeneratedVersion | undefined,
): Promise<boolean> {
  if (!["approved", "deprecated"].includes(row.status ?? "") && (row.content_json as { reading_generation?: unknown } | null)?.reading_generation) {
    if (!readGeneratedVersion) throw new Error("Generated prompt read authority is required");
    if (!await readGeneratedVersion(db, identity, row.content_json)) return false;
  }
  if (row.space_id === null) return row.scope_type === "system";
  if (row.space_id !== identity.spaceId) return false;
  return canViewScopedRef(db, identity, row.scope_type, row.scope_id);
}

/**
 * An HTTP resolution names the Project and Agent it resolves for. The caller
 * may name only ones whose scoped versions it could list; runtime resolution
 * derives these from the Run and does not come through here.
 */
export async function assertCanResolveForScopes(
  db: Queryable,
  identity: SpaceUserIdentity,
  scopes: { projectId: string | null; agentId: string | null },
): Promise<void> {
  if (scopes.projectId && !(await canViewScopedRef(db, identity, "project", scopes.projectId))) {
    throw new HttpError(404, "Project not found");
  }
  if (scopes.agentId && !(await canViewScopedRef(db, identity, "agent", scopes.agentId))) {
    throw new HttpError(404, "Agent not found");
  }
}

export async function assertCanPinScope(db: Queryable, identity: SpaceUserIdentity, scopeType: string, scopeId: string): Promise<void> {
  if (scopeType === "project") {
    await assertProjectWriter(db, identity.spaceId, scopeId, identity.userId);
    return;
  }
  if (scopeType === "space") {
    if (scopeId !== identity.spaceId) {
      throw new EvolutionAssetRefusal(422, "space pin scope_id must match the active space_id");
    }
    await assertSpaceOwnerOrAdmin(db, identity, "Requires space owner/admin role to pin a space-scoped asset version");
    return;
  }
  if (scopeType === "user") {
    if (scopeId !== identity.userId) {
      throw new HttpError(403, "User-scoped asset pins can only target the calling user");
    }
    return;
  }
  if (scopeType === "agent") {
    await assertCanManageAgentScope(db, identity, scopeId, "Requires permission to configure this Agent to pin an agent-scoped asset version");
  }
}

async function assertCanManageAgentScope(
  db: Queryable,
  identity: SpaceUserIdentity,
  agentId: string,
  message: string,
): Promise<void> {
  if (!(await canManageAgentScope(db, identity, agentId))) {
    throw new HttpError(403, message);
  }
}

async function canManageAgentScope(
  db: Queryable,
  identity: SpaceUserIdentity,
  agentId: string,
  options: { missingAsFalse?: boolean } = {},
): Promise<boolean> {
  const agent = await db.query<{ agent_kind: string; project_id: string | null }>(
    `SELECT agent_kind, project_id
       FROM agents
      WHERE id = $1 AND space_id = $2 AND status = 'active'
      LIMIT 1`,
    [agentId, identity.spaceId],
  );
  const row = agent.rows[0];
  if (!row) {
    if (options.missingAsFalse) return false;
    throw new HttpError(404, "Agent not found");
  }
  // Agent-scope versions and pins are what that Agent's prompts and
  // workflows resolve to at run time: managing them is configuring the
  // Agent, decided by the same person — never by Space role alone.
  return canConfigureLoadedAgent(db, identity, agentId, row);
}

async function assertSpaceOwnerOrAdmin(db: Queryable, identity: SpaceUserIdentity, message: string): Promise<void> {
  if (!isSpaceOwnerOrAdmin(await activeSpaceRole(db, identity))) {
    throw new HttpError(403, message);
  }
}

async function activeSpaceRole(db: Queryable, identity: SpaceUserIdentity): Promise<string | undefined> {
  const membership = await db.query<{ role: string }>(
    `SELECT role FROM space_memberships WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
    [identity.spaceId, identity.userId],
  );
  return membership.rows[0]?.role;
}
