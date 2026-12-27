import { expect, it } from 'vitest'
import type { OfflineNote } from '@rainver/protocol'
import { filterLocalNotes, loadLocalCatalog, localFolderCounts, localGraph, projectNote, type LocalEntry } from './localNotesView'

import type { OfflineNotes } from './engine'

function note(id: string, detail: OfflineNote['detail'], folders: OfflineNote['folders'] = {}): LocalEntry {
  const server = {
    id, base: { version: 1, generation: 'generation', metadata: '', stateHash: '' },
    detail: { content_json: { type: 'doc', content: [{ type: 'paragraph',
      content: [{ type: 'text', text: 'word#tag #valid ##tag' }] }] }, ...detail },
    favorite: false, files: [], state: '', folders,
  }
  const value = { server, queue: [] }
  return { revision: id, value, note: projectNote(id, 'space', value)! }
}

it('ranks native folder membership and overlay positions identically in list and graph', () => {
  const native = { collection_id: 'folder', sort_order: 3 }
  const source = { collection_id: 'project-folder', sort_order: 20 }
  const entries = [
    note('native', { placements: [native, source] }),
    note('removed', { placements: [native, source] }, { folder: { position: 0, removed: true } }),
    note('overlay', { placements: [source] }, { folder: { position: 1, removed: false } }),
    note('personal-only', { placements: [native] }),
    note('project-only', { placements: [source] }),
  ]
  const rows = new Map(entries.map(row => [row.note.id, row]))
  const filter = new URLSearchParams({ personal_folder: 'folder', folder: 'project-folder' })
  expect(filterLocalNotes(rows, filter).map(row => [row.id, row.position])).toEqual([['overlay', 1], ['native', 3]])
  expect(localGraph(rows, filter).graph.nodes.map(row => row.id)).toEqual(['overlay', 'native'])
  expect(filterLocalNotes(rows, new URLSearchParams({ tag: 'tag' }))).toEqual([])
  expect(filterLocalNotes(rows, new URLSearchParams({ tag: 'valid' }))).toHaveLength(5)
})

it('excludes old notes from Recent and ranks a new local creation by the time it was edited', () => {
  const old = note('old', { updated_at: '2010-01-01T00:00:00.000Z' })
  const now = new Date().toISOString()
  const recent = note('recent', { updated_at: new Date(Date.now() - 86_400_000).toISOString() })
  const value = { queue: [{ operation: 'create', intent: { kind: 'create' as const, title: 'local',
    body: { type: 'doc' as const, content: [{ type: 'paragraph' }] } } }], editedAt: now }
  const local = { revision: 'local', value, note: projectNote('local', 'space', value)! }
  const rows = new Map([old, recent, local].map(row => [row.note.id, row]))
  expect(filterLocalNotes(rows, new URLSearchParams({ view: 'recent' })).map(row => row.id)).toEqual(['local', 'recent'])
})

it('keeps archive as the restore target when Trash has cleared archived_at', () => {
  expect(note('archived', { status: 'deleted', restore_status: 'archived', archived_at: null }).note.restore_status).toBe('archived')
})


it('omits descendants of hidden folders and surfaces ordinary folders inside system shelves', async () => {
  const folder = (id: string, parent_id: string | null, props = {}) => ({ id, parent_id, space_id: 'space', ...props })
  const engine = {
    visibleCollections: async () => [
      folder('hidden', null, { is_hidden: true }),
      folder('hidden-child', 'hidden'),
      folder('inbox', null, { is_system: true, system_role: 'inbox' }),
      folder('shelved', 'inbox'),
    ],
    ids: async () => [],
  } as unknown as OfflineNotes
  const { catalog } = await loadLocalCatalog(engine, 'space', 'Personal')
  expect(catalog.inbox?.id).toBe('inbox')
  expect(catalog.folders).toMatchObject([{ id: 'shelved', parent_id: null }])
})

it('lists one level of a folder or Project, counts the folders below and leaves their homes to them', () => {
  const folder = (id: string, parent_id: string | null, props = {}) => ({ id, parent_id, space_id: 'space', name: id, project_id: null, sort_order: 0, ...props })
  const folders = [folder('top', null, { home_note_id: 'home' }), folder('below', 'top'), folder('deep', 'below'),
    folder('root', null, { project_id: 'project' }), folder('part', 'root', { project_id: 'project' })]
  const inside = (id: string, collection: string, props = {}) => note(id, { placements: [{ collection_id: collection, sort_order: 1 }], ...props })
  const rows = new Map([inside('home', 'top'), inside('direct', 'top'), inside('lower', 'below'), inside('lowest', 'deep'),
    inside('moved-out', 'deep', {}), inside('in-root', 'root', { primary_project_id: 'project' }), inside('in-part', 'part', { primary_project_id: 'project' }),
    note('unfiled', { primary_project_id: 'project', placements: [] })].map(row => [row.note.id, row]))
  rows.get('moved-out')!.note.folders = { deep: { position: 0, removed: true } }
  const ids = (query: string) => filterLocalNotes(rows, new URLSearchParams(query), folders).map(row => row.id).sort()
  expect(ids('personal_folder=top')).toEqual(['direct'])
  expect(ids('personal_folder=top&subfolders=true')).toEqual(['direct', 'lower', 'lowest'])
  expect(ids('project=project')).toEqual(['in-root', 'unfiled'])
  expect(ids('project=project&subfolders=true')).toEqual(['in-part', 'in-root', 'unfiled'])
  expect(ids('starred=home')).toEqual(['home'])
  expect(localFolderCounts(rows, folders, folders[0]!)).toEqual({ below: 2 })
})

it('takes a note for the home of a folder only while it is filed there', async () => {
  const folder = (id: string, home_note_id: string) => ({ id, parent_id: null, space_id: 'space', home_note_id })
  const homes = new Map([['kept', 'a'], ['moved', 'elsewhere']].map(([id, at]) => [id, note(id!, { status: 'active', placements: [{ collection_id: at!, sort_order: 0 }] })]))
  const engine = { visibleCollections: async () => [folder('a', 'kept'), folder('b', 'moved')], ids: async () => [...homes.keys()], get: async (id: string) => homes.get(id) } as unknown as OfflineNotes
  const { catalog } = await loadLocalCatalog(engine, 'space', 'Personal')
  expect(catalog.folders.map(row => row.home_note_id)).toEqual(['kept', undefined])
})
