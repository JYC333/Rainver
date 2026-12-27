import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom'
import type { ReactNode } from 'react'
import KnowledgeDetailPage from '../KnowledgeDetailPage'
import KnowledgePage from '../KnowledgePage'
import SourcesPage from '../SourcesPage'
import { allSpacesApi, knowledgeApi, knowledgeSourcesApi } from '../../../api/client'
import type { KnowledgeItem, KnowledgeItemSummary, KnowledgeRelation, KnowledgeSourceSummary, Page } from '../../../types/api'

const scope = vi.hoisted(() => ({ activeSpaceId: 'space-a' as string | null, activeSpaceName: 'Space A', userId: 'owner',
  spaces: [{ id: 'space-a', name: 'Research', type: 'personal', role: 'owner' }, { id: 'space-b', name: 'Research', type: 'team', role: 'member' }] }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => scope }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, spaceId }: { to: string; children: ReactNode; spaceId?: string }) => <a href={spaceId ? `/spaces/${spaceId}${to}` : to}>{children}</a>,
}))
vi.mock('../../../api/client', () => ({
  allSpacesApi: { list: vi.fn() },
  knowledgeApi: { list: vi.fn(), search: vi.fn(), feedback: vi.fn(), get: vi.fn(), relations: vi.fn(), proposeArchive: vi.fn() },
  knowledgeSourcesApi: { list: vi.fn() },
}))
vi.mock('../../focusAreas/FocusAreaField', () => ({ FocusAreaField: () => null }))
vi.mock('../KnowledgeDetailHeader', () => ({ default: ({ item, onArchive }: { item: KnowledgeItem; onArchive: () => void }) =>
  <div><h1>{item.title}</h1><p>{item.content}</p><button onClick={onArchive}>Archive item</button></div> }))
vi.mock('../KnowledgeProposalNotice', () => ({ default: () => null }))
vi.mock('../KnowledgeUpdateProposalForm', () => ({ default: () => null }))
vi.mock('../KnowledgeRelationProposalForm', () => ({ default: () => null }))
vi.mock('../KnowledgeCreateProposalForm', () => ({ default: () => null }))
vi.mock('../KnowledgeSectionHeader', () => ({ default: () => <h1>Sources</h1> }))

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function item(id: string, title: string): KnowledgeItem {
  return { id, title, content: `${title} body`, owner_user_id: 'owner', focus_area_id: null } as KnowledgeItem
}
function wikiItem(id: string, title: string): KnowledgeItemSummary {
  return { ...item(id, title), tags: [] }
}
function mountDetail() {
  const router = createMemoryRouter([{ path: '/:itemId', element: <KnowledgeDetailPage /> }], { initialEntries: ['/first'] })
  const view = render(<RouterProvider router={router} />)
  return { router, ...view }
}

beforeEach(() => {
  vi.resetAllMocks()
  scope.activeSpaceId = 'space-a'
  vi.mocked(knowledgeApi.relations).mockResolvedValue([])
})

describe('Knowledge read scope', () => {
  it('refreshes results when the same search is submitted again', async () => {
    vi.mocked(knowledgeApi.list).mockResolvedValue({ items: [], total: 0, limit: 80, offset: 0 })
    vi.mocked(knowledgeApi.search).mockResolvedValue({ items: [], total: 0 } as never)
    render(<MemoryRouter><KnowledgePage /></MemoryRouter>)
    const input = screen.getByPlaceholderText('Search title or content...')
    const search = screen.getByRole('button', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'deploy' } })
    fireEvent.click(search)
    await waitFor(() => expect(knowledgeApi.search).toHaveBeenCalledTimes(1))

    fireEvent.change(input, { target: { value: 'deploy  ' } })
    fireEvent.click(search)
    await waitFor(() => expect(knowledgeApi.search).toHaveBeenCalledTimes(2))
    expect(knowledgeApi.search).toHaveBeenLastCalledWith({ query: 'deploy', object_types: ['knowledge_item'] }, { spaceId: 'space-a' })
    await screen.findByText('Showing 0 of 0 total.')
  })

  it('browses all statuses and retries page two with the same filters and offset', async () => {
    const rows = Array.from({ length: 82 }, (_, i) => ({
      ...wikiItem(String(i + 1), `Wiki entry ${i + 1}`),
      status: i % 2 ? 'archived' as const : 'active' as const,
    }))
    let failNextPage = true
    vi.mocked(knowledgeApi.list).mockImplementation(async ({ status, limit = 80, offset = 0 } = {}) => {
      const matches = rows.filter(row => status === 'all' || row.status === status)
      if (offset === 80 && failNextPage) {
        failNextPage = false
        throw new Error('Page unavailable')
      }
      return { items: matches.slice(offset, offset + limit), total: matches.length, limit, offset }
    })
    render(<MemoryRouter><KnowledgePage /></MemoryRouter>)
    await screen.findByText('Wiki entry 1')
    fireEvent.click(screen.getByRole('button', { name: 'status' }))
    fireEvent.click(screen.getByRole('option', { name: 'All statuses' }))
    await screen.findByText('Wiki entry 2')
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Page unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('Wiki entry 81')
    expect(screen.getByText('Wiki entry 82')).toBeInTheDocument()
    expect(screen.queryByText('Wiki entry 1')).not.toBeInTheDocument()
    expect(knowledgeApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'all', offset: 80, limit: 80 }), { spaceId: 'space-a' })
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    await screen.findByText('Wiki entry 1')
    expect(knowledgeApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'active', offset: 0 }), { spaceId: 'space-a' })
  })

  it('resets paging when a filter changes and ignores the earlier pending page', async () => {
    const oldPage = pending<Page<KnowledgeItemSummary>>()
    vi.mocked(knowledgeApi.list)
      .mockResolvedValueOnce({ items: [wikiItem('1', 'Active entry')], total: 81, limit: 80, offset: 0 })
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({ items: [wikiItem('a', 'Archived entry')], total: 1, limit: 80, offset: 0 })
    render(<MemoryRouter><KnowledgePage /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(knowledgeApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 80 }), { spaceId: 'space-a' }))
    fireEvent.click(screen.getByRole('button', { name: 'status' }))
    fireEvent.click(screen.getByRole('option', { name: 'archived' }))
    await screen.findByText('Archived entry')
    expect(knowledgeApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'archived', offset: 0 }), { spaceId: 'space-a' })
    await act(async () => oldPage.resolve({ items: [wikiItem('81', 'Earlier entry')], total: 81, limit: 80, offset: 80 }))
    expect(screen.getByText('Archived entry')).toBeInTheDocument()
    expect(screen.queryByText('Earlier entry')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next page' })).not.toBeInTheDocument()
  })

  it('shows a Wiki load failure and retries the same list', async () => {
    vi.mocked(knowledgeApi.list).mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValueOnce({ items: [wikiItem('new', 'Recovered Wiki entry')], total: 1, limit: 80, offset: 0 })
    render(<MemoryRouter><KnowledgePage /></MemoryRouter>)

    expect(await screen.findByRole('alert')).toHaveTextContent('Service unavailable')
    expect(screen.queryByText('No active knowledge items yet.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Recovered Wiki entry')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the current Wiki list when an earlier Space response arrives late', async () => {
    const earlier = pending<Awaited<ReturnType<typeof knowledgeApi.list>>>()
    vi.mocked(knowledgeApi.list).mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce({ items: [wikiItem('new', 'Current Wiki entry')], total: 1, limit: 80, offset: 0 })
    const view = render(<MemoryRouter><KnowledgePage /></MemoryRouter>)
    scope.activeSpaceId = 'space-b'
    view.rerender(<MemoryRouter><KnowledgePage /></MemoryRouter>)
    expect(await screen.findByText('Current Wiki entry')).toBeInTheDocument()

    await act(async () => earlier.resolve({ items: [wikiItem('old', 'Earlier Wiki entry')], total: 1, limit: 80, offset: 0 }))
    expect(screen.getByText('Current Wiki entry')).toBeInTheDocument()
  })

  it('retries relations without reloading the Wiki item', async () => {
    vi.mocked(knowledgeApi.get).mockResolvedValue(item('first', 'Wiki item'))
    vi.mocked(knowledgeApi.relations).mockRejectedValueOnce(new Error('Service unavailable'))
    mountDetail()
    expect(await screen.findByRole('alert')).toHaveTextContent('Relations unavailable')
    expect(screen.getByText('Wiki item body')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No visible relations.')).toBeInTheDocument()
    expect(knowledgeApi.get).toHaveBeenCalledTimes(1)
    expect(knowledgeApi.relations).toHaveBeenNthCalledWith(2, 'first')
  })

  it('retries the same Wiki item after a temporary failure', async () => {
    vi.mocked(knowledgeApi.get).mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValueOnce(item('first', 'Recovered Wiki item'))
    mountDetail()
    expect(await screen.findByRole('alert')).toHaveTextContent('Service unavailable')
    expect(screen.queryByText('Knowledge item not found or not authorized.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Recovered Wiki item')).toBeInTheDocument()
    expect(knowledgeApi.get).toHaveBeenNthCalledWith(2, 'first')
  })

  it('does not restore a previous item after the current item is denied', async () => {
    const previous = pending<KnowledgeItem>()
    vi.mocked(knowledgeApi.get).mockImplementation(id => id === 'first'
      ? previous.promise : Promise.reject(new Error('404 Not found')))
    const { router } = mountDetail()
    await waitFor(() => expect(knowledgeApi.get).toHaveBeenCalledWith('first'))
    await act(async () => { await router.navigate('/second') })
    expect(await screen.findByText('Knowledge item not found or not authorized.')).toBeInTheDocument()
    await act(async () => { previous.resolve(item('first', 'Previous private item')) })
    expect(screen.queryByText('Previous private item')).not.toBeInTheDocument()
    expect(knowledgeApi.relations).not.toHaveBeenCalled()
  })

  it('does not restore relations from the previous Space after the new list is empty', async () => {
    const previous = pending<KnowledgeRelation[]>()
    vi.mocked(knowledgeApi.get).mockResolvedValue(item('first', 'Current item'))
    vi.mocked(knowledgeApi.relations).mockReturnValueOnce(previous.promise)
    const { router } = mountDetail()
    await waitFor(() => expect(knowledgeApi.relations).toHaveBeenCalledTimes(1))
    scope.activeSpaceId = 'space-b'
    await act(async () => { await router.navigate('/first?space=space-b') })
    expect(await screen.findByText('No visible relations.')).toBeInTheDocument()
    await act(async () => { previous.resolve([{ id: 'old-edge', space_id: 'space-a', from_object_id: 'first', to_object_id: 'hidden',
      link_type: 'related_to', status: 'active', evidence_summary: 'Previous private excerpt', confidence: null,
      source_proposal_id: null, created_by_user_id: null, created_by_agent_id: null, created_from_assessment_id: null,
      created_at: '2026-07-19T00:00:00Z', updated_at: '2026-07-19T00:00:00Z' }]) })
    expect(screen.queryByText('Previous private excerpt')).not.toBeInTheDocument()
    expect(screen.getByText('No visible relations.')).toBeInTheDocument()
  })

  it('clears the item when a command reports revoked access', async () => {
    vi.mocked(knowledgeApi.get).mockResolvedValue(item('first', 'Revoked item'))
    vi.mocked(knowledgeApi.proposeArchive).mockRejectedValue(new Error('404 Not found'))
    mountDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Archive item' }))
    expect(await screen.findByText('Knowledge item not found or not authorized.')).toBeInTheDocument()
    expect(screen.queryByText('Revoked item body')).not.toBeInTheDocument()
  })

  it('does not restore the previous Space source list after switching to an empty Space', async () => {
    const previous = pending<Page<KnowledgeSourceSummary>>()
    vi.mocked(knowledgeSourcesApi.list).mockReturnValueOnce(previous.promise)
      .mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
    const { rerender } = render(<SourcesPage />)
    await waitFor(() => expect(knowledgeSourcesApi.list).toHaveBeenCalledTimes(1))
    scope.activeSpaceId = 'space-b'
    rerender(<SourcesPage />)
    expect(await screen.findByText('No sources yet')).toBeInTheDocument()
    await act(async () => { previous.resolve({ items: [{ id: 'private-source', title: 'Previous private source' } as KnowledgeSourceSummary],
      total: 1, limit: 100, offset: 0 }) })
    expect(screen.queryByText('Previous private source')).not.toBeInTheDocument()
  })

  it('opens the next page of Knowledge Sources', async () => {
    const nextPage = pending<Page<KnowledgeSourceSummary>>()
    vi.mocked(knowledgeSourcesApi.list)
      .mockResolvedValueOnce({ items: [{ id: 'new', title: 'Recent source' } as KnowledgeSourceSummary], total: 101, limit: 100, offset: 0 })
      .mockReturnValueOnce(nextPage.promise)
    render(<SourcesPage />)
    expect(await screen.findByText('Recent source')).toBeInTheDocument()
    const next = screen.getByRole('button', { name: 'Next page' })
    next.focus()
    fireEvent.click(next)
    expect(next).toHaveFocus()
    expect(next).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('1 / 2')).toBeInTheDocument()
    expect(screen.getByText('Recent source')).toBeInTheDocument()
    await act(async () => nextPage.resolve({
      items: [{ id: 'old', title: 'Older source' } as KnowledgeSourceSummary], total: 101, limit: 100, offset: 100,
    }))
    expect(await screen.findByText('Older source')).toBeInTheDocument()
    expect(screen.getByText('2 / 2')).toBeInTheDocument()
    expect(next).toHaveFocus()
    expect(knowledgeSourcesApi.list).toHaveBeenLastCalledWith({ limit: 100, offset: 100 }, { spaceId: 'space-a' })
  })

  it('distinguishes an unavailable source list from an empty one', async () => {
    vi.mocked(knowledgeSourcesApi.list).mockRejectedValue(new Error('Service unavailable'))
    render(<SourcesPage />)
    expect(await screen.findByText('Sources unavailable: Service unavailable')).toBeInTheDocument()
    expect(screen.queryByText('No sources yet')).not.toBeInTheDocument()
  })
})

describe('Knowledge over all Spaces', () => {
  const page = (items: unknown[], total: number, offset = 0) => ({ items, total, limit: 80, offset, has_more: offset + items.length < total,
    spaces: [{ space_id: 'space-a', status: 'ok', total: 1 }, { space_id: 'space-b', status: 'ok', total: 1 }] }) as never
  beforeEach(() => { scope.activeSpaceId = null })

  it('pages every Space’s Wiki items, keeps the filters of the address and opens each in its own Space', async () => {
    vi.mocked(allSpacesApi.list).mockImplementation(async (_list, params) => params?.offset
      ? page([{ ...wikiItem('z', 'Last entry'), space_id: 'space-a' }], 81, 80)
      : page([{ ...wikiItem('b', 'Team entry'), space_id: 'space-b' }], 81))
    render(<MemoryRouter initialEntries={['/?status=archived&kind=decision']}><KnowledgePage /></MemoryRouter>)
    expect((await screen.findByText('Team entry')).closest('a')).toHaveAttribute('href', '/spaces/space-b/knowledge/wiki/b')
    expect(screen.getByTitle('Space: Research · Team Space')).toBeInTheDocument()
    expect(allSpacesApi.list).toHaveBeenLastCalledWith('knowledge_items', expect.objectContaining({ status: 'archived', knowledge_kind: 'decision', offset: 0 }))
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Last entry')).toBeInTheDocument()
    expect(knowledgeApi.list).not.toHaveBeenCalled()
  })

  it('searches each Space in its own right and names one that could not answer', async () => {
    vi.mocked(allSpacesApi.list).mockResolvedValue(page([], 0))
    vi.mocked(knowledgeApi.search).mockImplementation(async (_query, options) => {
      if (options?.spaceId === 'space-b') throw new Error('down')
      return { items: [{ object_type: 'knowledge_item', object_id: 'hit', title: 'Hit', score: 1, matched_fields: [], evidence: { kind: 'text' } }], total: 1 } as never
    })
    render(<MemoryRouter initialEntries={['/?q=deploy']}><KnowledgePage /></MemoryRouter>)
    expect((await screen.findByText('Hit')).closest('a')).toHaveAttribute('href', '/spaces/space-a/knowledge/wiki/hit')
    expect(screen.getByRole('alert')).toHaveTextContent('Could not search Research · Team Space.')
  })

  it('pages every Space’s sources', async () => {
    vi.mocked(allSpacesApi.list).mockResolvedValue(page([{ id: 's', title: 'Team source', space_id: 'space-b' }], 101))
    render(<SourcesPage />)
    expect(await screen.findByText('Team source')).toBeInTheDocument()
    expect(screen.getByTitle('Space: Research · Team Space')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(allSpacesApi.list).toHaveBeenLastCalledWith('knowledge_sources', { limit: 100, offset: 100 }))
  })
})
