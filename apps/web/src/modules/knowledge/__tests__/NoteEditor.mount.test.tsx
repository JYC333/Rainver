import { clearTabResidue } from '../../../lib/sessionResidue'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, within, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { toast } from 'sonner'

vi.mock('sonner', () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }))

vi.mock('../../../contexts/AuthContext', () => ({ useCurrentUserId: () => 'user-1' }))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    spaces: [],
    personalSpaceId: 'personal-1',
    activeSpaceId: 'personal-1',
    activeSpaceName: 'My Personal',
    userId: 'user-1',
    preferredSpaceId: 'personal-1',
  }),
}))

vi.mock('../../../api/noteMetadata', () => ({
  noteMetadataApi: {
    get: vi.fn().mockResolvedValue({ type_id: null, revision: 0, values: {}, tags: [], can_edit: true,
      can_manage_grants: false, grants: [] }),
    types: vi.fn().mockResolvedValue({ items: [], can_manage: false }),
  },
}))

vi.mock('../../../api/client', () => {
  const emptyPage = { items: [], total: 0, limit: 100, offset: 0 }
  return {
    focusAreasApi: { list: vi.fn().mockResolvedValue([]), setForObject: vi.fn().mockResolvedValue(undefined) },
    ApiRequestError: class ApiRequestError extends Error { status = 0 },
    notesApi: {
      mine: vi.fn(),
      personalGraph: vi.fn(),
      citations: vi.fn().mockResolvedValue({ incoming: [], outgoing: [] }),
      get: vi.fn(),
      head: vi.fn(),
      list: vi.fn().mockResolvedValue(emptyPage),
      updateReceipt: vi.fn(),
      links: vi.fn().mockResolvedValue([]),
      backlinks: vi.fn().mockResolvedValue([]),
      blockBacklinks: vi.fn().mockResolvedValue([]),
      shares: vi.fn().mockResolvedValue([]),
      revokeShare: vi.fn(),
      revisions: vi.fn().mockResolvedValue([]),
      rollback: vi.fn(),
      createLink: vi.fn(),
      deleteLink: vi.fn(),
      promote: vi.fn(),
    },
    knowledgeApi: {
      list: vi.fn().mockResolvedValue(emptyPage),
      search: vi.fn().mockResolvedValue({ items: [] }),
    },
    inquiryApi: { raiseFromNote: vi.fn() },
  }
})

/** Off: the editor holds nothing. On: it shows and hands back the document it was given, as the real one does. */
const documents = vi.hoisted(() => ({ kept: false }))
vi.mock('../../../components/editor', async () => {
  const React = await import('react')
  const real = await vi.importActual<typeof import('../../../components/editor/document')>('../../../components/editor/document')
  return {
    RichTextEditor: React.forwardRef(function MockRichTextEditor(
      props: { initialContent: Record<string, unknown> },
      ref: React.ForwardedRef<{ getSnapshot: () => Record<string, unknown>; focus: () => void }>,
    ) {
      React.useImperativeHandle(ref, () => ({ getSnapshot: () => documents.kept ? { ...real.richTextSnapshotFromDocument(props.initialContent as never) } : {}, focus: vi.fn() }))
      return React.createElement('div', { 'data-testid': 'rich-text-editor', className: 'rich-text-editor-surface' },
        React.createElement('p', null, 'A selected question?'),
        documents.kept && React.createElement('p', null, [...JSON.stringify(props.initialContent).matchAll(/"text":"([^"]*)"/g)].map(found => found[1]).join(' ')),
        React.createElement('div', { contentEditable: false }, 'Another note’s live excerpt'))
    }),
    emptyRichTextDocument: vi.fn(() => ({ type: 'doc', content: [] })),
    normalizeNoteDocument: vi.fn((note: never) => documents.kept ? real.normalizeNoteDocument(note) : { type: 'doc', content: [] }),
    richTextSnapshotFromDocument: vi.fn((document: never) => documents.kept ? real.richTextSnapshotFromDocument(document) : {}),
    HistoryChip: () => React.createElement('button', { type: 'button' }, 'History'),
    AiEditBanner: () => React.createElement('div'),
    NoteRevisionHistory: () => React.createElement('div'),
  }
})

import { setSpaceContext } from '../../../api/transport'
import NoteEditor from '../NoteEditor'
import { ApiRequestError, inquiryApi, focusAreasApi, notesApi } from '../../../api/client'
import { publishNoteChanged } from '../../../core/noteEvents'
import type { Note } from '../../../types/api'

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-1',
    space_id: 'personal-1',
    title: 'Portable note',
    excerpt: null,
    status: 'active',
    content_format: 'prosemirror_json',
    content_json: { type: 'doc', content: [] },
    content_schema_version: 1,
    plain_text: null,
    primary_project_id: null,
    current_user_can_classify: true,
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

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(notesApi.mine).mockReset().mockResolvedValue({ items: [], has_more: false })
  vi.mocked(notesApi.get).mockReset()
  vi.mocked(notesApi.head).mockReset().mockRejectedValue(new Error('No head read expected'))
  vi.mocked(notesApi.updateReceipt).mockReset()
  setSpaceContext('personal-1')
  sessionStorage.clear()
  localStorage.removeItem('note-properties/user-1/note-1')
  vi.mocked(focusAreasApi.list).mockResolvedValue([])
})

/**
 * The editor takes its note and callback as props. Do not read `useParams()`
 * or `useOutletContext()` here: that pins it to one route. Mounting it with
 * neither a matched route nor an Outlet is the check.
 */
describe('NoteEditor is route-agnostic', () => {
  it('files the open note from its editor and shows its current Domain', async () => {
    vi.mocked(notesApi.get).mockResolvedValue(makeNote({ focus_area_id: 'domain-1' }))
    vi.mocked(focusAreasApi.list).mockResolvedValue([
      { id: 'domain-1', name: 'Work', archived_at: null },
      { id: 'domain-2', name: 'Health', archived_at: null },
    ] as never)
    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-1" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )

    const expand = await screen.findByRole('button', { name: 'Expand properties' })
    expect(screen.queryByRole('button', { name: 'Domain' })).not.toBeInTheDocument()
    fireEvent.click(expand)
    const selector = await screen.findByRole('button', { name: 'Domain' })
    await waitFor(() => expect(selector).toHaveTextContent('Work'))
    fireEvent.click(selector)
    fireEvent.click(screen.getByRole('option', { name: 'Health' }))
    await waitFor(() => expect(focusAreasApi.setForObject).toHaveBeenCalledWith('note-1', 'domain-2'))
    expect(selector).toHaveTextContent('Health')
  })

  it('does not offer classification of another person’s note', async () => {
    vi.mocked(notesApi.get).mockResolvedValue(makeNote({ current_user_can_classify: false, focus_area_id: 'domain-1' }))
    vi.mocked(focusAreasApi.list).mockResolvedValue([{ id: 'domain-1', name: 'Work', archived_at: null }] as never)
    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-1" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Expand properties' }))
    expect(await screen.findByText('Work')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Domain' })).not.toBeInTheDocument()
    expect(focusAreasApi.setForObject).not.toHaveBeenCalled()
  })
  it('renders from props with no route params and no Outlet context', async () => {
    vi.mocked(notesApi.get).mockResolvedValue(makeNote())
    const onNoteResolved = vi.fn()

    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-1" onNoteResolved={onNoteResolved} />
      </MemoryRouter>,
    )

    expect(await screen.findByDisplayValue('Portable note')).toBeInTheDocument()
    expect(notesApi.get).toHaveBeenCalledWith('note-1', { spaceId: 'personal-1', editor: 'project' })
    await waitFor(() => expect(onNoteResolved).toHaveBeenCalledWith(expect.objectContaining({ id: 'note-1' })))
  })

  it('follows the noteId prop when the surface switches notes', async () => {
    vi.mocked(notesApi.get).mockImplementation(async id => makeNote({ id, title: `Note ${id}` }))

    const { rerender } = render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-a" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )
    expect(await screen.findByDisplayValue('Note note-a')).toBeInTheDocument()

    rerender(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-b" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )
    expect(await screen.findByDisplayValue('Note note-b')).toBeInTheDocument()
  })
})

/**
 * The open note has to show a capture that was written into it from the
 * composer, without the user reloading and without the editor polling for it.
 */
describe('NoteEditor link target search', () => {
  it('stops saying Searching… once the search was cleared before it answered', async () => {
    vi.mocked(notesApi.get).mockResolvedValue(makeNote())
    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-1" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )
    await screen.findByDisplayValue('Portable note')
    fireEvent.click(screen.getByRole('button', { name: /Links/ }))
    // Kind: Source (a searched kind).
    fireEvent.click(screen.getByRole('button', { name: 'Note' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Source' }))
    const search = await screen.findByLabelText('Search sources')

    fireEvent.change(search, { target: { value: 'a' } })
    expect(screen.getByText('Searching…')).toBeInTheDocument()
    // Cleared before the debounced request went out: there is nothing being
    // searched for, and the placeholder has to say so again.
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getByText('Type to search')).toBeInTheDocument()
    expect(screen.queryByText('Searching…')).not.toBeInTheDocument()
  })
})

describe('NoteEditor picks up an external write', () => {
  it('re-reads the note it is showing when that note is announced as changed', async () => {
    vi.mocked(notesApi.get)
      .mockResolvedValueOnce(makeNote())
      .mockResolvedValueOnce(makeNote({ title: 'Portable note (+ capture)', version: 2 }))

    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-1" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )
    expect(await screen.findByDisplayValue('Portable note')).toBeInTheDocument()

    publishNoteChanged({ noteId: 'note-1', projectId: null, reason: 'capture' })

    expect(await screen.findByDisplayValue('Portable note (+ capture)')).toBeInTheDocument()
  })

  it('removes the displayed note when revalidation confirms access was revoked', async () => {
    vi.mocked(notesApi.get)
      .mockResolvedValueOnce(makeNote())
      .mockRejectedValueOnce(Object.assign(new ApiRequestError('Forbidden', 403), { status: 403 }))

    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-1" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )
    await screen.findByDisplayValue('Portable note')
    publishNoteChanged({ noteId: 'note-1', projectId: null, reason: 'capture' })
    await waitFor(() => expect(screen.queryByDisplayValue('Portable note')).toBeNull())
  })

  it('ignores a write to some other note, so one capture refetches one editor', async () => {
    vi.mocked(notesApi.get).mockResolvedValue(makeNote())

    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId="note-1" onNoteResolved={vi.fn()} />
      </MemoryRouter>,
    )
    await screen.findByDisplayValue('Portable note')
    expect(notesApi.get).toHaveBeenCalledTimes(1)

    publishNoteChanged({ noteId: 'note-2', projectId: null, reason: 'capture' })

    await waitFor(() => expect(notesApi.get).toHaveBeenCalledTimes(1))
  })
})

describe('NoteEditor keeps one save and one note in flight', () => {
  const receipt = (version: number) => ({ id: 'note-1', space_id: 'personal-1', version, project_ids: [] })

  function renderEditor(noteId: string) {
    return (
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NoteEditor noteId={noteId} onNoteResolved={vi.fn()} />
      </MemoryRouter>
    )
  }

  it('restores an omitted blank title and explains it only after a successful retry', async () => {
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote()).mockResolvedValue(makeNote({ version: 2 }))
    vi.mocked(notesApi.updateReceipt).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(receipt(2))
    render(renderEditor('note-1'))
    const title = await screen.findByDisplayValue('Portable note')
    fireEvent.change(title, { target: { value: '   ' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(vi.mocked(notesApi.updateReceipt).mock.calls[0][1]).not.toHaveProperty('title')
    expect(title).toHaveValue('   ')
    expect(toast.info).not.toHaveBeenCalled()
    fireEvent.click(retry)
    await waitFor(() => expect(title).toHaveValue('Portable note'))
    expect(toast.info).toHaveBeenCalledOnce()
    expect(sessionStorage.getItem(draftStorage)).toBeNull()
  })

  it('keeps a newer title when a blank-title save finishes', async () => {
    let finish!: () => void
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote()).mockResolvedValue(makeNote({ version: 2 }))
    vi.mocked(notesApi.updateReceipt).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(receipt(2)) }))
    render(renderEditor('note-1'))
    const title = await screen.findByDisplayValue('Portable note')
    fireEvent.change(title, { target: { value: '' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await waitFor(() => expect(finish).toBeDefined())
    fireEvent.change(title, { target: { value: 'New title' } })
    await act(async () => finish())
    expect(title).toHaveValue('New title')
    expect(toast.info).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(draftStorage)).toContain('New title')
  })

  it('sends a save made while another is in flight after it, on the version it produced', async () => {
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote())
      .mockResolvedValueOnce(makeNote({ title: 'First', version: 2 }))
      .mockResolvedValueOnce(makeNote({ title: 'Second', version: 3 }))
    let finishFirst = () => {}
    vi.mocked(notesApi.updateReceipt)
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = () => resolve(receipt(2)) }))
      .mockResolvedValueOnce(receipt(3))
    render(renderEditor('note-1'))
    const title = await screen.findByDisplayValue('Portable note')

    fireEvent.change(title, { target: { value: 'First' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await waitFor(() => expect(notesApi.updateReceipt).toHaveBeenCalledTimes(1))
    fireEvent.change(title, { target: { value: 'Second' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(notesApi.updateReceipt).toHaveBeenLastCalledWith('note-1', expect.objectContaining({ title: 'First', expect_version: 1 }), expect.any(String), { spaceId: 'personal-1' })

    finishFirst()
    await waitFor(() => expect(notesApi.updateReceipt).toHaveBeenCalledTimes(2))
    expect(notesApi.updateReceipt).toHaveBeenLastCalledWith('note-1', expect.objectContaining({ title: 'Second', expect_version: 2 }), expect.any(String), { spaceId: 'personal-1' })
  })

  it('reuses a failed save key only for explicit retry of the same snapshot; changed input gets a new key',async()=>{
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote())
      .mockResolvedValueOnce(makeNote({ title: 'Retried', version: 2 }))
      .mockResolvedValueOnce(makeNote({ title: 'Changed', version: 3 }))
    vi.mocked(notesApi.updateReceipt).mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(receipt(2)).mockResolvedValueOnce(receipt(3))
    render(renderEditor('note-1'))
    const title=await screen.findByDisplayValue('Portable note')
    fireEvent.change(title,{target:{value:'Retried'}});fireEvent.keyDown(document,{key:'s',ctrlKey:true})
    const retry=await screen.findByRole('button',{name:'Retry'})
    expect(notesApi.updateReceipt).toHaveBeenCalledTimes(1)
    fireEvent.click(retry);await waitFor(()=>expect(notesApi.updateReceipt).toHaveBeenCalledTimes(2))
    expect(vi.mocked(notesApi.updateReceipt).mock.calls[1][2]).toBe(vi.mocked(notesApi.updateReceipt).mock.calls[0][2])
    fireEvent.change(title,{target:{value:'Changed'}});fireEvent.keyDown(document,{key:'s',ctrlKey:true})
    await waitFor(()=>expect(notesApi.updateReceipt).toHaveBeenCalledTimes(3))
    expect(vi.mocked(notesApi.updateReceipt).mock.calls[2][2]).not.toBe(vi.mocked(notesApi.updateReceipt).mock.calls[1][2])
  })
  it('replaces a rejected snapshot after reload while keeping its original version', async () => {
    vi.mocked(notesApi.get).mockResolvedValue(makeNote())
    vi.mocked(notesApi.updateReceipt)
      .mockRejectedValueOnce(Object.assign(new ApiRequestError('Invalid note document', 422), { status: 422, code: 'note_body_invalid' }))
      .mockResolvedValueOnce({ ...receipt(2), stored_as_submitted: true })
    const first = render(renderEditor('note-1'))
    fireEvent.change(await screen.findByDisplayValue('Portable note'), { target: { value: 'Rejected title' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await screen.findByText(/correct the invalid content/i)
    const [id, body, key] = vi.mocked(notesApi.updateReceipt).mock.calls[0]
    expect(sessionStorage.getItem(draftStorage)).not.toContain('"pending"')
    first.unmount()
    render(renderEditor('note-1'))
    const title = await screen.findByDisplayValue('Rejected title')
    await screen.findByText(/correct the invalid content/i)
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    fireEvent.change(title, { target: { value: 'Fixed title' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await waitFor(() => expect(notesApi.updateReceipt).toHaveBeenCalledTimes(2))
    expect(vi.mocked(notesApi.updateReceipt).mock.calls[1]).toEqual(
      [id, { ...body, title: 'Fixed title', expect_version: 1 }, expect.not.stringMatching(key), expect.anything()],
    )
  })

  it('keeps the note switched to when an earlier note read answers late', async () => {
    let finishA: (note: Note) => void = () => {}
    vi.mocked(notesApi.get).mockImplementation(id => id === 'note-a'
      ? new Promise<Note>(resolve => { finishA = resolve })
      : Promise.resolve(makeNote({ id, title: `Note ${id}` })))
    const { rerender } = render(renderEditor('note-b'))
    expect(await screen.findByDisplayValue('Note note-b')).toBeInTheDocument()

    rerender(renderEditor('note-a'))
    await waitFor(() => expect(notesApi.get).toHaveBeenCalledWith('note-a', { spaceId: 'personal-1', editor: 'project' }))
    rerender(renderEditor('note-b'))
    expect(await screen.findByDisplayValue('Note note-b')).toBeInTheDocument()

    finishA(makeNote({ id: 'note-a', title: 'Note note-a' }))
    await waitFor(() => expect(notesApi.links).toHaveBeenCalledWith('note-b', { spaceId: 'personal-1' }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.getByDisplayValue('Note note-b')).toBeInTheDocument()
    expect(notesApi.links).not.toHaveBeenCalledWith('note-a', { spaceId: 'personal-1' })
  })

  it('retains the acknowledged draft while reads trail the receipt and retries without a second write', async () => {
    vi.mocked(notesApi.get).mockResolvedValue(makeNote())
    vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce(receipt(2))
    render(renderEditor('note-1'))
    fireEvent.change(await screen.findByDisplayValue('Portable note'), { target: { value: 'Acknowledged' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(sessionStorage.getItem(draftStorage)).toContain('Acknowledged')
    expect(screen.getByDisplayValue('Acknowledged')).toBeVisible()
    vi.mocked(notesApi.get).mockResolvedValue(makeNote({ title: 'Acknowledged', version: 2 }))
    fireEvent.click(retry)
    await waitFor(() => expect(sessionStorage.getItem(draftStorage)).toBeNull())
    expect(notesApi.updateReceipt).toHaveBeenCalledOnce()
  })

  describe('after a save the server stored exactly as sent', () => {
    beforeEach(() => { documents.kept = true })
    afterEach(() => { documents.kept = false })
    const saved = (version: number, stored?: boolean) => ({ ...receipt(version), ...(stored === undefined ? {} : { stored_as_submitted: stored }) })
    /** What the read without a body answers: everything of the Note except its text. */
    const headOf = (overrides: Partial<Note> = {}) => {
      const { content_json: _body, plain_text: _text, ...head } = makeNote({ current_user_can_edit: true, content_schema_version: 2, ...overrides })
      return head
    }
    const body = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'b' }, content: [{ type: 'text', text: 'Kept words' }] }] }
    const open = async (title = 'Portable note') => {
      const view = render(renderEditor('note-1'))
      return { view, title: await screen.findByDisplayValue(title) }
    }
    const save = (title: HTMLElement, value: string) => {
      fireEvent.change(title, { target: { value } })
      fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    }
    const draftGone = () => waitFor(() => expect(sessionStorage.getItem(draftStorage)).toBeNull())

    it('reads everything but the body, keeps the text, and saves the next edit on that version', async () => {
      vi.mocked(notesApi.get).mockResolvedValue(makeNote({ content_json: body }))
      vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce(saved(2, true)).mockResolvedValueOnce(saved(3, true))
      vi.mocked(notesApi.head).mockResolvedValueOnce(headOf({ title: 'First', version: 2 })).mockResolvedValueOnce(headOf({ title: 'Second', version: 3 }))
      const { title } = await open()
      save(title, 'First')
      await draftGone()
      expect(notesApi.head).toHaveBeenCalledWith('note-1', { spaceId: 'personal-1', editor: 'project' })
      expect(notesApi.get).toHaveBeenCalledTimes(1)
      expect(screen.getByText('Kept words')).toBeVisible()
      save(title, 'Second')
      await waitFor(() => expect(notesApi.updateReceipt).toHaveBeenCalledTimes(2))
      expect(notesApi.updateReceipt).toHaveBeenLastCalledWith('note-1', expect.objectContaining({ title: 'Second', expect_version: 2,
        content_json: expect.objectContaining({ content: [expect.objectContaining({ attrs: expect.objectContaining({ blockId: 'b' }) })] }) }), expect.any(String), { spaceId: 'personal-1' })
      await draftGone()
      expect(notesApi.get).toHaveBeenCalledTimes(1)
    })

    it('keeps what was typed while it was being saved, as a draft on the saved version', async () => {
      vi.mocked(notesApi.get).mockResolvedValue(makeNote({ content_json: body }))
      vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce(saved(2, true)).mockResolvedValueOnce(saved(3, true))
      let answer!: () => void
      vi.mocked(notesApi.head).mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve(headOf({ title: 'First', version: 2 })) }))
        .mockResolvedValueOnce(headOf({ title: 'Still typing', version: 3 }))
      const { title } = await open()
      save(title, 'First')
      await waitFor(() => expect(answer).toBeDefined())
      fireEvent.change(title, { target: { value: 'Still typing' } })
      await act(async () => answer())
      expect(title).toHaveValue('Still typing')
      const draft = JSON.parse(sessionStorage.getItem(draftStorage)!)
      expect(JSON.stringify(draft)).toContain('Still typing')
      fireEvent.keyDown(document, { key: 's', ctrlKey: true })
      await waitFor(() => expect(notesApi.updateReceipt).toHaveBeenLastCalledWith('note-1', expect.objectContaining({ title: 'Still typing', expect_version: 2 }), expect.any(String), expect.anything()))
      await draftGone()
    })

    it.each([
      ['an older server says nothing', undefined],
      ['the server changed the body (block ids added, embedded copies taken out)', false],
    ])('reads the whole Note when %s', async (_why, stored) => {
      vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({ content_json: body })).mockResolvedValue(makeNote({ title: 'First', version: 2, content_json: body }))
      vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce(saved(2, stored))
      const { title } = await open()
      save(title, 'First')
      await draftGone()
      expect(notesApi.head).not.toHaveBeenCalled()
      expect(notesApi.get).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['somebody else saved since (also a replayed receipt)', { version: 5 }],
      ['its format is another', { version: 2, content_schema_version: 9 }],
    ])('reads the whole Note, and shows it, when %s', async (_why, head) => {
      const theirs = makeNote({ title: 'Theirs', version: 5, content_json: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'c' }, content: [{ type: 'text', text: 'Their words' }] }] } })
      vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({ content_json: body })).mockResolvedValue(theirs)
      vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce(saved(2, true))
      vi.mocked(notesApi.head).mockResolvedValueOnce(headOf(head))
      const { title } = await open()
      save(title, 'First')
      expect(await screen.findByText('Their words')).toBeVisible()
      expect(notesApi.get).toHaveBeenCalledTimes(2)
    })

    it('keeps the draft when that read fails, and settles it later by the whole Note without a second write', async () => {
      vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({ content_json: body })).mockResolvedValue(makeNote({ title: 'First', version: 2, content_json: body }))
      vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce(saved(2, true))
      vi.mocked(notesApi.head).mockRejectedValueOnce(new Error('offline'))
      const { title } = await open()
      save(title, 'First')
      const retry = await screen.findByRole('button', { name: 'Retry' })
      expect(sessionStorage.getItem(draftStorage)).toContain('First')
      fireEvent.click(retry)
      await draftGone()
      expect(notesApi.head).toHaveBeenCalledTimes(1)
      expect(notesApi.updateReceipt).toHaveBeenCalledTimes(1)
      expect(notesApi.get).toHaveBeenCalledTimes(2)
    })

    it('picks up a save whose answer was not read before the tab closed by the whole Note', async () => {
      const edit = { editId: 'sent', baseVersion: 1, title: 'Sent', document: body }
      sessionStorage.setItem(draftStorage, JSON.stringify({ ...edit, pending: { ...edit, committedVersion: 2 } }))
      vi.mocked(notesApi.get).mockResolvedValue(makeNote({ title: 'Sent', version: 2, content_json: body }))
      await open('Sent')
      fireEvent.keyDown(document, { key: 's', ctrlKey: true })
      const retry = screen.queryByRole('button', { name: /^(Save|Retry)/ })
      if (retry && sessionStorage.getItem(draftStorage)) fireEvent.click(retry)
      await draftGone()
      expect(notesApi.head).not.toHaveBeenCalled()
      expect(notesApi.updateReceipt).not.toHaveBeenCalled()
    })

    it.each(['refused', 'read only'] as const)('seals the editor and keeps the draft when access is gone right after the save (%s)', async how => {
      const refusal = Object.assign(new ApiRequestError('Not found', 404), { status: 404 })
      vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({ content_json: body })).mockImplementation(async () => {
        if (how === 'refused') throw refusal
        return makeNote({ title: 'First', version: 2, content_json: body, current_user_can_edit: false })
      })
      vi.mocked(notesApi.updateReceipt).mockResolvedValueOnce(saved(2, true))
      if (how === 'refused') vi.mocked(notesApi.head).mockRejectedValueOnce(refusal)
      else vi.mocked(notesApi.head).mockResolvedValueOnce(headOf({ title: 'First', version: 2, current_user_can_edit: false }))
      vi.mocked(notesApi.mine).mockResolvedValue(how === 'refused' ? { items: [], has_more: false } : { items: [{ id: 'note-1', space_id: 'personal-1', can_read_content: true, can_edit: false }], has_more: false } as never)
      const { title } = await open()
      save(title, 'First')
      await waitFor(() => expect(screen.queryByDisplayValue('First')).toBeNull())
      if (how === 'refused') await waitFor(() => expect(screen.queryByText('Kept words')).toBeNull())
      fireEvent.keyDown(document, { key: 's', ctrlKey: true })
      expect(notesApi.updateReceipt).toHaveBeenCalledTimes(1)
    })
  })

  it.each(['return', 'save'] as const)('does not roll back Project Notes when the %s read arrives last', async late => {
    let finishSave!: () => void
    let releaseRead!: () => void
    const held = new Promise<void>(resolve => { releaseRead = resolve })
    let latest = makeNote()
    let delayNext = false
    vi.mocked(notesApi.get).mockImplementation(async id => {
      if (id !== latest.id) return makeNote({ id, title: 'Other note' })
      const snapshot = latest
      if (delayNext) {
        delayNext = false
        await held
      }
      return snapshot
    })
    vi.mocked(notesApi.updateReceipt).mockImplementationOnce(() => new Promise(resolve => {
      finishSave = () => {
        latest = makeNote({ title: 'Saved title', version: 2 })
        resolve(receipt(2))
      }
    })).mockImplementationOnce(async () => {
      latest = makeNote({ title: 'Next edit', version: latest.version + 1 })
      return receipt(latest.version)
    })
    const view = render(renderEditor('note-1'))
    fireEvent.change(await screen.findByDisplayValue('Portable note'), { target: { value: 'Saved title' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await waitFor(() => expect(finishSave).toBeDefined())
    view.rerender(renderEditor('note-2'))
    await screen.findByDisplayValue('Other note')
    delayNext = true
    if (late === 'save') {
      await act(async () => finishSave())
      latest = makeNote({ title: 'Later server edit', version: 3 })
    }
    view.rerender(renderEditor('note-1'))
    if (late === 'return') await act(async () => finishSave())
    await act(async () => releaseRead())

    const title = await screen.findByDisplayValue(latest.title)
    const expectedVersion = latest.version
    fireEvent.change(title, { target: { value: 'Next edit' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await waitFor(() => expect(notesApi.updateReceipt).toHaveBeenLastCalledWith('note-1',
      expect.objectContaining({ title: 'Next edit', expect_version: expectedVersion }), expect.any(String), { spaceId: 'personal-1' }))
  })
})

it('offers Project Note selection actions only for a passage from its own body', async () => {
  vi.mocked(notesApi.get).mockResolvedValue(makeNote({ primary_project_id: 'project-1' }))
  vi.mocked(inquiryApi.raiseFromNote).mockResolvedValue({ id: 'thread-1' } as never)
  render(<MemoryRouter><p>Outside this note</p><NoteEditor noteId="note-1" onNoteResolved={vi.fn()} /></MemoryRouter>)
  await screen.findByDisplayValue('Portable note')
  const question = { name: 'Raise as a question' }
  const authored = screen.getByText('A selected question?')
  const embedded = screen.getByText('Another note’s live excerpt')
  const outside = screen.getByText('Outside this note')
  function select(start: Element, end: Element = start) {
    const range = document.createRange()
    range.selectNodeContents(start)
    if (start !== end) range.setEndAfter(end)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent(document, new Event('selectionchange'))
  }
  select(authored)
  expect(screen.getByRole('button', question)).toBeVisible()
  for (const [start, end] of [[outside, outside], [outside, authored], [authored, embedded], [embedded, embedded]]) {
    select(start, end)
    expect(screen.queryByRole('button', question)).toBeNull()
  }
  select(authored)
  fireEvent.click(screen.getByRole('button', question))
  await waitFor(() => expect(inquiryApi.raiseFromNote).toHaveBeenCalledWith('project-1', {
    note_object_id: 'note-1', statement: 'A selected question?',
  }, undefined, { spaceId: 'personal-1' }))
  expect(notesApi.updateReceipt).not.toHaveBeenCalled()
  expect(notesApi.promote).not.toHaveBeenCalled()
})

it('searches beyond the first page of note link targets and retries failures', async () => {
  vi.mocked(notesApi.get).mockResolvedValue(makeNote())
  vi.mocked(notesApi.list).mockImplementation(async params => {
    if (params?.q) throw new Error('offline')
    return { items: [] } as never
  })
  render(<MemoryRouter><NoteEditor noteId="note-1" onNoteResolved={vi.fn()} /></MemoryRouter>)
  await screen.findByDisplayValue('Portable note')
  fireEvent.click(screen.getByRole('button', { name: /Links/ }))
  fireEvent.change(screen.getByLabelText('Search notes'), { target: { value: 'Distant note' } })
  const retry = await screen.findByRole('button', { name: 'Try again' })
  vi.mocked(notesApi.list).mockResolvedValueOnce({ items: [{ id: 'distant', title: 'Distant note' }] } as never)
  fireEvent.click(retry)
  fireEvent.click(await screen.findByRole('button', { name: 'Select…' }))
  expect(await screen.findByRole('option', { name: 'Distant note' })).toBeVisible()
  expect(notesApi.list).toHaveBeenLastCalledWith({ status: 'active', limit: 20, q: 'Distant note' }, { spaceId: 'personal-1' })
})

it('renders authorized link titles outside the initial options without reading each object', async () => {
  vi.mocked(notesApi.get).mockResolvedValue(makeNote())
  const noteLink = {
    id: 'link-1', source_type: 'note', source_id: 'note-1',
    target_type: 'note', target_id: 'distant', target_title: 'Distant linked note', relation_type: 'related',
  }
  vi.mocked(notesApi.links).mockResolvedValueOnce([
    noteLink,
    { ...noteLink, id: 'link-2', target_type: 'source', target_id: 'source-1', target_title: 'Linked source' },
  ] as never)
  render(<MemoryRouter><NoteEditor noteId="note-1" onNoteResolved={vi.fn()} /></MemoryRouter>)

  await screen.findByDisplayValue('Portable note')
  fireEvent.click(screen.getByRole('button', { name: /Links/ }))
  expect(await screen.findByRole('link', { name: 'Distant linked note' }))
    .toHaveAttribute('href', '/spaces/personal-1/knowledge/notes/distant')
  expect(screen.getByText('Linked source')).toBeVisible()
  expect(notesApi.get).not.toHaveBeenCalledWith('distant')
})

it('prevents adding an identical outgoing link', async () => {
  vi.mocked(notesApi.get).mockResolvedValue(makeNote())
  vi.mocked(notesApi.list).mockResolvedValue({ items: [{ id: 'linked', title: 'Already linked' }] } as never)
  vi.mocked(notesApi.links).mockResolvedValueOnce([{
    id: 'link', source_type: 'note', source_id: 'note-1',
    target_type: 'note', target_id: 'linked', link_type: 'related_to',
  }] as never)
  render(<MemoryRouter><NoteEditor noteId="note-1" onNoteResolved={vi.fn()} /></MemoryRouter>)

  await screen.findByDisplayValue('Portable note')
  fireEvent.click(screen.getByRole('button', { name: /Links/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Select…' }))
  fireEvent.click(screen.getByRole('option', { name: 'Already linked' }))

  expect(screen.getByRole('button', { name: 'Add link' })).toBeDisabled()
  expect(screen.getByText('This link already exists.')).toBeVisible()
})

it('keeps background drafts across status changes and transport errors, then clears them on confirmed refusal', async () => {
  const unavailable = vi.fn()
  vi.mocked(notesApi.get).mockResolvedValue(makeNote())
  const row = { id: 'note-1', space_id: 'personal-1', can_read_content: true, status: 'deleted' }
  vi.mocked(notesApi.mine).mockResolvedValueOnce({ items: [row], has_more: false } as never)
    .mockRejectedValueOnce(new Error('404 proxy not found'))
    .mockResolvedValueOnce({ items: [], has_more: false })
  const key = 'rainver:note-draft:' + JSON.stringify(['user-1', 'personal-1', 'note-1'])
  const resolved = vi.fn()
  const host = (active: boolean) => <MemoryRouter>
    <NoteEditor sourceSpaceId="personal-1" noteId="note-1" tabActive={active} onNoteResolved={resolved} onUnavailable={unavailable} />
  </MemoryRouter>
  const view = render(host(true))
  await screen.findByDisplayValue('Portable note')
  view.rerender(host(false))
  sessionStorage.setItem(key, 'draft')
  sessionStorage.setItem(key + ':changes', 'patch')
  for (const n of [1, 2, 3]) {
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(notesApi.mine).toHaveBeenCalledTimes(n))
    if (n < 3) {
      expect(sessionStorage.getItem(key)).toBe('draft')
      expect(unavailable).not.toHaveBeenCalled()
    }
  }
  await waitFor(() => expect(unavailable).toHaveBeenCalledWith('note-1'))
  expect(sessionStorage.getItem(key)).toBeNull()
  expect(sessionStorage.getItem(key + ':changes')).toBeNull()
})

const proxyError = (status: number) => Object.assign(new ApiRequestError('Proxy', status), { status })
const draftStorage = 'rainver:note-draft:' + JSON.stringify(['user-1', 'personal-1', 'note-1'])
const readable = (can_edit = true) => ({ has_more: false, items: [{
  id: 'note-1', space_id: 'personal-1', can_read_content: true, can_edit, status: 'active',
}] } as Awaited<ReturnType<typeof notesApi.mine>>)

for (const sourceSpaceId of [undefined, 'personal-1']) {
  const surface = sourceSpaceId ? 'workbench' : 'project'
  const host = () => <MemoryRouter>
    <NoteEditor noteId="note-1" sourceSpaceId={sourceSpaceId} onNoteResolved={vi.fn()} />
  </MemoryRouter>

  it(surface + ' sends a same-version legacy draft over rich cloud content to comparison', async () => {
    sessionStorage.setItem(draftStorage, JSON.stringify({ title: 'Old draft', document: makeNote().content_json, editId: 'old', baseVersion: 1 }))
    vi.mocked(notesApi.get).mockResolvedValue(makeNote({ content_schema_version: 2,
      content_json: { type: 'doc', content: [{ type: 'blockMath', attrs: { latex: 'x^2' } }] } }))
    render(host())
    const title = await screen.findByDisplayValue('Old draft')
    fireEvent.change(title, { target: { value: 'Edited local draft' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(await screen.findByRole('button', { name: 'View latest version' })).toBeVisible()
    expect(notesApi.updateReceipt).not.toHaveBeenCalled()
  })

  it(surface + ' keeps a draft sealed across proxy errors and allows a verified retry', async () => {
    sessionStorage.setItem(draftStorage, JSON.stringify({ title: 'Local draft', document: makeNote().content_json, editId: 'local', baseVersion: 1 }))
    vi.mocked(notesApi.get).mockRejectedValueOnce(proxyError(404)).mockResolvedValue(makeNote())
    vi.mocked(notesApi.mine).mockRejectedValueOnce(proxyError(403)).mockResolvedValue(readable())
    render(host())
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByDisplayValue('Local draft')).toBeNull()
    expect(sessionStorage.getItem(draftStorage)).toContain('Local draft')
    fireEvent.click(retry)
    await screen.findByDisplayValue('Local draft')
    expect(notesApi.updateReceipt).not.toHaveBeenCalled()
  })

  it(surface + ' stops writes on ambiguous refusal and rejects a late response after session change', async () => {
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote()).mockRejectedValueOnce(proxyError(403))
    let deny!: () => void
    vi.mocked(notesApi.mine).mockImplementationOnce(() => new Promise(resolve => {
      deny = () => resolve({ items: [], has_more: false })
    }))
    render(host())
    fireEvent.change(await screen.findByDisplayValue('Portable note'), { target: { value: 'Unsaved' } })
    publishNoteChanged({ noteId: 'note-1', projectId: null, reason: 'capture' })
    await screen.findByText(/Access unconfirmed/)
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(sessionStorage.getItem(draftStorage)).toContain('Unsaved')
    expect(notesApi.updateReceipt).not.toHaveBeenCalled()
    clearTabResidue()
    sessionStorage.setItem(draftStorage, 'new session')
    await act(async () => deny())
    expect(sessionStorage.getItem(draftStorage)).toBe('new session')
  })

  it(surface + ' restores the server version after losing edit access during save', async () => {
    vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote()).mockResolvedValue(makeNote({ current_user_can_edit: false }))
    vi.mocked(notesApi.updateReceipt).mockRejectedValueOnce(proxyError(403))
    vi.mocked(notesApi.mine).mockResolvedValue(readable(false))
    render(host())
    fireEvent.change(await screen.findByDisplayValue('Portable note'), { target: { value: 'Local draft' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await screen.findByText(/Read-only server version/)
    expect(screen.getByRole('heading', { name: 'Portable note' })).toBeVisible()
    expect(sessionStorage.getItem(draftStorage)).toContain('Local draft')
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(notesApi.updateReceipt).toHaveBeenCalledTimes(1)
  })
}

it('loads editor citations independently and retries instead of claiming there are no links', async () => {
  vi.mocked(notesApi.get).mockResolvedValue(makeNote({ status: 'archived' }))
  vi.mocked(notesApi.citations).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
    incoming: [], outgoing: [{ id: 'target', title: 'Target', space: 'Other', path: '/target' }],
  })
  render(<MemoryRouter><NoteEditor sourceSpaceId="personal-1" noteId="note-1" onNoteResolved={vi.fn()} /></MemoryRouter>)
  await screen.findByText('Could not load relations.')
  fireEvent.click(screen.getByRole('button', { name: /^Links/ }))
  const region = screen.getByRole('region', { name: 'Links' })
  expect(region).toHaveTextContent('Could not load relations.')
  fireEvent.click(within(region).getByRole('button', { name: 'Retry' }))
  await screen.findByText('Target · Other')
  expect(notesApi.personalGraph).not.toHaveBeenCalled()
})

it('fences a late save receipt and a queued edit after an independent read denial', async () => {
  let settle!: () => void
  vi.mocked(notesApi.updateReceipt).mockImplementationOnce(() => new Promise(resolve => {
    settle = () => resolve({ id: 'note-1', space_id: 'personal-1', version: 2, project_ids: [] })
  }))
  vi.mocked(notesApi.get).mockResolvedValue(makeNote())
  const unavailable = vi.fn()
  render(<MemoryRouter>
    <NoteEditor sourceSpaceId="personal-1" noteId="note-1" onNoteResolved={vi.fn()} onUnavailable={unavailable} />
  </MemoryRouter>)
  const title = await screen.findByDisplayValue('Portable note')
  fireEvent.change(title, { target: { value: 'Submitted' } })
  fireEvent.keyDown(document, { key: 's', ctrlKey: true })
  await waitFor(() => expect(notesApi.updateReceipt).toHaveBeenCalledOnce())
  fireEvent.change(title, { target: { value: 'Newer' } })
  fireEvent.keyDown(document, { key: 's', ctrlKey: true })
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(unavailable).toHaveBeenCalledWith('note-1'))
  await act(async () => settle())
  expect(notesApi.updateReceipt).toHaveBeenCalledOnce()
  expect(notesApi.get).toHaveBeenCalledOnce()
  expect(sessionStorage.getItem(draftStorage)).toBeNull()
  expect(sessionStorage.getItem(draftStorage + ':changes')).toBeNull()
  expect(screen.queryByTestId('rich-text-editor')).toBeNull()
})

it('keeps oversight reads in the Project, then replaces the body with only the summary and handles revocation', async () => {
  const unavailable = vi.fn()
  sessionStorage.setItem(draftStorage, JSON.stringify({ title: 'Local draft', document: makeNote().content_json, editId: 'local', baseVersion: 1 }))
  const summary = makeNote({ current_user_can_edit: false, can_read_content: false, content_json: null, excerpt: 'Approved excerpt' })
  vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote({ current_user_can_edit: false }))
    .mockResolvedValueOnce(summary).mockRejectedValue(proxyError(404))
  render(<MemoryRouter><NoteEditor noteId="note-1" onNoteResolved={vi.fn()} onUnavailable={unavailable} /></MemoryRouter>)
  await screen.findByRole('heading', { name: 'Portable note' })
  expect(screen.getByTestId('rich-text-editor')).toBeVisible()
  expect(screen.queryByDisplayValue('Local draft')).toBeNull()
  fireEvent.keyDown(document, { key: 's', ctrlKey: true })
  fireEvent(document, new Event('visibilitychange'))
  await screen.findByText('Approved excerpt')
  expect(screen.queryByTestId('rich-text-editor')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(unavailable).not.toHaveBeenCalled()
  expect(sessionStorage.getItem(draftStorage)).toBeNull()
  fireEvent.keyDown(document, { key: 's', ctrlKey: true })
  expect(notesApi.updateReceipt).not.toHaveBeenCalled()
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(unavailable).toHaveBeenCalledWith('note-1'))
  expect(screen.queryByText('Approved excerpt')).toBeNull()
})

it('fences pending edits on a Project downgrade and never restores them into a summary', async () => {
  const summary = makeNote({ can_read_content: false, current_user_can_edit: false, content_json: null, excerpt: 'Approved excerpt' })
  vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote()).mockResolvedValue(summary)
  render(<MemoryRouter><NoteEditor noteId="note-1" onNoteResolved={vi.fn()} /></MemoryRouter>)
  fireEvent.change(await screen.findByDisplayValue('Portable note'), { target: { value: 'Local draft' } })
  fireEvent(document, new Event('visibilitychange'))
  await screen.findByText('Approved excerpt')
  expect(screen.queryByDisplayValue('Local draft')).toBeNull()
  expect(screen.queryByTestId('rich-text-editor')).toBeNull()
  fireEvent.keyDown(document, { key: 's', ctrlKey: true })
  expect(notesApi.updateReceipt).not.toHaveBeenCalled()
})

it('keeps the authorized Project summary after a write refusal with no ordinary full read', async () => {
  vi.mocked(notesApi.get).mockResolvedValueOnce(makeNote()).mockResolvedValue(
    makeNote({ can_read_content: false, current_user_can_edit: false, content_json: null, excerpt: 'Approved excerpt' }))
  vi.mocked(notesApi.updateReceipt).mockRejectedValueOnce(proxyError(403))
  render(<MemoryRouter><NoteEditor noteId="note-1" onNoteResolved={vi.fn()} /></MemoryRouter>)
  fireEvent.change(await screen.findByDisplayValue('Portable note'), { target: { value: 'Private draft' } })
  fireEvent.keyDown(document, { key: 's', ctrlKey: true })
  await screen.findByText('Approved excerpt')
  expect(screen.queryByDisplayValue('Private draft')).toBeNull()
  expect(notesApi.updateReceipt).toHaveBeenCalledOnce()
  expect(sessionStorage.getItem(draftStorage)).toBeNull()
})
