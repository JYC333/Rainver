import { render, screen } from '@testing-library/react'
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
