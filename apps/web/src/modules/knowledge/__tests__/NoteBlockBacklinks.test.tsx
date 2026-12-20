import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { notesApi } from '../../../api/client'
import { NoteBlockBacklinks } from '../NoteBlockBacklinks'

vi.mock('../../../api/client', () => ({ notesApi: { blockBacklinks: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space' }),
}))

it('shows the authorized excerpt and links to the exact source paragraph', async () => {
  vi.mocked(notesApi.blockBacklinks).mockResolvedValue([
    { note_id: 'source', block_id: 'paragraph-2', title: 'Source note', excerpt: 'The cited paragraph' },
  ])
  render(
    <MemoryRouter>
      <NoteBlockBacklinks noteId="target" hasNoteLinks={false} />
    </MemoryRouter>,
  )

  expect(await screen.findByRole('link', { name: 'Source note' }))
    .toHaveAttribute('href', '/spaces/space/knowledge/notes/source#note-block-paragraph-2')
  expect(screen.getByText('The cited paragraph')).toBeVisible()
  expect(notesApi.blockBacklinks).toHaveBeenCalledWith('target')
})

it('groups by source and keeps exact paragraph destinations when filtering cards', async () => {
  vi.mocked(notesApi.blockBacklinks).mockResolvedValue([
    { note_id: 'a', block_id: 'one', title: 'Essay', excerpt: 'Introduction' },
    { note_id: 'a', block_id: 'two', title: 'Essay', excerpt: 'Supporting evidence' },
    { note_id: 'b', block_id: 'one', title: 'Brief', excerpt: 'Overview' },
  ])
  const { container } = render(
    <MemoryRouter><NoteBlockBacklinks noteId="target" hasNoteLinks={false} /></MemoryRouter>,
  )
  const ui = within(container)
  const search = await ui.findByRole('searchbox')
  expect(ui.getByRole('status')).toHaveTextContent('2')
  expect(ui.getByText('Supporting evidence')).not.toBeVisible()
  fireEvent.click(ui.getByRole('button', { name: 'Grid' }))
  expect(ui.getByRole('button', { name: 'List' })).toBeVisible()
  fireEvent.change(search, { target: { value: 'EVIDENCE' } })
  expect(ui.getByRole('status')).toHaveTextContent('1')
  expect(ui.getByRole('link')).toHaveAttribute('href', '/spaces/space/knowledge/notes/a#note-block-two')
  expect(ui.getByText('evidence', { selector: 'mark' })).toBeVisible()
  expect(ui.queryByText('Brief')).toBeNull()
})
