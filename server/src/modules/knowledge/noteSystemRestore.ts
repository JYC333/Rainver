import { randomUUID } from "node:crypto";
import { projectOwningCollection } from "./noteProjectFolders.js";
import { assertNoteEntryInvariant, lockNotesForPlacementChange } from "./notePlacementInvariant.js";
import { addNotePlacement, requireNoteCollectionRow, type NoteWriteScope } from "./noteWriter.js";

/**
 * Takes a Project Note out of the trash or the archive exactly as it was —
 * words, versions, visibility and folders — for a module whose Note it is. No
 * person acts, so the caller answers for why; a person's own restore is
 * `updateNote`. A Note whose folders are gone is filed in `collectionId`, a
 * folder of the same Project. The caller's transaction holds everything.
 */
export async function restoreProjectNote(scope: NoteWriteScope, input: { spaceId: string; projectId: string; noteId: string; collectionId: string }): Promise<boolean> {
  const { db } = scope;
  // Folder before note, as every placement change takes them.
  await requireNoteCollectionRow(db, input.spaceId, input.collectionId);
  const note = (await lockNotesForPlacementChange(db, input.spaceId, [input.noteId]))[0];
  if (!note || note.primary_project_id !== input.projectId || note.status === "active") return false;
  // An older offline copy must not write over it (the same fence as a person's restore).
  await db.query("UPDATE note_offline_bases SET generation=$2 WHERE note_id=$1 AND version=(SELECT MAX(version) FROM note_offline_bases WHERE note_id=$1)", [input.noteId, randomUUID()]);
  await db.query(`UPDATE space_objects SET deleted_at=NULL, archived_at=NULL, updated_at=now() WHERE space_id=$1 AND id=$2 AND object_type='note'`, [input.spaceId, input.noteId]);
  await db.query(`UPDATE notes SET status='active', status_before_trash=NULL WHERE space_id=$1 AND object_id=$2`, [input.spaceId, input.noteId]);
  const folders = (await db.query<{ collection_id: string }>(`SELECT collection_id FROM note_collection_items WHERE space_id=$1 AND note_id=$2`, [input.spaceId, input.noteId])).rows;
  let filed = false;
  for (const folder of folders) filed ||= await projectOwningCollection(db, input.spaceId, folder.collection_id) === input.projectId;
  if (!filed) await addNotePlacement(db, input.spaceId, input.noteId, input.collectionId);
  await assertNoteEntryInvariant(db, input.spaceId, await lockNotesForPlacementChange(db, input.spaceId, [input.noteId]));
  await scope.touch(input.spaceId, input.noteId);
  return true;
}
