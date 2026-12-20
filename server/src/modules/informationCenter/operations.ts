import { INFORMATION_CENTER_OPERATION_SCHEMAS, type OperationInput, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import { lockPersonalReceiptSpace } from "../access/personalSpace.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { toRelation } from "./readModel.js";
import { hidden, markedRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { createRelation, createSupplyGrant, readableGoal, revokeRelation, revokeSupplyGrant } from "./repository.js";
import { canReadProject } from "../projects/access.js";
import type { InformationSupplyGrant, InformationTopicRelation } from "@rainver/protocol";
import type { RelationRow, SupplyGrantRow } from "./repository.js";

type Id = keyof typeof INFORMATION_CENTER_OPERATION_SCHEMAS;
type RelationCreate = OperationInput<"information.topic_relation.create">;
type SupplyCreate = OperationInput<"information.supply.create">;

/** The receipt names only the ends the person reads now: undoing a relation to a topic they lost never reveals it. */
async function relationOut(db: Queryable, userId: string, row: RelationRow): Promise<InformationTopicRelation> {
  const readable = new Set<string>();
  for (const ref of [{ space_id: row.from_space_id, goal_id: row.from_goal_id }, { space_id: row.to_space_id, goal_id: row.to_goal_id }]) {
    if (await readableGoal(db, userId, ref)) readable.add(ref.goal_id);
  }
  return toRelation(row, readable);
}
const grantOut = (row: SupplyGrantRow, projectName: string | null): InformationSupplyGrant => ({
  id: row.id, space_id: row.space_id, goal_id: row.goal_id, target_project_id: row.target_project_id, target_project_name: projectName,
  conditions: row.conditions_json, status: row.status, created_at: row.created_at, revoked_at: row.revoked_at, supplied_count: 0,
  state: row.status === "active" ? "supplying" : "stopped",
});

/**
 * Human-only person commands (ADR 0013 person-scoped exception, `PERSON_OPERATIONS`): the active person organises
 * their own topics or authorizes a supply. No Agent, Run or administrator acts here. Receipts are stored in the
 * person's own Personal Space; every replay rechecks current authority before its receipt is released.
 */
export function informationCenterRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  // Information Library, recommendation preference and alert commands are registered by `library/`, `recommendation/operations.ts` and `alerts/operations.ts`.
  return (Object.keys(INFORMATION_CENTER_OPERATION_SCHEMAS) as Id[]).filter(id => !id.startsWith("information.library.") && !id.startsWith("information.recommendation.") && !id.startsWith("information.alert.")).map(id => ({
    definition: definitions.get(id)!, admission: { kind: "person" as const }, domainAuthorizationFirst: true,
    successStatus: id.endsWith(".create") ? 201 : 200,
    async resolve(_db, raw, a) {
      const input = raw as Record<string, unknown>;
      const resourceId = (input.relation_id ?? input.grant_id ?? input.goal_id ?? (input.from as { goal_id?: string } | undefined)?.goal_id ?? null) as string | null;
      return { authority: `information-center:${a.principal.id}`, targets: raw as Record<string, unknown>, resourceType: "source_goal", resourceId };
    },
    async authorize(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      await lockPersonalReceiptSpace(db, userId);
      if (id === "information.topic_relation.create") {
        const input = raw as RelationCreate;
        if (!await readableGoal(db, userId, input.from) || !await readableGoal(db, userId, input.to)) throw hidden();
      } else if (id === "information.topic_relation.revoke") {
        if (!(await db.query("SELECT id FROM information_topic_relations WHERE id=$1 AND owner_user_id=$2", [(raw as { relation_id: string }).relation_id, userId])).rows.length) throw hidden();
      } else if (id === "information.supply.revoke") {
        if (!(await db.query("SELECT id FROM information_supply_grants WHERE id=$1 AND owner_user_id=$2", [(raw as { grant_id: string }).grant_id, userId])).rows.length) throw hidden();
      }
      // Supply creation is authorized inside the domain writer (owner, manager, Project writer, same Space).
    },
    async authorizeResult(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      await lockPersonalReceiptSpace(db, userId);
      const out = raw as { relation?: InformationTopicRelation; grant?: InformationSupplyGrant };
      if (out.relation) {
        const owned = (await db.query("SELECT id FROM information_topic_relations WHERE id=$1 AND owner_user_id=$2", [out.relation.id, userId])).rows.length;
        if (!owned) throw hidden();
      }
      if (out.grant) {
        const owned = (await db.query("SELECT id FROM information_supply_grants WHERE id=$1 AND owner_user_id=$2", [out.grant.id, userId])).rows.length;
        if (!owned) throw hidden();
        if (id === "information.supply.create" && !await canReadProject(db, out.grant.space_id, out.grant.target_project_id, userId)) throw hidden();
      }
    },
    async execute(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      if (id === "information.topic_relation.create") {
        const input = raw as RelationCreate;
        const personalSpaceId = await lockPersonalReceiptSpace(db, userId);
        return { relation: await relationOut(db, userId, await createRelation(db, { userId, personalSpaceId, kind: input.kind, from: input.from, to: input.to, reason: input.reason, createdBy: "person" })) };
      }
      if (id === "information.topic_relation.revoke") {
        return { relation: await relationOut(db, userId, await revokeRelation(db, userId, (raw as { relation_id: string }).relation_id, "person")) };
      }
      if (id === "information.supply.create") {
        const input = raw as SupplyCreate;
        const grant = await createSupplyGrant(db, { userId, goalSpaceId: input.goal_space_id, goalId: input.goal_id, targetProjectId: input.target_project_id, conditions: { selection: input.conditions.selection ?? "important", source_connection_ids: input.conditions.source_connection_ids } });
        const name = (await db.query<{ name: string }>("SELECT name FROM projects WHERE id=$1 AND space_id=$2", [grant.target_project_id, grant.space_id])).rows[0]?.name ?? null;
        return { grant: grantOut(grant, name) };
      }
      const grant = await revokeSupplyGrant(db, userId, (raw as { grant_id: string }).grant_id);
      return { grant: grantOut(grant, null) };
    },
    classifyError: error => (error instanceof HttpError ? markedRefusal(error, "informationCenter") : undefined),
  }));
}
