import { randomUUID } from "node:crypto";
import { assertSqlIdentifier, contentReadSql } from "../access/contentAccessSql.js";
import { contentPolicyGuard } from "../access/contentPolicyGuards.js";
import { linkTaskToProblem } from "../inquiry/taskLinkFacts.js";
import { entityDefinition, resolveContentAccessible, resolveContentResourceType } from "../ontology/entities.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { TaskControlError } from "../tasks/controlErrors.js";
import type { AgentActionContext } from "./taskActions.js";

/** Kept identical to `ck_task_entity_links_role`. */
const TASK_LINK_ROLES = new Set(["executes", "investigates", "prepares", "references"]);

interface TaskLinkInput {
  entity_type: string;
  entity_id: string;
  role: string;
}

/**
 * Bind a Task to what it is advancing.
 *
 * The entity type is checked against the Entity registry rather than a list
 * here, so a domain joins by registering — the column carries a format check
 * only. Do not add a closed-set CHECK with nothing asking the registry.
 */
export async function linkTaskEntities(
  db: Queryable,
  context: Pick<AgentActionContext, "spaceId" | "actorId" | "instructedByUserId"> & {runId?:string|null;reason?:string},
  taskId: string,
  links: readonly TaskLinkInput[],
): Promise<void> {
  return withQueryableTransaction(db,tx=>linkTaskEntitiesIn(tx,context,taskId,links));
}
async function linkTaskEntitiesIn(db:Queryable,context:Pick<AgentActionContext,"spaceId"|"actorId"|"instructedByUserId"> & {runId?:string|null;reason?:string},taskId:string,links:readonly TaskLinkInput[]):Promise<void>{
  for (const link of links) {
    if (!entityDefinition(link.entity_type)) {
      throw new TaskControlError(422, `${link.entity_type} is not a registered entity`);
    }
    // The agent path is schema-checked before it gets here; the HTTP path is
    // not, and an unknown role would reach the CHECK constraint and abort the
    // caller's whole transaction as a 500 rather than telling them what was
    // wrong.
    if (!TASK_LINK_ROLES.has(link.role)) {
      throw new TaskControlError(422, `${link.role} is not a Task link role`);
    }
    // The row carries no FK on `entity_id` — it is polymorphic — so the
    // binding's truth is checked here or nowhere. An unchecked id asserts a
    // link to something this Space may not contain, and the first consumer
    // that joins through it to resolve a title turns that into a cross-Space
    // read.
    const declaration = resolveContentAccessible(link.entity_type);
    const resourceType = resolveContentResourceType(link.entity_type);
    if (!declaration || !resourceType) {
      throw new TaskControlError(422, `${link.entity_type} cannot be linked: it declares no content access`);
    }
    // The ontology root is registered but nothing is stored *as* one, so the
    // subtype check below could only ever fail. Saying so beats a "not found"
    // that sends the caller looking for a row.
    if (link.entity_type === "space_object") {
      throw new TaskControlError(422, "Link the object's own type, not the ontology root");
    }
    assertSqlIdentifier(declaration.tableName, "tableName");
    // Ontology subtypes all live in one table, so an id alone proves only that
    // *something* exists: a Decision's id passed as an `experiment` would be
    // accepted and then rendered as an experiment on the Work tab. The subtype
    // column is what makes the declared type true rather than asserted.
    const subtypeClause = declaration.tableName === "space_objects"
      ? " AND e.object_type = $4"
      : "";
    const exists = await db.query(
      `SELECT 1 FROM ${declaration.tableName} e
        WHERE e.id = $1 AND e.space_id = $2
          AND ${contentReadSql(resourceType, "e", "$3")}${subtypeClause}`,
      subtypeClause
        ? [link.entity_id, context.spaceId, context.instructedByUserId, link.entity_type]
        : [link.entity_id, context.spaceId, context.instructedByUserId],
    );
    const guard = contentPolicyGuard(resourceType);
    if (exists.rowCount === 0
      || guard && !await guard.readable(db, { spaceId: context.spaceId, userId: context.instructedByUserId }, link.entity_id)) {
      throw new HttpError(404, `That ${link.entity_type} was not found in this Space`);
    }
    if(link.entity_type==='inquiry_thread'){
      await linkTaskToProblem(db,context,taskId,link);
      continue;
    }
    await db.query(
      `INSERT INTO task_entity_links (
         id, space_id, task_id, entity_type, entity_id, role, created_by_actor_id, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT DO NOTHING RETURNING id`,
      [randomUUID(), context.spaceId, taskId, link.entity_type, link.entity_id, link.role, context.actorId],
    );

  }
}
