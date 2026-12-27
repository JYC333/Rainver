import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { contentResourceDefinition } from "./contentAccessRegistry.js";
import { contentAccessLevelSql, contentAccessSql, contentOwnerFilterSql } from "./contentAccessSql.js";
import { contentPolicyGuard } from "./contentPolicyGuards.js";
import { isContentAccessLevel, type ContentAccessDecision } from "./contentAccessTypes.js";

export async function contentRowAccess(
  db: Queryable, identity: SpaceUserIdentity, resourceType: string, resourceId: string, includeOversight?: boolean,
): Promise<{ effective_access_level: string } | undefined> {
  const definition = contentResourceDefinition(resourceType);
  if (!definition) return undefined;
  const alias = "content_resource";
  const active = definition.activePredicate?.(alias) ?? "true";
  const result = await db.query<{ effective_access_level: string }>(
    `SELECT ${contentAccessLevelSql({ definition, alias, userExpr: "$3", includeOversight })} AS effective_access_level
       FROM ${definition.tableName} ${alias}
      WHERE ${alias}.space_id = $1
        AND ${alias}.id = $2
        AND ${active}
        AND ${contentAccessSql({ definition, alias, userExpr: "$3", includeOversight })}
      LIMIT 1`,
    [identity.spaceId, resourceId, identity.userId],
  );
  return result.rows[0];
}

export async function applyContentReadGuard(
  db: Queryable, identity: SpaceUserIdentity, resourceType: string, resourceId: string, level: string | undefined,
): Promise<ContentAccessDecision> {
  if (!isContentAccessLevel(level)) return "deny";
  const guard = contentPolicyGuard(resourceType);
  return guard && !await guard.readable(db, identity, resourceId) ? "deny" : level;
}

/**
 * Row authority and the registered policy guard for a non-Artifact resource.
 * Artifact callers use `contentDecisionFromDb` to include live release checks.
 */
export async function contentRowDecision(
  db: Queryable,
  identity: SpaceUserIdentity,
  resourceType: string,
  resourceId: string,
  options: { includeOversight?: boolean } = {},
): Promise<ContentAccessDecision> {
  if (resourceType === "artifact") throw new Error("Artifact reads require live release authority");
  const row = await contentRowAccess(db, identity, resourceType, resourceId, options.includeOversight);
  return applyContentReadGuard(db, identity, resourceType, resourceId, row?.effective_access_level);
}

/** Agent reads use the canonical content row and its registered guard. */
export async function agentContentReadable(db: Queryable, identity: SpaceUserIdentity, agentId: string): Promise<boolean> {
  return (await contentRowDecision(db, identity, "agent", agentId)) !== "deny";
}

/** Full Source item reads also execute the registered Source guard. */
export async function sourceItemContentReadableInFull(
  db: Queryable, identity: SpaceUserIdentity, itemId: string, includeOversight?: boolean,
): Promise<boolean> {
  return (await contentRowDecision(db, identity, "source_item", itemId, { includeOversight })) === "full";
}

export async function contentOwnerFromDb(
  db: Queryable,
  identity: SpaceUserIdentity,
  resourceType: string,
  resourceId: string,
): Promise<boolean> {
  const definition = contentResourceDefinition(resourceType);
  if (!definition) return false;
  const alias = "content_resource";
  const active = definition.activePredicate?.(alias) ?? "true";
  const result = await db.query<{ one: number }>(
    `SELECT 1 AS one
       FROM ${definition.tableName} ${alias}
      WHERE ${alias}.space_id = $1
        AND ${alias}.id = $2
        AND ${active}
        AND ${contentAccessSql({ definition, alias, userExpr: "$3" })}
        AND ${contentOwnerFilterSql(resourceType, alias, "$3")}
      LIMIT 1`,
    [identity.spaceId, resourceId, identity.userId],
  );
  if (!result.rows.length) return false;
  const guard = contentPolicyGuard(resourceType);
  return !guard || guard.readable(db, identity, resourceId);
}
