import type { MouseEvent } from 'react'
import type { MyNotesFolder, MyNotesOrganizer, MyNoteTarget } from '@rainver/protocol'
import { spacePath } from '../../core/spacePath'
import type { NotesView } from './NotesOrganizer'
import { compareFolders } from './notes-tree/model'

/** A Project or folder of the workbench: what has a path, a home and folders of its own. */
export type NotesPlace = Extract<NotesView, { kind: 'personal' | 'project' | 'source' }>
type Catalog = Pick<MyNotesOrganizer, 'folders' | 'source_folders' | 'inbox' | 'projects'>

export const isPlace = (view: NotesView): view is NotesPlace => view.kind === 'personal' || view.kind === 'project' || view.kind === 'source'
export const placeFolders = (catalog: Catalog) => [...catalog.folders, ...(catalog.source_folders ?? []), ...(catalog.inbox ? [catalog.inbox] : [])]

/** A Project's own folder is the Project itself here: what lies directly in it is listed with it. */
export function projectRoot(catalog: Pick<MyNotesOrganizer, 'folders'>, project: string) {
  return catalog.folders.find(folder => folder.project_id === project && !catalog.folders.some(row => row.id === folder.parent_id))
}

/** The folder a place stands for. A Project without notes has none yet. */
export function folderOf(catalog: Catalog, view: NotesView): MyNotesFolder | undefined {
  if (!isPlace(view)) return undefined
  if (view.kind === 'project' && !view.folder) return projectRoot(catalog, view.project)
  return placeFolders(catalog).find(row => row.id === view.folder)
}

export function placeOf(catalog: Catalog, folder: MyNotesFolder): NotesPlace {
  if (folder.project_id) return projectRoot(catalog, folder.project_id)?.id === folder.id
    ? { kind: 'project', project: folder.project_id } : { kind: 'project', project: folder.project_id, folder: folder.id }
  return catalog.folders.some(row => row.id === folder.id) ? { kind: 'personal', folder: folder.id }
    : { kind: 'source', space: folder.space_id, folder: folder.id }
}

export const samePlace = (a: NotesView, b: NotesView) => a.kind === b.kind &&
  (a.kind === 'project' ? a.project === (b as typeof a).project && a.folder === (b as typeof a).folder
    : !('folder' in a) || a.folder === (b as typeof a).folder)

export function childFolders(catalog: Catalog, folder: MyNotesFolder | undefined) {
  return folder ? placeFolders(catalog).filter(row => row.parent_id === folder.id).sort(compareFolders) : []
}

/** From the top, or from `from`, down to the folder itself. */
export function folderPath(catalog: Catalog, folder: MyNotesFolder | undefined, from?: string): MyNotesFolder[] {
  const rows = new Map(placeFolders(catalog).map(row => [row.id, row]))
  const path: MyNotesFolder[] = []
  for (let at = folder; at && !path.includes(at); at = at.parent_id && at.id !== from ? rows.get(at.parent_id) : undefined) path.unshift(at)
  return path
}

export const placeName = (catalog: Catalog, folder: MyNotesFolder) => folder.project_id && projectRoot(catalog, folder.project_id)?.id === folder.id
  ? catalog.projects.find(row => row.id === folder.project_id)?.name ?? folder.name : folder.name

/** The filter that lists a place. */
export function placeParams(view: NotesPlace, subfolders = false) {
  return { ...(view.kind === 'personal' ? { personal_folder: view.folder } : view.kind === 'source' || view.folder ? { folder: view.folder! } : { project: view.project }),
    ...(subfolders && { subfolders: 'true' as const }) }
}

const placeKey = (view: NotesPlace) => view.kind === 'project' ? ['project', view.project, view.folder ?? ''] : [view.kind, view.kind === 'source' ? view.space : '', view.folder]
/** A place in an address or in the browser's storage. */
export const writePlace = (view: NotesPlace) => placeKey(view).join(':')
export function readPlace(value: string | null): NotesPlace | null {
  const [kind, first = '', folder = ''] = value?.split(':') ?? []
  if (kind === 'project' && first) return { kind, project: first, ...(folder && { folder }) }
  if (kind === 'personal' && folder) return { kind, folder }
  return kind === 'source' && first && folder ? { kind, space: first, folder } : null
}

/** Which folders of the navigation the person opened or closed by hand. */
const TREE = 'rainver:notes-tree:'
export function readTree(userId: string): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(TREE + userId) ?? '{}')
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, open]) => typeof open === 'boolean')) : {}
  } catch { return {} }
}
export function writeTree(userId: string, tree: Record<string, boolean>) {
  try { localStorage.setItem(TREE + userId, JSON.stringify(tree)) } catch { /* Holds until the page closes. */ }
}

/** The place the workbench is focused on lasts as long as the browser tab. */
const FOCUS = 'rainver:notes-focus:'
export function readFocus(userId: string) {
  try { return readPlace(sessionStorage.getItem(FOCUS + userId)) } catch { return null }
}
export function writeFocus(userId: string, place: NotesPlace | null) {
  try {
    if (place) sessionStorage.setItem(FOCUS + userId, writePlace(place))
    else sessionStorage.removeItem(FOCUS + userId)
  } catch { /* Holds until the page closes. */ }
}

/** Ctrl, Command or the middle button asks for a browser tab of its own. */
export const wantsNewTab = (event: MouseEvent) => event.ctrlKey || event.metaKey || event.button === 1

export const noteAddress = (note: MyNoteTarget, hash = '') => spacePath(note.space_id, `/knowledge/notes/${encodeURIComponent(note.id)}${hash}`)
