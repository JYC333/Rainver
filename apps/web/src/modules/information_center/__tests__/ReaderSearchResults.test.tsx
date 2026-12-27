import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { informationCenterApi } from '../../../api/informationCenter'
import { readingNotesApi } from '../../../api/readingNotes'
import { ApiRequestError } from '../../../api/transport'
import { sourcesApi } from '../../../api/sources'
import { ReaderSearchResults } from '../ReaderSearchResults'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ spaces: [{ id: 'one', name: 'Lab', type: 'team' }, { id: 'two', name: 'Home', type: 'personal' }] }) }))
vi.mock('../../../api/readingNotes', () => ({ readingNotesApi: { search: vi.fn(), searchableTexts: vi.fn() } }))
vi.mock('../../../api/informationCenter', () => ({ informationCenterApi: { librarySearch: vi.fn() } }))
vi.mock('../../../api/sources', () => ({ sourcesApi: { itemAction: vi.fn() } }))

const nothing = { annotations: [], notes: [], more_notes: false, next_cursor: null }
const annotation = {
  id: 'a1', document_type: 'file_version', document_id: 'v1', annotation_type: 'highlight', color: 'yellow', label: null, quote: 'the attention span', quote_truncated: false, page_index: 2, page_label: null,
  earlier_version: null, shared: false, is_mine: true, author_name: 'Me', origin: 'person', comments: { count: 0, first: null, first_origin: null }, open_path: '/library/items/i1?annotation=a1', created_at: '2026-12-25T00:00:00Z', document_title: 'A paper', matched_comment: null,
} as const
const show = (props: Partial<Parameters<typeof ReaderSearchResults>[0]> = {}) => render(<MemoryRouter><ReaderSearchResults q="attention" projectId={null} {...props} /></MemoryRouter>)

beforeEach(() => {
  vi.mocked(informationCenterApi.librarySearch).mockReset().mockResolvedValue({ results: [], next_cursor: null })
  vi.mocked(readingNotesApi.search).mockReset().mockResolvedValue(nothing)
  vi.mocked(readingNotesApi.searchableTexts).mockReset().mockResolvedValue({ items: [], next_cursor: null })
  vi.mocked(sourcesApi.itemAction).mockReset().mockResolvedValue({} as never)
})
afterEach(() => vi.useRealTimers())

it('lists what each Space holds, links to the annotation and the note, and says nothing of a Space without any', async () => {
  vi.mocked(readingNotesApi.search).mockImplementation(async (_q, _project, _cursor, options) => options.spaceId === 'one'
    ? { ...nothing, annotations: [{ ...annotation }], notes: [{ id: 'n1', title: 'My thoughts', updated_at: '2026-12-25T00:00:00Z', open_path: '/knowledge/notes/n1' }] } : nothing)
  show()
  expect(await screen.findByRole('link', { name: /the attention span/ })).toHaveAttribute('href', '/spaces/one/library/items/i1?annotation=a1')
  expect(screen.getByRole('link', { name: 'My thoughts' })).toHaveAttribute('href', '/spaces/one/knowledge/notes/n1')
  expect(screen.getByText('A paper · Page 3')).toBeInTheDocument()
  expect(screen.queryByText('Home')).not.toBeInTheDocument()
})

it('asks one Space and Project alone when the page is about them, and offers a failed search again', async () => {
  vi.mocked(readingNotesApi.search).mockRejectedValueOnce(new Error('down'))
  show({ spaceId: 'two', projectId: 'p1' })
  fireEvent.click(within(await screen.findByRole('alert')).getByRole('button'))
  await waitFor(() => expect(readingNotesApi.search).toHaveBeenCalledTimes(2))
  expect(readingNotesApi.search).toHaveBeenLastCalledWith('attention', 'p1', null, expect.objectContaining({ spaceId: 'two' }))
})

const inText = (key: string, live: object[]) => ({ key, title: `Paper ${key}`, live: live.map(copy => ({ space_name: null, project: null, ...copy })), retained: [] }) as never

it('lists the documents that have the words in their text, and opens each with them', async () => {
  vi.mocked(informationCenterApi.librarySearch).mockResolvedValueOnce({ results: [inText('a', [{ space_id: 'one', reader_path: '/spaces/one/library/items/i1?from=library', project: { id: 'p', name: 'Thesis' } }]), inText('gone', [])], next_cursor: 'c1' }).mockRejectedValueOnce(new Error('down'))
  show()
  const found = await screen.findByRole('region', { name: 'In the text of documents' }), link = within(found).getByRole('link', { name: /Paper a/ })
  expect(link).toHaveAttribute('href', '/spaces/one/library/items/i1?from=library&find=attention')
  expect(link).toHaveTextContent('Lab · Thesis')
  expect(within(found).queryByText('Paper gone')).not.toBeInTheDocument()
  expect(informationCenterApi.librarySearch).toHaveBeenCalledWith({ q: 'attention', match: 'text' }, expect.any(AbortSignal))
  fireEvent.click(within(found).getByRole('button', { name: 'Show more' }))
  expect(await within(found).findByRole('alert')).toHaveTextContent('The text of documents could not be searched.')
  expect(link).toBeInTheDocument()
})

it('searches the texts of the one Project it is about, and none in My library, which has done so', async () => {
  const { unmount } = show({ spaceId: 'two', projectId: 'p1' })
  await waitFor(() => expect(informationCenterApi.librarySearch).toHaveBeenCalledWith({ q: 'attention', match: 'text', space_id: 'two', project_id: 'p1' }, expect.any(AbortSignal)))
  unmount(); vi.mocked(informationCenterApi.librarySearch).mockClear()
  show({ texts: false })
  await waitFor(() => expect(readingNotesApi.search).toHaveBeenCalled())
  expect(informationCenterApi.librarySearch).not.toHaveBeenCalled()
})

it('keeps what was found when the next page fails, and drops it when it is refused', async () => {
  const first = { ...nothing, annotations: [{ ...annotation }], next_cursor: 'c1' }
  vi.mocked(readingNotesApi.search).mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new ApiRequestError('gone', 404))
  show({ spaceId: 'one' })
  await screen.findByRole('link', { name: /the attention span/ })
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  const alert = await screen.findByRole('alert')
  expect(screen.getByRole('link', { name: /the attention span/ })).toBeInTheDocument()
  fireEvent.click(within(alert).getByRole('button'))
  await waitFor(() => expect(readingNotesApi.search).toHaveBeenLastCalledWith('attention', null, 'c1', expect.anything()))
  await waitFor(() => expect(screen.queryByRole('link', { name: /the attention span/ })).not.toBeInTheDocument())
})

it('shows for another Project of the same Space what that one has, and nothing of the one before', async () => {
  vi.mocked(readingNotesApi.search).mockImplementation(async (_q, project) => project === 'p1' ? { ...nothing, annotations: [{ ...annotation }] } : nothing)
  vi.mocked(readingNotesApi.searchableTexts).mockImplementation(async ({ projectId }) => ({ items: projectId === 'p1' ? [{ source_item_id: 'i1', title: 'Scan of the first', state: 'none' } as never] : [], next_cursor: null }))
  const page = (projectId: string) => <MemoryRouter><ReaderSearchResults q="attention" spaceId="two" projectId={projectId} /></MemoryRouter>
  const { rerender } = render(page('p1'))
  await screen.findByRole('link', { name: /the attention span/ })
  fireEvent.click(screen.getByRole('button', { name: 'Extract text so it can be searched' }))
  await screen.findByText('Scan of the first')
  rerender(page('p2'))
  await waitFor(() => expect(readingNotesApi.search).toHaveBeenLastCalledWith('attention', 'p2', null, expect.objectContaining({ spaceId: 'two' })))
  await waitFor(() => expect(readingNotesApi.searchableTexts).toHaveBeenLastCalledWith({ cursor: null, projectId: 'p2' }, expect.objectContaining({ spaceId: 'two' })))
  expect(screen.queryByRole('link', { name: /the attention span/ })).not.toBeInTheDocument()
  expect(screen.queryByText('Scan of the first')).not.toBeInTheDocument()
})

it('lists the PDFs of the Project alone that the page is about', async () => {
  show({ spaceId: 'two', projectId: 'p1' })
  fireEvent.click(screen.getByRole('button', { name: 'Extract text so it can be searched' }))
  await waitFor(() => expect(readingNotesApi.searchableTexts).toHaveBeenCalledWith({ cursor: null, projectId: 'p1' }, expect.objectContaining({ spaceId: 'two' })))
})

it.each(['a', ' a ', 'x'.repeat(201)])('asks nothing for words that the search does not take (%#)', q => {
  const { container } = show({ q })
  expect(container).toBeEmptyDOMElement()
  expect(readingNotesApi.search).not.toHaveBeenCalled()
})

it('extracts the chosen PDFs, follows how far they are, and offers no second try for a scan', async () => {
  const pdf = (id: string, state: string) => ({ source_item_id: id, title: `PDF ${id}`, open_path: `/library/items/${id}`, state }) as never
  vi.mocked(readingNotesApi.searchableTexts).mockImplementation(async ({ ids }) => ids
    ? { items: [pdf('a', 'ready'), pdf('b', 'no_text')], next_cursor: null }
    : { items: [pdf('a', 'none'), pdf('b', 'none'), pdf('known', 'ready')], next_cursor: null })
  show({ spaceId: 'one' })
  fireEvent.click(screen.getByRole('button', { name: 'Extract text so it can be searched' }))
  expect(await screen.findByText('PDF a')).toBeInTheDocument()
  expect(screen.queryByText('PDF known')).not.toBeInTheDocument()
  vi.useFakeTimers({ shouldAdvanceTime: true })
  fireEvent.click(screen.getByLabelText('Select all shown'))
  fireEvent.click(screen.getByRole('button', { name: 'Extract text (2)' }))
  await waitFor(() => expect(screen.getAllByText('Waiting')).toHaveLength(2))
  expect(vi.mocked(sourcesApi.itemAction).mock.calls.map(([id, action, options]) => [id, action, options?.spaceId])).toEqual([['a', 'extract_text', 'one'], ['b', 'extract_text', 'one']])
  await act(async () => { await vi.advanceTimersByTimeAsync(2_600) })
  expect(await screen.findByText('Can be searched')).toBeInTheDocument()
  expect(screen.getByText(/probably a scan/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Extract text' })).not.toBeInTheDocument()
  // Nothing is under way, so nothing is asked any more.
  const asked = vi.mocked(readingNotesApi.searchableTexts).mock.calls.length
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(vi.mocked(readingNotesApi.searchableTexts).mock.calls).toHaveLength(asked)
})
