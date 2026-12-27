import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('../../../../contexts/AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'user-1' } }),
  useCurrentUserId: () => 'user-1',
}))

vi.mock('../../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    spaces: [],
    personalSpaceId: 'personal-1',
    activeSpaceId: 'personal-1',
    activeSpaceName: 'My Personal',
    preferredSpaceId: 'personal-1',
  }),
}))

vi.mock('../../../../api/client', () => {
  const emptyPage = { items: [], total: 0, limit: 200, offset: 0 }
  const collection = (over: Record<string, unknown>) => ({
    space_id: 'personal-1', parent_id: null, name: 'Folder', system_role: 'normal',
    sort_order: 0, is_system: false, is_hidden: false, created_at: '', updated_at: '', ...over,
  })
  const collections = [
    collection({ id: 'col-inbox', name: 'Inbox', system_role: 'inbox', is_system: true }),
    collection({ id: 'col-project', name: 'Study', system_role: 'project', is_system: true, project_id: 'project-1' }),
    collection({ id: 'col-project-sub', name: 'Experiments', parent_id: 'col-project' }),
    collection({ id: 'col-other', name: 'Other project', system_role: 'project', is_system: true, project_id: 'project-2' }),
  ]
  return {
    ApiRequestError: class ApiRequestError extends Error { status = 0 },
    focusAreasApi: { list: vi.fn().mockResolvedValue([]), setForObject: vi.fn() },
    workDocsApi: {
      agents: vi.fn().mockResolvedValue({ items: [] }),
      state: vi.fn(),
      ensureStructure: vi.fn(),
    },
    notesCollectionsApi: {
      list: vi.fn().mockResolvedValue(collections),
      ensureForProject: vi.fn().mockResolvedValue(collections[1]),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(),
    },
    notesTreeApi: { reorder: vi.fn(), entries: vi.fn().mockResolvedValue({ items: [], next_cursor: null }) },
    notesApi: {
      list: vi.fn().mockResolvedValue(emptyPage),
      get: vi.fn().mockResolvedValue({
        id: 'note-7', space_id: 'personal-1', title: 'Experiment log', excerpt: null, status: 'active',
        content_format: 'prosemirror_json', content_json: {}, content_schema_version: 1, plain_text: null,
        primary_project_id: 'project-1', project_role: null, role_project_id: null, placements: [],
        version: 1, content_hash: null, updated_by_user_id: null, updated_by_run_id: null,
        created_from_activity_id: null, created_by_user_id: null, created_at: '', updated_at: '',
        archived_at: null, deleted_at: null,
      }),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(),
      revisions: vi.fn().mockResolvedValue([]), rollback: vi.fn(),
      createLink: vi.fn(), deleteLink: vi.fn(), promote: vi.fn(),
      links: vi.fn().mockResolvedValue([]), backlinks: vi.fn().mockResolvedValue([]),
      shares: vi.fn().mockResolvedValue([]), revokeShare: vi.fn(),
      addPlacement: vi.fn(), removePlacement: vi.fn(),
    },
    knowledgeApi: { list: vi.fn().mockResolvedValue(emptyPage), search: vi.fn().mockResolvedValue({ items: [] }) },
    inquiryApi: { raiseFromNote: vi.fn(), listOpenSteps: vi.fn().mockResolvedValue([]) },
    providersApi: { usable: vi.fn().mockResolvedValue([]) },
    sessionsApi: { messages: vi.fn().mockResolvedValue([]) },
    projectNotebookChatApi: { send: vi.fn() },
  }
})

vi.mock('../../../../components/editor', async () => {
  const React = await import('react')
  return {
    RichTextEditor: React.forwardRef(function MockRichTextEditor(_props: unknown, ref: React.ForwardedRef<unknown>) {
      React.useImperativeHandle(ref, () => ({ getSnapshot: () => ({}), focus: vi.fn() }))
      return React.createElement('div', { 'data-testid': 'rich-text-editor' })
    }),
    emptyRichTextDocument: vi.fn(() => ({})),
    normalizeNoteDocument: vi.fn(() => ({})),
    richTextSnapshotFromDocument: vi.fn(() => ({})),
    HistoryChip: () => React.createElement('button', { type: 'button' }, 'History'),
    AiEditBanner: () => React.createElement('div'),
    NoteRevisionHistory: () => React.createElement('div'),
  }
})

import type { WorkDocAgentProblem, WorkDocsStateDto } from '@rainver/protocol'
import { makeState } from './workDocsFixture'
import ProjectNotesPage from '../ProjectNotesPage'
import { notesApi, notesCollectionsApi, notesTreeApi, workDocsApi } from '../../../../api/client'
import type { NoteSummary } from '../../../../types/api'

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="loc">{location.pathname}</div>
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <LocationProbe />
      <Routes>
        <Route path="/spaces/:spaceId/projects/:projectId/notes/*" element={<ProjectNotesPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  sessionStorage.clear()
  vi.clearAllMocks()
  vi.mocked(workDocsApi.state).mockResolvedValue(makeState({
    settings: { ...makeState().settings, folder_id: null, initialized: false }, documents: [],
  }))
  // jsdom does not implement Element.scrollTo, which the chat panel's thread
  // calls on mount.
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo
})

/**
 * The Project's notes are the *same* page as `/knowledge/notes`, hoisted
 * to the Project's folder. There is one implementation. Do not keep a second
 * Project notebook that stops where the shared editor grows.
 */
describe('Project notes surface', () => {
  it('mounts the shared notes surface hoisted to the Project folder', async () => {
    renderAt('/spaces/personal-1/projects/project-1/notes')

    await waitFor(() => expect(notesCollectionsApi.ensureForProject).toHaveBeenCalledWith('project-1'))
    const tree = await screen.findByLabelText('Notes organization')

    // Only the Project's subtree — not the Space's Inbox, not another Project.
    expect(within(tree).getByRole('button', { name: 'Study' })).toBeInTheDocument()
    expect(within(tree).getByRole('button', { name: 'Experiments' })).toBeInTheDocument()
    expect(within(tree).queryByText('Inbox')).not.toBeInTheDocument()
    expect(within(tree).queryByText('Other project')).not.toBeInTheDocument()
  })

  it('selects the empty project folder in the notes pane without opening management or creating notes', async () => {
    renderAt('/spaces/personal-1/projects/project-1/notes')
    const tree = within(await screen.findByLabelText('Notes organization'))
    expect(await tree.findByRole('button', { name: 'Folder actions for Project docs' })).toBeVisible()
    const docs = tree.getByRole('button', { name: 'Project docs AI' })
    fireEvent.click(docs)
    expect(docs).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText(/AI organises it and sets up the documents the first time\. You don’t need to create them/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Create documents now' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
    expect(workDocsApi.ensureStructure).not.toHaveBeenCalled()
    expect(notesCollectionsApi.create).not.toHaveBeenCalled()
    fireEvent.click(tree.getByRole('button', { name: 'Experiments' }))
    expect(await screen.findByText('Experiments is empty')).toBeVisible()
    expect(screen.queryByText('No Project documents yet')).toBeNull()
  })

  const agentProblem = (problem: WorkDocAgentProblem) => ({ executor: { kind: 'agent' as const, agent_id: 'a1', runtime_profile_id: 'p1', model: null }, executor_problem: problem })
  it.each<[string, Partial<WorkDocsStateDto['settings']>, boolean, RegExp, string[]]>([
    ['on, for a reader', {}, false, /AI organises it and sets up the documents the first time/, []],
    ['on, for a writer', {}, true, /AI organises it and sets up the documents the first time/, ['Start from earlier conversations', 'Create documents now']],
    ['off, for a writer', { enabled: false }, true, /organisation is off\. When it is on, AI records what matters/, ['Turn on automatic organisation']],
    ['off, for a reader', { enabled: false }, false, /is off.*Project editors can turn it on/, []],
    ['on without a model', { executor_problem: 'model_required' }, true, /No model is chosen for organising yet/, ['Choose what organises', 'Create documents now']],
    ['on with a withdrawn provider', { executor_problem: 'provider_unavailable' }, true, /chosen model is no longer available/, ['Choose what organises', 'Create documents now']],
    ['on with an offline Agent', agentProblem('agent_offline'), true, /computer is offline\. Once it is back.*organise another way/, ['Choose what organises', 'Create documents now']],
    ['on with a model gone', agentProblem('agent_model_unavailable'), true, /cannot organise for you now \(Chosen model unavailable\)/, ['Choose what organises', 'Create documents now']],
    ['on with another person’s computer', agentProblem('agent_host_owner_only'), true, /the first time that computer’s owner triggers it/, ['Start from earlier conversations', 'Create documents now']],
    ['on with an Agent out of reach, for a reader', agentProblem('agent_unavailable'), false, /cannot organise for you now \(Unavailable\)/, []],
  ])('says how the documents come and leads to what is missing: %s', async (_what, settings, can_write, message, offered) => {
    vi.mocked(workDocsApi.state).mockResolvedValue(makeState({
      settings: { ...makeState().settings, folder_id: null, initialized: false, ...settings }, documents: [], can_write,
    }))
    renderAt('/spaces/personal-1/projects/project-1/notes')
    const tree = within(await screen.findByLabelText('Notes organization'))
    fireEvent.click(await tree.findByRole('button', { name: /^Project docs AI/ }))
    const pane = within(screen.getByText('No Project documents yet').parentElement!)
    expect(pane.getByText(message)).toBeVisible()
    expect(pane.queryAllByRole('button').map(button => button.textContent)).toEqual(offered)
    const settle = pane.queryByRole('button', { name: /^(Choose what organises|Turn on automatic organisation)$/ })
    if (!settle) return
    fireEvent.click(settle)
    expect(await screen.findByRole('dialog', { name: 'Automatic organisation settings' })).toBeVisible()
  })

  it('recognises a renamed folder by its registered id and leaves namesakes alone', async () => {
    const base = { space_id: 'personal-1', parent_id: 'col-project', sort_order: 0, is_hidden: false, created_at: '', updated_at: '' }
    vi.mocked(notesCollectionsApi.list).mockResolvedValueOnce([
      { ...base, id: 'col-project', name: 'Study', parent_id: null, system_role: 'project', project_id: 'project-1', is_system: true },
      { ...base, id: 'mine', name: '项目文档', system_role: 'normal', is_system: false },
      { ...base, id: 'managed', name: 'Decisions', system_role: 'normal', is_system: false },
    ])
    vi.mocked(workDocsApi.state).mockResolvedValueOnce(makeState({
      settings: { ...makeState().settings, folder_id: 'managed' },
    }))
    renderAt('/spaces/personal-1/projects/project-1/notes')
    const tree = within(await screen.findByLabelText('Notes organization'))
    expect(await tree.findByRole('button', { name: 'Decisions AI' })).toBeVisible()
    expect(tree.getByRole('button', { name: '项目文档' })).toBeVisible()
    expect(tree.getAllByText('AI')).toHaveLength(1)
  })

  it('keeps the folder menu and status reachable while the folder is hidden, without a duplicate', async () => {
    vi.mocked(workDocsApi.state).mockResolvedValueOnce(makeState({ missing_required: ['90'] }))
    renderAt('/spaces/personal-1/projects/project-1/notes')
    const tree = within(await screen.findByLabelText('Notes organization'))
    const actions = await tree.findByRole('button', { name: 'Folder actions for Study' })
    fireEvent.keyDown(actions, { key: 'Enter' })
    const docs = await screen.findByRole('menuitem', { name: 'Project docs' })
    fireEvent.keyDown(docs, { key: 'ArrowRight' })
    expect(await screen.findByRole('menuitem', { name: 'AI organising log' })).toBeVisible()
    expect(screen.getByText(/Missing documents: 90 Retrospective\./)).toBeInTheDocument()
    expect(tree.queryByText('AI')).toBeNull()
  })

  it('narrows every note query to the Project subtree', async () => {
    renderAt('/spaces/personal-1/projects/project-1/notes')
    await screen.findByLabelText('Notes organization')

    await waitFor(() => expect(notesTreeApi.entries).toHaveBeenCalledWith(
      expect.arrayContaining(['col-project', 'col-project-sub']), undefined,
    ))
    for (const [params] of vi.mocked(notesApi.list).mock.calls) {
      const scoped = params?.collection_ids ?? [params?.collection_id]
      expect(scoped).not.toContain('col-inbox')
      expect(scoped).not.toContain('col-other')
    }
  })

  it('opens notes beyond the first page and starts a search at offset zero', async () => {
    const list = vi.mocked(notesApi.list)
    const laterNote: NoteSummary = {
      id: 'later-note', space_id: 'personal-1', title: 'Later note', excerpt: null,
      status: 'active', content_format: 'prosemirror_json', primary_project_id: 'project-1',
      project_role: null, role_project_id: null, placements: [], version: 1,
      content_hash: null, updated_by_user_id: null, updated_by_run_id: null,
      created_at: '', updated_at: '',
    }
    list.mockImplementation(async params => {
      const offset = params?.offset ?? 0
      const items = params?.collection_id && offset === 200
        ? [laterNote]
        : []
      return { items, total: params?.collection_id ? 201 : 0, limit: 200, offset }
    })
    try {
      renderAt('/spaces/personal-1/projects/project-1/notes')
      fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
      expect(await screen.findByRole('button', { name: /Later note/ })).toBeVisible()
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ collection_id: 'col-project', offset: 200, status: 'active' }))
      fireEvent.change(screen.getByPlaceholderText('Search notes'), { target: { value: 'experiment' } })
      expect(await screen.findByText('No matching notes')).toBeVisible()
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ q: 'experiment', offset: 0, status: 'active' }))
    } finally {
      list.mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 })
    }
  })

  it('offers no way out of the Project folder — the surface exists because of it', async () => {
    renderAt('/spaces/personal-1/projects/project-1/notes')
    const tree = await screen.findByLabelText('Notes organization')

    expect(within(tree).queryByRole('button', { name: /Exit focus/ })).not.toBeInTheDocument()
  })

  it('keeps the surface mounted when a note is opened', async () => {
    renderAt('/spaces/personal-1/projects/project-1/notes/note-7')

    expect(await screen.findByTestId('loc')).toHaveTextContent('/projects/project-1/notes/note-7')
    expect(await screen.findByLabelText('Notes organization')).toBeInTheDocument()
    await waitFor(() => expect(notesApi.get).toHaveBeenCalledWith('note-7', { spaceId: 'personal-1', editor: 'project' }))
  })
})
