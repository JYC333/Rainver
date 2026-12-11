import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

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

vi.mock('../../../api/client', () => {
  const emptyPage = { items: [], total: 0, limit: 100, offset: 0 }
  return {
    focusAreasApi: { list: vi.fn().mockResolvedValue([]), setForObject: vi.fn().mockResolvedValue(undefined) },
    ApiRequestError: class ApiRequestError extends Error { status = 0 },
    notesApi: {
      get: vi.fn(),
      list: vi.fn().mockResolvedValue(emptyPage),
      updateReceipt: vi.fn(),
      links: vi.fn().mockResolvedValue([]),
      backlinks: vi.fn().mockResolvedValue([]),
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

vi.mock('../../../components/editor', async () => {
  const React = await import('react')
  return {
    RichTextEditor: React.forwardRef(function MockRichTextEditor(
      _props: { initialContent: Record<string, unknown> },
      ref: React.ForwardedRef<{ getSnapshot: () => Record<string, unknown>; focus: () => void }>,
    ) {
      React.useImperativeHandle(ref, () => ({ getSnapshot: () => ({}), focus: vi.fn() }))
      return React.createElement('div', { 'data-testid': 'rich-text-editor', className: 'rich-text-editor-surface' },
        React.createElement('p', null, 'A selected question?'),
        React.createElement('div', { contentEditable: false }, 'Another note’s live excerpt'))
    }),
    emptyRichTextDocument: vi.fn(() => ({ type: 'doc', content: [] })),
    normalizeNoteDocument: vi.fn(() => ({ type: 'doc', content: [] })),
    richTextSnapshotFromDocument: vi.fn(() => ({})),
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
  vi.mocked(notesApi.get).mockReset()
  vi.mocked(notesApi.updateReceipt).mockReset()
  setSpaceContext('personal-1')
  sessionStorage.clear()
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
    expect(notesApi.get).toHaveBeenCalledWith('note-1', { spaceId: 'personal-1' })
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
  it('keeps the note switched to when an earlier note read answers late', async () => {
    let finishA: (note: Note) => void = () => {}
    vi.mocked(notesApi.get).mockImplementation(id => id === 'note-a'
      ? new Promise<Note>(resolve => { finishA = resolve })
      : Promise.resolve(makeNote({ id, title: `Note ${id}` })))
    const { rerender } = render(renderEditor('note-b'))
    expect(await screen.findByDisplayValue('Note note-b')).toBeInTheDocument()

    rerender(renderEditor('note-a'))
    await waitFor(() => expect(notesApi.get).toHaveBeenCalledWith('note-a', { spaceId: 'personal-1' }))
    rerender(renderEditor('note-b'))
    expect(await screen.findByDisplayValue('Note note-b')).toBeInTheDocument()

    finishA(makeNote({ id: 'note-a', title: 'Note note-a' }))
    await waitFor(() => expect(notesApi.links).toHaveBeenCalledWith('note-b'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.getByDisplayValue('Note note-b')).toBeInTheDocument()
    expect(notesApi.links).not.toHaveBeenCalledWith('note-a')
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
  }))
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
  expect(notesApi.list).toHaveBeenLastCalledWith({ status: 'active', limit: 20, q: 'Distant note' })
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
