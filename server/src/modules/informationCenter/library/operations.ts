import { INFORMATION_LIBRARY_OPERATION_SCHEMAS, type OperationInput, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import { lockPersonalReceiptSpace } from "../../access/personalSpace.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { hidden, markedRefusal } from "../../systemActions/operations/errors.js";
import type { OperationRegistration } from "../../systemActions/operations/types.js";
import { ACTIVE_MEMBER_SQL, backfillPerson, lockOwnerSpaces, previewBackfillCounts, removeEntries, retainExplicitly, sameTextGroup, unblockEntry } from "./intake.js";

type Id = keyof typeof INFORMATION_LIBRARY_OPERATION_SCHEMAS;
export const INFORMATION_LIBRARY_OPERATION_IDS = Object.keys(INFORMATION_LIBRARY_OPERATION_SCHEMAS) as Id[];

const owned = async (db: Queryable, userId: string, entryIds: readonly string[]) =>
  (await db.query<{ id: string }>(`SELECT e.id FROM information_library_entries e WHERE e.owner_user_id=$1 AND e.id=ANY($2::varchar[]) AND ${ACTIVE_MEMBER_SQL("e.space_id", "$1")}`, [userId, [...entryIds]])).rows.map(r => r.id);

/**
 * Human-only person commands on the person's own Information Library (`PERSON_OPERATIONS`). No Agent, Run or
 * administrator acts here, and nothing here touches another member's copy. Receipts live in the Personal Space.
 */
export function informationLibraryRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return INFORMATION_LIBRARY_OPERATION_IDS.map(id => ({
    definition: definitions.get(id)!, admission: { kind: "person" as const }, domainAuthorizationFirst: true,
    successStatus: id === "information.library.keep" ? 201 : 200,
    async resolve(_db, raw, a) {
      const input = raw as Record<string, unknown>;
      const resourceId = (input.entry_id ?? input.source_item_id ?? null) as string | null;
      return { authority: `information-library:${a.principal.id}`, targets: input, resourceType: "information_library_entry", resourceId };
    },
    async authorize(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      await lockPersonalReceiptSpace(db, userId);
      if (id === "information.library.keep") {
        const input = raw as OperationInput<"information.library.keep">;
        if (!(await db.query(`SELECT 1 WHERE ${ACTIVE_MEMBER_SQL("$1", "$2")}`, [input.space_id, userId])).rows.length) throw hidden();
      } else if (id === "information.library.remove") {
        const input = raw as OperationInput<"information.library.remove">;
        if ((await owned(db, userId, input.entry_ids)).length !== new Set(input.entry_ids).size) throw hidden();
      } else if (id === "information.library.block" || id === "information.library.unblock") {
        if (!(await owned(db, userId, [(raw as { entry_id: string }).entry_id])).length) throw hidden();
      }
    },
    async authorizeResult(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      await lockPersonalReceiptSpace(db, userId);
      const out = raw as { entry_id?: string };
      if (out.entry_id && !(await owned(db, userId, [out.entry_id])).length) throw hidden();
    },
    async execute(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      if (id === "information.library.keep") {
        const input = raw as OperationInput<"information.library.keep">;
        const result = await retainExplicitly(db, { spaceId: input.space_id, userId, itemId: input.source_item_id, basis: "kept", strict: true });
        return { entry_id: result.entryIds[0]!, status: "retained" as const };
      }
      if (id === "information.library.remove") {
        const input = raw as OperationInput<"information.library.remove">;
        await lockEntrySpaces(db, userId, input.entry_ids);
        await assertWholeResults(db, userId, input.entry_ids, input.entry_ids);
        return { removed: (await removeEntries(db, userId, input.entry_ids, "removed")).length };
      }
      if (id === "information.library.block") {
        const input = raw as OperationInput<"information.library.block">;
        await lockEntrySpaces(db, userId, [input.entry_id, ...input.scope_entry_ids]);
        if (!input.scope_entry_ids.includes(input.entry_id)) throw scopeChanged(await sameTextGroup(db, userId, [input.entry_id]));
        const group = await assertWholeResults(db, userId, [input.entry_id], input.scope_entry_ids, true);
        return { entry_id: input.entry_id, status: "blocked" as const, blocked: (await removeEntries(db, userId, group, "blocked")).length };
      }
      if (id === "information.library.unblock") {
        const entryId = (raw as { entry_id: string }).entry_id;
        if (!await unblockEntry(db, userId, entryId)) throw new HttpError(409, "This original is not blocked", { error: "information_library_not_blocked", code: "information_library_not_blocked" });
        return { entry_id: entryId, status: "removed" as const };
      }
      const result = await backfillPerson(db, userId, (raw as OperationInput<"information.library.backfill">).cursor ?? null);
      return { new_entries: result.newEntries, new_versions: result.newVersions, complete: result.complete, next_cursor: result.nextCursor };
    },
    classifyError: error => (error instanceof HttpError ? markedRefusal(error, "informationLibrary") : undefined),
  }));
}

/**
 * The refusal carries the result's current scope (`scope_entry_ids`, the owner's own entries only), so the page can
 * show what a new confirmation would cover instead of retrying the stale one forever.
 */
const scopeChanged = (current: readonly string[]) => new HttpError(409, "This result changed since you confirmed it; review it again", {
  error: "information_library_scope_changed", code: "information_library_scope_changed", scope_entry_ids: [...current],
});

/**
 * Takes the owner-and-Space intake locks of the named entries before any check, so the group verified below is the
 * group changed: no collection can merge or split it between the check and the write.
 */
async function lockEntrySpaces(db: Queryable, userId: string, entryIds: readonly string[]): Promise<void> {
  const spaces = (await db.query<{ space_id: string }>(
    `SELECT DISTINCT space_id FROM information_library_entries WHERE owner_user_id=$1 AND id=ANY($2::varchar[]) AND ${ACTIVE_MEMBER_SQL("space_id", "$1")}`, [userId, [...entryIds]])).rows;
  await lockOwnerSpaces(db, spaces.map(s => ({ user: userId, space: s.space_id })));
}

/**
 * A merged same-text result is acted on whole. `requested` must contain every entry of the results `named` belong
 * to (and, with `exact`, nothing else), so the person's confirmation covers exactly what changes. Checked under the
 * locks of `lockEntrySpaces`.
 */
async function assertWholeResults(db: Queryable, userId: string, named: readonly string[], requested: readonly string[], exact = false): Promise<string[]> {
  const group = await sameTextGroup(db, userId, named);
  const asked = new Set(requested);
  if (group.some(id => !asked.has(id)) || (exact && asked.size !== group.length)) throw scopeChanged(group);
  return group;
}

/** Backfill preview: the same candidates and proofs read without any write or lock, so it is safe to repeat. */
export async function previewBackfill(db: Queryable, userId: string, cursor: string | null = null) {
  const spaces = (await db.query<{ space_id: string; space_name: string | null }>(
    `SELECT sp.id AS space_id, sp.name AS space_name FROM spaces sp WHERE ${ACTIVE_MEMBER_SQL("sp.id", "$1")} ORDER BY sp.name, sp.id`, [userId])).rows;
  const { counts, complete, nextCursor } = await previewBackfillCounts(db, userId, cursor);
  return {
    spaces: spaces.map(s => ({ ...s, ...(counts.get(s.space_id) ?? { new_entries: 0, new_versions: 0, skipped_removed_or_blocked: 0, skipped_unproven: 0 }) })),
    complete, cursor, next_cursor: nextCursor,
  };
}
