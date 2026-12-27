import { stubScrollToEnd } from './scrollToEnd'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReadingNoteAnnotation, ReadingNoteDocument } from '@rainver/protocol'
import { readingNotesApi } from '../../../api/client'
import { ReadingNoteDocumentView, ReadingNotesList, type ReadingDocument } from '../ReadingNotes'

const paper = (id: string, more: Partial<ReadingNoteDocument> = {}): ReadingNoteDocument => ({
  document_type: 'file_version', document_id: id, title: `Paper ${id}`, open_path: `/library/items/${id}`, is_pdf: true,
  annotation_count: 2, comment_count: 1, last_activity_at: '2026-12-01T10:00:00Z', note: null, ...more,
})
const marked = (id: string, more: Partial<ReadingNoteAnnotation> = {}): ReadingNoteAnnotation => ({
  id, document_type: 'file_version', document_id: 'one', annotation_type: 'highlight', color: 'green', label: null, quote: `quote ${id}`, quote_truncated: false,
  page_index: 2, page_label: '3', earlier_version: null, shared: false, is_mine: true, author_name: 'Me', origin: 'person', comments: { count: 0, first: null, first_origin: null },
  open_path: `/library/items/one?annotation=${id}`, created_at: '2026-12-01T10:00:00Z', ...more,
})
afterEach(() => vi.unstubAllGlobals())
const documents = vi.spyOn(readingNotesApi, 'documents'), annotations = vi.spyOn(readingNotesApi, 'annotations')
const wrapper = ({ children }: { children: React.ReactNode }) => <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>{children}</MemoryRouter>
beforeEach(() => { documents.mockReset(); annotations.mockReset() })

it('lists the documents of each Space with their counts, the next ones as the end comes near', async () => {
  const { scrollToEnd } = stubScrollToEnd()
  documents.mockImplementation(async (cursor, options) => options!.spaceId === 'a'
    ? cursor ? { items: [paper('one'), paper('two', { comment_count: 0, annotation_count: 1 })], next_cursor: null } : { items: [paper('one')], next_cursor: 'more' }
    : { items: [], next_cursor: null })
  const select = vi.fn()
  render(<ReadingNotesList spaces={[{ id: 'a', name: 'Lab' }, { id: 'b', name: 'Home' }]} selected={null} select={select} selectNote={vi.fn()} />, { wrapper })
  const first = await screen.findByRole('button', { name: /Paper one/ })
  expect(first).toHaveTextContent('2 annotations · 1 comment')
  expect(screen.getByRole('heading', { name: 'Lab' })).toBeInTheDocument()
  // A Space with nothing marked in it takes no place.
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Home' })).toBeNull())
  await scrollToEnd()
  expect(await screen.findByRole('button', { name: /Paper two/ })).toHaveTextContent('1 annotation ·')
  expect(screen.getAllByRole('button', { name: /Paper one/ })).toHaveLength(1)
  fireEvent.click(first)
  expect(select).toHaveBeenCalledWith({ ...paper('one'), space_id: 'a' })
})

it('lists a document for its note alone, and opens the note from its own line', async () => {
  const note = { id: 'n1', space_id: 'home' }
  documents.mockResolvedValue({ items: [paper('one', { annotation_count: 0, comment_count: 0, note }), paper('two')], next_cursor: null })
  const select = vi.fn(), selectNote = vi.fn(), list = (openNote?: string) => <ReadingNotesList spaces={[{ id: 'a', name: 'Lab' }]} selected={null} openNote={openNote} select={select} selectNote={selectNote} />
  const { rerender } = render(list(), { wrapper })
  const line = await screen.findByRole('button', { name: 'Document note: Paper one' })
  expect(line).toHaveTextContent('Document note')
  // Nothing is marked in it, so nothing is counted, and what has no note says nothing of one.
  expect(screen.getByRole('button', { name: /^Paper one/ })).not.toHaveTextContent('annotation')
  expect(screen.getAllByRole('button', { name: /^Document note/ })).toHaveLength(1)
  fireEvent.click(line)
  expect(selectNote).toHaveBeenCalledExactlyOnceWith({ ...paper('one', { annotation_count: 0, comment_count: 0, note }), space_id: 'a' }, note)
  expect(select).not.toHaveBeenCalled()
  // Every such note begins with the same title, so the list tells which one is open.
  expect(line).not.toHaveAttribute('aria-current')
  rerender(list('n1'))
  expect(line).toHaveAttribute('aria-current', 'true')
})

it('says once that nothing is there, and drops what was listed when it can no longer be read', async () => {
  documents.mockResolvedValue({ items: [], next_cursor: null })
  const { unmount } = render(<ReadingNotesList spaces={[{ id: 'a', name: 'Lab' }, { id: 'b', name: 'Home' }]} selected={null} select={vi.fn()} selectNote={vi.fn()} />, { wrapper })
  expect(await screen.findAllByText(/Nothing here yet/)).toHaveLength(1)
  unmount()
  documents.mockReset().mockResolvedValueOnce({ items: [paper('one')], next_cursor: null }).mockRejectedValueOnce(new Error('refused'))
  render(<ReadingNotesList spaces={[{ id: 'a', name: 'Lab' }]} selected={null} select={vi.fn()} selectNote={vi.fn()} />, { wrapper })
  await screen.findByRole('button', { name: /Paper one/ })
  act(() => { window.dispatchEvent(new Event('focus')) })
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your annotations.')
  expect(screen.queryByText('Paper one')).toBeNull()
})

const view = (more: Partial<ReadingDocument> = {}) => {
  const open = vi.fn()
  // As the workbench keeps it, with the list beside it.
  function Beside() {
    const [document, setDocument] = useState<ReadingDocument>({ ...paper('one'), space_id: 'a', ...more })
    return <><ReadingNotesList spaces={[{ id: 'a', name: 'Lab' }]} selected={document} select={vi.fn()} selectNote={vi.fn()} />
      <ReadingNoteDocumentView document={document} back={vi.fn()} noted={note => setDocument(now => ({ ...now, note }))} open={open} /></>
  }
  documents.mockResolvedValue({ items: [paper('one')], next_cursor: null })
  render(<Beside />, { wrapper })
  return open
}

it('shows each annotation with its place, comment and way back, in the order it was answered in', async () => {
  annotations.mockResolvedValue({ items: [
    marked('late', { comments: { count: 3, first: 'a thought', first_origin: 'agent' }, earlier_version: 1, is_mine: false, author_name: 'Ada', shared: true }),
    marked('region', { quote: '', annotation_type: 'area', page_label: null, page_index: 6 }),
    marked('text', { page_index: null, page_label: null, open_path: '/library/items/one?view=text&annotation=text' }),
  ], next_cursor: null })
  view()
  await screen.findByText('quote late')
  const [late, region, text] = within(screen.getByRole('article')).getAllByRole('listitem')
  expect(late).toHaveTextContent(/Page 3.*Earlier version \(1\).*Ada.*Shared.*quote late.*a thought.*\+2 more comments/)
  expect(region).toHaveTextContent(/Page 7.*Marked area/)
  expect(text).toHaveTextContent(/In the text.*quote text/)
  // The comment is a model's; the annotation it stands on is a person's.
  expect(within(late!).getAllByText('AI-generated')).toHaveLength(1)
  expect(within(text!).queryByText('AI-generated')).toBeNull()
  expect(within(text!).getByRole('link', { name: 'Open in document' })).toHaveAttribute('href', '/spaces/a/library/items/one?view=text&annotation=text')
})

it('makes a note only when the person starts writing or adds an annotation, and opens the one there is', async () => {
  annotations.mockResolvedValue({ items: [marked('late')], next_cursor: null })
  const start = vi.spyOn(readingNotesApi, 'startNote').mockResolvedValue({ id: 'new', space_id: 'home' })
  const add = vi.spyOn(readingNotesApi, 'addToNote').mockResolvedValue({ id: 'new', space_id: 'home' })
  const open = view()
  const button = await screen.findByRole('button', { name: 'Add to note' })
  expect(start).not.toHaveBeenCalled()
  fireEvent.click(button)
  await waitFor(() => expect(add).toHaveBeenCalledWith('late', 'Document notes', { spaceId: 'a' }))
  await waitFor(() => expect(button).toBeEnabled())
  expect(open).not.toHaveBeenCalled()
  // The document has a note now: it is opened, and the list has it.
  expect(screen.getByRole('button', { name: 'Document note: Paper one' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Open note' }))
  await waitFor(() => expect(open).toHaveBeenCalledWith({ id: 'new', space_id: 'home' }))
  expect(start).not.toHaveBeenCalled()
  cleanup()
  const begun = view()
  fireEvent.click(await screen.findByRole('button', { name: 'Start writing' }))
  await waitFor(() => expect(begun).toHaveBeenCalledWith({ id: 'new', space_id: 'home' }))
  start.mockClear(); cleanup()
  const other = view({ note: { id: 'there', space_id: 'home' } })
  fireEvent.click(screen.getByRole('button', { name: 'Open note' }))
  await waitFor(() => expect(other).toHaveBeenCalledWith({ id: 'there', space_id: 'home' }))
  expect(start).not.toHaveBeenCalled()
})
