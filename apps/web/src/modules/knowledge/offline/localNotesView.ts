import { noteAnchorId, noteAnchors, noteAtomText } from '@rainver/reader-document'
import {
  MY_NOTES_PAGE_SIZE, NOTE_POINTER_NODE, NotePointerSchema,
  type MyNoteGraph, type MyNotePreview, type MyNoteRow, type MyNotesFolder,
  type MyNotesOrganizer, type MyNotesPage, type NotePointer, type OfflineBody,
} from '@rainver/protocol'
import { emptyRichTextDocument } from '../../../components/editor/document'
import { spacePath } from '../../../core/spacePath'
import { noteBodyLinks } from '../noteBodyLinks'
import type { LocalNote, OfflineNotes } from './engine'
import type { Entry } from './store'

export function plainText(body: unknown): string {
  if (!body || typeof body !== 'object') return ''
  const node = body as { text?: unknown; content?: unknown }
  if (typeof node.text === 'string') return node.text
  const label = noteAtomText(body as Record<string, unknown>)
  if (label !== undefined) return label
  return Array.isArray(node.content) ? node.content.map(plainText).join(node.content.some(child => child?.type === 'text') ? '' : '\n') : ''
}

export function projectNote(id: string, space: string, row: LocalNote) {
  if (row.conflict === 'unavailable') return
  const detail = row.server?.detail
  const body = detail?.content_json as OfflineBody | undefined
  const create = row.queue[0]?.intent
  if (!body && create?.kind !== 'create') return
  const view = {
    id, space_id: space,
    title: String(detail?.title ?? ''),
    status: (detail?.status ?? 'active') as MyNoteRow['status'],
    restoreKnown: detail?.status !== 'deleted' || detail.restore_status === 'active' || detail.restore_status === 'archived',
    restore_status: detail?.restore_status === 'archived' ? 'archived' as const : 'active' as const,
    project_id: typeof detail?.primary_project_id === 'string' ? detail.primary_project_id : null,
    display_mode: (detail?.display_mode === 'outline' || detail?.display_mode === 'document'
      ? detail.display_mode : null) as 'document' | 'outline' | null,
    favorite: row.server?.favorite ?? false,
    updated_at: row.editedAt ?? String(detail?.updated_at ?? ''),
    version: row.server?.base.version,
    position: null as number | null,
    space_name: '',
    can_edit: true,
    can_read_content: true,
    body: body ?? emptyRichTextDocument() as OfflineBody,
    folders: { ...row.server?.folders },
    placements: Array.isArray(detail?.placements) ? detail.placements as { collection_id: string; sort_order: number }[] : [],
  }
  for (const { intent } of row.queue) {
    switch (intent.kind) {
      case 'create': view.title = intent.title; view.project_id = intent.project ?? null; view.body = intent.body; break
      case 'edit': view.body = intent.body; break
      case 'rename': view.title = intent.title; break
      case 'status':
        if (intent.status === 'deleted' && view.status !== 'deleted') {
          view.restore_status = view.status === 'archived' ? 'archived' : 'active'
          view.restoreKnown = true
        }
        view.status = intent.status
        break
      case 'display': view.display_mode = intent.mode; break
      case 'favorite': view.favorite = intent.enabled; break
      case 'place': view.folders[intent.folder] = { removed: false, position: intent.position ?? 0 }; break
      case 'remove': view.folders[intent.folder] = { removed: true, position: 0 }; break
    }
  }
  return view
}

export type LocalView = NonNullable<ReturnType<typeof projectNote>> & { folder_id?: string }
export type LocalEntry = Entry<LocalNote> & { note: LocalView }
export interface LocalCatalog { catalog: MyNotesOrganizer; rows: Map<string, LocalEntry>; hidden: Set<string> }

export async function loadLocalCatalog(engine: OfflineNotes, space: string, label: string): Promise<LocalCatalog> {
  const rows = new Map<string, LocalEntry>()
  const hidden = new Set<string>()
  const collections = await engine.visibleCollections()
  await Promise.all((await engine.ids()).map(async id => {
    const entry = await engine.get(id)
    const note = entry && projectNote(id, space, entry.value)
    if (entry && note) rows.set(id, { ...entry, note })
    else if (entry?.value.conflict === 'unavailable') hidden.add(id)
  }))
  const children = new Map<string | null, MyNotesFolder[]>()
  let inbox: MyNotesFolder | undefined
  for (const item of collections) {
    if (item.is_hidden || item.space_id !== space) continue
    const row = item as unknown as MyNotesFolder
    const siblings = children.get(row.parent_id ?? null) ?? []
    siblings.push(row)
    children.set(row.parent_id ?? null, siblings)
    if (item.system_role === 'inbox' && !row.project_id) inbox = { ...row, parent_id: null }
  }
  // A binding counts while the note is active and filed in the folder, as on the server.
  const isHome = (row: MyNotesFolder) => {
    const home = row.home_note_id ? rows.get(row.home_note_id)?.note : undefined
    return home?.status === 'active' && home.placements.some(item => item.collection_id === row.id)
  }
  const folders: MyNotesFolder[] = []
  const walk = (parent: string | null, visibleParent: string | null, project: string | null) => {
    for (const row of children.get(parent) ?? []) {
      const owner = project ?? row.project_id
      const visible = owner || !(row as MyNotesFolder & { is_system?: boolean }).is_system
      if (visible) folders.push({ ...row, parent_id: visibleParent, project_id: owner,
        home_note_id: isHome(row) ? row.home_note_id : undefined })
      walk(row.id, visible ? row.id : visibleParent, owner)
    }
  }
  walk(null, null, null)
  const projects = [...new Set([...rows.values()].flatMap(({ note }) => note.project_id ? [note.project_id] : []))]
    .map(id => ({ id, name: folders.find(folder => folder.project_id === id)?.name ?? label, space_id: space,
      pinned: false, hidden: false, collapsed: false, shortcut: false }))
  return { rows, hidden, catalog: { personal_space_id: space, spaces: [{ id: space, name: label }], folders, projects, inbox } }
}

/** These folders and every one beneath them. */
function subtree(folders: readonly MyNotesFolder[], roots: string[]) {
  const found = new Set(roots)
  for (const id of found) for (const row of folders) if (row.parent_id === id) found.add(row.id)
  return found
}

/** Whether a folder holds a note, by its own placement and by what the person placed there or took out. */
const held = (note: LocalView, folder: string) => note.folders[folder] ? !note.folders[folder]!.removed
  : note.placements.some(item => item.collection_id === folder)

/** How many notes each folder directly below holds, its own subfolders included and homes left out, as the server counts them. */
export function localFolderCounts(rows: Map<string, LocalEntry>, folders: readonly MyNotesFolder[], folder: MyNotesFolder) {
  const counts: Record<string, number> = {}
  for (const child of folders) if (child.parent_id === folder.id) {
    const params = new URLSearchParams({ [child.project_id ? 'folder' : 'personal_folder']: child.id, subfolders: 'true' })
    counts[child.id] = filterLocalNotes(rows, params, folders).length
  }
  return counts
}

/** With the same members as the server's list (`readMyNotes`). `homes` keeps the homes of the folders shown. */
export function filterLocalNotes(rows: Map<string, LocalEntry>, filters: URLSearchParams, folders: readonly MyNotesFolder[] = [], homes = false) {
  const within = filters.has('subfolders')
  const starred = filters.get('starred')?.split(',')
  const anyStatus = filters.has('lookup')
  const status = filters.get('status') ?? 'active'
  const project = filters.get('project')
  const collection = filters.get('folder')
  const folder = filters.get('personal_folder')
  const source = filters.get('source')
  const search = filters.get('q')?.trim().toLocaleLowerCase()
  const tag = filters.get('tag')?.replace(/^#/, '').toLocaleLowerCase()
  const view = filters.get('view')
  const recentSince = Date.now() - 30 * 24 * 60 * 60 * 1000
  const result: LocalView[] = []
  const projectFolders = project ? folders.filter(row => row.project_id === project) : []
  const roots = projectFolders.filter(row => !projectFolders.some(parent => parent.id === row.parent_id)).map(row => row.id)
  const inProject = (note: LocalView) => {
    if (collection) return note.project_id === project
    if (within) return note.project_id === project || projectFolders.some(row => held(note, row.id))
    return roots.some(id => held(note, id)) || note.project_id === project && !projectFolders.some(row => held(note, row.id))
  }
  const chosen = folder ?? collection
  const shown = chosen ? within ? subtree(folders, [chosen]) : new Set([chosen]) : new Set(within ? projectFolders.map(row => row.id) : roots)
  const own = new Set(homes || search || tag || starred ? [] : folders.flatMap(row => shown.has(row.id) && row.home_note_id ? [row.home_note_id] : []))
  for (const { note } of rows.values()) {
    if (!anyStatus && note.status !== status || starred && !starred.includes(note.id) || own.has(note.id) ||
      (source && note.space_id !== source) || (project && !inProject(note))) continue
    if (within && chosen) {
      if (![...shown].some(id => held(note, id))) continue
    }
    const entry = folder && !within ? note.folders[folder] : undefined
    const sourcePlacement = collection && !within ? note.placements.find(item => item.collection_id === collection) : undefined
    if (collection && !within && !sourcePlacement) continue
    const native = folder && !within ? note.placements.find(item => item.collection_id === folder) : sourcePlacement
    const rank = entry?.removed ? null : entry?.position ?? native?.sort_order ?? null
    if (folder && !within && rank === null) continue
    if (view === 'favorites' && !note.favorite) continue
    if (view === 'recent' && !(Date.parse(note.updated_at) >= recentSince)) continue
    const text = search || tag ? plainText(note.body).toLocaleLowerCase() : ''
    if (search && !note.title.toLocaleLowerCase().includes(search) && !text.includes(search)) continue
    if (tag && ![...text.matchAll(/(?:^|[^\p{L}\p{N}_#-])#([\p{L}\p{N}_-]+)/gu)].some(match => match[1] === tag)) continue
    const at = within ? [...shown].find(id => held(note, id)) : undefined
    result.push({ ...note, ...(at && { folder_id: at }), position: rank, updated_at: note.updated_at || '1970-01-01T00:00:00.000000Z' })
  }
  return result.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0)
    || (Date.parse(b.updated_at) - Date.parse(a.updated_at)) || b.id.localeCompare(a.id))
}

export function localNotesPage(rows: Map<string, LocalEntry>, params: URLSearchParams, folders?: readonly MyNotesFolder[]): MyNotesPage {
  const matches = filterLocalNotes(rows, params, folders)
  if (params.has('sort')) matches.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-u-co-pinyin', { numeric: true }))
  const start = params.has('after_id') ? matches.findIndex(row => row.id === params.get('after_id')) + 1 : Number(params.get('offset') ?? 0)
  const end = start + Number(params.get('limit') ?? MY_NOTES_PAGE_SIZE)
  return { items: matches.slice(start, end).map(row => ({ ...row, excerpt: plainText(row.body).replace(/\s+/g, ' ').trim().slice(0, 160) })), has_more: matches.length > end }
}

export function localPreview(rows: Map<string, LocalEntry>, hostSpace: string, pointer: NotePointer): MyNotePreview | undefined {
  if (pointer.spaceId !== hostSpace || pointer.version !== null) return
  const target = rows.get(pointer.noteId)?.note
  if (!target || target.status === 'deleted') return
  const matching = pointer.sourceBlockId
    ? [...noteAnchors(target.body)].filter(node => noteAnchorId(node) === pointer.sourceBlockId) : [target.body]
  const block = matching.length === 1 ? matching[0] : undefined
  if (!block) return
  return { title: target.title, text: plainText(block), space: target.space_name }
}

export function localGraph(rows: Map<string, LocalEntry>, params: URLSearchParams, folders?: readonly MyNotesFolder[]): MyNoteGraph {
  // The graph of a Project is of all its notes.
  const scope = new URLSearchParams(params)
  if (scope.has('project') && !scope.has('folder')) scope.set('subfolders', 'true')
  const notes = new Map(filterLocalNotes(rows, scope, folders, true).map(note => [note.id, note]))
  const edges: MyNoteGraph['graph']['edges'] = []
  for (const note of notes.values()) {
    const targets = new Set<string>()
    const inspect = (node: OfflineBody['content'][number]) => {
      if (node.type === NOTE_POINTER_NODE) {
        const pointer = NotePointerSchema.safeParse(node.attrs)
        if (pointer.success && pointer.data.version === null && pointer.data.spaceId === note.space_id) targets.add(pointer.data.noteId)
      }
      if (Array.isArray(node.content)) node.content.forEach(inspect)
    }
    note.body.content.forEach(inspect)
    for (const { href } of noteBodyLinks(note.body, note.space_id)) {
      const match = /^(?:\/spaces\/([\w-]+))?\/(?:knowledge|projects\/[\w-]+)\/notes\/([\w-]+)(?:#note-block-[^?#]+)?$/.exec(href)
      if (match && (!match[1] || match[1] === note.space_id)) targets.add(match[2])
    }
    for (const target of targets) if (target !== note.id && notes.has(target)) {
      edges.push({ id: note.id + ':' + target, source: note.id, target, kind: 'references' })
    }
  }
  const root = params.get('root')
  const selected = new Set<string>(root && notes.has(root) ? [root] : root ? [] : notes.keys())
  if (root) for (let depth = 0; depth < Number(params.get('depth') ?? 1); depth += 1) {
    const adjacent = new Set(selected)
    for (const edge of edges) if (selected.has(edge.source) || selected.has(edge.target)) {
      adjacent.add(edge.source); adjacent.add(edge.target)
    }
    for (const id of adjacent) selected.add(id)
  }
  const ids = new Set([...selected].slice(0, 250))
  const citation = (id: string) => ({ id, title: notes.get(id)!.title, space: notes.get(id)!.space_name,
    path: spacePath(notes.get(id)!.space_id, '/knowledge/notes/' + id) })
  return {
    graph: {
      nodes: [...ids].map(id => {
        const { title, path, space } = citation(id)
        return { id, kind: 'note', label: title, subtitle: space, metadata: { path } }
      }),
      edges: edges.filter(edge => ids.has(edge.source) && ids.has(edge.target)),
      view: { mode: root ? 'local' : 'global', rootId: root ?? undefined, generatedAt: new Date().toISOString(), truncated: ids.size < selected.size },
    },
    incoming: edges.filter(edge => edge.target === root).map(edge => citation(edge.source)),
    outgoing: edges.filter(edge => edge.source === root).map(edge => citation(edge.target)),
  }
}
