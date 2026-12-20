import { MY_NOTES_OPERATION_SCHEMAS, type MyNotesChange, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import { lockPersonalReceiptSpace } from "../access/personalSpace.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { markedRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { noteOrganizerState } from "./noteOrganizerState.js";
import { PgKnowledgeRepository } from "./repository.js";

export async function changeNoteOrganizer(db: Queryable, userId: string, personalSpace: string, change: MyNotesChange) {
  const repo = new PgKnowledgeRepository(db);
  const state = await noteOrganizerState(db, userId, true);
  if (change.kind === "project") {
    const { projects } = await repo.myNotesOrganizer(userId);
    if (!projects.some(row => row.id === change.id && row.space_id === change.space_id)) {
      throw new HttpError(404, "Project unavailable");
    }
    const flags = (state.projects ??= {});
    flags[change.id] = { ...flags[change.id], [change.field]: change.enabled };
  } else if (change.kind === "import_favorites") {
    const favorites = (state.favorites ??= {});
    const readable = await repo.accessibleFavoriteImports(userId, change.ids);
    // A later import on a second device must respect an explicit unstar.
    for (const id of readable) if (!Object.hasOwn(favorites, id)) favorites[id] = true;
  } else {
    if (!await repo.isOrganizableNote(userId, change.note)) throw new HttpError(404, "Note unavailable");
    if (change.kind === "favorite") {
      (state.favorites ??= {})[change.note.id] = change.enabled;
    } else {
      const folders = await repo.myPersonalFolders(userId, personalSpace);
      if (!folders.some(row => row.id === change.folder)) throw new HttpError(404, "Personal folder unavailable");
      const entries = (state.folders ??= {})[change.folder] ??= {};
      // A tombstone hides this private entry even if it originated as a
      // canonical placement. Canonical folders and Notes are untouched.
      const previous = entries[change.note.id];
      if (change.kind === "remove") entries[change.note.id] = { removed: true, position: 0 };
      else if (change.kind === "reorder") {
        // Reuse the list's lineage gates and exact rank/date/id order under
        // the account lock. Never infer adjacency from client page edges.
        const ordered = await repo.personalFolderOrder(userId, change.folder);
        const index = ordered.findIndex(row => row.id === change.note.id && row.space_id === change.note.space_id);
        if (index < 0) throw new HttpError(404, "Folder entry unavailable");
        const adjacent = index + (change.direction === "up" ? -1 : 1);
        if (!ordered[adjacent]) throw new HttpError(409, "Folder order changed");
        [ordered[index], ordered[adjacent]] = [ordered[adjacent]!, ordered[index]!];
        ordered.forEach((row, position) => { entries[row.id] = { removed: false, position }; });
      } else if (change.position !== undefined || !previous || previous.removed) {
        const { rows } = await db.query<{ sort_order: number }>(
          "SELECT sort_order FROM note_collection_items WHERE collection_id = $1 AND space_id = $2 AND note_id = $3",
          [change.folder, personalSpace, change.note.id],
        );
        entries[change.note.id] = { removed: false, position: change.position ?? rows[0]?.sort_order ?? Date.now() };
      }
    }
  }
  await db.query("UPDATE note_organizers SET state = $2 WHERE user_id = $1", [userId, JSON.stringify(state)]);
  return { updated: true as const };
}

export function noteOrganizerRegistration(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration {
  const id: keyof typeof MY_NOTES_OPERATION_SCHEMAS = "notes.organizer.change";
  return {
    definition: definitions.get(id)!,
    admission: { kind: "person" },
    domainAuthorizationFirst: true,
    async resolve(_db, raw, actor) {
      return { authority: `notes-organizer:${actor.principal.id}`, targets: raw, resourceType: "user", resourceId: actor.principal.id };
    },
    async authorize(db, _raw, actor) {
      await lockPersonalReceiptSpace(db, actor.principal.id);
    },
    async authorizeResult(db, _receipt, actor) {
      // The receipt carries no source metadata. Releasing it still requires the
      // same current account and owned Personal Space as the command.
      await lockPersonalReceiptSpace(db, actor.principal.id);
    },
    async execute(db, raw, actor) {
      const userId = actor.principal.id;
      const personalSpace = await lockPersonalReceiptSpace(db, userId);
      return changeNoteOrganizer(db, userId, personalSpace, raw as MyNotesChange);
    },
    classifyError: error => error instanceof HttpError ? markedRefusal(error, "notesOrganizer") : undefined,
  };
}
