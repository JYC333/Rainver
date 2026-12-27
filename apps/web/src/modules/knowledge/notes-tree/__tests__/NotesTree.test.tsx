import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import type { NoteCollection, NoteSummary } from '../../../../types/api'
import NotesTree from '../NotesTree'
import { ProjectDocuments } from '../ProjectDocuments'

function makeCollection(overrides: Partial<NoteCollection> = {}): NoteCollection {
  return {
    id: 'col-1',
    space_id: 'personal-1',
    parent_id: null,
    name: 'Inbox',
    system_role: 'normal',
    sort_order: 0,
    is_system: false,
    is_hidden: false,
    created_at: '',
    updated_at: '',
    ...overrides,
  }
}

function makeNote(overrides: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: 'note-1',
    space_id: 'personal-1',
    title: 'Untitled note',
    excerpt: null,
    status: 'active',
    content_format: 'prosemirror_json',
    primary_project_id: null,
    project_role: null,
    role_project_id: null,
    placements: [{ collection_id: 'col-1', sort_order: 0 }],
    version: 1,
    content_hash: null,
    updated_by_user_id: null,
    updated_by_run_id: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  }
}

function appearsBefore(first: HTMLElement, second: HTMLElement) {
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
}

function renderTree({
  collections = [makeCollection()],
  notes = [],
  selectedCollectionId = null,
  activeNoteId,
  collapsedCollectionIds = new Set<string>(),
  resolveNoteTitle = (id: string) => notes.find(note => note.id === id)?.title ?? id,
  onToggleCollection = vi.fn(),
  onSelectCollection = vi.fn(),
  onSelectNoteCollection = vi.fn(),
  onOpenNote = vi.fn(),
  onArchiveNote = vi.fn(),
  onArchiveNotes = vi.fn(),
  onDeleteNote = vi.fn(),
  onDeleteNotes = vi.fn(),
  onCreateChild = vi.fn(),
  onRename = vi.fn(),
  onMove = vi.fn(),
  onHide = vi.fn(),
  onDeleteCollection = vi.fn(),
  onDropCollections = vi.fn(),
  onDropNotes = vi.fn(),
  onPlaceNote = vi.fn(),
  onRemovePlacement = vi.fn(),
  hoistRootId = null,
  onHoist = vi.fn(),
  canExitHoist = true,
}: Partial<ComponentProps<typeof NotesTree>> = {}, docs: ComponentProps<typeof ProjectDocuments.Provider>['value'] = null) {
  const tree = (nextActiveNoteId = activeNoteId) => (
    <ProjectDocuments.Provider value={docs}><NotesTree
      collections={collections}
      notes={notes}
      selectedCollectionId={selectedCollectionId}
      activeNoteId={nextActiveNoteId}
      collapsedCollectionIds={collapsedCollectionIds}
      resolveNoteTitle={resolveNoteTitle}
      onToggleCollection={onToggleCollection}
      onSelectCollection={onSelectCollection}
      onSelectNoteCollection={onSelectNoteCollection}
      onOpenNote={onOpenNote}
      onArchiveNote={onArchiveNote}
      onArchiveNotes={onArchiveNotes}
      onDeleteNote={onDeleteNote}
      onDeleteNotes={onDeleteNotes}
      onCreateChild={onCreateChild}
      onRename={onRename}
      onMove={onMove}
      onHide={onHide}
      onDeleteCollection={onDeleteCollection}
      onDropCollections={onDropCollections}
      onDropNotes={onDropNotes}
      onPlaceNote={onPlaceNote}
      onRemovePlacement={onRemovePlacement}
      hoistRootId={hoistRootId}
      onHoist={onHoist}
      canExitHoist={canExitHoist}
    /></ProjectDocuments.Provider>
  )
  const rendered = render(tree())

  return {
    onToggleCollection,
    onSelectCollection,
    onSelectNoteCollection,
    onOpenNote,
    onArchiveNote,
    onArchiveNotes,
    onDeleteNote,
    onDeleteNotes,
    onCreateChild,
    onRename,
    onMove,
    onHide,
    onDeleteCollection,
    onDropCollections,
    onDropNotes,
    onPlaceNote,
    onRemovePlacement,
    rerenderWithActiveNote: (nextActiveNoteId?: string) => rendered.rerender(tree(nextActiveNoteId)),
  }
}

describe('NotesTree', () => {
  it('sorts folders by sort order/name and notes by newest update', () => {
    renderTree({
      collections: [
        makeCollection({ id: 'col-beta', name: 'Beta', sort_order: 20 }),
        makeCollection({ id: 'col-zulu', name: 'Zulu', sort_order: 10 }),
        makeCollection({ id: 'col-alpha', name: 'Alpha', sort_order: 10 }),
      ],
      notes: [
        makeNote({ id: 'note-old', title: 'Older note', placements: [{ collection_id: 'col-alpha', sort_order: 0 }], updated_at: '2025-01-01T00:00:00Z' }),
        makeNote({ id: 'note-new', title: 'Newer note', placements: [{ collection_id: 'col-alpha', sort_order: 0 }], updated_at: '2025-02-01T00:00:00Z' }),
      ],
    })

    appearsBefore(screen.getByText('Alpha'), screen.getByText('Zulu'))
    appearsBefore(screen.getByText('Zulu'), screen.getByText('Beta'))
    appearsBefore(screen.getByText('Newer note'), screen.getByText('Older note'))
  })

  it('does not render archived notes in the tree', () => {
    renderTree({
      notes: [
        makeNote({ id: 'note-active', title: 'Active note', status: 'active' }),
        makeNote({ id: 'note-archived', title: 'Archived note', status: 'archived' }),
        makeNote({ id: 'note-deleted', title: 'Deleted note', status: 'deleted' }),
      ],
    })

    expect(screen.getByRole('button', { name: 'Active note' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Archived note' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Deleted note' })).not.toBeInTheDocument()
  })

  it('hides destructive folder actions for protected system collections', async () => {
    const user = userEvent.setup({ delay: null })
    renderTree({
      collections: [
        makeCollection({
          id: 'col-inbox',
          name: 'Inbox',
          system_role: 'inbox',
          is_system: true,
        }),
      ],
    })

    await user.click(screen.getByLabelText('Folder actions for Inbox'))
    const menu = await screen.findByRole('menu')

    expect(within(menu).getByRole('menuitem', { name: 'New child folder' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    expect(within(menu).queryByRole('menuitem', { name: 'Move' })).not.toBeInTheDocument()
    expect(within(menu).queryByRole('menuitem', { name: 'Hide' })).not.toBeInTheDocument()
    expect(within(menu).queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('only triggers note deletion from note keyboard and context menu actions', async () => {
    const note = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-1', sort_order: 0 }] })
    const { onDeleteNote } = renderTree({ notes: [note] })

    fireEvent.keyDown(screen.getByRole('button', { name: 'Inbox' }), { key: 'Delete' })
    expect(onDeleteNote).not.toHaveBeenCalled()

    const noteItem = screen.getByRole('button', { name: 'Alpha note' })
    fireEvent.keyDown(noteItem, { key: 'Delete' })
    expect(onDeleteNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'note-alpha', title: 'Alpha note' }))

    vi.mocked(onDeleteNote).mockClear()
    fireEvent.contextMenu(noteItem, { clientX: 20, clientY: 30 })
    const menu = await screen.findByRole('menu', { name: 'Alpha note actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }))

    expect(onDeleteNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'note-alpha', title: 'Alpha note' }))
  })

  it('archives notes from the note context menu', async () => {
    const note = makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-1', sort_order: 0 }] })
    const { onArchiveNote, onDeleteNote } = renderTree({ notes: [note] })

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha note' }), { clientX: 20, clientY: 30 })
    const menu = await screen.findByRole('menu', { name: 'Alpha note actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Archive' }))

    expect(onArchiveNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'note-alpha', title: 'Alpha note' }))
    expect(onDeleteNote).not.toHaveBeenCalled()
  })

  it('syncs note collection selection and clears note selection when a folder is selected', () => {
    const collections = [
      makeCollection({ id: 'col-inbox', name: 'Inbox', sort_order: 0 }),
      makeCollection({ id: 'col-client', name: 'Client Research', sort_order: 1 }),
    ]
    const note = makeNote({ id: 'note-client', title: 'Client note', placements: [{ collection_id: 'col-client', sort_order: 0 }] })
    const { onSelectCollection, onSelectNoteCollection } = renderTree({ collections, notes: [note] })

    const noteItem = screen.getByRole('button', { name: 'Client note' })
    fireEvent.click(noteItem)

    expect(onSelectNoteCollection).toHaveBeenCalledWith('col-client')
    expect(noteItem).toHaveClass('bg-accent')

    fireEvent.click(screen.getByRole('button', { name: 'Inbox' }))

    expect(onSelectCollection).toHaveBeenCalledWith('col-inbox')
    expect(noteItem).not.toHaveClass('bg-accent')
  })

  it('clears the previous tree selection when the active note changes outside the tree', () => {
    const notes = [
      makeNote({ id: 'note-alpha', title: 'Alpha note', updated_at: '2025-02-01T00:00:00Z' }),
      makeNote({ id: 'note-beta', title: 'Beta note', updated_at: '2025-01-01T00:00:00Z' }),
    ]
    const { rerenderWithActiveNote } = renderTree({ notes, activeNoteId: 'note-alpha' })
    const alpha = screen.getByRole('button', { name: 'Alpha note' })
    const beta = screen.getByRole('button', { name: 'Beta note' })

    fireEvent.click(alpha)
    expect(alpha).toHaveAttribute('aria-pressed', 'true')

    rerenderWithActiveNote('note-beta')

    expect(alpha).not.toHaveClass('bg-accent')
    expect(beta).toHaveClass('bg-primary/10')
  })

  it('selects a visible note range with Shift and deletes the selected notes as a batch', async () => {
    const notes = [
      makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-04-01T00:00:00Z' }),
      makeNote({ id: 'note-beta', title: 'Beta note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-03-01T00:00:00Z' }),
      makeNote({ id: 'note-gamma', title: 'Gamma note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-02-01T00:00:00Z' }),
      makeNote({ id: 'note-delta', title: 'Delta note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-01-01T00:00:00Z' }),
    ]
    const { onDeleteNotes, onOpenNote } = renderTree({ notes })

    fireEvent.click(screen.getByRole('button', { name: 'Alpha note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Gamma note' }), { shiftKey: true })

    expect(onOpenNote).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Alpha note' })).toHaveClass('bg-accent')
    expect(screen.getByRole('button', { name: 'Beta note' })).toHaveClass('bg-accent')
    expect(screen.getByRole('button', { name: 'Gamma note' })).toHaveClass('bg-accent')
    expect(screen.getByRole('button', { name: 'Delta note' })).not.toHaveClass('bg-accent')

    fireEvent.keyDown(screen.getByRole('button', { name: 'Gamma note' }), { key: 'Delete' })

    expect(onDeleteNotes).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'note-alpha', title: 'Alpha note' }),
      expect.objectContaining({ id: 'note-beta', title: 'Beta note' }),
      expect.objectContaining({ id: 'note-gamma', title: 'Gamma note' }),
    ])
  })

  it('uses the selected note range for the context menu delete action', async () => {
    const notes = [
      makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-03-01T00:00:00Z' }),
      makeNote({ id: 'note-beta', title: 'Beta note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-02-01T00:00:00Z' }),
      makeNote({ id: 'note-gamma', title: 'Gamma note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-01-01T00:00:00Z' }),
    ]
    const { onDeleteNotes } = renderTree({ notes })

    fireEvent.click(screen.getByRole('button', { name: 'Alpha note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Gamma note' }), { shiftKey: true })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Beta note' }), { clientX: 20, clientY: 30 })

    const menu = await screen.findByRole('menu', { name: 'Selected notes actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete 3 notes' }))

    expect(onDeleteNotes).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'note-alpha' }),
      expect.objectContaining({ id: 'note-beta' }),
      expect.objectContaining({ id: 'note-gamma' }),
    ])
  })

  it('uses the selected note range for the context menu archive action', async () => {
    const notes = [
      makeNote({ id: 'note-alpha', title: 'Alpha note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-03-01T00:00:00Z' }),
      makeNote({ id: 'note-beta', title: 'Beta note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-02-01T00:00:00Z' }),
      makeNote({ id: 'note-gamma', title: 'Gamma note', placements: [{ collection_id: 'col-1', sort_order: 0 }], updated_at: '2025-01-01T00:00:00Z' }),
    ]
    const { onArchiveNotes } = renderTree({ notes })

    fireEvent.click(screen.getByRole('button', { name: 'Alpha note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Gamma note' }), { shiftKey: true })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Beta note' }), { clientX: 20, clientY: 30 })

    const menu = await screen.findByRole('menu', { name: 'Selected notes actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Archive 3 notes' }))

    expect(onArchiveNotes).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'note-alpha' }),
      expect.objectContaining({ id: 'note-beta' }),
      expect.objectContaining({ id: 'note-gamma' }),
    ])
  })

  it('draws a note once per placement and marks the ones that appear more than once', async () => {
    renderTree({
      collections: [
        makeCollection({ id: 'col-1', name: 'First' }),
        makeCollection({ id: 'col-2', name: 'Second' }),
      ],
      notes: [
        makeNote({
          id: 'note-shared',
          title: 'Shared note',
          placements: [
            { collection_id: 'col-1', sort_order: 0 },
            { collection_id: 'col-2', sort_order: 0 },
          ],
        }),
        makeNote({ id: 'note-only', title: 'Local note', placements: [{ collection_id: 'col-1', sort_order: 1 }] }),
      ],
    })

    const shared = screen.getAllByRole('button', { name: /Shared note/ })
    expect(shared).toHaveLength(2)
    fireEvent.focus(shared[0]!)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Shared note · also in 1 other folder')
    fireEvent.blur(shared[0]!)
    fireEvent.focus(screen.getByRole('button', { name: 'Local note' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows a whole folder or note name on focus only while it is cut off', async () => {
    const clip = (name: string, clipped: boolean) => {
      const node = screen.getByText(name)
      Object.defineProperty(node, 'clientWidth', { configurable: true, value: 100 })
      Object.defineProperty(node, 'scrollWidth', { configurable: true, value: clipped ? 240 : 100 })
      return node.closest('button')!
    }
    renderTree({ collections: [makeCollection({ name: 'A long folder name' })], notes: [makeNote({ title: 'A long note title' })] })
    for (const name of ['A long folder name', 'A long note title']) {
      const row = clip(name, false)
      expect(row).not.toHaveAttribute('title')
      fireEvent.focus(row)
      expect(screen.queryByRole('tooltip')).toBeNull()
      fireEvent.blur(row)
      clip(name, true)
      fireEvent.focus(row)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(name)
      fireEvent.blur(row)
      expect(screen.queryByRole('tooltip')).toBeNull()
    }
  })

  it('names the root once, and offers the way back only from a focused folder', () => {
    const collections = [
      makeCollection({ id: 'col-project', name: 'Project Alpha', system_role: 'project', is_system: true }),
      makeCollection({ id: 'col-papers', name: 'Papers', parent_id: 'col-project' }),
    ]
    const onHoist = vi.fn()
    renderTree({ collections, hoistRootId: 'col-project', canExitHoist: false })
    expect(screen.getAllByText('Project Alpha')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /Exit focus/ })).toBeNull()
    cleanup()
    renderTree({ collections, hoistRootId: 'col-papers', onHoist })
    expect(screen.getAllByText('Papers')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Exit focus on Papers' }))
    expect(onHoist).toHaveBeenCalledWith(null)
  })

  it('offers "remove from this folder" only for a note that is in more than one', () => {
    const onRemovePlacement = vi.fn()
    renderTree({
      collections: [
        makeCollection({ id: 'col-1', name: 'First' }),
        makeCollection({ id: 'col-2', name: 'Second' }),
      ],
      notes: [
        makeNote({
          id: 'note-shared',
          title: 'Shared note',
          placements: [
            { collection_id: 'col-1', sort_order: 0 },
            { collection_id: 'col-2', sort_order: 0 },
          ],
        }),
        makeNote({ id: 'note-only', title: 'Local note', placements: [{ collection_id: 'col-1', sort_order: 1 }] }),
      ],
      onRemovePlacement,
    })

    // Taking the only placement away would be deleting the note, so it is not
    // offered next to the folder-scoped action.
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Local note' }), { clientX: 4, clientY: 4 })
    expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: 'Remove from this folder' }))
      .not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })

    const [, inSecond] = screen.getAllByRole('button', { name: /Shared note/ })
    fireEvent.contextMenu(inSecond!, { clientX: 8, clientY: 8 })
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Remove from this folder' }))

    // The row that was right-clicked decides which placement goes.
    expect(onRemovePlacement).toHaveBeenCalledWith('note-shared', 'col-2')
  })

  it('keeps fixed roots immovable while allowing ordinary and project folders to drag', () => {
    renderTree({
      collections: [
        makeCollection({ id: 'col-inbox', name: 'Inbox', system_role: 'inbox', is_system: true }),
        makeCollection({ id: 'col-projects', name: 'Projects', system_role: 'projects_root', is_system: true }),
        makeCollection({ id: 'col-project', name: 'Project Alpha', system_role: 'project', is_system: true }),
        makeCollection({ id: 'col-normal', name: 'Research', system_role: 'normal', is_system: false }),
      ],
    })

    expect(screen.getByRole('button', { name: 'Inbox' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: 'Projects' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: 'Project Alpha' })).toHaveAttribute('aria-disabled', 'false')
    expect(screen.getByRole('button', { name: 'Research' })).toHaveAttribute('aria-disabled', 'false')
  })

  describe('a Project’s documents', () => {
    const at = (id: string, title: string, sort_order: number) => makeNote({ id, title, placements: [{ collection_id: 'docs', sort_order }] })
    const notes = [at('top', '00. 我的总览', 0), at('lead', '10. 召回：方案总览', 1), at('dated', '261202-评审', 2), at('own', '10. 人写的笔记', 3), at('old', '95. 旧稿：早期方案', 4), { ...makeNote({ id: 'mine', title: '01. 个人清单' }), placements: [{ collection_id: 'col-1', sort_order: 0 }] }]
    const known: Record<string, { key: string; label: string; current: boolean; folded: boolean }> = {
      top: { key: 'project', label: 'About', current: false, folded: false }, lead: { key: 'stage:1', label: 'Recall', current: true, folded: false }, dated: { key: 'stage:1', label: 'Recall', current: true, folded: false }, old: { key: 'deprecated', label: 'Old', current: false, folded: true },
    }
    const docs = {
      projectId: 'p1', folderId: 'docs', reviewCount: 0, openReview: vi.fn(), running: false, attention: null, menu: null, emptyPane: null, overview: null,
      documentState: (id: string) => known[id] ? { number: { top: '00', lead: '10', old: '95' }[id] ?? null, nameOf: (title: string) => title.replace(/^(\d+\. |\d{6}-)/, ''), summaryOf: () => null, section: known[id]!, deprecated: id === 'old' } : null,
    }
    const collections = [makeCollection(), makeCollection({ id: 'docs', name: '项目文档' })]

    it('are browsed by number and name under their stages, in the folder’s own order; other notes keep their titles', async () => {
      const user = userEvent.setup({ delay: null })
      renderTree({ collections, notes }, docs)
      const names = ['About', '我的总览', 'Recall', '召回：方案总览', 'Other notes', '10. 人写的笔记', 'Old'].map(name => screen.getByText(name))
      names.slice(1).forEach((node, index) => appearsBefore(names[index]!, node))
      // The number is a column of its own: a document without one keeps it empty, and any other note has none.
      const numberIn = (name: string) => screen.getByRole('button', { name }).querySelector('[data-document-number]')
      expect(['00 我的总览', '10 召回：方案总览', '评审'].map(name => numberIn(name)?.textContent?.trim())).toEqual(['00', '10', ''])
      expect(['10. 人写的笔记', '01. 个人清单'].map(numberIn)).toEqual([null, null])
      fireEvent.contextMenu(screen.getByRole('button', { name: '10 召回：方案总览' }))
      expect(screen.getByRole('menu', { name: /10 召回：方案总览/ })).toBeInTheDocument()
      fireEvent.keyDown(document, { key: 'Escape' })
      // What no longer holds stays folded until asked for; a stage can be folded too.
      expect(screen.queryByText('旧稿：早期方案')).toBeNull()
      await user.click(screen.getByRole('button', { name: 'Old', expanded: false }))
      expect(screen.getByText('旧稿：早期方案')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /^Recall/, expanded: true }))
      expect(screen.queryByText('召回：方案总览')).toBeNull()
    })

    it('never takes a folded document into a range selection, and always shows the open one', async () => {
      const user = userEvent.setup({ delay: null })
      const { onDeleteNotes, rerenderWithActiveNote } = renderTree({ collections, notes }, docs)
      await user.click(screen.getByRole('button', { name: /^Recall/ }))
      await user.click(screen.getByRole('button', { name: '00 我的总览' }))
      await user.keyboard('{Shift>}')
      await user.click(screen.getByRole('button', { name: '10. 人写的笔记' }))
      await user.keyboard('{/Shift}')
      fireEvent.keyDown(screen.getByRole('button', { name: '00 我的总览' }), { key: 'Delete' })
      expect(vi.mocked(onDeleteNotes).mock.calls[0]![0].map(note => note.id)).toEqual(['top', 'own'])
      rerenderWithActiveNote('old')
      expect(screen.getByText('旧稿：早期方案')).toBeInTheDocument()
    })
  })
})
