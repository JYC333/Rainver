import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReadingExcerpt } from '@rainver/protocol'
import { ApiRequestError, readingNotesApi } from '../../../api/client'
import { publishNoteChanged } from '../../../core/noteEvents'
import { NoteBlockReferenceScope } from '../NoteBlockReference'
import { RichTextEditor } from '../RichTextEditor'
import type { RichTextEditorHandle } from '../types'

const shown = (more: Partial<Extract<ReadingExcerpt, { hidden: false }>> = {}): ReadingExcerpt => ({
  id: 'one', hidden: false, annotation_type: 'highlight', origin: 'person', question: null, cited_pages: [], color: 'green', quote_text: 'zebrafish\nquotation', page_index: 3, page_label: 'iv',
  source_title: 'A closed paper', shared: false, plain: false, open_path: '/spaces/space/library/items/item?annotation=mark', can_share: true, ...more,
})
const content = { type: 'doc', content: [
  { type: 'paragraph', attrs: { blockId: 'a' }, content: [{ type: 'text', text: 'before' }] },
  { type: 'readingExcerpt', attrs: { blockId: 'b', excerptId: 'one' } },
  { type: 'paragraph', attrs: { blockId: 'c' }, content: [{ type: 'text', text: 'after' }] },
] }
const read = vi.spyOn(readingNotesApi, 'excerpts')
beforeEach(() => { read.mockReset() })
afterEach(() => { vi.clearAllMocks() })

function show({ device, initial = content }: { device?: { online: boolean }; initial?: object } = {}) {
  const editor = createRef<RichTextEditorHandle>(), isCurrent = () => true, localPreview = () => undefined
  const page = (device?: { online: boolean }) => <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <NoteBlockReferenceScope.Provider value={{ spaceId: 'space', hostNoteId: 'note', isCurrent, ...(device && { localPreview, ...device }) }}>
      <RichTextEditor ref={editor} initialContent={initial as never} variant="page" />
    </NoteBlockReferenceScope.Provider>
  </MemoryRouter>
  const view = render(page(device))
  const saved = () => editor.current!.getSnapshot()
  return { ...view, saved, connect: (online: boolean) => view.rerender(page({ online })) }
}

it('shows the quote with its source, page and way back, and keeps every word of it out of what is saved', async () => {
  read.mockResolvedValue([shown()])
  const { saved } = show()
  expect(await screen.findByText(/zebrafish/)).toBeInTheDocument()
  expect(screen.getByText('A closed paper · Page iv')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Open in document' })).toHaveAttribute('href', '/spaces/space/library/items/item?annotation=mark')
  expect(read.mock.calls[0]).toEqual(['note', { spaceId: 'space' }])
  expect(JSON.stringify(saved())).toContain('"excerptId":"one"')
  expect(JSON.stringify(saved())).not.toMatch(/zebrafish|closed paper/)
})

it('marks an answer as AI-generated and shows its question and the pages it names', async () => {
  read.mockResolvedValue([shown({ annotation_type: 'answer', origin: 'agent', question: 'What is it about?', quote_text: 'About fish.', page_index: null, page_label: null,
    cited_pages: [{ page_index: 2, open_path: '/spaces/space/library/items/item?page=3' }, { page_index: 6, open_path: null }] })])
  show()
  expect(await screen.findByText('What is it about?')).toBeInTheDocument()
  expect(screen.getByText('About fish.')).toBeInTheDocument()
  expect(screen.getByText('AI-generated')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: '3' })).toHaveAttribute('href', '/spaces/space/library/items/item?page=3')
  expect(screen.queryByRole('link', { name: '7' })).toBeNull()
})

it('asks nothing for a Note without references', async () => {
  show({ initial: { type: 'doc', content: [content.content[0]] } })
  await screen.findByText('before')
  await new Promise(done => setTimeout(done, 20))
  expect(read).not.toHaveBeenCalled()
})

it('says the same of a hidden, a foreign and a refused reference, and takes a quote off the screen', async () => {
  const hidden = 'A passage from a document is not shown here.'
  read.mockResolvedValueOnce([{ id: 'one', hidden: true }]).mockResolvedValueOnce([shown()]).mockResolvedValueOnce([]).mockResolvedValueOnce([shown()]).mockRejectedValueOnce(new Error('gone'))
  const { container } = show(), again = () => act(async () => publishNoteChanged({ noteId: 'note', projectId: null, reason: 'edit' }))
  const block = () => container.querySelector('[data-reading-excerpt]')!
  await screen.findByText(hidden)
  const said = block().innerHTML
  expect(block().querySelectorAll('a, button')).toHaveLength(0)
  for (let round = 0; round < 2; round++) {
    await again(); await screen.findByText(/zebrafish/)
    await again(); await screen.findByText(hidden)
    expect(block().innerHTML).toBe(said)
  }
})

it('asks once at the start, and again for a reference that comes back after it was taken out', async () => {
  read.mockResolvedValueOnce([shown()]).mockResolvedValueOnce([]).mockResolvedValueOnce([shown()])
  const { container } = show(), commands = () => (container.querySelector('.ProseMirror') as unknown as { editor: Editor }).editor.commands
  await screen.findByText(/zebrafish/)
  await new Promise(done => setTimeout(done, 20))
  expect(read).toHaveBeenCalledTimes(1)
  act(() => { commands().setContent({ type: 'doc', content: [content.content[0]] }) })
  await waitFor(() => expect(container.querySelector('[data-reading-excerpt]')).toBeNull())
  // Somebody who did not make the reference is told of none that the saved Note does not name.
  await act(async () => publishNoteChanged({ noteId: 'note', projectId: null, reason: 'edit' }))
  act(() => { commands().undo() })
  expect(await screen.findByText(/zebrafish/)).toBeInTheDocument()
  expect(read).toHaveBeenCalledTimes(3)
})

const later = 'A quote from a document is shown here when you are online.'
it('does not ask from a device without a connection, and shows the quote once there is one', async () => {
  read.mockResolvedValue([shown()])
  const { connect } = show({ device: { online: false } })
  expect(await screen.findByText(later)).toBeInTheDocument()
  expect(read).not.toHaveBeenCalled()
  connect(true)
  expect(await screen.findByText(/zebrafish/)).toBeInTheDocument()
  expect(screen.queryByText(later)).toBeNull()
})

it('tells on a device a server that does not answer from one that refuses', async () => {
  read.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new ApiRequestError('gone', 404))
  show({ device: { online: true } })
  expect(await screen.findByText(later)).toBeInTheDocument()
  await act(async () => publishNoteChanged({ noteId: 'note', projectId: null, reason: 'edit' }))
  expect(await screen.findByText('A passage from a document is not shown here.')).toBeInTheDocument()
})

it('shares the quote and stops, and offers it only to who may', async () => {
  const share = vi.spyOn(readingNotesApi, 'share').mockResolvedValue({} as never)
  read.mockResolvedValueOnce([shown()]).mockResolvedValueOnce([shown({ shared: true, can_share: false })]).mockResolvedValueOnce([shown({ can_share: false })])
  show()
  fireEvent.click(await screen.findByRole('button', { name: 'Share quote' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Stop sharing quote' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: /sharing quote|Share quote/ })).toBeNull())
  expect(share.mock.calls.map(([id, on]) => [id, on])).toEqual([['one', true], ['one', false]])
})

it('becomes ordinary paragraphs only when the server lets the words go', async () => {
  const convert = vi.spyOn(readingNotesApi, 'convert').mockResolvedValueOnce('marked').mockResolvedValueOnce('text')
  read.mockResolvedValueOnce([shown({ can_share: false })]).mockResolvedValue([shown({ plain: true })])
  const { container, saved } = show()
  fireEvent.click(await screen.findByRole('button', { name: 'Convert to text' }))
  // Shown as text, with its source, and still a reference.
  await waitFor(() => expect(container.querySelector('[data-reading-excerpt] blockquote')).toBeNull())
  expect(screen.getByText('A closed paper · Page iv')).toBeInTheDocument()
  expect(JSON.stringify(saved())).not.toContain('zebrafish')
  fireEvent.click(screen.getByRole('button', { name: 'Convert to text' }))
  await waitFor(() => expect(container.querySelector('[data-reading-excerpt]')).toBeNull())
  expect(convert).toHaveBeenCalledTimes(2)
  const blocks = (saved().content_json as { content: { type: string; content?: { text: string }[] }[] }).content
  expect(blocks.map(block => [block.type, block.content?.[0]?.text])).toEqual([['paragraph', 'before'], ['paragraph', 'zebrafish'], ['paragraph', 'quotation'], ['paragraph', 'after']])
})
