import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationFollow, InformationItem, InformationSource, InformationSourceList } from '@rainver/protocol'
import InformationCenterPage from '../InformationCenterPage'
import { parseDetail } from '../InformationDetail'
import { ApiRequestError } from '../../../api/transport'
import { informationCenterApi } from '../../../api/informationCenter'

vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: { follows: vi.fn(), items: vi.fn(), sources: vi.fn(), similar: vi.fn(), relations: vi.fn(), libraryKeep: vi.fn() },
}))
vi.mock('../../../api/client', () => ({ projectsApi: { list: vi.fn().mockResolvedValue([]) } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'u1', activeSpaceId: null, preferredSpaceId: 'personal', spaces: [{ id: 'personal', type: 'personal', name: 'Mine' }] }),
}))

const follow = (patch: Partial<InformationFollow>): InformationFollow => ({
  goal_id: 'g1', space: { id: 'personal', name: 'Mine', type: 'personal' }, project: null, title: 'Agent memory', summary: null,
  manager: { kind: 'you', name: null }, scope: 'personal', status: 'running', can_manage: true,
  sources: [{ source_connection_id: 'c1', name: 'arXiv', shareable: true, health: 'ok', error: null }], interval_seconds: 86400,
  budget: { requests_per_run: 8, items_per_source: 20, agent_attempts: 2, repair_attempts: 2, interval_seconds: 86400 },
  usage: { planning_attempts: 1, planning_attempt_limit: 2 }, follow_state: null, relations: [], supplies: [], merged: false, ...patch,
})
const teamFollow = follow({
  goal_id: 'g2', title: 'Collaboration', scope: 'project', project: { id: 'p1', name: 'Rainver' }, space: { id: 'team', name: 'Lab', type: 'team' },
  manager: { kind: 'other', name: 'Member' }, can_manage: false, sources: [{ source_connection_id: 'c2', name: 'Lab feed', shareable: false, health: 'failing', error: null }],
})
const item: InformationItem = {
  key: 'url:https://paper.test/memgpt', title: 'MemGPT', url: 'https://paper.test/memgpt', published_at: null, first_collected_at: '2026-12-17T08:00:00Z',
  recommended: true, reason: null, external_model_allowed: false, read_path: '/spaces/personal/library/items/i1', ranking: { score: 1, factors: [] },
  provenance: [
    { space_id: 'personal', space_name: 'Mine', source_item_id: 'i1', goal_id: 'g1', goal_title: 'Agent memory', project: null, source_connection_id: 'c1', source_name: 'arXiv', selection_status: 'important', delivery_kind: 'baseline', collected_at: '2026-12-17T08:00:00Z', full_access: true, reader_path: '/spaces/personal/library/items/i1' },
    { space_id: 'team', space_name: 'Lab', source_item_id: 'i2', goal_id: 'g2', goal_title: 'Collaboration', project: { id: 'p1', name: 'Rainver' }, source_connection_id: 'c2', source_name: 'Lab feed', selection_status: 'important', delivery_kind: 'baseline', collected_at: '2026-12-17T09:00:00Z', full_access: false, reader_path: null },
  ],
}
const source = (patch: Partial<InformationSource>): InformationSource => ({
  source_connection_id: 'c2', name: 'Lab feed', provider: 'RSS', space: { id: 'team', name: 'Lab', type: 'team' }, project: { id: 'p1', name: 'Rainver' }, scope: 'project',
  owner: { kind: 'other', name: 'Member' }, status: 'active', repair_status: 'ok', access_level: 'summary', account: null, used: true, state: 'healthy', problem: null,
  stats: { items: 4, channels: 1, last_collected_at: null, last_success_at: null, failures: 0, next_check_at: null },
  follows: [{ goal_id: 'g2', title: 'Collaboration', project_id: null, collector: 'plan', preference: 'none', preference_by: null, status: 'running', binding_status: 'active', health: 'ok', error: null, can_manage: false, latest_change_id: null }],
  changes: [], duplicates: [], manage_path: null, ...patch,
})

let location = ''
function Where() { const here = useLocation(); location = `${here.pathname}${here.search}`; return null }
const renderAt = (path: string) => render(<MemoryRouter initialEntries={[path]}><InformationCenterPage /><Where /></MemoryRouter>)

describe('Information Center details in place', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.mocked(informationCenterApi.follows).mockReset().mockResolvedValue({ follows: [follow({}), teamFollow], unavailable_spaces: [] })
    vi.mocked(informationCenterApi.items).mockReset().mockResolvedValue({ items: [item], unavailable_spaces: [], truncated: false, next_cursor: null })
    vi.mocked(informationCenterApi.sources).mockReset()
  })

  it('reads its filters from the address and writes a changed filter back, so Back and links return to the same list', async () => {
    const user = userEvent.setup({ delay: null })
    renderAt('/information?tab=all&space=team&project=p1')
    await waitFor(() => expect(informationCenterApi.items).toHaveBeenCalledWith(expect.objectContaining({ view: 'all', space_id: 'team', project_id: 'p1' }), undefined))
    await user.click(screen.getByRole('button', { name: 'Project' }))
    await user.click(await screen.findByRole('option', { name: 'All Projects' }))
    await waitFor(() => expect(location).toBe('/information?tab=all&space=team'))
    await waitFor(() => expect(informationCenterApi.items).toHaveBeenLastCalledWith(expect.objectContaining({ space_id: 'team', project_id: '' }), undefined))
  })

  it('opens a result, then its follow, in a panel that says whose it is, what it affects and what the person may do; closing returns to the list', async () => {
    const user = userEvent.setup({ delay: null })
    renderAt('/information?tab=all&space=team')
    await user.click(await screen.findByRole('button', { name: 'MemGPT' }))
    const panel = await screen.findByRole('dialog', { name: 'MemGPT' })
    expect(location).toBe('/information?tab=all&space=team&detail=item%3Aurl%3Ahttps%3A%2F%2Fpaper.test%2Fmemgpt')
    expect(within(panel).getByText('You read 1 of 2 copies in full; the others only in summary.')).toBeInTheDocument()
    expect(within(panel).getByText(/It is not sent to external models/)).toBeInTheDocument()
    expect(within(panel).getByRole('link', { name: 'Read' })).toHaveAttribute('href', '/spaces/personal/library/items/i1')
    // Its topic opens the follow in the same panel; a follow someone else manages is view only and says what it affects.
    await user.click(within(panel).getByRole('button', { name: 'Topic: Collaboration' }))
    const followPanel = await screen.findByRole('dialog', { name: 'Collaboration' })
    expect(within(followPanel).getByText(/also appear in Project Rainver/)).toBeInTheDocument()
    expect(within(followPanel).getByText(/View only: ask its manager/)).toBeInTheDocument()
    expect(within(followPanel).queryByRole('button', { name: 'Supply a Project' })).toBeNull()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // Opening one detail from another replaced it, so one close returns to the list with its filter.
    expect(location).toBe('/information?tab=all&space=team')
    expect(screen.getByRole('button', { name: 'MemGPT' })).toBeInTheDocument()
  })

  it('opens a Source in one click from a result and refuses nothing silently: a lost read shows no stale Source', async () => {
    const user = userEvent.setup({ delay: null })
    const list: InformationSourceList = { sources: [source({})], counts: { total: 1, used: 1, unused: 0, paused: 0, attention: 0 }, unavailable_spaces: [], truncated: false, next_cursor: null }
    vi.mocked(informationCenterApi.sources).mockResolvedValueOnce(list)
    renderAt('/information?tab=all')
    await user.click(await screen.findByRole('button', { name: 'Details of the Source arXiv' }))
    // arXiv is not in the person's All Sources read any more: unavailable, not shown from the item.
    expect(await screen.findByText(/no longer in your list/)).toBeInTheDocument()
  })

  it('shows a Source someone else owns with its follows and who may change its settings', async () => {
    const list: InformationSourceList = { sources: [source({})], counts: { total: 1, used: 1, unused: 0, paused: 0, attention: 0 }, unavailable_spaces: [], truncated: false, next_cursor: null }
    vi.mocked(informationCenterApi.sources).mockResolvedValue(list)
    renderAt('/information?tab=all&detail=source:c2')
    const panel = await screen.findByRole('dialog', { name: 'Lab feed' })
    expect(within(panel).getByText('Only its owner or a Space admin can change its settings.')).toBeInTheDocument()
    expect(within(panel).getByText(/Used or chosen by 1 follow\./)).toBeInTheDocument()
    expect(within(panel).getByRole('link', { name: 'Collaboration' })).toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: 'Exclude' })).toBeNull()
  })

  it('shows a result a refresh no longer returned as unavailable, and narrows My follows by Project', async () => {
    const user = userEvent.setup({ delay: null })
    renderAt('/information?tab=all&detail=item:url:gone')
    expect(await screen.findByText(/no longer in your list/)).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('tab', { name: 'My follows' }))
    expect(await screen.findByText('Collaboration')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Project' }))
    await user.click(await screen.findByRole('option', { name: 'Rainver' }))
    await waitFor(() => expect(screen.queryByText('Agent memory')).toBeNull())
    expect(screen.getByText('Collaboration')).toBeInTheDocument()
    // Choosing a Project records its Space too, so every read names both.
    expect(location).toBe('/information?tab=follows&project=p1&space=team')
  })

  it('opens a result linked directly on another tab or a later page by its own read, loading first, never unavailable meanwhile', async () => {
    let answer: (value: unknown) => void = () => undefined
    const second = { ...item, key: 'url:https://paper.test/later', title: 'On page two' }
    vi.mocked(informationCenterApi.items).mockReset().mockImplementation(query => query?.key
      ? new Promise(resolve => { answer = resolve }) as never
      : Promise.resolve({ items: [item], unavailable_spaces: [], truncated: true, next_cursor: 'c1' }))
    renderAt(`/information?tab=follows&detail=item:${encodeURIComponent(second.key)}`)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Loading…')).toBeInTheDocument()
    expect(within(dialog).queryByText(/no longer in your list/)).toBeNull()
    expect(informationCenterApi.items).toHaveBeenCalledWith(expect.objectContaining({ view: 'all', key: second.key, limit: 1 }), expect.anything())
    answer({ items: [second], unavailable_spaces: [], truncated: false, next_cursor: null })
    expect(await within(dialog).findByRole('heading', { name: 'On page two' })).toBeInTheDocument()
  })

  it('tells a passing failure (offline, 503) that can be retried from a refusal that shows nothing', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(informationCenterApi.items).mockReset().mockImplementation(query => query?.key
      ? Promise.reject(new ApiRequestError('down', 503))
      : Promise.resolve({ items: [], unavailable_spaces: [], truncated: false, next_cursor: null }))
    renderAt(`/information?tab=all&detail=item:${encodeURIComponent(item.key)}`)
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/could not be read/)).toBeInTheDocument()
    vi.mocked(informationCenterApi.items).mockImplementation(query => query?.key
      ? Promise.resolve({ items: [item], unavailable_spaces: [], truncated: false, next_cursor: null })
      : Promise.resolve({ items: [], unavailable_spaces: [], truncated: false, next_cursor: null }))
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
    expect(await within(dialog).findByRole('heading', { name: 'MemGPT' })).toBeInTheDocument()
  })

  it('shows no old result once its read is refused, and a follow detail waits for the follows read instead of flashing unavailable', async () => {
    vi.mocked(informationCenterApi.items).mockReset().mockRejectedValue(new ApiRequestError('gone', 403))
    const first = renderAt(`/information?tab=all&detail=item:${encodeURIComponent(item.key)}`)
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/no longer have access/)).toBeInTheDocument()
    expect(within(dialog).queryByText('MemGPT')).toBeNull()
    first.unmount()
    let release: (value: unknown) => void = () => undefined
    vi.mocked(informationCenterApi.follows).mockReset().mockImplementation(() => new Promise(resolve => { release = resolve }) as never)
    vi.mocked(informationCenterApi.items).mockReset().mockResolvedValue({ items: [], unavailable_spaces: [], truncated: false, next_cursor: null })
    renderAt('/information?tab=recommended&detail=follow:g2')
    const followDialog = await screen.findByRole('dialog')
    expect(within(followDialog).getByText('Loading…')).toBeInTheDocument()
    expect(within(followDialog).queryByText(/no longer in your list/)).toBeNull()
    release({ follows: [follow({}), teamFollow], unavailable_spaces: [] })
    expect(await within(followDialog).findByRole('heading', { name: 'Collaboration' })).toBeInTheDocument()
  })

  it('lets a refused result be tried again, and never shows a list read for another view as the detail', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(informationCenterApi.items).mockReset().mockRejectedValue(new ApiRequestError('gone', 403))
    renderAt(`/information?tab=all&detail=item:${encodeURIComponent(item.key)}`)
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/no longer have access/)).toBeInTheDocument()
    // Access came back: Try again reads the result by its key, not the refused list.
    vi.mocked(informationCenterApi.items).mockReset().mockImplementation(query => query?.key
      ? Promise.resolve({ items: [item], unavailable_spaces: [], truncated: false, next_cursor: null })
      : Promise.reject(new ApiRequestError('gone', 403)))
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
    expect(await within(dialog).findByRole('heading', { name: 'MemGPT' })).toBeInTheDocument()
  })

  it('reads a detail opened on My follows by its own key, never from the list another view showed', async () => {
    const user = userEvent.setup({ delay: null })
    let go: (to: string) => void = () => undefined
    function Nav() { const navigate = useNavigate(); go = navigate; return null }
    render(<MemoryRouter initialEntries={['/information?tab=all']}><InformationCenterPage /><Nav /></MemoryRouter>)
    expect(await screen.findByRole('button', { name: 'MemGPT' })).toBeInTheDocument()
    // The result has since lost access: only its own read by key may say what it is now.
    vi.mocked(informationCenterApi.items).mockImplementation(query => Promise.resolve({ items: query?.key ? [] : [item], unavailable_spaces: [], truncated: false, next_cursor: null }))
    await user.click(screen.getByRole('tab', { name: 'My follows' }))
    act(() => go(`/information?tab=follows&detail=item:${encodeURIComponent(item.key)}`))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(vi.mocked(informationCenterApi.items).mock.calls.some(([query]) => query?.key === item.key)).toBe(true))
    await waitFor(() => expect(within(dialog).queryByRole('heading', { name: 'MemGPT' })).toBeNull())
    expect(within(dialog).queryByRole('button', { name: /Keep/ })).toBeNull()
  })

  it('reads only well-formed detail addresses', () => {
    expect(parseDetail('item:url:https://x')).toEqual({ kind: 'item', id: 'url:https://x' })
    expect(parseDetail('follow:')).toBeNull()
    expect(parseDetail('other:1')).toBeNull()
    expect(parseDetail(null)).toBeNull()
  })
})
