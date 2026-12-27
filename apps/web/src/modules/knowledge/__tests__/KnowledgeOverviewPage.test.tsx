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

let activeSpaceId: string | null = 'space-a'
let membership: { spacesLoading?: boolean; spacesError?: 'failed' | null; none?: boolean } = {}
const reloadSpaces = vi.fn()
const spaces = [{ id: 'space-a', name: 'Personal', type: 'personal', role: 'owner' }, { id: 'space-b', name: 'Team', type: 'team', role: 'member' }]
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId, preferredSpaceId: 'space-a', ...membership, spaces: membership.none ? [] : spaces, reloadSpaces }), SpaceScope: () => null }))
vi.mock('../../../api/client', () => ({
  knowledgeApi: { summary: api.summary, list: api.wiki },
  notesApi: { list: api.notes },
  knowledgeSourcesApi: { list: api.sources },
}))
vi.mock('../KnowledgeSectionHeader', () => ({ default: () => null }))
vi.mock('../RetrievalBriefPanel', () => ({ default: () => <input aria-label="Brief query" /> }))

beforeEach(() => {
  activeSpaceId = 'space-a'
  membership = {}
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

it('adds up every Space, opens a recent note in its own and leaves out a Space that failed, saying so', async () => {
  activeSpaceId = null
  api.summary.mockImplementation(async ({ spaceId }: { spaceId: string }) => {
    if (spaceId === 'space-c') throw new Error('down')
    return { notes: { active: spaceId === 'space-a' ? 2 : 3, archived: 1, deleted: 0, total: 5 }, wiki: { active: 1 }, sources: { total: 4 } }
  })
  api.notes.mockImplementation(async (_query: unknown, { spaceId }: { spaceId: string }) => ({ items: [{ id: `note-${spaceId}`, title: `Note of ${spaceId}`, status: 'active', updated_at: spaceId === 'space-b' ? '2026-12-02T10:00:00Z' : '2026-12-01T10:00:00Z' }] }))
  spaces.push({ id: 'space-c', name: 'Family', type: 'household', role: 'member' })
  try {
    render(page())
    const links = await screen.findAllByRole('link', { name: /Note of space-b/ })
    expect(links[0]).toHaveAttribute('href', '/spaces/space-b/knowledge/notes/note-space-b')
    expect(screen.getByRole('link', { name: /Note of space-a/ })).toHaveAttribute('href', '/spaces/space-a/knowledge/notes/note-space-a')
    expect(screen.getByText('5', { selector: 'p' })).toBeInTheDocument()
    expect(screen.getByText('8', { selector: 'p' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Family')
  } finally { spaces.pop() }
})

it('ends its wait when there is no Space to read, or the Spaces could not be read, and can ask again', async () => {
  activeSpaceId = null
  membership = { none: true, spacesLoading: true }
  const { rerender, container } = render(page())
  expect(container.querySelector('.animate-pulse')).not.toBeNull()
  membership = { none: true, spacesError: 'failed' }
  rerender(page())
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load the Knowledge overview.')
  expect(container.querySelector('.animate-pulse')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(reloadSpaces).toHaveBeenCalledTimes(1)
  membership = { none: true }
  rerender(page())
  expect(screen.getByText('No space to show')).toBeVisible()
  expect(container.querySelector('.animate-pulse')).toBeNull()
  expect(api.notes).not.toHaveBeenCalled()
  membership = {}
  rerender(page())
  expect(await screen.findByText(emptyNotes)).toBeVisible()
})

it('shows nothing of a Space the person has left while the rest is read again', async () => {
  activeSpaceId = null
  api.notes.mockImplementation(async (_query: unknown, { spaceId }: { spaceId: string }) => ({ items: [{ id: `note-${spaceId}`, title: `Note of ${spaceId}`, status: 'active', updated_at: '2026-12-01T10:00:00Z' }] }))
  const { rerender } = render(page())
  await screen.findAllByRole('link', { name: /Note of space-b/ })
  let answer!: (value: { items: never[] }) => void
  api.notes.mockReturnValue(new Promise(resolve => { answer = resolve }))
  const [left] = spaces.splice(1, 1)
  try {
    rerender(page())
    expect(screen.queryByText(/Note of space-b/)).not.toBeInTheDocument()
    await act(async () => answer({ items: [] }))
    expect(screen.getByText(emptyNotes)).toBeVisible()
  } finally { spaces.push(left!) }
})
