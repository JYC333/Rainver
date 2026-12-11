import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import KnowledgeOverviewPage from '../KnowledgeOverviewPage'

const api = vi.hoisted(() => ({
  summary: vi.fn(),
  notes: vi.fn(),
  wiki: vi.fn(),
  sources: vi.fn(),
}))

let activeSpaceId = 'space-a'
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId }) }))
vi.mock('../../../api/client', () => ({
  knowledgeApi: { summary: api.summary, list: api.wiki },
  notesApi: { list: api.notes },
  knowledgeSourcesApi: { list: api.sources },
}))
vi.mock('../KnowledgeSectionHeader', () => ({ default: () => null }))
vi.mock('../RetrievalBriefPanel', () => ({ default: () => <input aria-label="Brief query" /> }))

beforeEach(() => {
  activeSpaceId = 'space-a'
  vi.resetAllMocks()
  api.summary.mockResolvedValue(null)
  api.notes.mockResolvedValue({ items: [] })
  api.wiki.mockResolvedValue({ items: [] })
  api.sources.mockResolvedValue({ items: [] })
})

const emptyNotes = /No notes yet/
const oldNotes = { items: [{ id: 'note-a', title: 'Space A note', status: 'active', updated_at: '2026-11-30T10:00:00Z' }] }

function page() {
  return <MemoryRouter><KnowledgeOverviewPage /></MemoryRouter>
}

it('ignores an old space response after the new overview has loaded', async () => {
  let resolveOld!: (result: typeof oldNotes) => void
  api.notes.mockReturnValueOnce(new Promise<typeof oldNotes>(resolve => { resolveOld = resolve }))
  const { rerender } = render(page())

  activeSpaceId = 'space-b'
  rerender(page())
  expect(await screen.findByText(emptyNotes)).toBeVisible()
  await act(async () => { resolveOld(oldNotes) })

  expect(screen.queryAllByText('Space A note')).toHaveLength(0)
  expect(screen.getByText(emptyNotes)).toBeVisible()
})

it('shows a retryable error instead of empty data when notes fail to load', async () => {
  api.notes.mockRejectedValueOnce(new Error('offline'))
  render(page())

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the Knowledge overview.')
  expect(screen.queryByText(emptyNotes)).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: 'Brief query' }), { target: { value: 'Draft query' } })
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

  expect(await screen.findByText(emptyNotes)).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Brief query' })).toHaveValue('Draft query')
  expect(api.notes).toHaveBeenCalledTimes(2)
})
