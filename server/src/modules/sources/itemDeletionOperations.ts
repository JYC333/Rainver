import type { OperationActor, RegisteredSystemActionDefinition } from "@rainver/protocol";
import type { FileActor } from "../files/index.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { OperationError, hidden, markedRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { itemFileWrites } from "./itemFileUses.js";
import { deletableItems } from "./itemManagement.js";
import { lockSourceRetrievalRelease } from "./retrievalReleaseLocks.js";

const person = (actor: OperationActor): FileActor => {
  if (actor.principal.kind !== "user") throw hidden();
  return { spaceId: actor.space_id, userId: actor.principal.id };
};

const isDeleted = async (db: Queryable, spaceId: string, itemId: string) => (await db.query<{ deleted: boolean }>(
  "SELECT deleted_at IS NOT NULL AS deleted FROM source_items WHERE space_id = $1 AND id = $2", [spaceId, itemId])).rows[0]?.deleted;

/** Takes away a page that somebody saved, and brings it back, as `deletableItems` allows. */
export function itemDeletionRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return (["source.item.remove", "source.item.restore"] as const).map((id) => ({
    definition: definitions.get(id)!,
    // The item's Project is locked before the person, as everywhere (`lockSourceRetrievalRelease`).
    domainAuthorizationFirst: true,
    classifyError: (error) => error instanceof HttpError ? markedRefusal(error, "sources") : undefined,
    async resolve(_db, raw) {
      const { source_item_id } = raw as { source_item_id: string };
      return { authority: `source_item:${source_item_id}`, targets: { source_item_id }, resourceType: "source_item", resourceId: source_item_id };
    },
    async authorize(db, raw, actor) {
      const { source_item_id: itemId } = raw as { source_item_id: string }, who = person(actor);
      const { rows: [item] } = await db.query<{ project_id: string | null }>("SELECT project_id FROM source_items WHERE space_id = $1 AND id = $2", [who.spaceId, itemId]);
      if (!item) throw hidden();
      const refs = [{ object_type: "source_item" as const, object_id: itemId }], projects = item.project_id ? [item.project_id] : [];
      await lockSourceRetrievalRelease(db, who.spaceId, who.userId, refs, projects, undefined, [], [], refs, projects);
      const deletion = (await deletableItems(db, who, [itemId])).get(itemId);
      if (!deletion) throw hidden();
      if (deletion.kind !== "page") throw new OperationError("operation_conflict", 409);
    },
    async execute(db, raw, actor) {
      const { source_item_id: itemId } = raw as { source_item_id: string }, who = person(actor), remove = id === "source.item.remove";
      if (await isDeleted(db, who.spaceId, itemId) !== remove) await itemFileWrites[remove ? "detach" : "restore"](db, who, itemId);
      return { id: itemId, space_id: who.spaceId };
    },
    async authorizeResult(db, raw, actor) {
      const receipt = raw as { id: string; space_id: string };
      if (receipt.space_id !== actor.space_id || !(await deletableItems(db, person(actor), [receipt.id])).size) throw hidden();
    },
  }));
}
