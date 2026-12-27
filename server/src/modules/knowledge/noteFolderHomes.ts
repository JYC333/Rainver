import { randomUUID } from "node:crypto";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { contentFullReadSql } from "../access/contentAccessSql.js";
import { canWriteProject } from "../projects/access.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import { NoteObjectError } from "./noteObjectErrors.js";
import { noteOrganizerState } from "./noteOrganizerState.js";
import { assertNoteEntryInvariant, lockNotesForPlacementChange } from "./notePlacementInvariant.js";
import { projectOwningCollection } from "./noteProjectFolders.js";

/**
 * The note a folder opens with: an ordinary note, bound by `note_collections.home_note_id`.
 *
 * A binding counts while its note is active and placed in the folder. A note that is trashed, archived or filed
 * elsewhere stops being the home without a write here, and is the home again when it comes back, unless the folder
 * has got another one since.
 */
const LIVE_HOME = `FROM note_collections c
  JOIN notes n ON n.object_id=c.home_note_id AND n.space_id=c.space_id AND n.status='active'
  JOIN space_objects so ON so.id=n.object_id AND so.space_id=n.space_id AND so.deleted_at IS NULL
 WHERE c.space_id=$1 AND EXISTS (SELECT 1 FROM note_collection_items i
   WHERE i.space_id=c.space_id AND i.collection_id=c.id AND i.note_id=c.home_note_id)`;

/** The homes the reader can read in full, by folder. As in their own list, oversight of the Space shows none. */
export async function readableFolderHomes(db: Queryable, who: SpaceUserIdentity): Promise<Map<string, string>> {
  const { rows } = await db.query<{ folder: string; note: string }>(
    `SELECT c.id AS folder, c.home_note_id AS note ${LIVE_HOME} AND ${contentFullReadSql("space_object", "so", "$2", { includeOversight: false })}`,
    [who.spaceId, who.userId]);
  if (!rows.length) return new Map();
  const readable = await sourceLineageReadableTargets(db, who.spaceId, "note", rows.map(row => row.note), { viewerUserId: who.userId });
  return new Map(rows.filter(row => readable.has(row.note)).map(row => [row.folder, row.note]));
}

/** The folder a note is the home of, whoever may read it. */
async function folderOfHome(db: Queryable, spaceId: string, noteId: string) {
  return (await db.query<{ id: string; name: string; system_role: string }>(
    `SELECT c.id, c.name, c.system_role ${LIVE_HOME} AND c.home_note_id=$2`, [spaceId, noteId])).rows[0];
}

export async function bindFolderHome(db: Queryable, spaceId: string, folder: string, noteId: string): Promise<void> {
  const row = (await db.query<{ system_role: string }>(
    "SELECT system_role FROM note_collections WHERE space_id=$1 AND id=$2 FOR UPDATE", [spaceId, folder])).rows[0];
  if (!row || !["normal", "project"].includes(row.system_role)) throw new NoteObjectError(422, "This folder cannot have a home note");
  const taken = await db.query(`SELECT 1 ${LIVE_HOME} AND c.id=$2 AND c.home_note_id<>$3`, [spaceId, folder, noteId]);
  // Also when the reader cannot see it: a second home would take the place of another person's.
  if (taken.rows.length) throw new NoteObjectError(409, "This folder already has a home note", { code: "folder_home_exists", detail: "This folder already has a home note" });
  await db.query("UPDATE note_collections SET home_note_id=NULL WHERE space_id=$1 AND home_note_id=$2 AND id<>$3", [spaceId, noteId, folder]);
  await db.query("UPDATE note_collections SET home_note_id=$3 WHERE space_id=$1 AND id=$2", [spaceId, folder, noteId]);
}

/** Before the note is locked, as every folder writer does (`notePlacementInvariant`). */
export async function lockFolderOfHome(db: Queryable, spaceId: string, noteId: string): Promise<void> {
  await db.query("SELECT id FROM note_collections WHERE space_id=$1 AND home_note_id=$2 FOR UPDATE", [spaceId, noteId]);
}

/** A renamed home renames its folder. A Project keeps its own name, and a folder of a Project the person cannot write its. */
export async function nameFolderAfterHome(db: Queryable, who: SpaceUserIdentity, noteId: string, title: string): Promise<void> {
  const folder = await folderOfHome(db, who.spaceId, noteId);
  const name = title.trim().slice(0, 256).trim();
  if (!folder || folder.system_role !== "normal" || !name || folder.name === name) return;
  const project = await projectOwningCollection(db, who.spaceId, folder.id);
  if (project && !await canWriteProject(db, who.spaceId, project, who.userId)) return;
  await db.query(`UPDATE note_collections SET name=$3, updated_at=GREATEST(now(), updated_at + interval '1 millisecond')
    WHERE space_id=$1 AND id=$2`, [who.spaceId, folder.id, name]);
}

/** Puts a note that is in `parent` (or in no folder) into the folder made of it, and makes it that folder's home. */
export async function moveNoteIntoOwnFolder(db: Queryable, who: SpaceUserIdentity, noteId: string, folder: string, parent: string | null): Promise<void> {
  if (await folderOfHome(db, who.spaceId, noteId)) {
    throw new NoteObjectError(409, "This note is already a folder", { code: "note_is_folder", detail: "This note is already a folder" });
  }
  const locked = await lockNotesForPlacementChange(db, who.spaceId, [noteId]);
  const note = locked[0];
  if (!note || note.status !== "active") throw new NoteObjectError(422, "Only an active note can become a folder");
  if (note.primary_project_id !== (parent ? await projectOwningCollection(db, who.spaceId, parent) : null)) {
    throw new NoteObjectError(422, "A note becomes a folder in the Project it belongs to");
  }
  const state = await noteOrganizerState(db, who.userId, true);
  if (parent && state.folders?.[parent]?.[noteId]) {
    delete state.folders[parent]![noteId];
    await db.query("UPDATE note_organizers SET state=$2 WHERE user_id=$1", [who.userId, JSON.stringify(state)]);
  }
  await db.query(`DELETE FROM note_collection_items i USING note_collections c
    WHERE i.space_id=$1 AND i.note_id=$2 AND c.id=i.collection_id AND c.space_id=i.space_id
      AND CASE WHEN $3::varchar IS NULL THEN c.system_role='inbox' ELSE c.id=$3 END`, [who.spaceId, noteId, parent]);
  await place(db, who.spaceId, noteId, folder);
  await bindFolderHome(db, who.spaceId, folder, noteId);
  await assertNoteEntryInvariant(db, who.spaceId, locked);
}

async function place(db: Queryable, spaceId: string, noteId: string, folder: string) {
  await db.query(`INSERT INTO note_collection_items (id,space_id,collection_id,note_id,sort_order,created_at)
    VALUES ($1,$2::varchar,$3::varchar,$4,(SELECT COALESCE(MAX(sort_order),-1)+1 FROM note_collection_items WHERE space_id=$2::varchar AND collection_id=$3::varchar),now())
    ON CONFLICT (collection_id,note_id,space_id) DO NOTHING`, [randomUUID(), spaceId, folder, noteId]);
}

/** Where a folder's notes go when it is taken away: its parent, or the Inbox from the top. Pinned before the notes are locked. */
export async function placeAfterFolder(db: Queryable, spaceId: string, parent: string | null): Promise<string | null> {
  return (await db.query<{ id: string }>(`SELECT id FROM note_collections WHERE space_id=$1
    AND CASE WHEN $2::varchar IS NULL THEN system_role='inbox' ELSE id=$2 END LIMIT 1 FOR KEY SHARE`, [spaceId, parent])).rows[0]?.id ?? null;
}

/** `everything`: also the other notes, and what the person placed there only for themselves. */
export async function moveNotesOutOfFolder(db: Queryable, who: SpaceUserIdentity, folder: string, parent: string | null, target: string | null, notes: string[], everything: boolean) {
  if (target) for (const note of notes) await place(db, who.spaceId, note, target);
  if (!everything) return;
  const state = await noteOrganizerState(db, who.userId, true);
  const own = Object.entries(state.folders?.[folder] ?? {}).filter(([, entry]) => !entry.removed);
  delete state.folders?.[folder];
  if (parent) {
    // All of it is in sight above, also what the person had once taken out of there. The Inbox keeps no references.
    const above = { ...state.folders?.[parent] };
    for (const note of notes) if (above[note]?.removed) delete above[note];
    for (const [note, entry] of own) if (!above[note] || above[note].removed) above[note] = entry;
    state.folders = { ...state.folders, [parent]: above };
  }
  await db.query("UPDATE note_organizers SET state=$2 WHERE user_id=$1", [who.userId, JSON.stringify(state)]);
}
