import { act, fireEvent, render as show, screen, within } from '@testing-library/react'
import { useEffect, type ReactElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PdfAnchor, ReaderFileAnnotation } from '@rainver/protocol'
import type { FileSource } from '../../../api/fileContent'
import { clearSessionResidue } from '../../../lib/sessionResidue'
import { POSITION_DWELL_MS, POSITION_IDLE_MS } from '../../reader/useReaderPosition'
import type { PdfPlace, PdfSurface } from '../pdfSurface'
import type { PdfViewerProps } from '../PdfViewer'

const files = vi.hoisted(() => ({ annotations: vi.fn(), annotation: vi.fn(), createAnnotation: vi.fn(), updateAnnotation: vi.fn(), position: vi.fn(), savePosition: vi.fn() }))
const notes = vi.hoisted(() => ({ documentNote: vi.fn(), listThreads: vi.fn(), createComment: vi.fn(), deleteAnnotation: vi.fn(), updateThread: vi.fn() }))
vi.mock('../../../api/client', () => ({ readerFilesApi: files, readerApi: notes, contentAccessApi: {}, spacesApi: { members: vi.fn(async () => []) }, readerQuestionsApi: { preview: vi.fn(() => new Promise(() => {})) } }))
const space = vi.hoisted(() => ({ id: 'space-1' }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: space.id, userId: 'user-1' }) }))
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))
// The pages need a real browser (pdf-reader.browser.mjs). Here a stand-in gives the host its document when a test says so.
const stage = vi.hoisted(() => ({ surface: null as unknown }))
vi.mock('../PdfViewer', () => ({
  PdfViewer: ({ onSurface, actions, documentKey, startPage }: PdfViewerProps) => {
    useEffect(() => { onSurface?.(stage.surface as PdfSurface); return () => onSurface?.(null) }, [onSurface, documentKey])
    return <div data-testid="pages" data-start={startPage}>{actions}</div>
  },
}))

import { PdfReader, type PdfReaderProps } from '../PdfReader'

const refusal = (status: number) => Object.assign(new Error('refused'), { status })
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
const mark = (id: string, page: number, over: Partial<ReaderFileAnnotation> = {}): ReaderFileAnnotation => ({
  id, revision: 0, annotation_type: 'highlight', color: 'yellow', label: null, parts: [{ page_index: page, page_label: null, rects: [[72, 700, 200, 712]] }], order: [10, 80],
  quote: `Words of ${id}`, quote_truncated: false, shared: false, is_mine: true, author: { user_id: 'user-1', display_name: 'Reader' }, comments: { count: 0, open: false },
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', ...over,
} as ReaderFileAnnotation)
const listed = (items: ReaderFileAnnotation[], total = items.length, next: string | null = null, other_versions: object[] = []) => ({ document: { can_share: true, ordinal: 3, is_latest: true }, items, next_cursor: next, summary: { total, withheld_count: 0, other_versions } })
const at = (page_index: number, y = 792): PdfPlace => ({ page_index, x: 0, y, progress: 0.1 })
const AREA = { format: 'pdf_anchor', schema_version: 1, target: 'area', parts: [{ page_index: 6, page_label: null, rects: [[72, 300, 272, 500]] }], quote: null } as unknown as PdfAnchor
const ANCHOR = { format: 'pdf_anchor', schema_version: 1, target: 'text', parts: [{ page_index: 0, page_label: null, rects: [[72, 600, 200, 612]] }], quote: { exact: 'Chosen words', prefix: '', suffix: '' } } as unknown as PdfAnchor

/** The open document, and what a person does to it. */
function openDocument() {
  const places = new Set<(place: PdfPlace) => void>(), currents = new Set<(pageIndex: number) => void>(), selections = new Set<(anchor: PdfAnchor | null) => void>()
  let place = at(0)
  const listen = <T,>(all: Set<T>) => (listener: T) => { all.add(listener); return () => all.delete(listener) }
  const moveTo = (to: PdfPlace) => { place = to; for (const tell of places) tell(to); for (const tell of currents) tell(to.page_index) }
  let area: ((anchor: PdfAnchor | null) => void) | null = null
  const surface = {
    pageCount: 200, pageLabel: () => null, place: () => place, onCurrentPage: (listener: (pageIndex: number) => void) => { listener(place.page_index); return listen(currents)(listener) },
    hasText: vi.fn(async () => true), pageAnchor: async (page_index: number) => ({ target: 'page', parts: [{ page_index }] }) as unknown as PdfAnchor,
    selectArea: vi.fn((signal: AbortSignal) => new Promise<PdfAnchor | null>(resolve => { area = resolve; signal.addEventListener('abort', () => resolve(null)) })), onPlace: listen(places), onSelection: listen(selections), onPagePress: () => () => {}, setMarks: vi.fn(), rectOf: () => null,
    goTo: vi.fn(async (to: { page_index: number; y?: number }) => { moveTo(at(to.page_index, to.y)); return true }), focus: vi.fn(), openFind: vi.fn(), toggleOutline: vi.fn(),
  }
  stage.surface = surface
  return {
    surface, marks: () => (surface.setMarks.mock.lastCall?.[0] as { id: string }[]).map(({ id }) => id),
    /** The pages move by themselves, as they do while they are laid out. */
    settles: (page: number) => act(async () => moveTo(at(page))),
    scrolls: (page: number) => act(async () => { fireEvent.wheel(screen.getByTestId('pages')); moveTo(at(page)) }),
    draws: (anchor: PdfAnchor) => act(async () => area!(anchor)),
    selects: (anchor: PdfAnchor | null) => act(async () => { for (const tell of selections) tell(anchor) }),
  }
}
let shown: ReturnType<typeof openDocument>, confirmAccess: ReturnType<typeof vi.fn<() => Promise<boolean>>>
const source = (version?: string): FileSource => ({ byteLength: async () => 1, readRange: async () => new Uint8Array(1), version: () => version ?? null })
const FILE = source()
const view = (over: Partial<PdfReaderProps> = {}) => <PdfReader documentKey="paper" label="Paper" source={FILE} versionId="v1" confirmAccess={confirmAccess} {...over} />
const render = (shown: ReactElement) => { const page = (element: ReactElement) => <MemoryRouter>{element}</MemoryRouter>, view = show(page(shown)); return { ...view, rerender: (next: ReactElement) => view.rerender(page(next)) } }
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const savedPages = () => files.savePosition.mock.calls.map(([, body]) => [body.current.page_index, body.dwelled])
const inspector = () => screen.queryByRole('complementary')

beforeEach(() => {
  vi.useFakeTimers()
  for (const each of [...Object.values(files), ...Object.values(notes), ...Object.values(toasts)]) each.mockReset()
  files.annotations.mockResolvedValue(listed([])); files.position.mockResolvedValue({ position: null, earlier: null }); files.savePosition.mockResolvedValue(true)
  notes.listThreads.mockResolvedValue({ items: [] })
  confirmAccess = vi.fn(async () => true)
  window.localStorage.clear(); window.localStorage.setItem('rainver:locale', 'en')
  shown = openDocument(); space.id = 'space-1'
})
afterEach(() => { vi.useRealTimers(); clearSessionResidue() })

describe('annotations of the open version', () => {
  it('reads those around the opening page first, then the others, and shows all in the order of the pages', async () => {
    files.position.mockResolvedValue({ position: { current: at(49) }, earlier: null })
    const rest = deferred<unknown>()
    files.annotations.mockResolvedValueOnce(listed([mark('near', 50)], 3)).mockReturnValueOnce(rest.promise)
    render(view()); await wait()
    expect(files.annotations.mock.calls.map(([version, query]) => [version, query.pages])).toEqual([['v1', { from: 48, to: 54 }], ['v1', undefined]])
    expect(shown.marks()).toEqual(['near'])
    // Made here while the others are still on their way, whose list does not tell of it yet.
    files.createAnnotation.mockResolvedValue(mark('made', 0))
    await shown.selects(ANCHOR); await wait(200)
    fireEvent.keyDown(window, { key: 'h' }); await wait()
    await act(async () => rest.resolve(listed([mark('first', 0, { order: [2, 80] }), mark('near', 50), mark('last', 120)], 3)))
    expect(shown.marks()).toEqual(['first', 'made', 'near', 'last'])
  })

  it('keeps what was removed here out of a list that was read before', async () => {
    const rest = deferred<unknown>()
    files.annotations.mockResolvedValueOnce(listed([mark('one', 0)], 2)).mockReturnValueOnce(rest.promise)
    notes.deleteAnnotation.mockResolvedValue({})
    render(view()); await wait()
    if (!inspector()) fireEvent.click(screen.getByRole('button', { name: 'Show inspector' }))
    fireEvent.click(screen.getByRole('button', { name: /Words of one/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove annotation' })); await wait()
    await act(async () => rest.resolve(listed([mark('one', 0), mark('two', 1)], 2)))
    expect(shown.marks()).toEqual(['two'])
  })

  it('shows after a reload what there is then: not what is gone, and again what came back', async () => {
    const remove = async (name: RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await wait(); fireEvent.click(screen.getByRole('button', { name: 'Remove annotation' })); await wait() }
    files.annotations.mockResolvedValueOnce(listed([mark('one', 0), mark('two', 1), mark('three', 2)]))
    notes.deleteAnnotation.mockResolvedValue(1)
    render(view()); await wait(); await press('Show inspector')
    await remove(/Words of two/)
    expect(shown.marks()).toEqual(['one', 'three'])
    // Meanwhile someone took "one" back and "two" is there again. A failed write has the list read again.
    files.annotations.mockResolvedValueOnce(listed([mark('two', 1, { revision: 2 }), mark('three', 2)]))
    files.createAnnotation.mockRejectedValue(refusal(503))
    await shown.selects(ANCHOR); await wait(200); fireEvent.keyDown(window, { key: 'h' }); await wait()
    expect(shown.marks()).toEqual(['two', 'three'])
  })

  it('keeps an unsent comment until the whole list has told that its annotation is gone', async () => {
    const rest = deferred<unknown>()
    files.annotations.mockResolvedValueOnce(listed([mark('one', 0)], 2)).mockReturnValueOnce(rest.promise)
    files.annotation.mockResolvedValue({ ...mark('far', 90), quote_text: 'Words of far' })
    render(view({ annotationId: 'far' })); await wait()
    fireEvent.change(screen.getByPlaceholderText('Add a comment…'), { target: { value: 'Not sent yet' } })
    fireEvent.click(screen.getByRole('button', { name: /Words of one/ })); await wait()
    await act(async () => rest.resolve(listed([mark('one', 0), mark('far', 90)], 2)))
    fireEvent.click(screen.getByRole('button', { name: /Words of far/ })); await wait()
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Add a comment…').value).toBe('Not sent yet')
  })

  it('belongs to the version that the file itself tells, not to an older one that the page still names', async () => {
    const newer = source('v2')
    render(view({ source: newer })); await wait()
    expect(files.annotations.mock.lastCall![0]).toBe('v2')
    expect(files.position.mock.lastCall![0]).toBe('v2')
  })
})

describe('a refusal of the version', () => {
  it.each([true, false])('drops marks and tools and asks once whether the file may still be read (%s)', async reads => {
    files.annotations.mockResolvedValueOnce(listed([mark('one', 0)]))
    confirmAccess.mockResolvedValue(reads)
    render(view()); await wait()
    fireEvent.keyDown(window, { key: 'f' })
    expect(shown.marks()).toEqual(['one'])
    // Both the save of a place and the list that is read again are refused.
    files.savePosition.mockRejectedValue(refusal(404)); files.annotations.mockRejectedValue(refusal(404)); files.createAnnotation.mockRejectedValue(refusal(404))
    await shown.selects(ANCHOR); await wait(200); fireEvent.keyDown(window, { key: 'h' })
    await shown.scrolls(3); await wait(POSITION_DWELL_MS)
    expect(confirmAccess).toHaveBeenCalledOnce()
    expect(inspector()).toBeNull()
    if (reads) { expect(screen.getByText('Annotations are not available to you here.')).toBeTruthy(); expect(shown.marks()).toEqual([]) }
    else { expect(screen.getByText('You cannot open this PDF')).toBeTruthy(); expect(screen.queryByTestId('pages')).toBeNull() }
    // Without the pages nothing is left to leave focus mode with.
    expect(document.documentElement.dataset.readerFocus).toBe(reads ? 'true' : undefined)
  })

  it('writes nothing more to it, not even on leaving', async () => {
    files.annotations.mockResolvedValueOnce(listed([])).mockRejectedValue(refusal(404)); files.createAnnotation.mockRejectedValue(refusal(404))
    const { unmount } = render(view()); await wait()
    await shown.scrolls(3); await wait(POSITION_IDLE_MS)
    expect(savedPages()).toEqual([[3, false]])
    await shown.scrolls(4)
    await shown.selects(ANCHOR); await wait(200); fireEvent.keyDown(window, { key: 'h' }); await wait()
    expect(confirmAccess).toHaveBeenCalledOnce()
    fireEvent(window, new Event('pagehide')); unmount(); await wait(POSITION_DWELL_MS)
    expect(savedPages()).toEqual([[3, false]])
  })

  it('is not what a failed connection is', async () => {
    files.annotations.mockRejectedValue(refusal(503)); files.position.mockRejectedValue(refusal(503))
    render(view()); await wait()
    expect(confirmAccess).not.toHaveBeenCalled()
  })
})

describe('where it opens', () => {
  const place = { position: { current: at(9, 400) }, earlier: null }
  it('goes to the saved place, and saves nothing that the person did not do', async () => {
    files.position.mockResolvedValue(place)
    render(view()); await wait()
    expect(shown.surface.goTo.mock.calls).toEqual([[at(9, 400)]])
    await shown.settles(10); await wait(POSITION_DWELL_MS * 2)
    expect(savedPages()).toEqual([])
    await shown.scrolls(11); await wait(POSITION_IDLE_MS)
    expect(savedPages()).toEqual([[11, false]])
    await wait(POSITION_DWELL_MS)
    expect(savedPages()).toEqual([[11, false], [11, true]])
  })

  it('goes to a linked annotation before the saved place, which is replaced only once the person has stayed', async () => {
    files.position.mockResolvedValue(place)
    files.annotation.mockResolvedValue({ ...mark('linked', 4), quote_text: 'Words of linked' })
    render(view({ annotationId: 'linked', page: 7 })); await wait()
    expect(shown.surface.goTo.mock.calls).toEqual([[{ page_index: 4, rect: [72, 700, 200, 712] }]])
    await wait(POSITION_DWELL_MS - 100)
    expect(savedPages()).toEqual([])
    await wait(200)
    expect(savedPages()).toEqual([[4, true]])
  })

  it('keeps the saved place while a linked annotation is still on its way', async () => {
    files.position.mockResolvedValue(place)
    files.annotation.mockResolvedValue({ ...mark('linked', 4), quote_text: 'Words of linked' })
    const arrives = deferred<boolean>()
    shown.surface.goTo.mockImplementation(() => arrives.promise)
    const { unmount } = render(view({ annotationId: 'linked' })); await wait()
    expect(screen.getByTestId('pages').dataset.start).toBe('5')
    await shown.settles(0); await wait(POSITION_DWELL_MS * 3)
    expect(savedPages()).toEqual([])
    await act(async () => { await shown.settles(4); arrives.resolve(true) }); await wait(POSITION_DWELL_MS)
    expect(savedPages()).toEqual([[4, true]])
    unmount()
  })

  it('counts what the person does before a linked annotation is reached', async () => {
    files.position.mockResolvedValue(place)
    files.annotation.mockResolvedValue({ ...mark('linked', 4), quote_text: 'Words of linked' })
    shown.surface.goTo.mockImplementation(() => new Promise(() => {}))
    render(view({ annotationId: 'linked' })); await wait()
    await shown.scrolls(2); await wait(POSITION_DWELL_MS)
    expect(savedPages()).toEqual([[2, true]])
  })

  it('takes a jump that a person interrupted for no place of theirs', async () => {
    files.position.mockResolvedValue(place)
    files.annotation.mockResolvedValue({ ...mark('linked', 4), quote_text: 'Words of linked' })
    const arrives = deferred<boolean>()
    shown.surface.goTo.mockImplementation(() => arrives.promise)
    render(view({ annotationId: 'linked' })); await wait()
    fireEvent.wheel(screen.getByTestId('pages'))
    // The pages still show where the document opened.
    await act(async () => arrives.resolve(true)); await wait(POSITION_DWELL_MS * 2)
    expect(savedPages()).toEqual([])
  })

  it('goes to a linked annotation again, and keeps the place there, when the Space of the page changes', async () => {
    files.annotation.mockResolvedValue({ ...mark('linked', 4), quote_text: 'Words of linked' })
    shown.surface.goTo.mockImplementationOnce(() => new Promise(() => {}))
    const { rerender } = render(view({ annotationId: 'linked' })); await wait()
    space.id = 'space-2'
    rerender(view({ annotationId: 'linked' })); await wait()
    expect(shown.surface.goTo).toHaveBeenCalledTimes(2)
    await wait(POSITION_DWELL_MS)
    expect(files.savePosition.mock.lastCall).toMatchObject(['v1', { current: { page_index: 4 }, dwelled: true }, { spaceId: 'space-2' }])
  })

  /** What each Space has of the person. */
  const placesOf = (places: Record<string, PdfPlace>) => files.position.mockImplementation(async (_version: string, { spaceId }: { spaceId: string }) => ({ position: { current: places[spaceId] }, earlier: null }))
  const savedIn = (id: string) => files.savePosition.mock.calls.filter(([, , options]) => options.spaceId === id).map(([, body]) => [body.current.page_index, body.dwelled])
  const goesToSpace2 = async (rerender: (next: ReactElement) => void, over: Partial<PdfReaderProps> = {}) => { space.id = 'space-2'; rerender(view(over)); await wait() }

  it('goes to the place of the other Space when the Space of the page changes, and takes none along', async () => {
    placesOf({ 'space-1': at(9), 'space-2': at(20) })
    const { rerender } = render(view()); await wait()
    await shown.scrolls(11); await wait(POSITION_IDLE_MS)
    await goesToSpace2(rerender)
    expect(shown.surface.goTo.mock.calls).toEqual([[at(9)], [at(20)]])
    await shown.settles(20); await wait(POSITION_DWELL_MS * 2)
    expect([savedIn('space-1'), savedIn('space-2')]).toEqual([[[11, false]], []])
    await shown.scrolls(21); await wait(POSITION_IDLE_MS)
    expect(savedIn('space-2')).toEqual([[21, false]])
  })

  it.each([['annotation', { annotationId: 'linked' }], ['page', { page: 5 }]] as const)('goes to a linked %s in the other Space too, however far the person was, and keeps the place there', async (_what, link) => {
    placesOf({ 'space-1': at(9), 'space-2': at(20) })
    files.annotation.mockResolvedValue({ ...mark('linked', 4), quote_text: 'Words of linked' })
    const { rerender } = render(view(link)); await wait()
    await shown.scrolls(11); await wait(POSITION_DWELL_MS)
    shown.surface.goTo.mockClear()
    await goesToSpace2(rerender, link)
    expect(shown.surface.goTo.mock.calls).toEqual([[expect.objectContaining({ page_index: 4 })]])
    await wait(POSITION_DWELL_MS)
    expect(savedIn('space-2')).toEqual([[4, true]])
  })

  it.each([['annotation', { annotationId: 'linked' }], ['page', { page: 5 }]] as const)('keeps nothing of a linked %s while no page is in view', async (_what, link) => {
    files.position.mockResolvedValue(place)
    files.annotation.mockResolvedValue({ ...mark('linked', 4), quote_text: 'Words of linked' })
    shown.surface.goTo.mockResolvedValue(false); shown.surface.place = () => null as never
    const { unmount } = render(view(link)); await wait(POSITION_DWELL_MS * 2)
    unmount(); await wait()
    expect(savedPages()).toEqual([])
  })

  it('goes to a linked annotation that is found out long after the pages were ready, and keeps nothing until it is there', async () => {
    files.position.mockResolvedValue(place)
    const found = deferred<unknown>()
    files.annotation.mockReturnValue(found.promise)
    render(view({ annotationId: 'linked' })); await wait()
    await shown.settles(0); await wait(POSITION_DWELL_MS * 2)
    expect([shown.surface.goTo.mock.calls, savedPages()]).toEqual([[], []])
    await act(async () => found.resolve({ ...mark('linked', 4), quote_text: 'Words of linked' })); await wait(POSITION_DWELL_MS - 100)
    expect(savedPages()).toEqual([])
    await wait(200)
    expect(savedPages()).toEqual([[4, true]])
  })

  it('leaves a linked page to the viewer that stands there', async () => {
    files.position.mockResolvedValue(place)
    await shown.settles(6)
    render(view({ page: 7 })); await wait()
    expect(shown.surface.goTo).not.toHaveBeenCalled()
    expect(files.annotations.mock.calls[0]![1].pages).toEqual({ from: 5, to: 11 })
  })

  it('goes to the saved place when the linked annotation is gone, and says so', async () => {
    files.position.mockResolvedValue(place); files.annotation.mockRejectedValue(refusal(404))
    render(view({ annotationId: 'gone' })); await wait()
    expect(shown.surface.goTo.mock.calls).toEqual([[at(9, 400)]])
    expect(toasts.error).toHaveBeenCalledExactlyOnceWith('That annotation was removed, or is not shared with you.')
  })

  it('does not take a person away who is already reading, but offers the saved place', async () => {
    const late = deferred<unknown>()
    files.position.mockReturnValue(late.promise)
    render(view()); await wait()
    await shown.scrolls(2)
    await act(async () => late.resolve(place))
    expect(shown.surface.goTo).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Back to where I was' }))
    expect(shown.surface.goTo.mock.calls).toEqual([[at(9, 400)]])
  })
})

it('keeps nothing while an upload is under way, and the place of the person as soon as it is stored', async () => {
  const { rerender } = render(view({ versionId: null })); await wait()
  await shown.scrolls(5); await shown.selects(ANCHOR); await wait(200)
  expect(screen.getByRole('toolbar').textContent).toMatch(/upload/i)
  expect(screen.queryByRole('button', { name: /Highlight in/ })).toBeNull()
  for (const request of [files.annotations, files.position, files.savePosition]) expect(request).not.toHaveBeenCalled()
  rerender(view({ versionId: 'v1' })); await wait(POSITION_IDLE_MS)
  expect(shown.surface.goTo).not.toHaveBeenCalled()
  expect(savedPages()).toEqual([[5, false]])
  expect(files.annotations.mock.calls[0]![0]).toBe('v1')
})

it('goes to the saved place when the upload turns out to be a version they read, and they moved nothing meanwhile', async () => {
  files.position.mockResolvedValue({ position: { current: at(9) }, earlier: null })
  const { rerender } = render(view({ versionId: null })); await wait()
  await shown.settles(0)
  rerender(view({ versionId: 'v1' })); await wait(POSITION_DWELL_MS * 2)
  expect(shown.surface.goTo.mock.calls).toEqual([[at(9)]])
  expect(savedPages()).toEqual([])
})

const press = async (name: string | RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await wait() }
const created = () => files.createAnnotation.mock.calls.map(([body]) => [body.annotation_type, body.anchor])

describe('what is kept of a page without selecting text', () => {
  it('bookmarks the page that is read, once, and takes the bookmark away again', async () => {
    files.createAnnotation.mockResolvedValue(mark('kept', 4, { annotation_type: 'bookmark', quote: '', order: [0, 0] })); notes.deleteAnnotation.mockResolvedValue({})
    // Another person's bookmark of the page is not this one's.
    files.annotations.mockResolvedValue(listed([mark('theirs', 4, { annotation_type: 'bookmark', is_mine: false })]))
    render(view()); await wait(); await shown.scrolls(4)
    const button = screen.getByRole('button', { name: 'Bookmark this page' })
    fireEvent.click(button); fireEvent.click(button); await wait()
    expect(created()).toEqual([['bookmark', { target: 'page', parts: [{ page_index: 4 }] }]])
    expect(screen.getByRole('button', { name: 'Remove the bookmark of this page', pressed: true })).toBeTruthy()
    await shown.scrolls(5)
    expect(screen.getByRole('button', { name: 'Bookmark this page', pressed: false })).toBeTruthy()
    await shown.scrolls(4); fireEvent.keyDown(window, { key: 'b' }); await wait()
    expect(notes.deleteAnnotation).toHaveBeenCalledExactlyOnceWith('kept')
    expect(screen.getByRole('button', { name: 'Bookmark this page', pressed: false })).toBeTruthy()
  })

  it('marks an area where the person draws one, and nothing when they end it first', async () => {
    files.createAnnotation.mockResolvedValue(mark('figure', 6, { annotation_type: 'area', quote: '' }))
    render(view()); await wait()
    await press('Mark an area')
    expect(screen.getByRole('status').textContent).toMatch(/two opposite corners/)
    fireEvent.keyDown(window, { key: 'Escape' }); await wait()
    expect(screen.queryByText(/two opposite corners/)).toBeNull()
    fireEvent.keyDown(window, { key: 'a' }); await wait()
    await shown.draws(AREA); await wait()
    expect(created()).toEqual([['area', AREA]])
    expect(shown.surface.setMarks.mock.lastCall![0]).toMatchObject([{ id: 'figure', area: true }])
    expect(screen.queryByText(/two opposite corners/)).toBeNull()
  })

  it('keeps an area that is drawn while something else is still being saved', async () => {
    const first = deferred<unknown>()
    files.createAnnotation.mockReturnValueOnce(first.promise).mockResolvedValueOnce(mark('figure', 6, { annotation_type: 'area', quote: '' }))
    render(view()); await wait()
    await shown.selects(ANCHOR); await wait(200); fireEvent.keyDown(window, { key: 'h' })
    fireEvent.keyDown(window, { key: 'a' }); await wait(); await shown.draws(AREA); await wait()
    expect(created()).toEqual([['highlight', ANCHOR]])
    await act(async () => first.resolve(mark('words', 0))); await wait()
    expect(created()).toEqual([['highlight', ANCHOR], ['area', AREA]])
    expect(shown.marks()).toEqual(['words', 'figure'])
  })

  it('writes no bookmark once the version is refused, replaced or closed while the page was read', async () => {
    for (const ends of ['refused', 'replaced', 'closed'] as const) {
      const anchor = deferred<PdfAnchor>()
      const open = render(view()); await wait()
      shown.surface.pageAnchor = () => anchor.promise
      fireEvent.keyDown(window, { key: 'b' }); await wait()
      if (ends === 'refused') { files.savePosition.mockRejectedValue(refusal(404)); await shown.scrolls(4); await wait(POSITION_DWELL_MS + POSITION_IDLE_MS); expect(confirmAccess).toHaveBeenCalled() }
      else if (ends === 'replaced') { open.rerender(view({ versionId: 'v2' })); await wait() } else open.unmount()
      await act(async () => anchor.resolve(AREA)); await wait()
      expect(files.createAnnotation, ends).not.toHaveBeenCalled()
      open.unmount(); shown = openDocument(); files.savePosition.mockReset(); files.savePosition.mockResolvedValue(true)
    }
  })

  it('takes nothing over to another version that was found out or typed in one', async () => {
    shown.surface.hasText.mockResolvedValue(false)
    const open = render(view()); await wait(); await press('Show inspector'); await wait(300)
    expect(within(inspector()!).getByText(/no text to highlight/)).toBeTruthy()
    open.rerender(view({ versionId: 'v2' })); await wait()
    expect(within(inspector()!).queryByText(/no text to highlight/)).toBeNull()
  })

  it('stays above the soft keyboard of a phone', async () => {
    const viewport = Object.assign(new EventTarget(), { scale: 1, height: window.innerHeight, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    try {
      const { container } = render(view()); await wait()
      const root = container.firstElementChild as HTMLElement
      expect(root.style.getPropertyValue('--reader-keyboard-inset')).toBe('0px')
      viewport.height -= 300; act(() => { viewport.dispatchEvent(new Event('resize')) })
      expect(root.style.getPropertyValue('--reader-keyboard-inset')).toBe('300px')
    } finally { vi.unstubAllGlobals() }
  })

  it('says why nothing was marked, where it says how to mark', async () => {
    render(view()); await wait()
    await press('Mark an area')
    const tell = (shown.surface.selectArea.mock.lastCall as unknown as [AbortSignal, (trouble: string | null) => void])[1]
    act(() => tell('too_small'))
    expect(screen.getByRole('status').textContent).toMatch(/^That is too small for an area\. Draw a box/)
    act(() => tell(null))
    expect(screen.getByRole('status').textContent).toMatch(/^Draw a box/)
  })

  it('gives the keyboard back to where the questions were opened from, or to the pages when that is gone', async () => {
    render(view()); await wait()
    const open = screen.getByRole('button', { name: 'Ask your Assistant about this PDF' })
    open.focus(); await press('Ask your Assistant about this PDF')
    expect(document.activeElement).toBe(inspector())
    const close = screen.getByRole('button', { name: 'Close the panel' })
    close.focus(); await press('Close the panel')
    expect(document.activeElement).toBe(open)
    shown.surface.focus.mockClear(); await shown.selects(ANCHOR); await wait(200)
    const ask = screen.getByRole('button', { name: 'Ask your Assistant about the selected text' })
    ask.focus(); await press('Ask your Assistant about the selected text')
    shown.surface.focus.mockClear(); await press('Close the panel')
    expect(shown.surface.focus).toHaveBeenCalled()
  })

  it('keeps the keyboard in the panel when the annotations take the place of the questions', async () => {
    render(view()); await wait()
    const open = screen.getByRole('button', { name: 'Ask your Assistant about this PDF' })
    open.focus(); await press('Ask your Assistant about this PDF')
    shown.surface.focus.mockClear()
    const back = screen.getByRole('button', { name: 'Show annotations' })
    back.focus(); await press('Show annotations')
    expect(inspector()!.getAttribute('aria-label')).not.toMatch(/question/i)
    expect(document.activeElement).toBe(inspector()); expect(shown.surface.focus).not.toHaveBeenCalled()
  })

  it('says of a page without text why nothing can be highlighted there', async () => {
    shown.surface.hasText.mockResolvedValue(false)
    render(view()); await wait()
    fireEvent.keyDown(window, { key: 'h' }); await wait()
    expect(toasts.info).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/no text to highlight/))
    await press('Show inspector'); await wait(300)
    expect(within(inspector()!).getByText(/no text to highlight/)).toBeTruthy()
    expect(within(inspector()!).getByRole('button', { name: 'Document note' })).toBeTruthy()
  })

  it('tells during an upload that these come later', async () => {
    render(view({ versionId: null })); await wait()
    for (const name of ['Mark an area', 'Bookmark this page', 'Show inspector']) await press(name)
    expect(toasts.info.mock.calls).toEqual(Array(3).fill([expect.stringMatching(/when the upload is finished/)]))
    expect(shown.surface.selectArea).not.toHaveBeenCalled(); expect(files.createAnnotation).not.toHaveBeenCalled()
  })
})

describe('earlier versions of the file', () => {
  it('names those with annotations and opens each by its own address, but not a newer one', async () => {
    const other = (ordinal: number, count: number) => ({ version_id: `v${ordinal}`, ordinal, open_path: `/artifacts/a?version=v${ordinal}`, count })
    files.annotations.mockResolvedValue(listed([], 0, null, [other(1, 4), other(2, 1), other(4, 9)]))
    render(view({ versionPath: path => `${path}&project_id=p` })); await wait()
    await press('Show inspector'); await press('5 annotations on earlier versions')
    expect(screen.getAllByRole('link').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Version 21 annotation', '/spaces/space-1/artifacts/a?version=v2&project_id=p'], ['Version 14 annotations', '/spaces/space-1/artifacts/a?version=v1&project_id=p'],
    ])
  })

  it('offers the page read there, goes only when asked, and then keeps that place', async () => {
    files.position.mockResolvedValue({ position: null, earlier: { version_id: 'v0', page_index: 8 } })
    render(view()); await wait()
    expect(shown.surface.goTo).not.toHaveBeenCalled()
    await press('Go to page 9')
    expect(shown.surface.goTo.mock.calls).toEqual([[{ page_index: 8 }]])
    expect(screen.queryByText(/earlier version of this file/)).toBeNull()
    await wait(POSITION_IDLE_MS)
    expect(savedPages()).toEqual([[8, false]])
  })

  it('keeps nothing of the page read there when the pages do not get to it', async () => {
    files.position.mockResolvedValue({ position: null, earlier: { version_id: 'v0', page_index: 8 } })
    shown.surface.goTo.mockResolvedValue(false)
    render(view()); await wait(); await press('Go to page 9')
    await shown.settles(0); await wait(POSITION_DWELL_MS * 2)
    expect(savedPages()).toEqual([])
  })
})

it('is in focus mode only from when the person asks until they leave it, with the panel out of the way meanwhile', async () => {
  const focus = () => document.documentElement.dataset.readerFocus
  render(view()); await wait()
  expect(focus()).toBeUndefined()
  await press('Show inspector')
  fireEvent.keyDown(window, { key: 'f' }); await wait()
  expect([focus(), inspector()]).toEqual(['true', null])
  fireEvent.keyDown(window, { key: 'Escape' }); await wait()
  expect(focus()).toBeUndefined(); expect(inspector()).toBeTruthy()
})

describe('undoing a removal', () => {
  const removal = async () => {
    files.annotations.mockResolvedValue(listed([mark('one', 0)]))
    // Changed in another window since this one read it.
    notes.deleteAnnotation.mockResolvedValue(5)
    render(view()); await wait(); await press('Show inspector')
    fireEvent.click(screen.getByRole('button', { name: /Words of one/ })); await wait()
    fireEvent.click(screen.getByRole('button', { name: 'Remove annotation' })); await wait()
    return act(async () => { toasts.success.mock.lastCall![1].action.onClick() })
  }
  const changed = () => Object.assign(refusal(409), { code: 'annotation_changed' })

  it('brings it back from the revision that the removal made', async () => {
    files.updateAnnotation.mockResolvedValue(mark('one', 0, { revision: 6 }))
    await removal(); await wait()
    expect(files.updateAnnotation.mock.calls).toEqual([['one', { expected_revision: 5, status: 'active' }]])
    expect(shown.marks()).toEqual(['one'])
    expect(toasts.error).not.toHaveBeenCalled()
  })

  it('takes it as brought back when another window did so, and says plainly when nobody can', async () => {
    files.updateAnnotation.mockRejectedValue(changed()); files.annotation.mockResolvedValueOnce({ ...mark('one', 0, { revision: 7 }), quote_text: 'Words of one' })
    await removal(); await wait()
    expect(shown.marks()).toEqual(['one']); expect(toasts.error).not.toHaveBeenCalled()
    files.annotation.mockRejectedValue(refusal(404)); files.annotations.mockResolvedValue(listed([]))
    fireEvent.click(screen.getByRole('button', { name: /Words of one/ })); await wait()
    fireEvent.click(screen.getByRole('button', { name: 'Remove annotation' })); await wait()
    await act(async () => { toasts.success.mock.lastCall![1].action.onClick() }); await wait()
    expect(shown.marks()).toEqual([])
    expect(toasts.error).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/could not be brought back/))
  })

  it('finds out that the version is refused by now', async () => {
    files.updateAnnotation.mockImplementation(async () => { files.annotations.mockRejectedValue(refusal(403)); throw changed() })
    files.annotation.mockRejectedValue(refusal(403)); confirmAccess.mockResolvedValue(false)
    await removal(); await wait()
    expect(confirmAccess).toHaveBeenCalledOnce()
  })
})

it('gives the selection toolbar arrow keys, and the pages the keyboard back when it goes', async () => {
  files.createAnnotation.mockResolvedValue(mark('made', 0))
  render(view()); await wait(); await shown.selects(ANCHOR); await wait(200)
  const buttons = within(screen.getByRole('toolbar', { name: 'Annotate selection' })).getAllByRole('button')
  // Tab leads from the pages to it.
  expect(screen.getByTestId('pages').compareDocumentPosition(buttons[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  buttons[0]!.focus()
  for (const [key, to] of [['ArrowRight', 1], ['End', buttons.length - 1], ['ArrowRight', 0], ['ArrowLeft', buttons.length - 1], ['Home', 0]] as const) {
    fireEvent.keyDown(document.activeElement!, { key }); expect(document.activeElement).toBe(buttons[to])
  }
  fireEvent.click(buttons[0]!); await wait()
  expect(shown.surface.focus).toHaveBeenCalledOnce()
})
