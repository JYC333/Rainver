import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, Link, MemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notesApi, projectFoldersApi } from '../../api/client'
import ProjectFilesPage from './ProjectFilesPage'
import { ProjectFolderConversationProvider, useProjectFolderConversation, type CurrentFileAttachment } from '../projects/ProjectFolderConversationContext'
import { sha256Utf8 } from './draftController'
import type { FileContent } from '../../types/api'
import { notifyProjectFolderContentChanged } from '../../core/projectFolderEvents'
import { ThemeProvider } from '../../contexts/ThemeContext'
import { ProjectFileEditor } from './ProjectFileEditor'
import { DiffViewer } from './ProjectFilesParts'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1', userId: 'file-test-user' }) }))

vi.mock('../../api/client', () => ({
  notesApi: { projectFileBlockBacklinks: vi.fn() },
  hostsApi: { executionTargets: vi.fn().mockResolvedValue({ targets: [] }), browseDirectories: vi.fn(), registerWorkspace: vi.fn() },
  projectFoldersApi: {
    list: vi.fn(),
    tree: vi.fn(),
    gitStatus: vi.fn(),
    locations: vi.fn().mockResolvedValue([]),
    file: vi.fn(),
    draft: vi.fn().mockResolvedValue(null),
    upsertDraft: vi.fn(),
    rebaseDraft: vi.fn(),
    discardDraft: vi.fn(),
    saveDraft: vi.fn(),
    previewRevision: vi.fn(),
    restoreRevisionAsDraft: vi.fn(),
    fileRevisions: vi.fn().mockResolvedValue([]),
    gitDiff: vi.fn(),
    scan: vi.fn().mockResolvedValue({ items: [] }),
    create: vi.fn(),
    unregister: vi.fn(),
  },
}))

vi.mock('../../core/spaceNav', async () => ({
  useSpaceNavigate: (await import('react-router-dom')).useNavigate,
  SpaceLink: ({ to, children, ...props }: React.ComponentProps<'a'> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}))

beforeEach(() => {
  vi.clearAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function folder(id: string, name: string) {
  return {
    id, project_id: 'project-1', space_id: 'space-1', name, kind: 'code',
    status: 'active', root_path: '/managed/source',
  } as never
}

function ConversationFolderSeed({ ids }: { ids: readonly string[] }) {
  const { setConversationFolderIds } = useProjectFolderConversation()
  useEffect(() => { setConversationFolderIds(ids) }, [ids, setConversationFolderIds])
  return null
}

function CurrentFileProbe({ onChange }: { onChange: (attachment: CurrentFileAttachment | null) => void }) {
  const { currentFileAttachment } = useProjectFolderConversation()
  useEffect(() => { onChange(currentFileAttachment) }, [currentFileAttachment, onChange])
  return null
}

function renderPage(
  path = '/projects/project-1/files',
  conversationFolderIds?: readonly string[],
  onCurrentFileChange?: (attachment: CurrentFileAttachment | null) => void,
) {
  return render(
    <ThemeProvider><MemoryRouter initialEntries={[path]}>
      <ProjectFolderConversationProvider projectId="project-1">
        {conversationFolderIds && <ConversationFolderSeed ids={conversationFolderIds} />}
        {onCurrentFileChange && <CurrentFileProbe onChange={onCurrentFileChange} />}
        <Routes>
          <Route path="/projects/:projectId/files" element={<ProjectFilesPage />} />
        </Routes>
      </ProjectFolderConversationProvider>
    </MemoryRouter></ThemeProvider>,
  )
}

describe('Project Files & Code Area', () => {
  it('opens the exact linked file in a Folder on a later page', async () => {
    const firstPage = [folder('folder-1', 'Source'), ...Array.from({ length: 199 }, (_, i) => folder(`extra-${i}`, `Extra ${i}`))]
    vi.mocked(projectFoldersApi.list)
      .mockResolvedValueOnce({ items: firstPage, total: 201, limit: 200, offset: 0 })
      .mockResolvedValueOnce({ items: [folder('folder-2', 'Reports')], total: 201, limit: 200, offset: 200 })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'Reports', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: '.agent/report.md', content: '# Linked report\nsecond line', size: 27, line_count: 2, encoding: 'utf8', writable: true })
    renderPage('/projects/project-1/files?folder=folder-2&path=.agent%2Freport.md&line=2')
    expect(await screen.findByText('.agent/report.md')).toBeInTheDocument()
    expect(projectFoldersApi.list).toHaveBeenLastCalledWith('project-1', { limit: '200', offset: '200' })
    expect(projectFoldersApi.file).toHaveBeenCalledWith('project-1', 'folder-2', '.agent/report.md')
    expect(projectFoldersApi.file).not.toHaveBeenCalledWith('project-1', 'folder-1', '.agent/report.md')
    vi.mocked(notesApi.projectFileBlockBacklinks).mockResolvedValue([
      { note_id: 'cite', block_id: 'file-section', title: 'Citing note', excerpt: 'File excerpt' },
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Citing notes' }))
    expect(await screen.findByRole('link', { name: 'Citing note' }))
      .toHaveAttribute('href', '/knowledge/notes/cite#note-block-file-section')
    expect(notesApi.projectFileBlockBacklinks).toHaveBeenCalledWith('project-1', 'folder-2', '.agent/report.md',
      expect.objectContaining({ spaceId: 'space-1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reports' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Source' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Source' })).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Reports' })).toBeNull()
  })

  it('loads directories only when opened, retries failures and loads the next page', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source')], total: 1 } as never)
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.tree).mockImplementation(async (_project, _folder, path = '.', offset = 0) => {
      if (path === '.') return { name: 'Source', path: '.', type: 'dir', children: [{ name: '.agent', path: '.agent', type: 'dir' }, { name: 'README.md', path: 'README.md', type: 'file' }] }
      if (offset) return { name: '.agent', path, type: 'dir', children: [
        { name: 'last.md', path: '.agent/last.md', type: 'file' },
        { name: 'duplicate.md', path: '.agent/guide.md', type: 'file' },
      ] }
      return { name: '.agent', path, type: 'dir', children: [{ name: 'guide.md', path: '.agent/guide.md', type: 'file' }, { name: 'deep', path: '.agent/deep', type: 'dir' }], next_offset: 500 }
    })
    renderPage()
    const directory = await screen.findByRole('button', { name: '.agent' })
    expect(directory).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('README.md')).toBeInTheDocument()
    expect(projectFoldersApi.tree).toHaveBeenCalledTimes(1)
    vi.mocked(projectFoldersApi.tree).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(directory)
    fireEvent.click(await screen.findByRole('button', { name: /Could not load directory/ }))
    expect(await screen.findByText('guide.md')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'deep' })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    const last = await screen.findByText('last.md')
    const guide = screen.getByText('guide.md')
    expect(guide.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByText('duplicate.md')).not.toBeInTheDocument()
    expect(screen.queryByText('Load more')).not.toBeInTheDocument()
    const calls = vi.mocked(projectFoldersApi.tree).mock.calls.length
    fireEvent.click(directory)
    fireEvent.click(directory)
    expect(projectFoldersApi.tree).toHaveBeenCalledTimes(calls)
  })
  it('requires confirmation before saving a draft that normalizes mixed line endings', async () => {
    const draft = {
      id: 'draft-mixed', space_id: 'space-1', project_id: 'project-1', project_folder_id: 'folder-1',
      workspace_location_id: 'location-1', owner_user_id: 'user-1', target_kind: 'existing' as const,
      relative_path: 'mixed.txt', base_exists: true, base_sha256: 'a'.repeat(64),
      content: 'one\ntwo\n', content_sha256: 'b'.repeat(64), byte_size: 8, version: 1,
      source_encoding: 'utf8' as const, preserve_bom: false, line_ending_mode: 'mixed' as const,
      created_at: '2026-09-18T12:00:00.000Z', updated_at: '2026-09-18T12:00:00.000Z', expires_at: '2026-09-19T12:00:00.000Z',
    }
    const saved = {
      file: { path: 'mixed.txt', content: draft.content, size: 8, line_count: 3, sha256: 'c'.repeat(64), encoding: 'utf8' as const, writable: true },
      revision: { id: 'revision-1', project_folder_id: 'folder-1', workspace_location_id: 'location-1', path: 'mixed.txt', before_exists: true, after_exists: true, after_sha256: 'c'.repeat(64), created_at: '', expires_at: '', status: 'available' as const },
      draft_deleted: true,
      newer_draft_retained: false,
    }
    const onDraftSave = vi.fn().mockResolvedValue(saved)
    render(<ProjectFileEditor
      file={{ path: 'mixed.txt', content: 'one\r\ntwo\n', size: 10, line_count: 3, sha256: 'a'.repeat(64), encoding: 'utf8', writable: true, line_ending_mode: 'mixed' }}
      draft={draft}
      onDraftUpsert={vi.fn()}
      onDraftDiscard={vi.fn()}
      onDraftSave={onDraftSave}
      onDraftRebase={vi.fn()}
    />)

    fireEvent.click(screen.getByRole('button', { name: 'Save to Folder' }))
    expect(await screen.findByText('Normalize mixed line endings?')).toBeInTheDocument()
    expect(onDraftSave).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Normalize and save' }))
    await waitFor(() => expect(onDraftSave).toHaveBeenCalledWith(draft, {
      confirmMixedLineEndingNormalization: true,
    }))
  })

  const newDraft = {
    id: 'draft-new', space_id: 'space-1', project_id: 'project-1', project_folder_id: 'folder-1',
    workspace_location_id: 'location-1', owner_user_id: 'user-1', target_kind: 'new' as const,
    relative_path: 'first.txt', base_exists: false, base_sha256: null,
    content: 'New text', content_sha256: 'b'.repeat(64), byte_size: 8, version: 1,
    source_encoding: 'utf8' as const, preserve_bom: false, line_ending_mode: 'none' as const,
    created_at: '', updated_at: '', expires_at: '',
  }

  it('versions a new draft rename before requesting a Folder write', async () => {
    const renamed = { ...newDraft, relative_path: 'second.txt', version: 2 }
    const onDraftUpsert = vi.fn().mockResolvedValue(renamed)
    const onDraftSave = vi.fn().mockResolvedValue({ file: { content: renamed.content }, draft_deleted: true, newer_draft_retained: false })
    render(<ProjectFileEditor file={null} draft={newDraft} onDraftUpsert={onDraftUpsert} onDraftDiscard={vi.fn()} onDraftSave={onDraftSave} onDraftRebase={vi.fn()} />)

    fireEvent.change(screen.getByRole('textbox', { name: 'File path' }), { target: { value: 'second.txt' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save to Folder' }))

    await waitFor(() => expect(onDraftSave).toHaveBeenCalledWith(renamed, { confirmMixedLineEndingNormalization: false }))
    expect(onDraftUpsert).toHaveBeenCalledWith(expect.objectContaining({ expected_version: 1, relative_path: 'second.txt', content: newDraft.content }))
  })

  it('explicitly retries a needs-attention Folder save using the original intent and draft', async () => {
    const refusal = Object.assign(new Error('Needs attention'), {
      payload: { error: { metadata: { io_status: 'needs_attention', intent_id: 'held-intent' } } },
    })
    const onDraftSave = vi.fn().mockRejectedValueOnce(refusal)
      .mockResolvedValue({ file: { content: newDraft.content }, draft_deleted: true, newer_draft_retained: false })
    render(<ProjectFileEditor file={null} draft={newDraft} onDraftUpsert={vi.fn()} onDraftDiscard={vi.fn()} onDraftSave={onDraftSave} onDraftRebase={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Save to Folder' }))
    const retry = await screen.findByRole('button', { name: 'Retry Folder save' })
    expect(onDraftSave).toHaveBeenCalledTimes(1)
    fireEvent.click(retry)
    await waitFor(() => expect(onDraftSave).toHaveBeenLastCalledWith(newDraft, {
      confirmMixedLineEndingNormalization: false,
      retryIntentId: 'held-intent',
    }))
  })

  it('keeps unacknowledged edits on the Files page when route navigation cannot save them', async () => {
    const onDraftUpsert = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ...newDraft, relative_path: 'second.txt', version: 2 })
    const router = createMemoryRouter([
      { path: '/files', element: <><Link to="/projects">Projects</Link><ProjectFileEditor file={null} draft={newDraft} onDraftUpsert={onDraftUpsert} onDraftDiscard={vi.fn()} onDraftSave={vi.fn()} onDraftRebase={vi.fn()} /></> },
      { path: '/projects', element: <h1>Projects</h1> },
    ], { initialEntries: ['/files'] })
    render(<RouterProvider router={router} />)

    fireEvent.change(screen.getByRole('textbox', { name: 'File path' }), { target: { value: 'second.txt' } })
    fireEvent.click(screen.getByRole('link', { name: 'Projects' }))
    await screen.findByText('Draft save failed')
    expect(screen.getByRole('textbox', { name: 'File path' })).toHaveValue('second.txt')
    expect(router.state.location.pathname).toBe('/files')

    fireEvent.click(screen.getByRole('link', { name: 'Projects' }))
    expect(await screen.findByRole('heading', { name: 'Projects' })).toBeVisible()
    expect(onDraftUpsert).toHaveBeenCalledTimes(2)
  })

  it('distinguishes file headers from hunk text starting with repeated diff markers', () => {
    render(<DiffViewer diff={'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n---old\n+++new\ndiff --git a/other b/other\n+++ b/other'} />)
    expect(screen.getByText('+++new')).toHaveClass('text-success')
    expect(screen.getByText('---old')).toHaveClass('text-destructive')
    expect(screen.getByText('+++ b/other')).toHaveClass('font-bold')
  })

  it('does not flash a Host conflict while a successful save adopts the new file', async () => {
    const draft = {
      id: 'draft-save', space_id: 'space-1', project_id: 'project-1', project_folder_id: 'folder-1',
      workspace_location_id: 'location-1', owner_user_id: 'user-1', target_kind: 'existing' as const,
      relative_path: 'notes.md', base_exists: true, base_sha256: 'a'.repeat(64),
      content: 'updated\n', content_sha256: 'b'.repeat(64), byte_size: 8, version: 1,
      source_encoding: 'utf8' as const, preserve_bom: false, line_ending_mode: 'lf' as const,
      created_at: '', updated_at: '', expires_at: '',
    }
    const saved = {
      file: { path: 'notes.md', content: draft.content, size: 8, line_count: 2, sha256: 'c'.repeat(64), encoding: 'utf8' as const, writable: true },
      revision: { id: 'revision-save', project_folder_id: 'folder-1', workspace_location_id: 'location-1', path: 'notes.md', before_exists: true, after_exists: true, after_sha256: 'c'.repeat(64), created_at: '', expires_at: '', status: 'available' as const },
      draft_deleted: true,
      newer_draft_retained: false,
    }
    const pendingSave = deferred<typeof saved>()
    const onDraftSave = vi.fn(() => pendingSave.promise)
    const onDraftUpsert = vi.fn()
    const onDraftDiscard = vi.fn()
    const onDraftRebase = vi.fn()
    const originalFile = { path: 'notes.md', content: 'original\n', size: 9, line_count: 2, sha256: 'a'.repeat(64), encoding: 'utf8' as const, writable: true }
    const { rerender } = render(<ProjectFileEditor
      file={originalFile}
      draft={draft}
      onDraftUpsert={onDraftUpsert}
      onDraftDiscard={onDraftDiscard}
      onDraftSave={onDraftSave}
      onDraftRebase={onDraftRebase}
    />)

    fireEvent.click(screen.getByRole('button', { name: 'Save to Folder' }))
    await waitFor(() => expect(onDraftSave).toHaveBeenCalledTimes(1))

    rerender(<ProjectFileEditor
      file={saved.file}
      draft={draft}
      saving={false}
      onDraftUpsert={onDraftUpsert}
      onDraftDiscard={onDraftDiscard}
      onDraftSave={onDraftSave}
      onDraftRebase={onDraftRebase}
    />)
    expect(screen.queryByText('The Folder file changed after this draft was saved.')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Saving to Folder…')

    await act(async () => { pendingSave.resolve(saved); await pendingSave.promise })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Clean'))
    expect(screen.queryByText('The Folder file changed after this draft was saved.')).not.toBeInTheDocument()
  })

  it('keeps the Area reachable for a Project with zero Folders', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [], total: 0, limit: 200, offset: 0,
    })

    renderPage()

    expect(await screen.findByText('No Project Folders yet')).toBeInTheDocument()
    expect(projectFoldersApi.list).toHaveBeenCalledWith('project-1', { limit: '200' })
  })

  /** The empty state creates a Folder here. Do not send the user to the
   *  Project Overview to create one. */
  it('creates a Folder in place instead of sending the user back to the Overview', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [], total: 0, limit: 200, offset: 0,
    })

    renderPage()

    const create = await screen.findByRole('button', { name: 'Create or connect Folder' })
    expect(screen.queryByRole('link', { name: /create or connect folder/i })).toBeNull()
    fireEvent.click(create)

    expect(await screen.findByRole('heading', { name: 'New Project Folder' })).toBeInTheDocument()
  })

  it('opens the connect dialog on arrival from a ?setup=folder link, once', async () => {
    // Pulse and the conversation preflight send someone here to connect a
    // Folder. Do not land on the page and leave them to find the button.
    // The parameter is consumed so a reload does not reopen the dialog.
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [], total: 0, limit: 200, offset: 0,
    })
    renderPage('/projects/project-1/files?setup=folder')
    // Queried afresh: consuming the parameter re-renders the route, and an
    // element found before that is detached by the time it is asserted on.
    await waitFor(() => expect(screen.getByRole('heading', { name: 'New Project Folder' })).toBeInTheDocument())
  })

  it('keeps the setup dialog mounted when the folder list fails', async () => {
    const list = deferred<Awaited<ReturnType<typeof projectFoldersApi.list>>>()
    vi.mocked(projectFoldersApi.list).mockReturnValueOnce(list.promise)
    renderPage('/projects/project-1/files?setup=folder')
    const heading = await screen.findByRole('heading', { name: 'New Project Folder' })
    list.reject(new Error('Folders unavailable'))
    expect(await screen.findByText('Folders unavailable')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'New Project Folder' })).toBe(heading)
  })

  it('keeps the one dialog it opened on arrival while the Folders load', async () => {
    // The dialog is showing before the Folder list answers; the switch to the
    // empty state must keep that instance rather than mount a second one,
    // which played the open animation twice.
    const list = deferred<{ items: never[]; total: number; limit: number; offset: number }>()
    vi.mocked(projectFoldersApi.list).mockReturnValue(list.promise as never)
    renderPage('/projects/project-1/files?setup=folder')
    const heading = await screen.findByRole('heading', { name: 'New Project Folder' })
    list.resolve({ items: [], total: 0, limit: 200, offset: 0 })
    await screen.findByText('No Project Folders yet')
    expect(screen.getAllByRole('heading', { name: 'New Project Folder' })).toHaveLength(1)
    expect(screen.getByRole('heading', { name: 'New Project Folder' })).toBe(heading)
  })

  it('declares the shared-workspace boundary before Folder registration', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [], total: 0, limit: 200, offset: 0,
    })

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Create or connect Folder' }))

    expect(await screen.findByRole('heading', { name: 'New Project Folder' })).toBeInTheDocument()
    const boundaryNote = screen.getByRole('note')
    expect(boundaryNote).toHaveTextContent(/shared workspace with no personal area/i)
    expect(boundaryNote).toHaveTextContent(/Conversation can bind its Primary or attached Location with read or write access/i)
    expect(projectFoldersApi.create).not.toHaveBeenCalled()
  })

  /** Unregistering removes the registration row outright and the toolbar
   *  button acts on whatever is selected, not on a Folder named in a list. */
  it('names the Folder and spares the directory before unregistering', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValueOnce({
      items: [{
        id: 'folder-1', project_id: 'project-1', space_id: 'space-1',
        name: 'Source', kind: 'code', status: 'active', root_path: '/managed/source',
      } as never, folder('folder-2', 'Reports')],
      total: 2, limit: 200, offset: 0,
    }).mockRejectedValueOnce(new Error('Folder refresh unavailable'))
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage()

    fireEvent.click(await screen.findByTitle('Unregister Source'))
    expect(projectFoldersApi.unregister).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: /unregister “source”/i })).toBeInTheDocument()
    expect(screen.getByText(/never deleted, moved, or rewritten/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /unregister folder/i }))
    await waitFor(() => expect(projectFoldersApi.unregister).toHaveBeenCalledWith('project-1', 'folder-1', false))
    expect(await screen.findByRole('alert')).toHaveTextContent('Folder refresh unavailable')
    expect(screen.queryByTitle('Unregister Source')).not.toBeInTheDocument()
  })

  /** The server refuses while recovery drafts are live and reports how many it
   *  would discard; without the second step the Folder could not be
   *  unregistered from this page at all. */
  it('confirms the active recovery drafts the server refuses to discard silently', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.unregister).mockImplementation(async (_projectId, _folderId, confirm) => {
      if (confirm) return null as never
      throw Object.assign(new Error('Active File drafts must be explicitly confirmed before unregistering this Folder'), {
        payload: { error: {code:'operation_conflict',metadata:{code: 'active_drafts_require_confirmation', active_draft_count: 2, affected_user_count: 1}} },
      })
    })

    renderPage()

    fireEvent.click(await screen.findByTitle('Unregister Source'))
    fireEvent.click(screen.getByRole('button', { name: /unregister folder/i }))

    expect(await screen.findByRole('heading', { name: /discard unsaved recovery drafts/i })).toBeInTheDocument()
    expect(screen.getByText(/2 unsaved recovery drafts from 1 person/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /unregister and discard drafts/i }))
    await waitFor(() => expect(projectFoldersApi.unregister).toHaveBeenCalledWith('project-1', 'folder-1', true))
  })

  it('tints changed files and their folders in the tree by Git status', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [
        { name: 'src', path: 'src', type: 'dir', children: [
          { name: 'app.ts', path: 'src/app.ts', type: 'file', size: 10 },
          { name: 'clean.ts', path: 'src/clean.ts', type: 'file', size: 5 * 1024 * 1024 },
        ] },
        { name: 'backups', path: 'backups', type: 'dir', children: [
          { name: 'dump.sql', path: 'backups/dump.sql', type: 'file', size: 10 },
        ] },
      ],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({
      is_repo: true, branch: 'main', files: [
        { path: 'src/app.ts', status: 'modified' },
        { path: 'backups/', status: 'untracked' },
      ],
      truncated: false,
    })

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /^src$/ }))
    fireEvent.click(screen.getByRole('button', { name: /^backups$/ }))
    const modified = await screen.findByTitle('app.ts · modified')
    expect(modified).toHaveTextContent('10B')
    expect(modified).toHaveClass('text-warning')
    expect(within(modified).getByLabelText('modified')).toHaveTextContent('M')
    // An untracked directory covers the files beneath it, the way git reports it.
    const untracked = await screen.findByTitle('dump.sql · untracked')
    expect(untracked).toHaveClass('text-success')
    expect(within(untracked).getByLabelText('untracked')).toHaveTextContent('U')
    const clean = screen.getByRole('button', { name: 'clean.ts 5 MB' })
    for (const tint of ['text-warning', 'text-success', 'text-destructive', 'text-accent-foreground']) {
      expect(clean).not.toHaveClass(tint)
    }
    expect(modified).not.toHaveClass('text-success')
    expect(untracked).not.toHaveClass('text-warning')
    expect(screen.getByRole('button', { name: /^src$/ })).toHaveClass('text-warning')
    // A folder whose only changes are new files is green, matching the files inside it.
    expect(screen.getByRole('button', { name: /^backups$/ })).toHaveClass('text-success')
  })

  it('loads the selected Project Folder tree and Git status', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [{
        id: 'folder-1',
        project_id: 'project-1',
        space_id: 'space-1',
        name: 'Source',
        kind: 'code',
        status: 'active',
        root_path: '/managed/source',
      } as never],
      total: 1,
      limit: 200,
      offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({
      is_repo: true, branch: 'main', files: [], truncated: false,
    })

    renderPage()

    expect(await screen.findByRole('heading', { name: 'Files & Code' })).toBeInTheDocument()
    await waitFor(() => {
      expect(projectFoldersApi.tree).toHaveBeenCalledWith('project-1', 'folder-1')
      expect(projectFoldersApi.gitStatus).toHaveBeenCalledWith('project-1', 'folder-1')
    })
    expect(await screen.findByText('main')).toBeInTheDocument()
  })

  it('refreshes the selected Folder when a conversation changes its workspace', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree)
      .mockResolvedValueOnce({ name: 'source', path: '.', type: 'dir', children: [] })
      .mockResolvedValueOnce({ name: 'source', path: '.', type: 'dir', children: [{ name: 'created.txt', path: 'created.txt', type: 'file', size: 11 }] })
    vi.mocked(projectFoldersApi.gitStatus)
      .mockResolvedValueOnce({ is_repo: true, branch: 'main', files: [], truncated: false })
      .mockResolvedValueOnce({ is_repo: true, branch: 'main', files: [{ path: 'created.txt', status: 'untracked' }], truncated: false })

    renderPage()

    await waitFor(() => {
      expect(projectFoldersApi.tree).toHaveBeenCalledTimes(1)
      expect(projectFoldersApi.gitStatus).toHaveBeenCalledTimes(1)
    })
    act(() => notifyProjectFolderContentChanged(['folder-1']))

    expect(await screen.findByText('created.txt')).toBeInTheDocument()
    await waitFor(() => {
      expect(projectFoldersApi.tree).toHaveBeenCalledTimes(2)
      expect(projectFoldersApi.gitStatus).toHaveBeenCalledTimes(2)
    })
    expect(screen.getByTitle('created.txt · untracked')).toBeInTheDocument()
  })

  it('tells Folders of the same name apart by keeper and path, and only browses', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [{ ...(folder('folder-1', 'Source') as object), system_managed: true } as never, folder('folder-2', 'Source')], total: 2, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.locations).mockImplementation(async (_project, id) => [{
      id: `loc-${id}`, status: 'active', execution_host_kind: id === 'folder-1' ? 'server' : 'remote', host_name: 'Laptop', host_online: false,
      display_path: id === 'folder-1' ? '/managed/source' : '/home/me/source', branch: id === 'folder-1' ? null : 'main',
    } as never])
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    renderPage('/projects/project-1/files', ['folder-1'])

    fireEvent.click(await screen.findByRole('button', { name: 'Source' }))
    await waitFor(() => expect(screen.getAllByRole('option', { name: 'Source' }).map(option => option.getAttribute('aria-description'))).toEqual([
      'Kept by Rainver · /managed/source', 'Laptop · Git · offline · /home/me/source',
    ]))
    fireEvent.click(screen.getAllByRole('option', { name: 'Source' })[1]!)
    await waitFor(() => expect(projectFoldersApi.tree).toHaveBeenLastCalledWith('project-1', 'folder-2'))
    expect(await screen.findByRole('status')).toHaveTextContent('remains pinned to its original execution context')
  })

  it('shows a phone one level at a time: Back leaves the file for the list, never the page, and keeps the editor', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('width < 48rem'), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0 })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [{ name: 'a.txt', path: 'a.txt', type: 'file' }, { name: 'b.txt', path: 'b.txt', type: 'file' }] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockImplementation(async (_project, _folder, path) => ({ path, content: `text of ${path}`, size: 5, line_count: 1, encoding: 'utf8', writable: true }))
    try {
      // Opened from a link to one file, as Materials search does.
      const router = createMemoryRouter([{ path: '/projects/:projectId/files', element: <ProjectFolderConversationProvider projectId="project-1"><ProjectFilesPage /></ProjectFolderConversationProvider> }, { path: '*', element: <h1>Search results</h1> }],
        { initialEntries: ['/search', '/projects/project-1/files?folder=folder-1&path=a.txt'], initialIndex: 1 })
      render(<ThemeProvider><RouterProvider router={router} /></ThemeProvider>)
      const sidebar = await screen.findByTestId('files-sidebar'), content = screen.getByTestId('files-content')
      const editor = await screen.findByRole('textbox', { name: 'File content' })
      await waitFor(() => expect(sidebar).toHaveClass('max-md:hidden'))
      expect(content).not.toHaveClass('max-md:hidden')
      await act(async () => { await router.navigate(-1) })
      expect(content).toHaveClass('max-md:hidden')
      expect(sidebar).not.toHaveClass('max-md:hidden')
      expect(editor).toBeInTheDocument()

      // Another file: the link that brought the person here does not come back over it.
      fireEvent.click(screen.getByRole('button', { name: 'b.txt' }))
      await waitFor(() => expect(within(content).getByRole('tab', { name: /b\.txt/ })).toHaveAttribute('aria-selected', 'true'))
      expect(sidebar).toHaveClass('max-md:hidden')
      fireEvent.click(screen.getByRole('button', { name: 'Back to the file list' }))
      await waitFor(() => expect(content).toHaveClass('max-md:hidden'))
      expect(vi.mocked(projectFoldersApi.file).mock.calls.map(call => call[2])).toEqual(['a.txt', 'b.txt'])
      expect(router.state.location.pathname).toBe('/projects/project-1/files')
      await act(async () => { await router.navigate(-1) })
      expect(await screen.findByRole('heading', { name: 'Search results' })).toBeVisible()
    } finally { vi.unstubAllGlobals() }
  })

  describe('the address follows what is on screen', () => {
    const files = '/projects/project-1/files'
    function openFiles(entry: string, phone: boolean) {
      if (phone) vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('width < 48rem'), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
      vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source'), folder('folder-2', 'Docs')], total: 2, limit: 200, offset: 0 })
      vi.mocked(projectFoldersApi.tree).mockImplementation(async (_project, id) => ({ name: id, path: '.', type: 'dir', children: id === 'folder-1' ? [{ name: 'a.txt', path: 'a.txt', type: 'file' }] : [{ name: 'b.txt', path: 'b.txt', type: 'file' }, { name: 'c.txt', path: 'c.txt', type: 'file' }] }))
      vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
      vi.mocked(projectFoldersApi.file).mockImplementation(async (_project, id, path) => {
        if (path === 'c.txt') throw new Error('gone')
        return { path, content: `${id} ${path}`, size: 5, line_count: 1, encoding: 'utf8', writable: true, sha256: 'a'.repeat(64), line_ending_mode: 'lf' }
      })
      const router = createMemoryRouter([{ path: '/projects/:projectId/files', element: <ProjectFolderConversationProvider projectId="project-1"><ProjectFilesPage /></ProjectFolderConversationProvider> }, { path: '*', element: <h1>Materials</h1> }],
        { initialEntries: ['/materials', entry], initialIndex: 1 })
      render(<ThemeProvider><RouterProvider router={router} /></ThemeProvider>)
      return { router, address: () => Object.fromEntries(new URLSearchParams(router.state.location.search)) }
    }
    async function pick(from: string, to: string) {
      fireEvent.click(await screen.findByRole('button', { name: from }))
      fireEvent.click(await screen.findByRole('option', { name: to }))
      await waitFor(() => expect(screen.getByRole('button', { name: to })).toBeInTheDocument())
    }
    afterEach(() => { vi.unstubAllGlobals() })

    it('on a phone, a Folder chosen by hand is not undone by the link that opened another one', async () => {
      const { router, address } = openFiles(`${files}?folder=folder-1`, true)
      await pick('Source', 'Docs')
      expect(address()).toEqual({ folder: 'folder-2' })
      fireEvent.click(await screen.findByRole('button', { name: 'b.txt' }))
      expect(await screen.findByRole('textbox', { name: 'File content' })).toHaveTextContent('folder-2 b.txt')
      expect(address()).toEqual({ folder: 'folder-2', path: 'b.txt', fileView: '1' })
      const content = screen.getByTestId('files-content')
      expect(content).not.toHaveClass('max-md:hidden')
      // Back to the list, forward to the file again, back to the list, then where they came from.
      await act(async () => { await router.navigate(-1) })
      expect(address()).toEqual({ folder: 'folder-2' })
      expect(content).toHaveClass('max-md:hidden')
      await act(async () => { await router.navigate(1) })
      expect(content).not.toHaveClass('max-md:hidden')
      expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('folder-2 b.txt')
      fireEvent.click(screen.getByRole('button', { name: 'Back to the file list' }))
      await waitFor(() => expect(content).toHaveClass('max-md:hidden'))
      expect(vi.mocked(projectFoldersApi.tree).mock.calls.map(call => call[1])).toEqual(['folder-1', 'folder-2'])
      expect(vi.mocked(projectFoldersApi.file)).toHaveBeenCalledTimes(1)
      await act(async () => { await router.navigate(-1) })
      expect(await screen.findByRole('heading', { name: 'Materials' })).toBeVisible()
    })

    it('on a phone, a file that cannot be opened leaves the list and an address that reloads to it', async () => {
      const { router, address } = openFiles(`${files}?folder=folder-2`, true)
      fireEvent.click(await screen.findByRole('button', { name: 'c.txt' }))
      await waitFor(() => expect(address()).toEqual({ folder: 'folder-2' }))
      expect(screen.getByTestId('files-content')).toHaveClass('max-md:hidden')
      await act(async () => { await router.navigate(-1) })
      expect(await screen.findByRole('heading', { name: 'Materials' })).toBeVisible()
    })

    it('reopens the file and its Folder from the address a reload finds', async () => {
      const { address } = openFiles(`${files}?folder=folder-2&path=b.txt&fileView=1`, true)
      expect(await screen.findByRole('textbox', { name: 'File content' })).toHaveTextContent('folder-2 b.txt')
      expect(screen.getByTestId('files-content')).not.toHaveClass('max-md:hidden')
      fireEvent.click(screen.getByRole('button', { name: 'Back to the file list' }))
      await waitFor(() => expect(address()).toEqual({ folder: 'folder-2' }))
      expect(screen.getByTestId('files-content')).toHaveClass('max-md:hidden')
      expect(projectFoldersApi.file).toHaveBeenCalledTimes(1)
    })

    it('goes back to the Folder and file on screen when an edit there cannot be saved', async () => {
      const { router, address } = openFiles(`${files}?folder=folder-1`, false)
      vi.mocked(projectFoldersApi.upsertDraft).mockRejectedValue(new Error('offline'))
      fireEvent.click(await screen.findByRole('button', { name: 'a.txt' }))
      const textbox = await screen.findByRole('textbox', { name: 'File content' })
      expect(address()).toEqual({ folder: 'folder-1', path: 'a.txt' })
      await waitFor(() => expect(textbox).toHaveAttribute('contenteditable', 'true'))
      const editor = EditorView.findFromDOM(textbox.closest('.cm-editor')!)!
      act(() => { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'only here' } }) })
      await act(async () => { await router.navigate(`${files}?folder=folder-2&path=b.txt`) })
      await waitFor(() => expect(address()).toEqual({ folder: 'folder-1', path: 'a.txt' }))
      expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('only here')
      expect(projectFoldersApi.file).not.toHaveBeenCalledWith('project-1', 'folder-2', 'b.txt')
      // Chosen by hand it is refused the same way.
      fireEvent.click(screen.getByRole('button', { name: 'Source' }))
      fireEvent.click(await screen.findByRole('option', { name: 'Docs' }))
      await waitFor(() => expect(vi.mocked(projectFoldersApi.upsertDraft).mock.calls.length).toBeGreaterThan(1))
      expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('only here')
      expect(address()).toEqual({ folder: 'folder-1', path: 'a.txt' })
    })
  })

  it('explains that switching Folder does not retarget an existing conversation', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source'), folder('folder-2', 'Docs')], total: 2, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage('/projects/project-1/files', ['folder-1'])

    fireEvent.click(await screen.findByRole('button', { name: 'Source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Docs' }))

    expect(await screen.findByRole('status')).toHaveTextContent(
      'This conversation remains pinned to its original execution context and will not switch automatically',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Docs' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Source' }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Docs' }))
    expect(await screen.findByRole('status')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Folder context notice' }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('shows an offline remote host error with last-seen context and retry', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [{
        id: 'folder-1', project_id: 'project-1', space_id: 'space-1',
        name: 'Source', kind: 'code', status: 'active', root_path: null,
      } as never], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockRejectedValue(Object.assign(new Error('host offline'), {
      code: 'host_offline',
      payload: { code: 'host_offline', detail: 'The host Laptop is offline.', host_name: 'Laptop', last_heartbeat_at: '2026-08-30T02:00:00.000Z' },
    }))
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent(/This Folder is on Laptop, which is offline \(last seen /i)
    expect(screen.getAllByText('Retry').length).toBeGreaterThan(0)
    expect(screen.queryByText('No files found')).not.toBeInTheDocument()
  })

  it('shows the owner-only remote host error without presenting an empty tree', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [{
        id: 'folder-1', project_id: 'project-1', space_id: 'space-1',
        name: 'Source', kind: 'code', status: 'active', root_path: null,
      } as never], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockRejectedValue(Object.assign(new Error('not owner'), {
      code: 'host_not_owned',
      payload: { code: 'host_not_owned', detail: "This Folder is on Alice's machine; only its owner can browse it here.", host_name: 'Alice' },
    }))
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent(/This Folder is on Alice's machine\. Only its owner can browse it here\./i)
    expect(screen.queryByText('No files found')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry Folder reads' })).not.toBeInTheDocument()
  })

  it('explains when a host daemon lost the registered location', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [{
        id: 'folder-1', project_id: 'project-1', space_id: 'space-1',
        name: 'Source', kind: 'code', status: 'active', root_path: null,
      } as never], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockRejectedValue(Object.assign(new Error('location unknown'), {
      code: 'location_unknown_on_host',
      payload: { code: 'location_unknown_on_host', detail: 'The daemon no longer knows this directory.', host_name: 'Laptop' },
    }))
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent(/The daemon on Laptop no longer knows this directory\. Run rainver-host workspace add there\./i)
    expect(screen.queryByText('No files found')).not.toBeInTheDocument()
  })

  it('labels a successful remote Folder with its owning host', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [{
        id: 'folder-1', project_id: 'project-1', space_id: 'space-1',
        name: 'Source', kind: 'code', status: 'active', root_path: null,
      } as never], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.locations).mockResolvedValue([{
      id: 'location-1', project_folder_id: 'folder-1', execution_host_id: 'host-1',
      execution_host_kind: 'remote', display_path: '/Users/alice/source', root_path: null,
      branch: null, git_head: null, dirty: false, status: 'active',
      execution_ready: false, last_seen_at: null, created_at: '', updated_at: '',
      host_name: 'Alice laptop', host_online: true, host_owner_is_me: true,
    }])
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 5 }] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage()

    expect(await screen.findByText('on Alice laptop')).toBeInTheDocument()
    expect(await screen.findByText('README.md')).toBeInTheDocument()
  })

  it('ignores a late tree response from a Folder that is no longer selected', async () => {
    const oldTree = deferred<{ name: string; path: string; type: 'dir'; children: never[] }>()
    const nextTree = deferred<{ name: string; path: string; type: 'dir'; children: { name: string; path: string; type: 'file'; size: number }[] }>()
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source'), folder('folder-2', 'Other')], total: 2, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree)
      .mockImplementationOnce(() => oldTree.promise as never)
      .mockImplementationOnce(() => nextTree.promise as never)
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage()

    const selector = await screen.findByRole('button', { name: 'Source' })
    fireEvent.click(selector)
    fireEvent.click(await screen.findByRole('option', { name: 'Other' }))
    nextTree.resolve({ name: 'other', path: '.', type: 'dir', children: [{ name: 'new.txt', path: 'new.txt', type: 'file', size: 3 }] })
    oldTree.resolve({ name: 'source', path: '.', type: 'dir', children: [] })

    expect(await screen.findByText('new.txt')).toBeInTheDocument()
    expect(screen.queryByText('source')).not.toBeInTheDocument()
  })

  it('ignores a late file response after switching Folders', async () => {
    const fileResponse = deferred<{ path: string; content: string; size: number; line_count: number }>()
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source'), folder('folder-2', 'Other')], total: 2, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 5 }],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockImplementationOnce(() => fileResponse.promise as never)

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }))
    await waitFor(() => expect(projectFoldersApi.file).toHaveBeenCalledWith('project-1', 'folder-1', 'README.md'))
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Other' }))
    fileResponse.resolve({ path: 'README.md', content: 'stale source content', size: 19, line_count: 1 })

    await waitFor(() => expect(screen.queryByText('stale source content')).not.toBeInTheDocument())
  })

  it('shows file content without waiting for revision history', async () => {
    const revisions = deferred<never[]>()
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 7 }],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: 'README.md', content: 'loaded\n', size: 7, line_count: 2 })
    vi.mocked(projectFoldersApi.fileRevisions).mockReturnValue(revisions.promise as never)

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }))
    expect(await screen.findByText('loaded')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading file' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rollback' })).not.toBeInTheDocument()

    revisions.resolve([])
    await waitFor(() => expect(projectFoldersApi.fileRevisions).toHaveBeenCalledWith('project-1', 'folder-1', 'README.md'))
  })

  it('shows a read error in the center even when a file was already open', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 5 }],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: 'README.md', content: 'existing file', size: 13, line_count: 1 })

    renderPage()

    await waitFor(() => expect(projectFoldersApi.tree).toHaveBeenCalled())
    fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }))
    expect(await screen.findByText('existing file')).toBeInTheDocument()
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.gitStatus).mockRejectedValue(Object.assign(new Error('host offline'), {
      code: 'host_offline', payload: { code: 'host_offline', detail: 'The host Laptop is offline.', host_name: 'Laptop', last_heartbeat_at: null },
    }))

    fireEvent.click(screen.getByRole('button', { name: 'Retry Folder reads' }))

    expect((await screen.findAllByText(/This Folder is on Laptop, which is offline/i)).length).toBeGreaterThan(0)
    expect(screen.queryByText('existing file')).not.toBeInTheDocument()
  })

  it('keeps the current file visible while the next file is loading', async () => {
    const nextFile = deferred<{ path: string; content: string; size: number; line_count: number }>()
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [
        { name: 'first.txt', path: 'first.txt', type: 'file', size: 6 },
        { name: 'second.txt', path: 'second.txt', type: 'file', size: 7 },
      ],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file)
      .mockResolvedValueOnce({ path: 'first.txt', content: 'first\n', size: 6, line_count: 2 })
      .mockImplementationOnce(() => nextFile.promise as never)

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /first\.txt/ }))
    expect(await screen.findByText('first')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /second\.txt/ }))

    expect(screen.getByText('first')).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading file' })).toBeInTheDocument()

    nextFile.resolve({ path: 'second.txt', content: 'second\n', size: 7, line_count: 2 })
    expect(await screen.findByText('second')).toBeInTheDocument()
    expect(screen.queryByText('first')).not.toBeInTheDocument()
  })

  it('keeps the shown file bound to its draft and history when the next file fails to load', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [
        { name: 'first.txt', path: 'first.txt', type: 'file', size: 6 },
        { name: 'second.txt', path: 'second.txt', type: 'file', size: 7 },
      ],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file)
      .mockResolvedValueOnce({ path: 'first.txt', content: 'first\n', size: 6, line_count: 2, sha256: 'a'.repeat(64), encoding: 'utf8', writable: true, line_ending_mode: 'lf' })
      .mockRejectedValueOnce(new Error('host offline'))
    vi.mocked(projectFoldersApi.draft).mockImplementation(async (_projectId, _folderId, path) => (path === 'first.txt' ? {
      id: 'draft-1', space_id: 'space-1', project_id: 'project-1', project_folder_id: 'folder-1', workspace_location_id: 'location-1', owner_user_id: 'user-1',
      target_kind: 'existing', relative_path: 'first.txt', base_exists: true, base_sha256: 'a'.repeat(64), content: 'first, drafted\n', content_sha256: 'c'.repeat(64), byte_size: 15, version: 1,
      source_encoding: 'utf8', preserve_bom: false, line_ending_mode: 'lf', created_at: '', updated_at: '', expires_at: '',
    } : null) as never)

    vi.mocked(projectFoldersApi.fileRevisions).mockResolvedValueOnce([{
      id: 'first-revision', project_folder_id: 'folder-1', workspace_location_id: 'location-1',
      path: 'first.txt', before_exists: true, after_exists: true, after_sha256: 'b'.repeat(64),
      created_at: '', expires_at: '', status: 'available',
    }])

    try {
      renderPage()
      fireEvent.click(await screen.findByRole('button', { name: /first\.txt/ }))
      expect(await screen.findByText('first, drafted')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: /second\.txt/ }))
      await waitFor(() => expect(projectFoldersApi.file).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading file' })).not.toBeInTheDocument())

      expect(screen.getByText('first, drafted')).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'first.txt' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.queryByRole('tab', { name: 'second.txt' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Discard/ })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'History' }))
      expect(await screen.findByRole('button', { name: /previous content/ })).toBeVisible()
    } finally {
      vi.mocked(projectFoldersApi.draft).mockResolvedValue(null)
    }
  })

  it.each([false, true])('reuses cached content on return (Host offline: %s)', async offline => {
    const revalidation = deferred<{ path: string; content: string; size: number; line_count: number }>()
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [
        { name: 'first.txt', path: 'first.txt', type: 'file', size: 6 },
        { name: 'second.txt', path: 'second.txt', type: 'file', size: 7 },
      ],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file)
      .mockResolvedValueOnce({ path: 'first.txt', content: 'first\n', size: 6, line_count: 2 })
      .mockResolvedValueOnce({ path: 'second.txt', content: 'second\n', size: 7, line_count: 2 })
      .mockReturnValueOnce(revalidation.promise as never)

    if (offline) {
      vi.mocked(projectFoldersApi.draft).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 'saved-draft', relative_path: 'first.txt', content: 'saved draft while offline', version: 1,
      } as never)
    }
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /first\.txt/ }))
    expect(await screen.findByText('first')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /second\.txt/ }))
    expect(await screen.findByText('second')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /first\.txt/ }))

    expect(screen.getByText('first')).toBeInTheDocument()
    expect(projectFoldersApi.file).toHaveBeenCalledTimes(3)

    if (offline) {
      revalidation.reject(new Error('Host offline'))
      expect(await screen.findByText('saved draft while offline')).toBeInTheDocument()
    } else {
      revalidation.resolve({ path: 'first.txt', content: 'first refreshed\n', size: 16, line_count: 2 })
      expect(await screen.findByText('first refreshed')).toBeInTheDocument()
    }
  })

  it.each(['double click', 'middle click', 'context menu'] as const)('reuses one preview and keeps files opened with %s', async mode => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source')], total: 1 } as never)
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [
      { name: 'first.txt', path: 'first.txt', type: 'file' }, { name: 'second.txt', path: 'second.txt', type: 'file' },
    ] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockImplementation(async (_project, _folder, path) => ({ path, content: path, size: path.length, line_count: 1 }))
    renderPage()
    const first = await screen.findByRole('button', { name: 'first.txt' })
    fireEvent.click(first)
    expect(await screen.findByRole('tab', { name: 'first.txt' })).toHaveAttribute('data-preview', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'second.txt' }))
    expect(await screen.findByRole('tab', { name: 'second.txt' })).toHaveAttribute('data-preview', 'true')
    expect(screen.queryByRole('tab', { name: 'first.txt' })).not.toBeInTheDocument()
    if (mode === 'double click') fireEvent.doubleClick(first)
    else if (mode === 'middle click') fireEvent(first, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
    else {
      fireEvent.contextMenu(first, { clientX: 20, clientY: 30 })
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Open in new tab' }))
    }
    expect(await screen.findByRole('tab', { name: 'first.txt' })).toHaveAttribute('data-preview', 'false')
    expect(screen.getByRole('tab', { name: 'second.txt' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'second.txt' }))
    fireEvent.doubleClick(screen.getByRole('tab', { name: 'second.txt' }))
    expect(screen.getByRole('tab', { name: 'second.txt' })).toHaveAttribute('data-preview', 'false')
  })

  it('keeps multiple file tabs, switches them, and closes back to an empty editor', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source')], total: 1 } as never)
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [
      { name: 'first.txt', path: 'first.txt', type: 'file' }, { name: 'second.txt', path: 'second.txt', type: 'file' },
    ] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockImplementation(async (_project, _folder, path) => ({ path, content: path, size: path.length, line_count: 1 }))
    renderPage()
    fireEvent.doubleClick(await screen.findByRole('button', { name: 'first.txt' }))
    expect(await screen.findByRole('textbox', { name: 'File content' })).toHaveTextContent('first.txt')
    fireEvent.click(screen.getByRole('button', { name: 'second.txt' }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('second.txt'))
    expect(screen.getAllByRole('tab', { name: /\.txt/ })).toHaveLength(2)
    fireEvent.click(screen.getByRole('tab', { name: 'first.txt' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'first.txt' })).toHaveAttribute('aria-selected', 'true'))
    fireEvent.click(screen.getByTitle('Close first.txt'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'second.txt' })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.queryByRole('tab', { name: 'first.txt' })).not.toBeInTheDocument()
    fireEvent.doubleClick(screen.getByRole('button', { name: 'first.txt' }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('first.txt'))
    fireEvent.click(screen.getByTitle('Close second.txt'))
    expect(screen.queryByRole('tab', { name: 'second.txt' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('first.txt')
    fireEvent.click(screen.getByTitle('Close first.txt'))
    expect(screen.queryByRole('tablist', { name: 'Open files' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'File content' })).not.toBeInTheDocument()
  })

  describe('on a phone, edits kept behind the list', () => {
    const files = '/projects/project-1/files'
    async function editThenList(entry = `${files}?folder=folder-1`) {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('width < 48rem'), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
      vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source'), folder('folder-2', 'Docs')], total: 2, limit: 200, offset: 0 })
      vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [{ name: 'a.txt', path: 'a.txt', type: 'file' }, { name: 'b.txt', path: 'b.txt', type: 'file' }] })
      vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
      vi.mocked(projectFoldersApi.file).mockImplementation(async (_project, _folder, path) => ({ path, content: `text of ${path}`, size: 5, line_count: 1, encoding: 'utf8', writable: true, sha256: 'a'.repeat(64), line_ending_mode: 'lf' }))
      const router = createMemoryRouter([{ path: '/projects/:projectId/files', element: <ProjectFolderConversationProvider projectId="project-1"><ProjectFilesPage /></ProjectFolderConversationProvider> }, { path: '*', element: <h1>Materials</h1> }],
        { initialEntries: ['/materials', entry], initialIndex: 1 })
      const view = render(<ThemeProvider><RouterProvider router={router} /></ThemeProvider>)
      if (!entry.includes('path=')) fireEvent.click(await screen.findByRole('button', { name: 'a.txt' }))
      const textbox = await screen.findByRole('textbox', { name: 'File content' })
      await waitFor(() => expect(textbox).toHaveAttribute('contenteditable', 'true'))
      const editor = EditorView.findFromDOM(textbox.closest('.cm-editor')!)!
      act(() => { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'only here' } }) })
      const back = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Back to the file list' }))
        await waitFor(() => expect(screen.getByTestId('files-content')).toHaveClass('max-md:hidden'))
      }
      return { router, view, back, address: () => Object.fromEntries(new URLSearchParams(router.state.location.search)) }
    }
    const stillListed = () => {
      expect(screen.getByTestId('files-content')).toHaveClass('max-md:hidden')
      expect(screen.getByTestId('files-sidebar')).not.toHaveClass('max-md:hidden')
      expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('only here')
    }
    afterEach(() => { vi.mocked(projectFoldersApi.upsertDraft).mockReset(); vi.unstubAllGlobals() })

    it.each([`${files}?folder=folder-1`, `${files}?folder=folder-1&path=a.txt&line=1`])('that cannot be saved leave the list in the address, whatever was asked for next (%s)', async entry => {
      vi.mocked(projectFoldersApi.upsertDraft).mockRejectedValue(new Error('offline'))
      const { router, view, back, address } = await editThenList(entry)
      await back()
      const refused = async (ask: () => unknown) => {
        const calls = vi.mocked(projectFoldersApi.upsertDraft).mock.calls.length
        await act(async () => { await ask() })
        await waitFor(() => expect(vi.mocked(projectFoldersApi.upsertDraft).mock.calls.length).toBeGreaterThan(calls))
        await waitFor(() => expect(address()).toEqual({ folder: 'folder-1' }))
        stillListed()
      }
      await refused(() => fireEvent.click(screen.getByRole('button', { name: 'b.txt' })))
      await refused(async () => { fireEvent.click(screen.getByRole('button', { name: 'Source' })); fireEvent.click(await screen.findByRole('option', { name: 'Docs' })) })
      await refused(() => router.navigate(`${files}?folder=folder-1&path=b.txt&line=3`))
      await refused(() => router.navigate(`${files}?folder=folder-2&path=b.txt`))
      // An unavailable Folder in the address is put right the same way.
      await act(async () => { await router.navigate(`${files}?folder=gone&path=x.txt`) })
      await waitFor(() => expect(address()).toEqual({ folder: 'folder-1' }))
      stillListed()
      expect(vi.mocked(projectFoldersApi.file).mock.calls.map(call => call[2])).toEqual(['a.txt'])
      // The file itself is still a tap away, edits and all.
      fireEvent.click(screen.getByRole('button', { name: 'a.txt' }))
      await waitFor(() => expect(screen.getByTestId('files-content')).not.toHaveClass('max-md:hidden'))
      expect(address()).toEqual({ folder: 'folder-1', path: 'a.txt', fileView: '1' })
      expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('only here')
      await back()
      // What a reload finds is the list, with no file opened over it.
      const url = router.state.location.pathname + router.state.location.search
      view.unmount()
      vi.mocked(projectFoldersApi.file).mockClear()
      renderPage(url)
      await screen.findByRole('button', { name: 'b.txt' })
      expect(screen.getByTestId('files-content')).toHaveClass('max-md:hidden')
      expect(projectFoldersApi.file).not.toHaveBeenCalled()
    })

    it('that finish saving to the Folder after Back do not put the file in the list’s address', async () => {
      const text = 'only here'
      const draft = { id: 'd', space_id: 'space-1', project_id: 'project-1', project_folder_id: 'folder-1', workspace_location_id: 'l', owner_user_id: 'u', target_kind: 'existing' as const, relative_path: 'a.txt', base_exists: true, base_sha256: 'a'.repeat(64),
        content: text, content_sha256: await sha256Utf8(text), byte_size: 9, version: 1, source_encoding: 'utf8' as const, preserve_bom: false, line_ending_mode: 'lf' as const, created_at: '', updated_at: '', expires_at: '' }
      const saving = deferred<never>()
      vi.mocked(projectFoldersApi.upsertDraft).mockResolvedValue(draft)
      vi.mocked(projectFoldersApi.saveDraft).mockReturnValue(saving.promise)
      const { back, address } = await editThenList()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save to Folder' })).toBeEnabled(), { timeout: 4000 })
      fireEvent.click(screen.getByRole('button', { name: 'Save to Folder' }))
      await waitFor(() => expect(projectFoldersApi.saveDraft).toHaveBeenCalled())
      await back()
      await act(async () => { saving.resolve({ file: { path: 'a.txt', content: text, size: 9, line_count: 1, sha256: 'c'.repeat(64), encoding: 'utf8', writable: true }, draft_deleted: true, newer_draft_retained: false,
        revision: { id: 'r', project_folder_id: 'folder-1', workspace_location_id: 'l', path: 'a.txt', before_exists: true, after_exists: true, after_sha256: 'c'.repeat(64), created_at: '', expires_at: '', status: 'available' } } as never) })
      await waitFor(() => expect(screen.getByRole('button', { name: 'b.txt' })).toBeInTheDocument())
      expect(address()).toEqual({ folder: 'folder-1' })
      stillListed()
    })
  })

  it('preserves and pins edits made while the next preview is loading if draft save fails', async () => {
    const pendingFile = deferred<FileContent>()
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source')], total: 1 } as never)
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [
      { name: 'first.txt', path: 'first.txt', type: 'file' }, { name: 'second.txt', path: 'second.txt', type: 'file' },
    ] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file)
      .mockResolvedValueOnce({ path: 'first.txt', content: 'original', size: 8, line_count: 1, writable: true, encoding: 'utf8', sha256: 'a'.repeat(64), line_ending_mode: 'lf' })
      .mockReturnValueOnce(pendingFile.promise)
    vi.mocked(projectFoldersApi.upsertDraft).mockRejectedValue(new Error('offline'))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'first.txt' }))
    const textbox = await screen.findByRole('textbox', { name: 'File content' })
    await waitFor(() => expect(textbox).toHaveAttribute('contenteditable', 'true'))
    fireEvent.click(screen.getByRole('button', { name: 'second.txt' }))
    const editor = EditorView.findFromDOM(textbox.closest('.cm-editor')!)!
    act(() => { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'keep this edit' } }) })
    await act(async () => { pendingFile.resolve({ path: 'second.txt', content: 'second', size: 6, line_count: 1 }) })
    await waitFor(() => expect(projectFoldersApi.upsertDraft).toHaveBeenCalled())
    expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('keep this edit')
    expect(screen.getByRole('tab', { name: 'first.txt' })).toHaveAttribute('data-preview', 'false')
    expect(screen.queryByRole('tab', { name: 'second.txt' })).not.toBeInTheDocument()
  })

  it('keeps a dirty tab open when its recovery draft cannot be acknowledged', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('folder-1', 'Source')], total: 1 } as never)
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [{ name: 'first.txt', path: 'first.txt', type: 'file' }] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: 'first.txt', content: 'original', size: 8, line_count: 1, writable: true, encoding: 'utf8', sha256: 'a'.repeat(64), line_ending_mode: 'lf' })
    vi.mocked(projectFoldersApi.upsertDraft).mockRejectedValue(new Error('offline'))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'first.txt' }))
    const textbox = await screen.findByRole('textbox', { name: 'File content' })
    await waitFor(() => expect(textbox).toHaveAttribute('contenteditable', 'true'))
    const editor = EditorView.findFromDOM(textbox.closest('.cm-editor')!)!
    act(() => { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'unsaved changes' } }) })
    expect(screen.getByRole('tab', { name: 'first.txt' })).toHaveAttribute('data-preview', 'false')
    fireEvent.click(screen.getByTitle('Close first.txt'))
    await waitFor(() => expect(projectFoldersApi.upsertDraft).toHaveBeenCalled())
    expect(screen.getByRole('tab', { name: 'first.txt' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'File content' })).toHaveTextContent('unsaved changes')
  })

  it('uses No files found only for a successful empty tree', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })

    renderPage()

    expect(await screen.findByText('No files found')).toBeInTheDocument()
  })

  it('ignores every loader response from a superseded Retry generation', async () => {
    const firstTree = deferred<unknown>()
    const secondTree = deferred<unknown>()
    const firstStatus = deferred<unknown>()
    const secondStatus = deferred<unknown>()
    const firstLocations = deferred<unknown>()
    const secondLocations = deferred<unknown>()
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree)
      .mockImplementationOnce(() => firstTree.promise as never)
      .mockImplementationOnce(() => secondTree.promise as never)
    vi.mocked(projectFoldersApi.gitStatus)
      .mockImplementationOnce(() => firstStatus.promise as never)
      .mockImplementationOnce(() => secondStatus.promise as never)
    vi.mocked(projectFoldersApi.locations)
      .mockImplementationOnce(() => firstLocations.promise as never)
      .mockImplementationOnce(() => secondLocations.promise as never)

    renderPage()
    await waitFor(() => expect(projectFoldersApi.tree).toHaveBeenCalledTimes(1))

    firstTree.resolve({ name: 'source', path: '.', type: 'dir', children: [{ name: 'old.txt', path: 'old.txt', type: 'file', size: 3 }] })
    firstStatus.resolve({ is_repo: true, branch: 'old-branch', files: [] })
    firstLocations.resolve([{
      id: 'location-1', project_folder_id: 'folder-1', execution_host_id: 'host-1',
      execution_host_kind: 'remote', display_path: '/Users/alice/old', root_path: null,
      branch: null, git_head: null, dirty: false, status: 'active',
      execution_ready: false, last_seen_at: null, created_at: '', updated_at: '',
      host_name: 'Old laptop', host_online: true, host_owner_is_me: true,
    }])
    expect(await screen.findByText('old.txt')).toBeInTheDocument()
    expect(await screen.findByText('old-branch')).toBeInTheDocument()
    expect(await screen.findByText('on Old laptop')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry Folder reads' }))
    expect(screen.queryByText('old.txt')).not.toBeInTheDocument()
    expect(screen.queryByText('old-branch')).not.toBeInTheDocument()
    expect(screen.queryByText('on Old laptop')).not.toBeInTheDocument()

    secondTree.resolve({ name: 'source', path: '.', type: 'dir', children: [{ name: 'new.txt', path: 'new.txt', type: 'file', size: 3 }] })
    secondStatus.resolve({ is_repo: true, branch: 'new-branch', files: [] })
    secondLocations.resolve([{
      id: 'location-2', project_folder_id: 'folder-1', execution_host_id: 'host-2',
      execution_host_kind: 'remote', display_path: '/Users/alice/new', root_path: null,
      branch: null, git_head: null, dirty: false, status: 'active',
      execution_ready: false, last_seen_at: null, created_at: '', updated_at: '',
      host_name: 'New laptop', host_online: true, host_owner_is_me: true,
    }])
    expect(await screen.findByText('new.txt')).toBeInTheDocument()
    expect(await screen.findByText('new-branch')).toBeInTheDocument()
    expect(await screen.findByText('on New laptop')).toBeInTheDocument()
    expect(screen.queryByText('old.txt')).not.toBeInTheDocument()
    expect(screen.queryByText('old-branch')).not.toBeInTheDocument()
    expect(screen.queryByText('on Old laptop')).not.toBeInTheDocument()
  })

  it('opens a new file in the always-editable CodeMirror surface', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    const savedDraft = {
      id: 'draft-1', space_id: 'space-1', project_id: 'project-1', project_folder_id: 'folder-1',
      workspace_location_id: 'location-1', owner_user_id: 'user-1', target_kind: 'new' as const,
      relative_path: 'notes/today.md', base_exists: false, base_sha256: null,
      content: '# Today\n', content_sha256: 'b'.repeat(64), byte_size: 8, version: 1,
      source_encoding: 'utf8' as const, preserve_bom: false, line_ending_mode: 'lf' as const,
      created_at: '', updated_at: '', expires_at: '',
    }
    vi.mocked(projectFoldersApi.upsertDraft).mockResolvedValue(savedDraft)
    vi.mocked(projectFoldersApi.saveDraft).mockResolvedValue({
      file: { path: 'notes/today.md', content: '# Today\n', size: 8, line_count: 2, sha256: 'a'.repeat(64), encoding: 'utf8', writable: true },
      revision: { id: 'revision-1', project_folder_id: 'folder-1', workspace_location_id: 'location-1', path: 'notes/today.md', before_exists: false, after_exists: true, after_sha256: 'a'.repeat(64), created_at: '', expires_at: '', status: 'available' },
      draft_deleted: true, newer_draft_retained: false,
    })

    renderPage()

    // "New File" renders with the selected Folder, one commit before the
    // Folder's effect resets the centre view and starts its reads; a click in
    // between is undone by that reset. Wait until the reads have started.
    const newFile = await screen.findByRole('button', { name: 'New File' })
    await waitFor(() => expect(projectFoldersApi.tree).toHaveBeenCalled())
    fireEvent.click(newFile)
    fireEvent.change(screen.getByRole('textbox', { name: 'File path' }), { target: { value: 'notes/today.md' } })
    expect(screen.getByRole('textbox', { name: 'File content' })).toHaveAttribute('contenteditable', 'true')
    expect(screen.queryByRole('button', { name: 'Save directly' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save to Folder' })).toBeDisabled()
  })

  /** The editor is keyed on the file it renders. Keyed on the pending
   *  selection, it remounted against the file still on screen and pinned its
   *  path state to it — every later draft and attachment then named the wrong
   *  file. */
  it('binds the editor to the file it shows, not to the one still loading', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [
        { name: 'a.txt', path: 'a.txt', type: 'file', size: 3 },
        { name: 'b.txt', path: 'b.txt', type: 'file', size: 3 },
      ],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    const second = deferred<FileContent>()
    vi.mocked(projectFoldersApi.file)
      .mockResolvedValueOnce({ path: 'a.txt', content: 'aa\n', size: 3, line_count: 2, sha256: 'a'.repeat(64), encoding: 'utf8', writable: true })
      .mockReturnValueOnce(second.promise as never)

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /a\.txt/ }))
    await waitFor(() => expect(screen.getByRole('group', { name: 'File path' })).toHaveTextContent('a.txt'))
    expect(screen.queryByRole('textbox', { name: 'File path' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /b\.txt/ }))
    expect(screen.getByRole('group', { name: 'File path' })).toHaveTextContent('a.txt')

    second.resolve({ path: 'b.txt', content: 'bb\n', size: 3, line_count: 2, sha256: 'b'.repeat(64), encoding: 'utf8', writable: true })
    await waitFor(() => expect(screen.getByRole('group', { name: 'File path' })).toHaveTextContent('b.txt'))
  })

  /** The message freezes the decoded body, so the attachment must describe
   *  that body. A BOM-marked file's bytes on disk are three longer and hash
   *  differently, and admission rejected every one of them. */
  it('attaches a BOM-marked file by its decoded body, not by its bytes on disk', async () => {
    const body = 'hello\n'
    const diskSha = 'd'.repeat(64)
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({
      name: 'source', path: '.', type: 'dir', children: [{ name: 'notes.md', path: 'notes.md', type: 'file', size: 9 }],
    })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({
      path: 'notes.md', content: body, size: 9, line_count: 2, sha256: diskSha,
      encoding: 'utf8', has_bom: true, writable: true, line_ending_mode: 'lf',
    })
    vi.mocked(projectFoldersApi.locations).mockResolvedValue([{
      id: 'location-1', project_folder_id: 'folder-1', execution_host_id: 'host-1',
      execution_host_kind: 'server', display_path: '/managed/source', root_path: '/managed/source',
      branch: null, git_head: null, dirty: false, status: 'active',
      execution_ready: true, last_seen_at: null, created_at: '', updated_at: '',
      host_name: 'Server', host_online: true, host_owner_is_me: true,
    }] as never)

    let attachment: CurrentFileAttachment | null = null
    renderPage('/projects/project-1/files', undefined, next => { attachment = next })

    fireEvent.click(await screen.findByRole('button', { name: /notes\.md/ }))
    await waitFor(() => expect(attachment?.relativePath).toBe('notes.md'))

    let part: Awaited<ReturnType<CurrentFileAttachment['flushForSend']>> = null
    await act(async () => { part = await attachment!.flushForSend() })

    expect(part).toMatchObject({
      kind: 'input_resource', source_state: 'saved', relative_path: 'notes.md',
      byte_size: new TextEncoder().encode(body).byteLength,
      sha256: await sha256Utf8(body),
    })
    expect((part as { sha256?: string } | null)?.sha256).not.toBe(diskSha)
  })

  it('keeps editing active and offers History with Restore as draft instead of rollback', async () => {
    const originalHash = 'a'.repeat(64)
    const revision = { id: 'revision-1', project_folder_id: 'folder-1', workspace_location_id: 'location-1', path: 'README.md', before_exists: true, after_exists: true, after_sha256: 'b'.repeat(64), created_at: '', expires_at: '', status: 'available' as const }
    vi.mocked(projectFoldersApi.list).mockResolvedValue({
      items: [folder('folder-1', 'Source')], total: 1, limit: 200, offset: 0,
    })
    vi.mocked(projectFoldersApi.tree).mockResolvedValue({ name: 'source', path: '.', type: 'dir', children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 8 }] })
    vi.mocked(projectFoldersApi.gitStatus).mockResolvedValue({ is_repo: false, branch: null, files: [], truncated: false })
    vi.mocked(projectFoldersApi.file).mockResolvedValue({ path: 'README.md', content: 'before\n', size: 7, line_count: 2, sha256: originalHash, encoding: 'utf8', writable: true, line_ending_mode: 'lf' })
    vi.mocked(projectFoldersApi.fileRevisions).mockResolvedValue([revision])
    let rejectPreview!: (error: Error) => void
    vi.mocked(projectFoldersApi.previewRevision)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPreview = reject }))
      .mockResolvedValue({ revision, content: 'before\n' })
    vi.mocked(projectFoldersApi.restoreRevisionAsDraft).mockResolvedValue({
      id: 'draft-1', space_id: 'space-1', project_id: 'project-1', project_folder_id: 'folder-1', workspace_location_id: 'location-1', owner_user_id: 'user-1',
      target_kind: 'existing', relative_path: 'README.md', base_exists: true, base_sha256: originalHash, content: 'before\n', content_sha256: 'c'.repeat(64), byte_size: 7, version: 1,
      source_encoding: 'utf8', preserve_bom: false, line_ending_mode: 'lf', created_at: '', updated_at: '', expires_at: '',
    })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }))
    expect(await screen.findByText('before')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'File content' })).toHaveAttribute('contenteditable', 'true')
    expect(screen.queryByRole('button', { name: 'Rollback' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    fireEvent.click(await screen.findByRole('button', { name: /previous content/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await act(async () => rejectPreview(new Error('obsolete revision preview')))
    expect((await import('sonner')).toast.error).not.toHaveBeenCalledWith('obsolete revision preview')
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    fireEvent.click(await screen.findByRole('button', { name: /previous content/ }))
    expect(await screen.findByText('Restore as draft')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Restore as draft' }))
    await waitFor(() => expect(projectFoldersApi.restoreRevisionAsDraft).toHaveBeenCalledWith('project-1', 'folder-1', 'revision-1'))
  })
})
