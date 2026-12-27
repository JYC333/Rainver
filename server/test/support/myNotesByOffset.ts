import { MY_NOTES_PAGE_SIZE, type MyNoteRow, type MyNotesPage, type MyNotesQuery } from "@rainver/protocol";
import { assertWritableSpaceObject } from "../../src/modules/knowledge/knowledgeWriteAccess.js";
import { noteOrganizerSpaces, noteOrganizerState } from "../../src/modules/knowledge/noteOrganizerState.js";
import { PgKnowledgeRepository } from "../../src/modules/knowledge/repository.js";
import { sourceLineageReadableTargets } from "../../src/modules/retrieval/sourcePolicy.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../../src/modules/routeUtils/common.js";

/** The statements the repository still reads one page of Notes with, which this drives as it once did. */
interface Statements {
  myNoteProjects(identity: SpaceUserIdentity): Promise<{ id: string }[]>;
  listVisibleNoteCollectionRows(identity: SpaceUserIdentity): Promise<{ id: string; is_hidden: boolean }[]>;
  readNoteRows(db: Queryable, identity: SpaceUserIdentity, filters: Record<string, unknown>, projection: "personal"):
    Promise<{ rows: (Omit<MyNoteRow, "space_name" | "favorite" | "can_edit"> & { derived?: boolean })[] }>;
}

/**
 * My Notes as it was read before: a hundred at a time by OFFSET when `all` were wanted, every Note's Source lineage
 * asked for, and one write check for each row of a page.
 */
export async function myNotesByOffset(db: Queryable, userId: string, filter: MyNotesQuery, all: boolean): Promise<MyNotesPage> {
  const repo = new PgKnowledgeRepository(db), statements = repo as unknown as Statements;
  const state = await noteOrganizerState(db, userId);
  const spaces = await noteOrganizerSpaces(db, userId);
  const personal = spaces.find(space => space.personal);
  const folder = filter.personal_folder;
  if (folder && (!personal || !(await repo.myPersonalFolders(userId, personal.id)).some(row => row.id === folder))) return { items: [], has_more: false };
  const starred = filter.view === "favorites" ? Object.keys(state.favorites ?? {}).filter(id => state.favorites?.[id]) : filter.starred;
  if (starred?.length === 0) return { items: [], has_more: false };
  const count = all ? Infinity : MY_NOTES_PAGE_SIZE + 1;
  const items: MyNoteRow[] = [];
  for (const space of spaces) {
    if (filter.source && filter.source !== space.id) continue;
    const identity = { userId, spaceId: space.id };
    const known = new Set((await statements.myNoteProjects(identity)).map(project => project.id));
    if (filter.project && !known.has(filter.project)) continue;
    const collection = filter.folder && (await statements.listVisibleNoteCollectionRows(identity)).find(row => row.id === filter.folder && !row.is_hidden);
    if (filter.folder && !collection) continue;
    let kept = 0;
    for (let offset = 0; kept < count;) {
      const limit = Math.min(count, 100);
      const { rows } = await statements.readNoteRows(db, identity, {
        collectionId: collection ? collection.id : null, collectionIds: null, projectId: filter.project ?? null, status: filter.status ?? "active",
        q: filter.q || null, personalPage: { ...filter, starred }, personalPlacement: folder ? { folder, entries: state.folders?.[folder] ?? {} } : undefined,
        limit, offset,
      }, "personal");
      const readable = await sourceLineageReadableTargets(db, space.id, "note", rows.map(row => row.id), { viewerUserId: userId });
      for (const { derived: _derived, ...row } of rows) {
        if (!readable.has(row.id)) continue;
        items.push({ ...row, project_id: row.project_id && known.has(row.project_id) ? row.project_id : null,
          space_name: space.name, favorite: state.favorites?.[row.id] === true, can_edit: false });
        if (++kept === count) break;
      }
      if (rows.length < limit) break;
      offset += rows.length;
    }
  }
  items.sort((a, b) => {
    if (folder && a.position !== b.position) return (a.position ?? 0) - (b.position ?? 0);
    if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  if (all) return { items, has_more: false };
  const page = items.slice(0, MY_NOTES_PAGE_SIZE);
  for (const row of page) {
    try {
      await assertWritableSpaceObject(db, { userId, spaceId: row.space_id }, row.id, "Note not found");
      row.can_edit = true;
    } catch (error) {
      if (!(error instanceof HttpError && [403, 404].includes(error.statusCode))) throw error;
    }
  }
  return { items: page, has_more: items.length > MY_NOTES_PAGE_SIZE };
}
