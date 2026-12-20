import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationFollow, InformationItem } from '@rainver/protocol'
import InformationCenterPage from '../InformationCenterPage'
import { informationCenterApi } from '../../../api/informationCenter'
import { projectsApi } from '../../../api/client'
import { ApiRequestError } from '../../../api/transport'

vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: { follows: vi.fn(), items: vi.fn(), similar: vi.fn(), relations: vi.fn(), createRelation: vi.fn(), revokeRelation: vi.fn(), createSupply: vi.fn(), revokeSupply: vi.fn() },
}))
vi.mock('../../../api/client', () => ({ projectsApi: { list: vi.fn().mockResolvedValue([]) } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'u1', activeSpaceId: null, preferredSpaceId: 'personal', spaces: [{ id: 'personal', type: 'personal', name: 'Mine' }] }),
}))

const results = (patch: Partial<NonNullable<InformationFollow['follow_state']>['results']>) => ({
  items_total: 3, important_total: 1, unjudged_total: 2, not_selected_total: 0, judgment_failed_total: 0, baseline_total: 3,
  new_publication_total: 0, evidenced_change_total: 0, unknown_freshness_total: 0, changes_total: 0,
  last_outcome: 'no_new' as const, last_new_items: 0, last_checked_at: '2026-12-17T08:00:00Z', last_success_at: '2026-12-17T08:00:00Z', next_check_at: '2026-12-18T08:00:00Z', ...patch,
})
const follow = (patch: Partial<InformationFollow>): InformationFollow => ({
  goal_id: 'g1', space: { id: 'personal', name: 'Mine', type: 'personal' }, project: null, title: 'Agent memory', summary: null,
  manager: { kind: 'you', name: null }, scope: 'personal', status: 'running', can_manage: true, sources: [], interval_seconds: 86400,
  budget: { requests_per_run: 8, items_per_source: 20, agent_attempts: 2, repair_attempts: 2, interval_seconds: 86400 },
  usage: { planning_attempts: 1, planning_attempt_limit: 2 },
  follow_state: { intent: 'following', pending_adjustment: false, collections: { queued: 0, running: 0 }, phase: 'scheduled', blocked_reason: null, health: 'ok', sources: [], results: results({}) },
  relations: [], supplies: [], merged: false, ...patch,
})
const item: InformationItem = {
  key: 'url:https://paper.test/memgpt', title: 'MemGPT', url: 'https://paper.test/memgpt', published_at: null, first_collected_at: '2026-12-17T08:00:00Z',
  recommended: true, reason: { kind: 'important', topic: 'Agent memory', text: 'Usable memory tiering' }, external_model_allowed: false,
  read_path: '/spaces/personal/library/items/i1?from=library', ranking: { score: 7, factors: ['important', 'several_topics', 'your_topic'] },
  provenance: [
    { space_id: 'personal', space_name: 'Mine', source_item_id: 'i1', goal_id: 'g1', goal_title: 'Agent memory', project: null, source_connection_id: 'c1', source_name: 'arXiv', selection_status: 'important', delivery_kind: 'new_publication', collected_at: '2026-12-17T08:00:00Z', full_access: true, reader_path: '/spaces/personal/library/items/i1?from=library' },
    { space_id: 'team', space_name: 'Lab', source_item_id: 'i2', goal_id: 'g2', goal_title: 'Collaboration', project: { id: 'p1', name: 'Rainver' }, source_connection_id: 'c2', source_name: 'Lab feed', selection_status: 'important', delivery_kind: 'baseline', collected_at: '2026-12-17T09:00:00Z', full_access: false, reader_path: null },
  ],
}

describe('InformationCenterPage', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.mocked(informationCenterApi.follows).mockReset()
    vi.mocked(informationCenterApi.items).mockReset()
  })

  it('recommends with its reason, keeps every provenance and opens the Reader in the item’s own Space', async () => {
    vi.mocked(informationCenterApi.follows).mockResolvedValue({ follows: [follow({})], unavailable_spaces: [] })
    vi.mocked(informationCenterApi.items).mockResolvedValue({ items: [item], unavailable_spaces: ['gone'], truncated: false, next_cursor: null })
    render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
    expect(await screen.findByText('MemGPT')).toBeInTheDocument()
    expect(informationCenterApi.items).toHaveBeenCalledWith(expect.objectContaining({ view: 'recommended' }), undefined)
    expect(screen.getByText('Important for “Agent memory”')).toBeInTheDocument()
    expect(screen.getByText(/Usable memory tiering/)).toBeInTheDocument()
    expect(screen.getByText('Agent memory · Mine')).toBeInTheDocument()
    // The team copy is read only in summary: it is named, but the Read button opens the full copy.
    expect(screen.getByText('Collaboration · Lab / Rainver · summary only')).toBeInTheDocument()
    expect(screen.getByText('Why here: judged important · found by several of your topics · from a topic you manage')).toBeInTheDocument()
    expect(screen.getByText('Not sent to external models')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Read' })).toHaveAttribute('href', '/spaces/personal/library/items/i1?from=library')
    // An unreadable Space is unknown, never shown as empty.
    expect(screen.getByText(/could not be read now/)).toBeInTheDocument()
  })

  it('tells a failed check apart from a check with nothing new, and shows who manages each follow', async () => {
    vi.mocked(informationCenterApi.items).mockResolvedValue({ items: [], unavailable_spaces: [], truncated: false, next_cursor: null })
    vi.mocked(informationCenterApi.follows).mockResolvedValue({ follows: [
      follow({}),
      follow({ goal_id: 'g2', title: 'Collaboration', scope: 'project', project: { id: 'p1', name: 'Rainver' }, space: { id: 'team', name: 'Lab', type: 'team' },
        manager: { kind: 'other', name: 'Member' }, can_manage: false,
        sources: [{ source_connection_id: 'c2', name: 'Lab feed', shareable: false, health: 'failing', error: 'source_execution_failed' }],
        follow_state: { intent: 'following', pending_adjustment: false, collections: { queued: 0, running: 0 }, phase: 'scheduled', blocked_reason: null, health: 'failing', sources: [], results: results({ last_outcome: 'failed' }) } }),
    ], unavailable_spaces: [] })
    render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
    await userEvent.click(await screen.findByRole('tab', { name: 'My follows' }))
    const rows = await screen.findAllByRole('listitem')
    const mine = rows.find(row => within(row).queryByText('Agent memory'))!
    const shared = rows.find(row => within(row).queryByText('Collaboration'))!
    expect(within(mine).getByText('Checked — nothing new')).toBeInTheDocument()
    expect(within(mine).getByText('Managed by you')).toBeInTheDocument()
    expect(within(mine).getByRole('button', { name: 'Supply a Project' })).toBeInTheDocument()
    expect(within(shared).getByText('Check failed')).toBeInTheDocument()
    expect(within(shared).getByText('Managed by Member')).toBeInTheDocument()
    expect(within(shared).getByText('Project · Rainver')).toBeInTheDocument()
    expect(within(shared).getByText('1 Source needs attention')).toBeInTheDocument()
    // Only the manager may let a topic supply a Project.
    expect(within(shared).queryByRole('button', { name: 'Supply a Project' })).toBeNull()
    await waitFor(() => expect(within(mine).getByRole('link', { name: 'Open topic' })).toHaveAttribute('href', '/spaces/personal/library/reading/goals/g1'))
  })

  it('hides Read without a full-access copy and pages on with the server cursor', async () => {
    vi.mocked(informationCenterApi.follows).mockResolvedValue({ follows: [follow({})], unavailable_spaces: [] })
    const summaryOnly = { ...item, key: 'url:a', title: 'Summary paper', read_path: null, reason: null, recommended: false, provenance: [{ ...item.provenance[1]! }] }
    vi.mocked(informationCenterApi.items)
      .mockResolvedValueOnce({ items: [summaryOnly], unavailable_spaces: [], truncated: true, next_cursor: 'c1' })
      .mockResolvedValueOnce({ items: [{ ...item, key: 'url:b', title: 'Second page' }], unavailable_spaces: [], truncated: false, next_cursor: null })
    render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
    const row = (await screen.findByText('Summary paper')).closest('li')!
    expect(within(row).queryByRole('link', { name: 'Read' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    expect(await screen.findByText('Second page')).toBeInTheDocument()
    expect(informationCenterApi.items).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'c1', view: 'recommended' }))
    expect(screen.getByText('Summary paper')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  })

  it('links only an http(s) original: a collected javascript: or data: address is never a link', async () => {
    vi.mocked(informationCenterApi.follows).mockResolvedValue({ follows: [follow({})], unavailable_spaces: [] })
    vi.mocked(informationCenterApi.items).mockResolvedValueOnce({
      items: [
        { ...item, key: 'url:js', title: 'Script address', url: 'javascript:alert(1)' },
        { ...item, key: 'url:data', title: 'Data address', url: 'data:text/html,<b>x</b>' },
        { ...item, key: 'url:ok', title: 'Web address', url: 'https://paper.test/ok' },
      ], unavailable_spaces: [], truncated: false, next_cursor: null,
    })
    render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
    for (const title of ['Script address', 'Data address']) {
      const row = (await screen.findByText(title)).closest('li')!
      expect(within(row).queryByRole('link', { name: /Original/ })).toBeNull()
    }
    const ok = (await screen.findByText('Web address')).closest('li')!
    expect(within(ok).getByRole('link', { name: /Original/ })).toHaveAttribute('href', 'https://paper.test/ok')
  })

  it('asks which Sources may supply a Project and explains a paused supply', async () => {
    vi.mocked(informationCenterApi.items).mockResolvedValue({ items: [], unavailable_spaces: [], truncated: false, next_cursor: null })
    vi.mocked(informationCenterApi.follows).mockResolvedValue({ follows: [follow({
      sources: [
        { source_connection_id: 'c1', name: 'arXiv', shareable: true, health: 'ok', error: null },
        { source_connection_id: 'c3', name: 'Paid feed', shareable: false, health: 'ok', error: null },
      ],
      supplies: [{ id: 's1', space_id: 'personal', goal_id: 'g1', target_project_id: 'p9', target_project_name: 'Thesis', conditions: { selection: 'important', source_connection_ids: ['c1'] }, status: 'active', created_at: '2026-12-17T08:00:00Z', revoked_at: null, supplied_count: 0, state: 'paused_access' }],
    })], unavailable_spaces: [] })
    vi.mocked(projectsApi.list).mockResolvedValueOnce([{ id: 'p9', name: 'Thesis' }] as never)
    render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
    await userEvent.click(await screen.findByRole('tab', { name: 'My follows' }))
    expect(await screen.findByText(/Paused for Thesis/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Supply a Project' }))
    expect(await screen.findByRole('checkbox', { name: /arXiv/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Paid feed/ })).toBeDisabled()
  })

  describe('refresh and paging', () => {
    const page = (key: string, title: string, patch: Partial<InformationItem> = {}): InformationItem => ({ ...item, key, title, ...patch })
    const list = (items: InformationItem[], next_cursor: string | null) => ({ items, unavailable_spaces: [], truncated: !!next_cursor, next_cursor })
    beforeEach(() => vi.mocked(informationCenterApi.follows).mockResolvedValue({ follows: [follow({})], unavailable_spaces: [] }))

    it('re-reads every open page on refresh, so an item that lost access disappears with its reason and Read link', async () => {
      vi.mocked(informationCenterApi.items)
        .mockResolvedValueOnce(list([page('url:a', 'First')], 'c1'))
        .mockResolvedValueOnce(list([page('url:b', 'Later secret', { reason: { kind: 'important', topic: 'Agent memory', text: 'Private reason' } })], 'c2'))
        // Refresh: both open pages are read again; the later item is no longer readable.
        .mockResolvedValueOnce(list([page('url:a', 'First')], 'c1'))
        .mockResolvedValueOnce(list([page('url:c', 'Still readable', { read_path: null })], 'c3'))
      render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
      await screen.findByText('First')
      await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
      expect(await screen.findByText('Later secret')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(await screen.findByText('Still readable')).toBeInTheDocument()
      expect(screen.queryByText('Later secret')).toBeNull()
      expect(screen.queryByText(/Private reason/)).toBeNull()
      expect(screen.getAllByRole('link', { name: 'Read' })).toHaveLength(1)
      expect(vi.mocked(informationCenterApi.items).mock.calls.slice(2).map(([query]) => query?.cursor)).toEqual([undefined, 'c1'])
    })

    it('keeps the verified pages when the next page fails, and lets it be tried again', async () => {
      vi.mocked(informationCenterApi.items)
        .mockResolvedValueOnce(list([page('url:a', 'First')], 'c1'))
        .mockRejectedValueOnce(new ApiRequestError('down', 503))
        .mockResolvedValueOnce(list([page('url:b', 'Second')], null))
      render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
      await screen.findByText('First')
      await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
      expect(await screen.findByText(/next page could not be loaded/)).toBeInTheDocument()
      expect(screen.getByText('First')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Try the next page again' }))
      expect(await screen.findByText('Second')).toBeInTheDocument()
      expect(screen.queryByText(/next page could not be loaded/)).toBeNull()
    })

    it('drops every shown item when the next page is refused', async () => {
      vi.mocked(informationCenterApi.items)
        .mockResolvedValueOnce(list([page('url:a', 'First')], 'c1'))
        .mockRejectedValueOnce(new ApiRequestError('gone', 403))
      render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
      await screen.findByText('First')
      await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
      // A refusal says access is gone (not a passing failure) and shows nothing it can no longer confirm.
      expect(await screen.findByRole('alert')).toHaveTextContent('no longer have access')
      expect(screen.queryByText('First')).toBeNull()
      expect(screen.queryByRole('link', { name: 'Read' })).toBeNull()
    })

    it('on a quiet refresh keeps only the pages it re-verified when a later page fails, and offers that page again', async () => {
      vi.mocked(informationCenterApi.items)
        .mockResolvedValueOnce(list([page('url:a', 'First')], 'c1'))
        .mockResolvedValueOnce(list([page('url:b', 'Second (old check)')], 'c2'))
        // Refresh: the first page is verified again; the second answers 503.
        .mockResolvedValueOnce(list([page('url:a', 'First rechecked')], 'c1'))
        .mockRejectedValueOnce(new ApiRequestError('down', 503))
        .mockResolvedValueOnce(list([page('url:b', 'Second rechecked')], null))
      render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
      await screen.findByText('First')
      await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
      await screen.findByText('Second (old check)')
      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(await screen.findByText('First rechecked')).toBeInTheDocument()
      // The page no one re-verified is gone, the verified one stays, and the next page can be tried again.
      expect(screen.queryByText('Second (old check)')).toBeNull()
      expect(screen.getByText(/next page could not be loaded/)).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Try the next page again' }))
      expect(await screen.findByText('Second rechecked')).toBeInTheDocument()
      expect(vi.mocked(informationCenterApi.items).mock.calls.at(-1)?.[0]?.cursor).toBe('c1')
    })

    it('on a quiet refresh drops everything when a later page is refused', async () => {
      vi.mocked(informationCenterApi.items)
        .mockResolvedValueOnce(list([page('url:a', 'First')], 'c1'))
        .mockResolvedValueOnce(list([page('url:b', 'Second')], 'c2'))
        .mockResolvedValueOnce(list([page('url:a', 'First rechecked')], 'c1'))
        .mockRejectedValueOnce(new ApiRequestError('gone', 403))
      render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
      await screen.findByText('First')
      await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
      await screen.findByText('Second')
      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('no longer have access')
      expect(screen.queryByText('First')).toBeNull()
      expect(screen.queryByText('First rechecked')).toBeNull()
      expect(screen.queryByText('Second')).toBeNull()
    })

    it('drops a next page that answers after a refresh started', async () => {
      let answerMore!: (value: ReturnType<typeof list>) => void
      vi.mocked(informationCenterApi.items)
        .mockResolvedValueOnce(list([page('url:a', 'First')], 'c1'))
        .mockReturnValueOnce(new Promise(resolve => { answerMore = resolve }))
        .mockResolvedValueOnce(list([page('url:a', 'First again')], null))
      render(<MemoryRouter><InformationCenterPage /></MemoryRouter>)
      await screen.findByText('First')
      await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(await screen.findByText('First again')).toBeInTheDocument()
      answerMore(list([page('url:z', 'Stale page')], null))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(screen.queryByText('Stale page')).toBeNull()
    })
  })
})
