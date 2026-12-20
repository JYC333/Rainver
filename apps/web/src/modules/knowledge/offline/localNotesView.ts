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
      case 'favorite': view.favorite = intent.enabled; break
      case 'place': view.folders[intent.folder] = { removed: false, position: intent.position ?? 0 }; break
      case 'remove': view.folders[intent.folder] = { removed: true, position: 0 }; break
    }
  }
  return view
}

export type LocalView = NonNullable<ReturnType<typeof projectNote>>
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
  const folders: MyNotesFolder[] = []
  const walk = (parent: string | null, visibleParent: string | null, project: string | null) => {
    for (const row of children.get(parent) ?? []) {
      const owner = project ?? row.project_id
      const visible = owner || !(row as MyNotesFolder & { is_system?: boolean }).is_system
      if (visible) folders.push({ ...row, parent_id: visibleParent, project_id: owner })
      walk(row.id, visible ? row.id : visibleParent, owner)
    }
  }
  walk(null, null, null)
  const projects = [...new Set([...rows.values()].flatMap(({ note }) => note.project_id ? [note.project_id] : []))]
    .map(id => ({ id, name: folders.find(folder => folder.project_id === id)?.name ?? label, space_id: space,
      pinned: false, hidden: false, collapsed: false, shortcut: false }))
  return { rows, hidden, catalog: { personal_space_id: space, spaces: [{ id: space, name: label }], folders, projects, inbox } }
}

export function filterLocalNotes(rows: Map<string, LocalEntry>, filters: URLSearchParams) {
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
  for (const { note } of rows.values()) {
    if (note.status !== status || (source && note.space_id !== source) || (project && note.project_id !== project)) continue
    const entry = folder ? note.folders[folder] : undefined
    const sourcePlacement = collection ? note.placements.find(item => item.collection_id === collection) : undefined
    if (collection && !sourcePlacement) continue
    const native = folder ? note.placements.find(item => item.collection_id === folder) : sourcePlacement
    const rank = entry?.removed ? null : entry?.position ?? native?.sort_order ?? null
    if (folder && rank === null) continue
    if (view === 'favorites' && !note.favorite) continue
    if (view === 'recent' && !(Date.parse(note.updated_at) >= recentSince)) continue
    const text = search || tag ? plainText(note.body).toLocaleLowerCase() : ''
    if (search && !note.title.toLocaleLowerCase().includes(search) && !text.includes(search)) continue
    if (tag && ![...text.matchAll(/(?:^|[^\p{L}\p{N}_#-])#([\p{L}\p{N}_-]+)/gu)].some(match => match[1] === tag)) continue
    result.push({ ...note, position: rank, updated_at: note.updated_at || '1970-01-01T00:00:00.000000Z' })
  }
  return result.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0)
    || (Date.parse(b.updated_at) - Date.parse(a.updated_at)) || b.id.localeCompare(a.id))
}

export function localNotesPage(rows: Map<string, LocalEntry>, params: URLSearchParams): MyNotesPage {
  const matches = filterLocalNotes(rows, params)
  const start = params.has('after_id') ? matches.findIndex(row => row.id === params.get('after_id')) + 1 : 0
  return { items: matches.slice(start, start + MY_NOTES_PAGE_SIZE), has_more: matches.length > start + MY_NOTES_PAGE_SIZE }
}

export function localPreview(rows: Map<string, LocalEntry>, hostSpace: string, pointer: NotePointer): MyNotePreview | undefined {
  if (pointer.spaceId !== hostSpace || pointer.version !== null) return
  const target = rows.get(pointer.noteId)?.note
  if (!target || target.status === 'deleted') return
  const block = pointer.sourceBlockId
    ? target.body.content.find(node => (node.attrs as { blockId?: string } | undefined)?.blockId === pointer.sourceBlockId)
    : target.body
  if (!block) return
  return { title: target.title, text: plainText(block), space: target.space_name }
}

export function localGraph(rows: Map<string, LocalEntry>, params: URLSearchParams): MyNoteGraph {
  const notes = new Map(filterLocalNotes(rows, params).map(note => [note.id, note]))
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
