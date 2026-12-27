import { stubScrollToEnd } from './scrollToEnd'
import { afterEach, describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation, useNavigate, useParams } from 'react-router-dom'

import { NotesSourceDialog } from '../NotesSourceDialog'
import { noteDraftKey, writeNoteDraft } from '../noteDraft'
import * as auth from '../../../contexts/AuthContext'
import { setSpaceContext } from '../../../api/transport'
import type { NoteMove } from '../notes-tree/model'

let dropNotes: ((moves: NoteMove[]) => void) | undefined
vi.mock('../notes-tree/NotesTree', async importOriginal => {
  const { default: Tree } = await importOriginal<typeof import('../notes-tree/NotesTree')>()
  return { default: (props: React.ComponentProps<typeof Tree>) => {
    dropNotes = props.onDropNotes
    return <Tree {...props} />
  } }
})

// ── Mocks (hoisted by vitest above the imports below) ──────────────────────
const extraSpaces: Array<{ id: string; name: string; type: string; role: string; created_at: string; updated_at: string }> = []
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    spaces: [{ id: 'personal-1', name: 'My Personal', type: 'personal', role: 'owner', created_at: '', updated_at: '' }, ...extraSpaces],
    personalSpaceId: 'personal-1',
    userId: 'user-1',
    activeSpaceId: useParams().spaceId ?? null,
    activeSpaceName: 'My Personal',
    preferredSpaceId: 'personal-1',
  }),
}))

vi.mock('../../../api/client', () => {
  const emptyPage = { items: [], total: 0 }
  const collections = [
    {
      id: 'col-inbox',
      space_id: 'personal-1',
      parent_id: null,
      name: 'Inbox',
      system_role: 'inbox',
      sort_order: 0,
      is_system: true,
      is_hidden: false,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'col-custom',
      space_id: 'personal-1',
      parent_id: null,
      name: 'Client Research',
      system_role: 'normal',
      sort_order: 100,
      is_system: false,
      is_hidden: false,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'col-archive',
      space_id: 'personal-1',
      parent_id: null,
      name: 'Archive',
      system_role: 'archive',
      sort_order: 200,
      is_system: true,
      is_hidden: false,
      created_at: '',
      updated_at: '',
    },
  ]
  return {
    focusAreasApi: {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      contents: vi.fn(),
      setForObject: vi.fn(),
      setForProject: vi.fn(),
    },
    projectsApi: { list: vi.fn().mockResolvedValue(emptyPage) },
    notesCollectionsApi: {
      list: vi.fn().mockResolvedValue(collections),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    notesTreeApi: {
      entries: vi.fn(async (ids: string[] | null) => {
        const page = await notesApi.list({ status: 'active', ...(ids ? { collection_ids: ids } : {}) })
        return { items: page.items, next_cursor: null }
      }),
      reorder: vi.fn().mockResolvedValue({ kind: 'notes', updated: 0 }),
    },
    notesApi: {
      citations: vi.fn().mockResolvedValue({ incoming: [], outgoing: [] }),
      mine: vi.fn().mockResolvedValue({ items: [], has_more: false }),
      organize: vi.fn().mockResolvedValue({ updated: true }),
      organizer: vi.fn().mockResolvedValue({
        personal_space_id: 'personal-1',
        spaces: [{ id: 'personal-1', name: 'My Personal' }],
        folders: [{ ...collections[1], project_id: null }],
        projects: [],
      }),
      list: vi.fn().mockResolvedValue(emptyPage),
      get: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
      update: vi.fn(),
      updateReceipt: vi.fn(),
      delete: vi.fn(),
      purgeDeleted: vi.fn(),
      links: vi.fn().mockResolvedValue([]),
      backlinks: vi.fn().mockResolvedValue([]),
      blockBacklinks: vi.fn().mockResolvedValue([]),
      shares: vi.fn().mockResolvedValue([]),
      revokeShare: vi.fn(),
      addPlacement: vi.fn(),
      removePlacement: vi.fn(),
    },
    knowledgeApi: {
      list: vi.fn().mockResolvedValue(emptyPage),
      summary: vi.fn().mockResolvedValue({
        notes: { active: 0, archived: 0, deleted: 0, total: 0 },
        wiki: { active: 0 },
        sources: { total: 0 },
      }),
    },
    knowledgeSourcesApi: { list: vi.fn().mockResolvedValue(emptyPage) },
    objectSchemaApi: {
      listKinds: vi.fn().mockResolvedValue(emptyPage),
    },
    ApiRequestError: class ApiRequestError extends Error {
      constructor(message: string, readonly status: number, readonly code?: string, readonly payload?: Record<string, unknown>) {
        super(message)
      }
    },
  }
})

vi.mock('../../../components/editor', async () => {
  const React = await import('react')
  const emptyDoc = { type: 'doc', content: [{ type: 'paragraph' }] }
  const savedDoc = {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Saved rich text' }] }],
  }
  return {
    RichTextEditor: React.forwardRef(function MockRichTextEditor(
      props: { initialContent: Record<string, unknown> },
      ref: React.ForwardedRef<{ getSnapshot: () => Record<string, unknown>; focus: () => void }>,
    ) {
      React.useImperativeHandle(ref, () => ({
        getSnapshot: () => ({
          content_json: savedDoc,
          content_format: 'prosemirror_json',
          content_schema_version: 1,
        }),
        focus: vi.fn(),
      }))
      return React.createElement('div', { 'data-testid': 'rich-text-editor' }, JSON.stringify(props.initialContent))
    }),
    emptyRichTextDocument: vi.fn(() => emptyDoc),
    normalizeNoteDocument: vi.fn((note: { content_json: Record<string, unknown> | null; plain_text: string | null }) => (
      note.content_json ?? {
        type: 'doc',
        content: note.plain_text
          ? [{ type: 'paragraph', content: [{ type: 'text', text: note.plain_text }] }]
          : [{ type: 'paragraph' }],
      }
    )),
    richTextSnapshotFromDocument: vi.fn((doc: Record<string, unknown>) => ({
      content_json: doc,
      content_format: 'prosemirror_json',
      content_schema_version: 1,
    })),
    HistoryChip: ({ onClick }: { active: boolean; onClick: () => void }) =>
      React.createElement('button', { type: 'button', onClick }, 'History'),
    AiEditBanner: ({ onUndo }: { runId: string; onUndo: () => void }) =>
      React.createElement('button', { type: 'button', onClick: onUndo }, 'Undo AI change'),
    NoteRevisionHistory: () => React.createElement('div', { 'data-testid': 'note-revision-history' }),
  }
})

import KnowledgeModule from '../KnowledgeModule'
import KnowledgeSectionHeader, { KNOWLEDGE_SECTIONS } from '../KnowledgeSectionHeader'
import NotesPage from '../NotesPage'
import { NoteDock } from '../../../components/editor/NoteDock'
import { readLastKnowledgeSection, rememberKnowledgeSection } from '../utils'
import { MODULE_REGISTRY } from '../../registry'
import { RAIL_ITEMS } from '../../../core/navigation'
import { ApiRequestError, notesApi, notesCollectionsApi, notesTreeApi } from '../../../api/client'
import type { EntityLink, Note } from '../../../types/api'
import i18n from '../../../i18n'
import { fmt } from '../utils'

function LocationProbe() {
  const loc = useLocation()
  return <div data-testid="loc">{loc.pathname}</div>
}

// The source-scoped editor and tree remain in Project Notes. Keep the existing
// path algebra in these tree fixtures so their folder and tab assertions are
// independent of the Project shell.
function renderAt(path: string, sourceTree = false) {
  return render(
    <MemoryRouter
      initialEntries={[path]}
      future={{ v7_relativeSplatPath: true, v7_startTransition: true }}
    >
      <LocationProbe />
      <Routes>
        <Route path="/knowledge/*" element={<KnowledgeModule />} />
        <Route path="/spaces/:spaceId/knowledge/*" element={sourceTree
          ? <NoteDock><NotesPage scope={{
              basePath: '/knowledge/notes', tabsScopeKey: 'personal-1',
              renderHeader: actions => <KnowledgeSectionHeader section="notes" actions={actions} />,
            }} /></NoteDock>
          : <KnowledgeModule />} />
      </Routes>
    </MemoryRouter>,
  )
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-1',
    space_id: 'personal-1',
    title: 'Untitled note',
    excerpt: null,
    status: 'active',
    content_format: 'prosemirror_json',
    content_json: { type: 'doc', content: [{ type: 'paragraph' }] },
    content_schema_version: 1,
    plain_text: null,
    primary_project_id: null,
    project_role: null,
    role_project_id: null,
    placements: [],
    version: 1,
    content_hash: null,
    updated_by_user_id: null,
    updated_by_run_id: null,
    created_from_activity_id: null,
    created_by_user_id: null,
    created_at: '',
    updated_at: '',
    archived_at: null,
    deleted_at: null,
    ...overrides,
  }
}

function makeLink(overrides: Partial<EntityLink> = {}): EntityLink {
  return {
    id: 'link-1',
    space_id: 'personal-1',
    source_type: 'note',
    source_id: 'note-alpha',
    target_type: 'note',
    target_id: 'note-beta',
    link_type: 'related_to',
    confidence: null,
    status: 'active',
    created_by_user_id: null,
    created_at: '',
    ...overrides,
  }
}

beforeEach(() => {
  setSpaceContext('personal-1')
  sessionStorage.clear()
  sessionStorage.clear()
  vi.clearAllMocks()
})

describe('Knowledge section switcher catalog', () => {
  it('lists exactly Knowledge Home, Notes, Wiki, Sources, Cards, Domains', () => {
    expect(KNOWLEDGE_SECTIONS.map(s => s.id)).toEqual(['home', 'notes', 'wiki', 'sources', 'cards', 'domains'])
    expect(KNOWLEDGE_SECTIONS.map(s => s.label)).toEqual(['Knowledge Home', 'Notes', 'Wiki', 'Sources', 'Cards', 'Domains'])
  })

  // Domains is a focus-area surface under Knowledge, and it has its own route.
  // A splat mount with no nested Routes is invisible to an assertion on the
  // catalog constant.
  it('renders Domains at its own route', async () => {
    expect(KNOWLEDGE_SECTIONS.find(s => s.id === 'domains')?.to).toBe('/knowledge/domains')
    renderAt('/spaces/personal-1/knowledge/domains')
    expect(await screen.findByText('No domains yet')).toBeInTheDocument()
  })

  it('keeps Wiki backed by the KnowledgeItem route', () => {
    expect(KNOWLEDGE_SECTIONS.find(s => s.id === 'wiki')?.to).toBe('/knowledge/wiki')
  })
})

describe('last-used Knowledge section', () => {
  it('defaults to notes on a fresh client', () => {
    expect(readLastKnowledgeSection()).toBe('notes')
  })

  it('remembers the last section', () => {
    rememberKnowledgeSection('wiki')
    expect(readLastKnowledgeSection()).toBe('wiki')
  })

  it('never persists the overview (home) as the redirect target', () => {
    rememberKnowledgeSection('sources')
    rememberKnowledgeSection('home')
    expect(readLastKnowledgeSection()).toBe('sources')
  })
})

describe('Knowledge replaces the first-level Wiki', () => {
  it('registers a first-level Knowledge module and no first-level /wiki route', () => {
    const paths = MODULE_REGISTRY.map(m => m.path)
    expect(paths).toContain('/knowledge')
    expect(paths).not.toContain('/wiki')
    const knowledge = MODULE_REGISTRY.find(m => m.path === '/knowledge')
    expect(knowledge?.label).toBe('Knowledge')
    expect(knowledge?.hasSubRoutes).toBe(true)
  })

  it('shows Knowledge — not Wiki — in the global rail', () => {
    const wikiRail = RAIL_ITEMS.filter(i => i.label.toLowerCase() === 'wiki' || i.to === '/wiki')
    expect(wikiRail).toHaveLength(0)
    const knowledge = RAIL_ITEMS.find(i => i.id === 'knowledge')
    expect(knowledge?.label).toBe('Knowledge')
    expect(knowledge?.to).toBe('/knowledge')
  })
})

describe('Knowledge routing', () => {
  it('redirects /knowledge to the default section (notes)', async () => {
    renderAt('/spaces/personal-1/knowledge')
    await waitFor(() =>
      expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes'))
  })

  it('redirects /knowledge to the last-used workspace', async () => {
    rememberKnowledgeSection('sources')
    renderAt('/spaces/personal-1/knowledge')
    await waitFor(() =>
      expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/sources'))
  })

  it('renders Knowledge Home at /knowledge/home', async () => {
    renderAt('/spaces/personal-1/knowledge/home')
    expect(await screen.findByText('Continue working')).toBeInTheDocument()
  })

  it('reads Knowledge Home, Domains, the notes tree and dates in Chinese', async () => {
    await i18n.changeLanguage('zh-CN')
    try {
      const home = renderAt('/spaces/personal-1/knowledge/home')
      expect(await screen.findByText('继续工作')).toBeInTheDocument()
      expect(screen.getByText('0 条待审阅')).toBeInTheDocument()
      expect(screen.getByText('共 0 篇 · 已归档 0 篇')).toBeInTheDocument()
      home.unmount()

      const domains = renderAt('/spaces/personal-1/knowledge/domains')
      expect(await screen.findByText('还没有领域')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '创建' })).toBeInTheDocument()
      domains.unmount()

      renderAt('/spaces/personal-1/knowledge/notes')
      expect(await screen.findByRole('button', { name: 'Client Research 的文件夹操作' })).toBeInTheDocument()

      expect(fmt('2026-10-14T12:00:00Z')).toMatch(/2026年10月14日/)
      expect(fmt(null)).toBe('-')
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('renders the Notes section shell at /knowledge/notes', async () => {
    renderAt('/spaces/personal-1/knowledge/notes')
    const tree = await screen.findByRole('navigation', { name: 'Notes organizer' })
    expect(within(tree).getByText('All notes')).toBeInTheDocument()
    expect(within(tree).getByText('Client Research')).toBeInTheDocument()
    expect(within(tree).getByText('Archive')).toBeInTheDocument()
    expect(tree).not.toHaveTextContent('system_role')
    expect(screen.getByLabelText('Switch Knowledge section')).toBeInTheDocument()
  })

  it('fails closed on catalog errors, invalid tags and a revoked selected folder', async () => {
    vi.mocked(notesApi.organizer).mockRejectedValueOnce(new Error('offline'))
    renderAt('/spaces/personal-1/knowledge/notes')
    const create = screen.getByRole('button', { name: 'New' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load folders')
    expect(create).toBeDisabled()
    expect(notesApi.mine).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Client Research' }))
    await waitFor(() => expect(vi.mocked(notesApi.mine).mock.calls.at(-1)?.[0].get('personal_folder')).toBe('col-custom'))
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    const tag = screen.getByLabelText('Tag, e.g. #design')
    vi.mocked(notesApi.mine).mockClear()
    fireEvent.change(tag, { target: { value: '#bad tag' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Filter unavailable')
    expect(create).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Folder actions for Client Research' })).toBeDisabled()
    vi.mocked(notesApi.organizer).mockResolvedValueOnce({ personal_space_id: 'personal-1', folders: [], spaces: [], projects: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Client Research')).toBeNull())
    fireEvent.change(tag, { target: { value: '' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Filter unavailable')
    expect(create).toBeDisabled()
    expect(notesApi.mine).not.toHaveBeenCalled()
  })

  it('reads the next batch as the end comes near, and all that is loaded again in place', async () => {
    const { scrollToEnd, waiting } = stubScrollToEnd()
    onTestFinished(() => { vi.unstubAllGlobals() })
    const user = userEvent.setup({ delay: null })
    const row = (at: number) => ({
      id: `n${at}`, space_id: 'personal-1', title: `Note ${at}`, space_name: 'My Personal', updated_at: '2026-01-01T00:00:00.000000Z',
      project_id: null, status: 'active' as const, restore_status: 'active' as const, favorite: false, can_edit: true, position: at,
    })
    const all = Array.from({ length: 90 }, (_, at) => row(at))
    renderAt('/spaces/personal-1/knowledge/notes')
    const folder = await screen.findByRole('button', { name: 'Client Research' })
    await screen.findByText(/No matching notes/)
    const reads: [number, number][] = []
    let broken = false
    vi.mocked(notesApi.mine).mockImplementation(async params => {
      if (!params.has('personal_folder')) return { items: [], has_more: false }
      const from = Number(params.get('offset') ?? 0), limit = Number(params.get('limit'))
      reads.push([from, limit])
      if (broken) throw new Error('offline')
      return { items: all.slice(from, from + limit), has_more: all.length > from + limit }
    })
    await user.click(folder)
    await screen.findByText('Note 0')
    expect(screen.queryByText('Note 40')).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Next|Previous|Load more)$/ })).toBeNull()
    broken = true
    await scrollToEnd()
    // What is there stays, and nothing asks again by itself.
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load notes.')
    expect(waiting()).toBe(0)
    broken = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(waiting()).toBe(1))
    await scrollToEnd()
    await screen.findByText('Note 79')
    screen.getByText('Note 0')
    await user.click(screen.getByRole('button', { name: 'Actions for Note 40' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Move down in this folder' }))
    await waitFor(() => expect(reads.at(-1)).toEqual([0, 80]))
    screen.getByText('Note 79')
    await scrollToEnd()
    await screen.findByText('Note 89')
    expect(waiting()).toBe(0)
    expect(vi.mocked(notesApi.organize).mock.calls.map(([input]) => input)).toEqual([{
      kind: 'reorder', note: { id: 'n40', space_id: 'personal-1' }, folder: 'col-custom', direction: 'down' }])
  })

  it('manages a personal folder with explicit source scope and restores it through the same manager', async () => {
    const user = userEvent.setup({ delay: null })
    const collections = await notesCollectionsApi.list()
    const folder = collections.find(row => row.id === 'col-custom')!
    const hidden = { ...folder, is_hidden: true }
    vi.mocked(notesCollectionsApi.update).mockResolvedValueOnce(hidden).mockResolvedValueOnce(folder)
    renderAt('/spaces/personal-1/knowledge/notes')
    await user.click(await screen.findByRole('button', { name: 'Folder actions for Client Research' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Move, sort, hide or delete' }))
    let dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByRole('button', { name: 'Delete folder' })).toBeEnabled()
    await user.click(dialog.getByRole('button', { name: 'Hide folder' }))
    expect(notesCollectionsApi.update).toHaveBeenCalledWith(folder.id, { is_hidden: true }, undefined, { spaceId: 'personal-1' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    vi.mocked(notesCollectionsApi.list).mockResolvedValueOnce([hidden])
    await user.click(screen.getByRole('button', { name: 'More note actions' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Manage source folders' }))
    dialog = within(await screen.findByRole('dialog'))
    await user.click(await dialog.findByRole('button', { name: 'Folder name' }))
    await user.click(await screen.findByRole('option', { name: /Client Research.*Hidden/ }))
    await user.click(dialog.getByRole('button', { name: 'Show hidden folder' }))
    expect(notesCollectionsApi.update).toHaveBeenCalledWith(folder.id, { is_hidden: false }, undefined, { spaceId: 'personal-1' })
  })

  it('keeps the composing input on catalog refresh and excludes hidden branches from move targets', async () => {
    const user = userEvent.setup({ delay: null })
    const catalog = await notesApi.organizer()
    const folder = (await notesCollectionsApi.list()).find(row => row.id === 'col-custom')!
    const hidden = { ...folder, id: 'hidden', name: 'Hidden branch', is_hidden: true }
    const child = { ...folder, id: 'hidden-child', name: 'Under hidden', parent_id: hidden.id }
    const sibling = { ...folder, id: 'sibling', name: 'A before Client' }
    const shelf = { ...folder, id: 'projects', name: 'Projects', system_role: 'projects_root' as const, is_system: true }
    const rows = [folder, hidden, child, sibling, shelf, { ...shelf, id: 'hidden-shelf', parent_id: hidden.id }]
    vi.mocked(notesCollectionsApi.list).mockResolvedValueOnce(rows).mockResolvedValueOnce(rows)
    const dialog = () => <NotesSourceDialog target={{ space: folder.space_id, folder: folder.id }}
      catalog={{ ...catalog, folders: [...catalog.folders, { ...sibling, project_id: null }] }}
      select={vi.fn()} close={vi.fn()} open={vi.fn()} refresh={vi.fn()} />
    const view = render(dialog())
    const input = await screen.findByRole('textbox', { name: 'Folder name' })
    input.focus()
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: '组字' } })
    view.rerender(dialog())
    await waitFor(() => expect(notesCollectionsApi.list).toHaveBeenCalledTimes(3))
    expect(input).toHaveFocus()
    expect(input).toHaveValue('组字')
    fireEvent.compositionEnd(input)
    expect(screen.getByRole('button', { name: 'Move folder up' })).toBeEnabled()
    await user.click(screen.getAllByRole('button', { name: 'Move folder here' })[0])
    expect(await screen.findByRole('option', { name: 'A before Client' })).toBeVisible()
    expect(screen.queryByRole('option', { name: /Under hidden|Hidden branch/ })).toBeNull()
    await user.click(screen.getByRole('option', { name: 'Projects' }))
    await user.click(screen.getAllByRole('button', { name: 'Move folder here' }).at(-1)!)
    expect(notesCollectionsApi.update).toHaveBeenCalledWith(folder.id, { parent_id: shelf.id }, undefined, { spaceId: folder.space_id })
  })

  it('rechecks an unavailable tab once per navigation including same URL and history return', async () => {
    const path = '/spaces/personal-1/knowledge/notes/note-1'
    let navigate!: ReturnType<typeof useNavigate>
    function Controls() {
      navigate = useNavigate()
      return null
    }
    const denied = new ApiRequestError('Unavailable', 404)
    vi.mocked(notesApi.get).mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)
      .mockResolvedValueOnce(makeNote({ title: 'Authorized again' }))
    render(<MemoryRouter initialEntries={[path]}>
      <Controls />
      <Routes><Route path="/spaces/:spaceId/knowledge/*" element={<KnowledgeModule />} /></Routes>
    </MemoryRouter>)
    await screen.findByText('Note not found.')
    expect(notesApi.get).toHaveBeenCalledTimes(1)
    await act(async () => { navigate(path) })
    await screen.findByText('Note not found.')
    expect(notesApi.get).toHaveBeenCalledTimes(2)
    await act(async () => { navigate(-1) })
    await screen.findByDisplayValue('Authorized again')
    expect(notesApi.get).toHaveBeenCalledTimes(3)
  })

  it('restores tab handles without opening documents or links', async () => {
    sessionStorage.setItem('rainver:notes-tabs:workbench:user-1', JSON.stringify(['personal-1/old', 'personal-1/older', 'team/team-note']))
    const saved = { has_more: false, items: [{
      id: 'old', can_read_content: true, title: 'Saved chapter', space_id: 'personal-1', space_name: 'My Personal', status: 'archived' as const,
      project_id: null, position: null, restore_status: 'active' as const, favorite: false, can_edit: true, updated_at: '',
    }] }
    saved.items.push({ ...saved.items[0], id: 'older', title: 'Earlier chapter' })
    vi.mocked(notesApi.mine).mockImplementation(async params =>
      params.get('lookup') === 'all_states' ? saved : { items: [], has_more: false })
    renderAt('/spaces/personal-1/knowledge/notes')
    await screen.findByText('Client Research')
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Saved chapter' })).toBeInTheDocument())
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    expect(vi.mocked(notesApi.mine).mock.calls.some(([params]) => params.get('lookup') === 'all_states')).toBe(true)
    vi.mocked(notesApi.mine).mockResolvedValue({ items: [], has_more: false })
    expect(notesApi.get).not.toHaveBeenCalled()
    expect(notesApi.links).not.toHaveBeenCalled()
    expect(notesApi.blockBacklinks).not.toHaveBeenCalled()
  })

  it('checks visited background tabs together per source and only clears drafts on confirmed loss', async () => {
    const account = vi.spyOn(auth, 'useCurrentUserId').mockReturnValue('user-1')
    const mine = vi.mocked(notesApi.mine)
    const rows = ['Alpha', 'Beta', 'Team', 'Current'].map(id => ({
      id, title: id, space_id: id === 'Team' ? 'team' : 'personal-1', space_name: id === 'Team' ? 'Team space' : 'My Personal',
      updated_at: '2026-01-01T00:00:00Z', can_read_content: true, can_edit: true, status: 'active' as const,
      project_id: null, position: null, restore_status: 'active' as const, favorite: false,
    }))
    const draft = noteDraftKey('user-1', 'personal-1', 'Alpha')!
    writeNoteDraft(draft, { editId: 'local', baseVersion: 1, title: 'Local Alpha', document: { type: 'doc', content: [] } })
    const [, beta] = rows
    let background = Promise.resolve({ items: [beta], has_more: true })
    mine.mockImplementation(async params => {
      if (!params.has('lookup')) return { items: rows, has_more: false }
      const ids = params.get('starred')!.split(',')
      if (ids.includes('Alpha')) return background
      return { items: rows.filter(row => ids.includes(row.id)), has_more: false }
    })
    const refresh = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    try {
      // Notes of several Spaces are opened from the list of all of them.
      renderAt('/knowledge/notes')
      for (const row of rows) {
        vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote(row))
        fireEvent.click(await within(screen.getByRole('region', { name: 'Note search results' })).findByRole('button', { name: new RegExp('^' + row.title + ' ') }))
        await screen.findByDisplayValue(row.id === 'Alpha' ? 'Local Alpha' : row.title)
      }
      vi.mocked(notesApi.get).mockClear()
      mine.mockClear()
      await refresh()
      const checks = mine.mock.calls.filter(([params]) => params.get('lookup') === 'all_states')
        .map(([params]) => [params.get('source'), params.get('starred')!.split(',').sort()])
      expect(checks.sort()).toEqual([
        ['personal-1', ['Alpha', 'Beta']], ['personal-1', ['Current']], ['team', ['Team']],
      ])
      // A partial page, duplicate, or mismatched source cannot prove Alpha is gone.
      for (const items of [[beta, beta], [{ ...beta, space_id: 'team' }]]) {
        background = Promise.resolve({ items, has_more: false })
        await refresh()
      }
      expect(sessionStorage.getItem(draft)).toContain('Local Alpha')
      expect(sessionStorage.getItem(draft + ':changes')).not.toBeNull()
      expect(screen.getByRole('tab', { name: 'Alpha' })).toBeInTheDocument()
      expect(notesApi.get).not.toHaveBeenCalled()

      // Both notes were absent when the batch started. Beta has since
      // reopened with a successful detail read, so only Alpha loses access.
      let finish!: () => void
      background = new Promise(resolve => { finish = () => resolve({ items: [], has_more: false }) })
      await refresh()
      vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({ ...beta, title: 'Reopened Beta', version: 2 }))
      fireEvent.click(screen.getByRole('tab', { name: 'Beta' }))
      await screen.findByDisplayValue('Reopened Beta')
      await act(async () => finish())
      expect(screen.queryByRole('tab', { name: 'Alpha' })).toBeNull()
      expect(screen.getByRole('tab', { name: 'Reopened Beta' })).toBeInTheDocument()
      expect(sessionStorage.getItem(draft)).toBeNull()
      expect(sessionStorage.getItem(draft + ':changes')).toBeNull()
    } finally {
      account.mockRestore()
      mine.mockResolvedValue({ items: [], has_more: false })
    }
  })

  describe('over all Spaces', () => {
    const team = { id: 'team-1', name: 'My Personal', type: 'team', role: 'member', created_at: '', updated_at: '' }
    const row = (id: string, space_id: string, title: string) => ({ id, can_read_content: true, title, space_id, space_name: 'My Personal', status: 'active' as const,
      project_id: null, position: null, restore_status: 'active' as const, favorite: false, can_edit: true, updated_at: '' })
    let navigate!: ReturnType<typeof useNavigate>
    let state: unknown
    function Probe() { navigate = useNavigate(); state = useLocation().state; return null }
    const renderNotes = (path: string) => render(<MemoryRouter initialEntries={[path]}><LocationProbe /><Probe /><Routes>
      <Route path="/knowledge/*" element={<KnowledgeModule />} />
      <Route path="/spaces/:spaceId/knowledge/*" element={<KnowledgeModule />} />
    </Routes></MemoryRouter>)
    const lastSource = () => vi.mocked(notesApi.mine).mock.calls.filter(([params]) => !params.has('starred')).at(-1)?.[0].get('source')
    beforeEach(async () => {
      extraSpaces.push(team)
      vi.mocked(notesApi.organizer).mockResolvedValue({ personal_space_id: 'personal-1', spaces: [{ id: 'personal-1', name: 'My Personal' }, { id: 'team-1', name: 'My Personal' }], folders: [], projects: [] })
      vi.mocked(notesApi.mine).mockResolvedValue({ items: [row('p', 'personal-1', 'Mine'), row('t', 'team-1', 'Ours')], has_more: false } as never)
      vi.mocked(notesApi.get).mockImplementation(async id => makeNote({ id, title: id === 't' ? 'Ours' : 'Mine', space_id: id === 't' ? 'team-1' : 'personal-1' }))
    })
    afterEach(() => { extraSpaces.length = 0 })

    it('keeps the list over all Spaces beside a note opened from it, without remounting the workbench', async () => {
      renderNotes('/knowledge/notes')
      const search = await screen.findByRole('searchbox')
      fireEvent.change(search, { target: { value: 'our' } })
      fireEvent.click(await screen.findByRole('button', { name: /^Ours / }))
      await waitFor(() => expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/team-1/knowledge/notes/t'))
      expect(state).toEqual({ notesAllSpaces: true })
      expect(screen.getByRole('searchbox')).toBe(search)
      expect(search).toHaveValue('our')
      expect(lastSource()).toBeNull()
      // A link inside that note to another one keeps the list too.
      act(() => { navigate('/spaces/personal-1/knowledge/notes/p') })
      await waitFor(() => expect(state).toEqual({ notesAllSpaces: true }))
      expect(lastSource()).toBeNull()
    })

    it('lists one Space when it is the chosen one, and its filter moves the same scope', async () => {
      renderNotes('/spaces/team-1/knowledge/notes')
      await waitFor(() => expect(lastSource()).toBe('team-1'))
      fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
      const filter = screen.getAllByRole('button').find(button => button.textContent === 'My Personal · Team Space')!
      fireEvent.click(filter)
      fireEvent.click(screen.getByRole('option', { name: 'My Personal · Personal Space' }))
      expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes')
      await waitFor(() => expect(lastSource()).toBe('personal-1'))
    })
  })

  it('does not register the legacy redirect in navigation', () => {
    expect(MODULE_REGISTRY.some(module => module.path === '/my-notes')).toBe(false)
    expect(RAIL_ITEMS.some(item => item.to === '/my-notes')).toBe(false)
  })
})

describe('Source-scoped Notes tree retained in Project Notes', () => {
  it('reveals the optimistic list when its older read finishes before the move', async () => {
    const note = makeNote({ id: 'moving', title: 'Moving note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    type Page = Awaited<ReturnType<typeof notesApi.list>>
    const empty = { items: [], total: 0, limit: 200, offset: 0 }
    let finishList!: (page: Page) => void
    let finishMove!: () => void
    const staleList = new Promise<Page>(resolve => { finishList = resolve })
    vi.mocked(notesTreeApi.reorder).mockImplementationOnce(() => new Promise(resolve => {
      finishMove = () => resolve({ kind: 'notes', updated: 1 })
    }))
    vi.mocked(notesApi.list).mockImplementation(async params => {
      if (params?.collection_id === 'col-custom') return staleList
      return { ...empty, items: [note], total: 1 }
    })
    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)
      const tree = await screen.findByLabelText('Notes organization')
      await within(tree).findByRole('button', { name: 'Moving note' })
      fireEvent.click(within(tree).getByRole('button', { name: 'Client Research' }))
      await waitFor(() => expect(notesApi.list).toHaveBeenCalledWith(expect.objectContaining({ collection_id: 'col-custom' })))
      act(() => dropNotes?.([{ noteId: 'moving', fromCollectionId: 'col-inbox', collectionId: 'col-custom', sortOrder: 0 }]))
      await waitFor(() => expect(notesTreeApi.reorder).toHaveBeenCalled())
      await act(async () => finishList(empty))
      expect(screen.getByRole('heading', { name: 'Moving note' })).toBeInTheDocument()
    } finally {
      vi.mocked(notesApi.list).mockResolvedValue(empty)
      await act(async () => finishMove?.())
    }
  })

  it('loads active notes past the first tree page', async () => {
    const firstPage = Array.from({ length: 200 }, (_, index) => makeNote({ id: `recent-${index}` }))
    const older = makeNote({ id: 'older-note', title: 'Older tree note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    vi.mocked(notesTreeApi.entries)
      .mockResolvedValueOnce({ items: firstPage, next_cursor: 'next' })
      .mockResolvedValueOnce({ items: [older], next_cursor: null })
    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)
      await waitFor(() => expect(notesTreeApi.entries).toHaveBeenCalledWith(null, 'next'))
      const tree = await screen.findByLabelText('Notes organization')
      expect(await within(tree).findByRole('button', { name: 'Older tree note' })).toBeInTheDocument()
    } finally {
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('creates a normal folder without exposing system metadata in the request', async () => {
    vi.mocked(notesCollectionsApi.create).mockImplementationOnce(async body => ({
      id: body.id!,
      space_id: 'personal-1',
      parent_id: body.parent_id ?? null,
      name: body.name,
      system_role: 'normal',
      sort_order: body.sort_order!,
      is_system: false,
      is_hidden: false,
      created_at: '',
      updated_at: '',
    }))
    renderAt('/spaces/personal-1/knowledge/notes', true)
    const tree = await screen.findByLabelText('Notes organization')
    expect(within(tree).getByText('Client Research')).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: /new folder/i })[0])
    fireEvent.change(screen.getByPlaceholderText('Folder name'), { target: { value: 'Ideas' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(within(tree).getByText('Ideas')).toBeInTheDocument()
    await waitFor(() => expect(notesCollectionsApi.create).toHaveBeenCalledWith({
      id: expect.any(String),
      name: 'Ideas',
      parent_id: null,
      sort_order: 201,
    }))
    expect(notesCollectionsApi.list).toHaveBeenCalledTimes(1)
  })

  it('removes a folder optimistically without reloading the tree', async () => {
    const user = userEvent.setup({ delay: null })
    renderAt('/spaces/personal-1/knowledge/notes', true)
    const tree = await screen.findByLabelText('Notes organization')
    expect(within(tree).getByText('Client Research')).toBeInTheDocument()

    await user.click(within(tree).getByRole('button', { name: 'Folder actions for Client Research' }))
    const menu = await screen.findByRole('menu')
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }))

    expect(within(tree).queryByText('Client Research')).not.toBeInTheDocument()
    await waitFor(() => expect(notesCollectionsApi.delete).toHaveBeenCalledWith('col-custom'))
    expect(notesCollectionsApi.list).toHaveBeenCalledTimes(1)
  })

  it('reloads notes for the selected backend collection', async () => {
    renderAt('/spaces/personal-1/knowledge/notes', true)
    const tree = await screen.findByLabelText('Notes organization')
    fireEvent.click(within(tree).getByText('Client Research'))

    await waitFor(() =>
      expect(notesApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ collection_id: 'col-custom' })))
  })

  it('creates an active note in Inbox and opens it immediately', async () => {
    vi.mocked(notesApi.create).mockResolvedValueOnce(makeNote({ id: 'note-inbox', status: 'active' }))
    renderAt('/spaces/personal-1/knowledge/notes', true)
    await screen.findByLabelText('Notes organization')

    fireEvent.click(screen.getAllByRole('button', { name: /new note/i })[0])

    await waitFor(() =>
      expect(notesApi.create).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Untitled note',
        status: 'active',
        collection_id: 'col-inbox',
        content_format: 'prosemirror_json',
        content_schema_version: 1,
      })))
    await waitFor(() =>
      expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes/note-inbox'))
  })

  it('creates active notes in normal collections', async () => {
    vi.mocked(notesApi.create).mockResolvedValueOnce(makeNote({ id: 'note-custom', status: 'active' }))
    renderAt('/spaces/personal-1/knowledge/notes', true)
    const tree = await screen.findByLabelText('Notes organization')
    fireEvent.click(within(tree).getByText('Client Research'))

    fireEvent.click(screen.getAllByRole('button', { name: /new note/i })[0])

    await waitFor(() =>
      expect(notesApi.create).toHaveBeenCalledWith(expect.objectContaining({
        status: 'active',
        collection_id: 'col-custom',
      })))
  })

  it('creates new notes in the active note collection after route sync', async () => {
    const beta = makeNote({ id: 'note-beta', title: 'Beta note', status: 'active', placements: [{ collection_id: 'col-custom', sort_order: 0 }] })
    vi.mocked(notesApi.get).mockResolvedValue(beta)
    vi.mocked(notesApi.list).mockResolvedValue({ items: [beta], total: 1, limit: 200, offset: 0 })
    vi.mocked(notesApi.create).mockResolvedValueOnce(makeNote({
      id: 'note-new',
      status: 'active',
      placements: [{ collection_id: 'col-custom', sort_order: 0 }],
    }))

    try {
      renderAt('/spaces/personal-1/knowledge/notes/note-beta', true)

      expect(await screen.findByDisplayValue('Beta note')).toBeInTheDocument()
      await waitFor(() =>
        expect(notesApi.list).toHaveBeenCalledWith(expect.objectContaining({ collection_id: 'col-custom' })))

      fireEvent.click(screen.getAllByRole('button', { name: /new note/i })[0])

      await waitFor(() =>
        expect(notesApi.create).toHaveBeenCalledWith(expect.objectContaining({
          status: 'active',
          collection_id: 'col-custom',
        })))
    } finally {
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('leaves the active note route when selecting a folder from the tree', async () => {
    const alpha = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    vi.mocked(notesApi.get).mockResolvedValue(alpha)
    vi.mocked(notesApi.list).mockResolvedValue({ items: [alpha], total: 1, limit: 200, offset: 0 })

    try {
      renderAt('/spaces/personal-1/knowledge/notes/note-alpha', true)

      expect(await screen.findByDisplayValue('Alpha note')).toBeInTheDocument()
      const tree = await screen.findByLabelText('Notes organization')
      fireEvent.click(within(tree).getByRole('button', { name: 'Client Research' }))

      await waitFor(() =>
        expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes'))
      expect(screen.queryByDisplayValue('Alpha note')).not.toBeInTheDocument()
    } finally {
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('does not create new notes in Archive', async () => {
    renderAt('/spaces/personal-1/knowledge/notes', true)
    const tree = await screen.findByLabelText('Notes organization')
    fireEvent.click(within(tree).getByText('Archive'))
    await waitFor(() =>
      expect(notesApi.list).toHaveBeenLastCalledWith(expect.objectContaining({
        collection_id: 'col-archive',
        status: 'archived',
      })))

    const newNoteButton = screen.getAllByRole('button', { name: /new note/i })[0]
    expect(newNoteButton).toBeDisabled()
    fireEvent.click(newNoteButton)

    expect(notesApi.create).not.toHaveBeenCalled()
  })

  it('creates an active note without collection_id when no collection is selected', async () => {
    vi.mocked(notesCollectionsApi.list).mockResolvedValueOnce([])
    vi.mocked(notesApi.create).mockResolvedValueOnce(makeNote({ id: 'note-default', status: 'active' }))
    renderAt('/spaces/personal-1/knowledge/notes', true)
    await screen.findByText('No note folders')

    fireEvent.click(screen.getAllByRole('button', { name: /new note/i })[0])

    await waitFor(() => expect(notesApi.create).toHaveBeenCalled())
    const body = vi.mocked(notesApi.create).mock.calls[0][0]
    expect(body).toEqual(expect.objectContaining({ title: 'Untitled note', status: 'active' }))
    expect(body).not.toHaveProperty('collection_id')
  })

  it('keeps open note tabs in the Chrome-style equal-width tab contract', async () => {
    const alpha = makeNote({ id: 'note-alpha', title: 'Alpha note' })
    const beta = makeNote({ id: 'note-beta', title: 'Beta note' })
    vi.mocked(notesApi.get)
      .mockImplementation(async id => (id === 'note-alpha' ? alpha : beta))
    sessionStorage.setItem('rainver:notes-tabs:personal-1:all', JSON.stringify(['note-alpha', 'note-beta']))

    try {
      renderAt('/spaces/personal-1/knowledge/notes/note-beta', true)

      const tablist = await screen.findByRole('tablist', { name: 'Open notes' })
      expect(tablist).toHaveClass('overflow-x-auto')
      const alphaTab = within(tablist).getByRole('tab', { name: 'Untitled note' })
      const betaTab = await within(tablist).findByRole('tab', { name: 'Beta note' })
      const alphaShell = alphaTab.closest('.note-tab')
      const betaShell = betaTab.closest('.note-tab')

      expect(alphaShell).toHaveClass('basis-44', 'shrink', 'grow-0')
      expect(alphaShell).not.toHaveClass('note-tab--active')
      expect(betaShell).toHaveClass('note-tab--active')
      expect(betaShell?.querySelector('.note-tab__bg')).toBeInTheDocument()
      expect(alphaShell?.querySelector('.note-tab__hover')).toBeInTheDocument()
      expect(alphaTab).toHaveClass('absolute', 'inset-0')

      fireEvent.click(alphaTab)
      await waitFor(() =>
        expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes/note-alpha'))
      expect(alphaShell).toHaveClass('note-tab--active')

      fireEvent.click(within(betaShell as HTMLElement).getByRole('button', { name: 'Close Beta note' }))
      await waitFor(() =>
        expect(within(tablist).queryByRole('tab', { name: 'Beta note' })).not.toBeInTheDocument())
      expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes/note-alpha')
    } finally {
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('persists open tabs under the key it reads them back from', async () => {
    const beta = makeNote({ id: 'note-beta', title: 'Beta note' })
    vi.mocked(notesApi.get).mockResolvedValue(beta)
    try {
      renderAt('/spaces/personal-1/knowledge/notes/note-beta', true)
      await screen.findByRole('tablist', { name: 'Open notes' })
      // The same scope key the page reads on its next mount: a reload or a
      // trip in and out of a hoist must find the tabs it just wrote.
      await waitFor(() =>
        expect(JSON.parse(sessionStorage.getItem('rainver:notes-tabs:personal-1:all') ?? '[]')).toEqual(['note-beta']))
    } finally {
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
    }
  })

  it('shows the results of the latest search, not of a slower earlier one', async () => {
    const draft = makeNote({ id: 'note-draft', title: 'Draft outline' })
    const design = makeNote({ id: 'note-design', title: 'Design doc' })
    let answerFirst: (value: { items: Note[]; total: number; limit: number; offset: number }) => void = () => {}
    vi.mocked(notesApi.list).mockImplementation(async (params?: { q?: string }) => {
      if (params?.q === 'd') return new Promise(resolve => { answerFirst = resolve })
      if (params?.q === 'de') return { items: [design], total: 1, limit: 200, offset: 0 }
      return { items: [], total: 0, limit: 200, offset: 0 }
    })
    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)
      const search = await screen.findByPlaceholderText('Search notes')
      fireEvent.change(search, { target: { value: 'd' } })
      fireEvent.change(search, { target: { value: 'de' } })
      expect(await screen.findByText('Design doc')).toBeInTheDocument()

      answerFirst({ items: [draft], total: 1, limit: 200, offset: 0 })
      await waitFor(() => expect(notesApi.list).toHaveBeenCalledWith(expect.objectContaining({ q: 'd' })))
      expect(screen.getByText('Design doc')).toBeInTheDocument()
      expect(screen.queryByText('Draft outline')).not.toBeInTheDocument()
    } finally {
      vi.mocked(notesApi.list).mockReset()
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('keeps the notes a bulk delete did not reach and drops the ones it did', async () => {
    const alpha = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], updated_at: '2025-04-01T00:00:00Z' })
    const beta = makeNote({ id: 'note-beta', title: 'Beta note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], updated_at: '2025-03-01T00:00:00Z' })
    const gamma = makeNote({ id: 'note-gamma', title: 'Gamma note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], updated_at: '2025-02-01T00:00:00Z' })
    const deleted = new Set<string>()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.mocked(notesApi.get).mockImplementation(async id => (
      id === 'note-alpha' ? alpha : id === 'note-beta' ? beta : gamma
    ))
    // The server's view: whatever was deleted stays deleted on the next read.
    vi.mocked(notesApi.list).mockImplementation(async () => {
      const items = [alpha, beta, gamma].filter(note => !deleted.has(note.id))
      return { items, total: items.length, limit: 200, offset: 0 }
    })
    vi.mocked(notesApi.delete).mockImplementation(async id => {
      if (id === 'note-beta') throw new Error('Beta is locked')
      deleted.add(id)
      return { ...(id === 'note-alpha' ? alpha : gamma), status: 'deleted', deleted_at: '2026-06-09T00:00:00Z' }
    })

    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)

      const tree = await screen.findByLabelText('Notes organization')
      fireEvent.click(await within(tree).findByRole('button', { name: 'Alpha note' }))
      await waitFor(() =>
        expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes/note-alpha'))
      const gammaTreeItem = within(tree).getByRole('button', { name: 'Gamma note' })
      fireEvent.click(gammaTreeItem, { shiftKey: true })
      fireEvent.keyDown(gammaTreeItem, { key: 'Delete' })

      await waitFor(() => expect(notesApi.delete).toHaveBeenCalledTimes(3))
      // Alpha and Gamma are gone on the server; the view says so. Beta is not.
      await waitFor(() => expect(within(tree).queryByRole('button', { name: 'Alpha note' })).not.toBeInTheDocument())
      expect(within(tree).queryByRole('button', { name: 'Gamma note' })).not.toBeInTheDocument()
      expect(within(tree).getByRole('button', { name: 'Beta note' })).toBeInTheDocument()
      expect(confirmSpy).not.toHaveBeenCalled()
    } finally {
      confirmSpy.mockRestore()
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
      vi.mocked(notesApi.list).mockReset()
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
      vi.mocked(notesApi.delete).mockReset()
    }
  })

  it('deletes notes from the tree with Delete or the right-click menu', async () => {
    const alpha = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    const beta = makeNote({ id: 'note-beta', title: 'Beta note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    const notesPage = { items: [alpha, beta], total: 2, limit: 200, offset: 0 }
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.mocked(notesApi.get)
      .mockImplementation(async id => (id === 'note-alpha' ? alpha : beta))
    vi.mocked(notesApi.list).mockResolvedValue(notesPage)
    vi.mocked(notesApi.delete)
      .mockResolvedValueOnce({ ...alpha, status: 'deleted', deleted_at: '2026-06-09T00:00:00Z' })
      .mockResolvedValueOnce({ ...beta, status: 'deleted', deleted_at: '2026-06-09T00:00:00Z' })
    sessionStorage.setItem('rainver:notes-tabs:personal-1:all', JSON.stringify(['note-alpha', 'note-beta']))

    try {
      renderAt('/spaces/personal-1/knowledge/notes/note-beta', true)

      expect(await screen.findByDisplayValue('Beta note')).toBeInTheDocument()
      const tree = await screen.findByLabelText('Notes organization')
      const alphaTreeItem = await within(tree).findByRole('button', { name: 'Alpha note' })
      const betaTreeItem = await within(tree).findByRole('button', { name: 'Beta note' })
      const tablist = await screen.findByRole('tablist', { name: 'Open notes' })

      fireEvent.keyDown(alphaTreeItem, { key: 'Delete' })
      await waitFor(() => expect(notesApi.delete).toHaveBeenCalledWith('note-alpha'))
      await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(1))
      expect(within(tree).queryByRole('button', { name: 'Alpha note' })).not.toBeInTheDocument()
      expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes/note-beta')
      expect(confirmSpy).not.toHaveBeenCalled()

      fireEvent.contextMenu(betaTreeItem, { clientX: 12, clientY: 24 })
      const menu = await screen.findByRole('menu', { name: 'Beta note actions' })
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }))

      await waitFor(() => expect(notesApi.delete).toHaveBeenCalledWith('note-beta'))
      await waitFor(() =>
        expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes'))
      expect(screen.queryByRole('tablist', { name: 'Open notes' })).not.toBeInTheDocument()
    } finally {
      confirmSpy.mockRestore()
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
      vi.mocked(notesApi.delete).mockReset()
    }
  })

  /**
   * The server refuses to take a note out of the last folder its own Project
   * can see it in, and names the two things that help. The page turns that
   * into a dialog offering exactly those two actions, not an error toast.
   */
  it('offers move-or-delete when the server refuses to remove a note\'s last owning entry', async () => {
    const shared = makeNote({
      id: 'note-shared',
      title: 'Shared note',
      placements: [{ collection_id: 'col-inbox', sort_order: 0 }, { collection_id: 'col-custom', sort_order: 0 }],
    })
    vi.mocked(notesApi.list).mockResolvedValue({ items: [shared], total: 1, limit: 200, offset: 0 })
    vi.mocked(notesApi.removePlacement).mockRejectedValueOnce(new ApiRequestError(
      '"Shared note" must stay in at least one folder; move it to another folder, or delete the note',
      422,
      'note_owning_entry_required',
      { code: 'note_owning_entry_required', note_id: 'note-shared', note_title: 'Shared note', owning_project_id: null, actions: ['move_to_folder', 'delete_note'], affected_note_count: 1 },
    ))

    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)
      const tree = await screen.findByLabelText('Notes organization')
      const [row] = await within(tree).findAllByRole('button', { name: 'Shared note' })
      fireEvent.contextMenu(row!, { clientX: 12, clientY: 24 })
      const menu = await screen.findByRole('menu', { name: 'Shared note actions' })
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove from this folder' }))

      await waitFor(() => expect(notesApi.removePlacement).toHaveBeenCalledWith('note-shared', 'col-inbox'))
      const dialog = await screen.findByRole('dialog', { name: 'Keep the note in a folder' })
      expect(within(dialog).getByText(/must stay in at least one folder/)).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Delete note' })).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Move' })).toBeDisabled()
    } finally {
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('does not show archived notes in the note tree by default', async () => {
    const active = makeNote({ id: 'note-active', title: 'Active note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], status: 'active' })
    const archived = makeNote({ id: 'note-archived', title: 'Archived note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], status: 'archived' })
    vi.mocked(notesApi.list).mockResolvedValue({ items: [active, archived], total: 2, limit: 200, offset: 0 })

    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)

      const tree = await screen.findByLabelText('Notes organization')
      expect(await within(tree).findByRole('button', { name: 'Active note' })).toBeInTheDocument()
      expect(within(tree).queryByRole('button', { name: 'Archived note' })).not.toBeInTheDocument()
    } finally {
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('archives notes from the tree context menu and closes open tabs', async () => {
    const alpha = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    let archived = false
    vi.mocked(notesApi.get).mockResolvedValue(alpha)
    vi.mocked(notesApi.list).mockImplementation(async () => ({
      items: [archived ? { ...alpha, status: 'archived' as const } : alpha],
      total: 1,
      limit: 200,
      offset: 0,
    }))
    vi.mocked(notesApi.update).mockImplementationOnce(async () => {
      archived = true
      return { ...alpha, status: 'archived', archived_at: '2026-06-09T00:00:00Z' }
    })
    sessionStorage.setItem('rainver:notes-tabs:personal-1:all', JSON.stringify(['note-alpha']))

    try {
      renderAt('/spaces/personal-1/knowledge/notes/note-alpha', true)

      expect(await screen.findByDisplayValue('Alpha note')).toBeInTheDocument()
      const tree = await screen.findByLabelText('Notes organization')
      const alphaTreeItem = await within(tree).findByRole('button', { name: 'Alpha note' })
      fireEvent.contextMenu(alphaTreeItem, { clientX: 12, clientY: 24 })
      const menu = await screen.findByRole('menu', { name: 'Alpha note actions' })
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Archive' }))

      await waitFor(() =>
        expect(notesApi.update).toHaveBeenCalledWith('note-alpha', { status: 'archived' }))
      await waitFor(() =>
        expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes'))
      expect(within(tree).queryByRole('button', { name: 'Alpha note' })).not.toBeInTheDocument()
      expect(screen.queryByRole('tablist', { name: 'Open notes' })).not.toBeInTheDocument()
    } finally {
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
      vi.mocked(notesApi.update).mockReset()
    }
  })

  it('bulk deletes a Shift-selected note range from the tree', async () => {
    const alpha = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], updated_at: '2025-04-01T00:00:00Z' })
    const beta = makeNote({ id: 'note-beta', title: 'Beta note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], updated_at: '2025-03-01T00:00:00Z' })
    const gamma = makeNote({ id: 'note-gamma', title: 'Gamma note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }], updated_at: '2025-02-01T00:00:00Z' })
    const notesPage = { items: [alpha, beta, gamma], total: 3, limit: 200, offset: 0 }
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.mocked(notesApi.get).mockImplementation(async id => (
      id === 'note-alpha' ? alpha : id === 'note-beta' ? beta : gamma
    ))
    vi.mocked(notesApi.list).mockResolvedValue(notesPage)
    vi.mocked(notesApi.delete)
      .mockResolvedValueOnce({ ...alpha, status: 'deleted', deleted_at: '2026-06-09T00:00:00Z' })
      .mockResolvedValueOnce({ ...beta, status: 'deleted', deleted_at: '2026-06-09T00:00:00Z' })
      .mockResolvedValueOnce({ ...gamma, status: 'deleted', deleted_at: '2026-06-09T00:00:00Z' })

    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)

      const tree = await screen.findByLabelText('Notes organization')
      fireEvent.click(await within(tree).findByRole('button', { name: 'Alpha note' }))
      await waitFor(() =>
        expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes/note-alpha'))

      const gammaTreeItem = within(tree).getByRole('button', { name: 'Gamma note' })
      fireEvent.click(gammaTreeItem, { shiftKey: true })
      vi.mocked(notesApi.list).mockClear()
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
      fireEvent.keyDown(gammaTreeItem, { key: 'Delete' })

      await waitFor(() => expect(notesApi.delete).toHaveBeenCalledTimes(3))
      await waitFor(() => expect(notesApi.list).toHaveBeenCalledWith(expect.objectContaining({
        collection_id: 'col-inbox', status: 'active', offset: 0,
      })))
      expect(confirmSpy).not.toHaveBeenCalled()
      expect(notesApi.delete).toHaveBeenCalledWith('note-alpha')
      expect(notesApi.delete).toHaveBeenCalledWith('note-beta')
      expect(notesApi.delete).toHaveBeenCalledWith('note-gamma')
      await waitFor(() =>
        expect(screen.getByTestId('loc')).toHaveTextContent('/spaces/personal-1/knowledge/notes'))
      expect(within(tree).queryByRole('button', { name: 'Alpha note' })).not.toBeInTheDocument()
      expect(screen.queryByRole('tablist', { name: 'Open notes' })).not.toBeInTheDocument()
    } finally {
      confirmSpy.mockRestore()
      vi.mocked(notesApi.get).mockResolvedValue(null as unknown as Note)
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
      vi.mocked(notesApi.delete).mockReset()
    }
  })

  it('uses a custom dialog before deleting notes with note-to-note links', async () => {
    const alpha = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    const beta = makeNote({ id: 'note-beta', title: 'Beta note', placements: [{ collection_id: 'col-inbox', sort_order: 0 }] })
    const notesPage = { items: [alpha, beta], total: 2, limit: 200, offset: 0 }
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.mocked(notesApi.list).mockResolvedValue(notesPage)
    vi.mocked(notesApi.links).mockImplementation(async id => (
      id === 'note-alpha' ? [makeLink({ id: 'link-alpha-beta' })] : []
    ))
    vi.mocked(notesApi.backlinks).mockResolvedValue([])
    vi.mocked(notesApi.delete).mockResolvedValueOnce({
      ...alpha,
      status: 'deleted',
      deleted_at: '2026-06-09T00:00:00Z',
    })

    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)

      const tree = await screen.findByLabelText('Notes organization')
      const alphaTreeItem = await within(tree).findByRole('button', { name: 'Alpha note' })
      fireEvent.keyDown(alphaTreeItem, { key: 'Delete' })

      expect(await screen.findByText('Delete linked note?')).toBeInTheDocument()
      expect(notesApi.delete).not.toHaveBeenCalled()
      expect(confirmSpy).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Delete anyway' }))

      await waitFor(() => expect(notesApi.delete).toHaveBeenCalledWith('note-alpha'))
      expect(within(tree).queryByRole('button', { name: 'Alpha note' })).not.toBeInTheDocument()
    } finally {
      confirmSpy.mockRestore()
      vi.mocked(notesApi.list).mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
      vi.mocked(notesApi.links).mockResolvedValue([])
      vi.mocked(notesApi.backlinks).mockResolvedValue([])
      vi.mocked(notesApi.delete).mockReset()
    }
  })

  it('auto-saves edits through the rich text wrapper snapshot', async () => {
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({
      id: 'note-markdown',
      title: 'Markdown note',
      content_format: 'markdown',
      content_json: null,
      plain_text: 'Markdown body',
      status: 'active',
    }))
    vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce({
      id: 'note-markdown', space_id: 'personal-1', version: 2, project_ids: [],
    })
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({
      id: 'note-markdown', title: 'Markdown note edited', version: 2,
    }))

    renderAt('/spaces/personal-1/knowledge/notes/note-markdown', true)

    expect(await screen.findByDisplayValue('Markdown note')).toBeInTheDocument()
    expect(screen.getByTestId('rich-text-editor')).toHaveTextContent('Markdown body')

    // Editing the title triggers a debounced auto-save — no Save button.
    fireEvent.change(screen.getByLabelText('Note title'), { target: { value: 'Markdown note edited' } })

    await waitFor(
      () =>
        expect(notesApi.updateReceipt).toHaveBeenCalledWith('note-markdown', expect.objectContaining({
          title: 'Markdown note edited',
          content_format: 'prosemirror_json',
          content_schema_version: 1,
        }), expect.any(String), { spaceId: 'personal-1' }),
      { timeout: 2000 },
    )
    const payload = vi.mocked(notesApi.updateReceipt).mock.calls[0][1]
    expect(payload).toHaveProperty('content_json')
    expect(payload).not.toHaveProperty('status')
    expect(payload).not.toHaveProperty('plain_text')
  })

  /**
   * Hoisting must narrow search as well as what is drawn. Filtering only
   * what is drawn, while search still spans every Project, is the wrong half.
   */
  it('narrows the tree and the note search to the hoisted subtree', async () => {
    const user = userEvent.setup({ delay: null })
    const nested = {
      id: 'col-nested',
      space_id: 'personal-1',
      parent_id: 'col-custom',
      name: 'Interviews',
      system_role: 'normal' as const,
      sort_order: 0,
      is_system: false,
      is_hidden: false,
      created_at: '',
      updated_at: '',
    }
    const listed = await vi.mocked(notesCollectionsApi.list)()
    vi.mocked(notesCollectionsApi.list).mockResolvedValue([...listed, nested])

    try {
      renderAt('/spaces/personal-1/knowledge/notes', true)
      const tree = await screen.findByLabelText('Notes organization')
      await within(tree).findByText('Interviews')

      await user.click(within(tree).getByRole('button', { name: 'Folder actions for Client Research' }))
      const menu = await screen.findByRole('menu')
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Focus on this folder' }))

      // The tree is the hoisted subtree and nothing else.
      await waitFor(() => expect(within(tree).queryByText('Inbox')).not.toBeInTheDocument())
      expect(within(tree).queryByText('Archive')).not.toBeInTheDocument()
      expect(within(tree).getByRole('button', { name: 'Client Research' })).toBeInTheDocument()
      expect(within(tree).getByRole('button', { name: 'Interviews' })).toBeInTheDocument()

      fireEvent.change(screen.getByPlaceholderText('Search notes'), { target: { value: 'protocol' } })

      await waitFor(() => expect(notesApi.list).toHaveBeenLastCalledWith(expect.objectContaining({
        q: 'protocol',
        collection_ids: expect.arrayContaining(['col-custom', 'col-nested']),
      })))
      const searchCall = vi.mocked(notesApi.list).mock.lastCall![0]!
      expect(searchCall.collection_ids).toHaveLength(2)
      expect(searchCall.collection_ids).not.toContain('col-inbox')
      expect(searchCall.collection_ids).not.toContain('col-archive')
    } finally {
      vi.mocked(notesCollectionsApi.list).mockResolvedValue(listed)
    }
  })

  it('leaves the hoisted subtree when focus is exited', async () => {
    const user = userEvent.setup({ delay: null })
    renderAt('/spaces/personal-1/knowledge/notes', true)
    const tree = await screen.findByLabelText('Notes organization')

    await user.click(within(tree).getByRole('button', { name: 'Folder actions for Client Research' }))
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Focus on this folder' }))
    await waitFor(() => expect(within(tree).queryByText('Inbox')).not.toBeInTheDocument())

    fireEvent.click(within(tree).getByRole('button', { name: 'Exit focus on Client Research' }))

    await waitFor(() => expect(within(tree).getByText('Inbox')).toBeInTheDocument())
    expect(within(tree).getByText('Archive')).toBeInTheDocument()
  })

})

describe('Knowledge Wiki routing', () => {
  it('renders the Wiki section (KnowledgeItem-backed) at /knowledge/wiki', async () => {
    renderAt('/spaces/personal-1/knowledge/wiki')
    expect(await screen.findByText(/powered by KnowledgeItems/i)).toBeInTheDocument()
    expect(screen.getByLabelText('Switch Knowledge section')).toBeInTheDocument()
  })
})
