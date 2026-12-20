import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import SourceChannelsPage from '../SourceChannelsPage'
import { ApiRequestError, sourcesApi } from '../../../api/client'
import { toast } from 'sonner'
import i18n from '../../../i18n'
import { waitForJobResult } from '../../../api/jobReads'

vi.mock('../../../api/jobReads', () => ({ waitForJobResult: vi.fn() }))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const scope = vi.hoisted(() => ({ activeSpaceId: 'space-1', activeSpaceName: 'Space One', userId: 'user-1' }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => scope }))

vi.mock('../../../api/client', async importOriginal => ({
  ApiRequestError: (await importOriginal<typeof import('../../../api/client')>()).ApiRequestError,
  sourcesApi: {
    providers: vi.fn(),
    channels: vi.fn(),
    recommendations: vi.fn(),
    followed: vi.fn(),
    setChannelSubscription: vi.fn(),
    decideRecommendation: vi.fn(),
    createChannel: vi.fn(),
    previewQuery: vi.fn(),
    updateChannel: vi.fn(),
    scanChannel: vi.fn(),
    runJob: vi.fn(),
  },
}))

const providers = [
  {
    id: 'provider-arxiv',
    provider_key: 'arxiv',
    display_name: 'arXiv',
    provider_kind: 'named' as const,
    category: 'academic',
    status: 'active' as const,
    capabilities: { search: true },
    config_schema: null,
    setup_schema: {
      category_groups: [{
        group: 'Computer Science',
        options: [
          { value: 'cs.AI', label: 'Artificial Intelligence' },
          { value: 'cs.LG', label: 'Machine Learning' },
        ],
      }],
    },
  },
  {
    id: 'provider-rss',
    provider_key: 'generic_rss',
    display_name: 'RSS Feed',
    provider_kind: 'generic' as const,
    category: 'feed',
    status: 'active' as const,
    capabilities: { search: false },
    config_schema: null,
  },
]

function source(overrides: Partial<Awaited<ReturnType<typeof sourcesApi.channels>>[number]> = {}) {
  return {
    id: 'source-1',
    space_id: 'space-1',
    source_connection_id: 'connection-1',
    source_name: 'arXiv',
    name: 'Agent memory',
    channel_type: 'search' as const,
    endpoint_url: 'https://export.arxiv.org/api/query',
    query: { search_query: 'all:"agent memory"' },
    provider_query: { search_query: 'all:"agent memory"' },
    query_fingerprint: 'fingerprint-1',
    status: 'active' as const,
    fetch_frequency: 'daily' as const,
    schedule_rule: null,
    provider: { key: 'arxiv', display_name: 'arXiv' },
    connection_status: 'active',
    capture_policy: 'extract_text' as const,
    scan_state: { status: 'active', cursor: {}, watermark: {}, next_run_at: null, last_run_at: null as string | null },
    ...overrides,
  }
}

function renderPage(initialEntry = '/sources') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/sources" element={<SourceChannelsPage />} /><Route path="/spaces/:spaceId/library/reading/goals/new" element={<h1>Goal setup</h1>}/>
      </Routes>
    </MemoryRouter>,
  )
}

describe('Sources page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    scope.activeSpaceId = 'space-1'
    vi.mocked(sourcesApi.providers).mockResolvedValue(providers)
    vi.mocked(sourcesApi.channels).mockResolvedValue([source()])
    vi.mocked(sourcesApi.recommendations).mockResolvedValue([])
    vi.mocked(sourcesApi.followed).mockResolvedValue([])
    vi.mocked(sourcesApi.createChannel).mockResolvedValue(source())
    vi.mocked(sourcesApi.previewQuery).mockResolvedValue({
      provider_key: 'arxiv', compiled_query: 'all:"agent memory"', approximate_hit_count: 42,
      samples: [{ title: 'Agent memory systems', source_uri: 'https://arxiv.org/abs/1', occurred_at: '2026-07-18T00:00:00Z' }],
    })
  })

  it.each(['providers', 'channels'] as const)(
    'shows a retry instead of the empty state when %s fails to load',
    async request => {
      vi.mocked(sourcesApi[request]).mockRejectedValueOnce(new ApiRequestError('Service unavailable', 500))
      renderPage()

      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load source settings. Service unavailable')
      expect(screen.queryByText(i18n.t('sourceGoals.question'))).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

      expect(await screen.findByText('Agent memory')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(sourcesApi[request]).toHaveBeenCalledTimes(2)
    },
  )

  it('keeps monitors available when recommendations fail and recovers on retry', async () => {
    let finishRetry!: () => void
    vi.mocked(sourcesApi.recommendations)
      .mockRejectedValueOnce(new ApiRequestError('Service unavailable', 500))
      .mockImplementationOnce(() => new Promise(resolve => {
        finishRetry = () => resolve([{
          ...source({ id: 'recommended', name: 'Recovered recommendation' }),
          subscription_status: 'pending', recommendation_message: null, last_notified_at: null,
        }])
      }))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load source recommendations.')
    expect(screen.getByText('Agent memory')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await act(async () => {})
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    expect(refresh).toBeDisabled()
    fireEvent.click(refresh)
    expect(sourcesApi.recommendations).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Refreshing recommendations…')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    vi.mocked(sourcesApi.updateChannel).mockResolvedValueOnce(source({ status: 'paused' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(await screen.findByRole('button', { name: 'Resume' })).toBeEnabled()
    expect(sourcesApi.recommendations).toHaveBeenCalledTimes(2)
    await act(async () => finishRetry())
    expect(await screen.findByText(/Recovered recommendation/)).toBeVisible()
    expect(refresh).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the empty Sources setup available when recommendations fail at the transport layer', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValueOnce([])
    vi.mocked(sourcesApi.recommendations).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load source recommendations. Failed to fetch')
    expect(await screen.findByText(i18n.t('sourceGoals.question'))).toBeVisible()
    expect(screen.queryByText(/Could not load source settings/)).not.toBeInTheDocument()
  })

  it('opens setup from the empty list when the recommendation response contains invalid JSON', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValueOnce([])
    vi.mocked(sourcesApi.recommendations).mockImplementationOnce(() => new Response('[').json())
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load source recommendations.')
    const prompt = await screen.findByText(i18n.t('sourceGoals.question'))
    const emptyState = prompt.parentElement!
    fireEvent.click(within(emptyState).getByRole('button', { name: i18n.t('sourceGoals.begin') }))
    expect(await screen.findByRole('heading', { name: 'Goal setup' })).toBeVisible()
  })

  it('removes stale recommendations after refresh fails and keeps other sources visible', async () => {
    vi.mocked(sourcesApi.recommendations)
      .mockResolvedValueOnce([{
        ...source({ id: 'recommended', name: 'Stale recommendation' }),
        subscription_status: 'pending', recommendation_message: null, last_notified_at: null,
      }])
      .mockImplementationOnce(() => new Response('[').json())
    vi.mocked(sourcesApi.followed).mockResolvedValue([{
      ...source({ id: 'followed', name: 'Followed monitor' }), subscription_status: 'subscribed',
    }])
    renderPage()

    expect(await screen.findByText(/Stale recommendation/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load source recommendations.')
    expect(screen.queryByRole('region', { name: 'Source recommendations' })).not.toBeInTheDocument()
    expect(screen.getByText('Agent memory')).toBeVisible()
    expect(screen.getByText(/Followed monitor/)).toBeVisible()
  })

  it('disables only recommendation actions while recommendations refresh', async () => {
    const recommendation = {
      ...source({ id: 'recommended' }),
      subscription_status: 'pending' as const, recommendation_message: null, last_notified_at: null,
    }
    let finish!: (rows: [typeof recommendation]) => void
    vi.mocked(sourcesApi.recommendations)
      .mockResolvedValueOnce([recommendation])
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    renderPage()

    const follow = await screen.findByRole('button', { name: 'Follow' })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(screen.getByText('Refreshing recommendations…')).toBeVisible()
    for (const name of ['Follow', 'Not now', 'Mute']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(screen.getByRole('button', { name: 'Scan now' })).toBeEnabled()
    expect(sourcesApi.decideRecommendation).not.toHaveBeenCalled()

    await act(async () => finish([recommendation]))
    expect(follow).toBeEnabled()
    expect(screen.queryByText('Refreshing recommendations…')).not.toBeInTheDocument()
  })

  it.each([503, 403])('loads monitors before recommendations return %s', async status => {
    let rejectRecommendations!: (error: Error) => void
    vi.mocked(sourcesApi.recommendations).mockImplementationOnce(() => new Promise((_, reject) => {
      rejectRecommendations = reject
    }))
    renderPage()

    expect(await screen.findByText('Agent memory')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Scan now' })).toBeEnabled()
    await act(async () => rejectRecommendations(new ApiRequestError('Request failed', status)))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      status === 503 ? 'Could not load source recommendations.' : 'Could not load source settings.',
    )
    expect(Boolean(screen.queryByText('Agent memory'))).toBe(status === 503)
  })

  it.each(['channels', 'recommendations'] as const)(
    'reports both failures when %s fails first',
    async first => {
      const fail: Partial<Record<typeof first, () => void>> = {}
      vi.mocked(sourcesApi.channels).mockImplementationOnce(() => new Promise((_, reject) => {
        fail.channels = () => reject(new ApiRequestError('Monitors unavailable', 500))
      }))
      vi.mocked(sourcesApi.recommendations).mockImplementationOnce(() => new Promise((_, reject) => {
        fail.recommendations = () => reject(new ApiRequestError('Recommendations unavailable', 503))
      }))
      renderPage()

      await act(async () => { fail[first]!() })
      expect(await screen.findByRole('alert')).toBeVisible()
      const second = first === 'channels' ? 'recommendations' : 'channels'
      await act(async () => { fail[second]!() })

      expect(screen.getByText(/Could not load source settings/)).toBeVisible()
      expect(screen.getByText(/Could not load source recommendations/)).toBeVisible()
    },
  )

  it('does not restore a previous Space list when its request arrives after switching', async () => {
    let resolve!: (rows: Awaited<ReturnType<typeof sourcesApi.channels>>) => void
    vi.mocked(sourcesApi.channels).mockReturnValueOnce(new Promise(done => { resolve = done })).mockResolvedValue([])
    const { rerender } = render(<MemoryRouter><SourceChannelsPage /></MemoryRouter>)
    await waitFor(() => expect(sourcesApi.channels).toHaveBeenCalledTimes(1))
    scope.activeSpaceId = 'space-2'
    rerender(<MemoryRouter><SourceChannelsPage /></MemoryRouter>)
    await act(async () => { resolve([source({ name: 'Previous private monitor' })]) })
    expect(screen.queryByText('Previous private monitor')).not.toBeInTheDocument()
    expect(sourcesApi.channels).toHaveBeenCalledTimes(2)
  })

  it.each([403, 404])('refreshes stale source rows after a scan job is denied with %s', async status => {
    renderPage()
    await screen.findByText('Agent memory')
    vi.mocked(sourcesApi.scanChannel).mockResolvedValue({ id: 'job-1' } as never)
    vi.mocked(sourcesApi.runJob).mockRejectedValueOnce(new ApiRequestError('Access changed', status))
    vi.mocked(sourcesApi.channels).mockResolvedValueOnce([])

    fireEvent.click(screen.getByRole('button', { name: /Scan now/ }))

    await waitFor(() => expect(screen.queryByText('Agent memory')).not.toBeInTheDocument())
    expect(toast.error).toHaveBeenCalledWith('Access changed')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('clears loaded sources when refresh is denied after Space membership is revoked', async () => {
    renderPage()
    await screen.findByText('Agent memory')
    vi.mocked(sourcesApi.channels).mockRejectedValueOnce(new ApiRequestError('Space access revoked', 403))

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() => expect(screen.queryByText('Agent memory')).not.toBeInTheDocument())
    expect(toast.error).toHaveBeenCalledWith('Space access revoked')
  })

  it('presents sources instead of exposing the internal channel model', async () => {
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Source settings' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'arXiv' })).toHaveAttribute('href', '/sources/connection-1')
    expect(screen.getByText('Agent memory')).toBeInTheDocument()
    expect(screen.queryByText(/source channel/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/connection-1/i)).not.toBeInTheDocument()
  })

  it('keeps discovered sources pending until the reader decides to follow them', async () => {
    vi.mocked(sourcesApi.recommendations).mockResolvedValue([{
      ...source({ id: 'recommended-channel', source_name: 'Outside Review', name: 'Systems monitor' }),
      subscription_status: 'pending',
      recommendation_message: 'Recommended to broaden coverage into systems.',
      last_notified_at: null,
    }])
    vi.mocked(sourcesApi.decideRecommendation).mockResolvedValue({
      source_channel_id: 'recommended-channel', status: 'subscribed', updated_at: '2026-08-06T12:00:00Z',
    })

    renderPage()

    expect(await screen.findByText('Sources to broaden your coverage')).toBeInTheDocument()
    expect(screen.getByText('These remain suggestions until you choose to follow them.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Follow' }))
    await waitFor(() => expect(sourcesApi.decideRecommendation).toHaveBeenCalledWith('recommended-channel', 'subscribed'))
    // No longer a suggestion: it is one of the sources this person follows.
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Source recommendations' })).not.toBeInTheDocument())
    const followedRegion = await screen.findByRole('region', { name: 'Followed sources' })
    expect(followedRegion).toHaveTextContent('Outside Review · Systems monitor')
  })

  it('localizes recommendation copy, actions, and feedback in Chinese', async () => {
    await i18n.changeLanguage('zh-CN')
    try {
      vi.mocked(sourcesApi.recommendations).mockResolvedValueOnce([{
        ...source({ id: 'recommended' }),
        subscription_status: 'pending', recommendation_message: null, last_notified_at: null,
      }])
      vi.mocked(sourcesApi.decideRecommendation).mockResolvedValueOnce({
        source_channel_id: 'recommended', status: 'muted', updated_at: '',
      })
      renderPage()

      const region = await screen.findByRole('region', { name: '来源推荐' })
      expect(region).toHaveTextContent('拓宽信息覆盖范围的来源')
      expect(region).toHaveTextContent('这是你当前订阅范围之外的推荐来源。')
      expect(screen.getByRole('button', { name: '关注' })).toBeEnabled()
      expect(screen.getByRole('button', { name: '暂不关注' })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: '静音' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已静音推荐来源'))
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('does not restore a followed row after the Sources refresh was refused', async () => {
    vi.mocked(sourcesApi.recommendations).mockResolvedValueOnce([{
      ...source({ id: 'recommended', name: 'Pending monitor' }),
      subscription_status: 'pending', recommendation_message: null, last_notified_at: null,
    }])
    let finishFollow!: () => void
    vi.mocked(sourcesApi.decideRecommendation).mockImplementationOnce(() => new Promise(resolve => {
      finishFollow = () => resolve({ source_channel_id: 'recommended', status: 'subscribed', updated_at: '' })
    }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Follow' }))
    vi.mocked(sourcesApi.channels).mockRejectedValueOnce(new ApiRequestError('Space access revoked', 403))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Space access revoked'))
    expect(screen.queryByText(/Pending monitor/)).not.toBeInTheDocument()
    vi.mocked(sourcesApi.followed).mockResolvedValueOnce([{
      ...source({ id: 'recommended', name: 'Confirmed by server' }), subscription_status: 'subscribed',
    }])
    await act(async () => finishFollow())
    expect(await screen.findByText(/Confirmed by server/)).toBeVisible()
    expect(screen.queryByText(/Pending monitor/)).not.toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalledWith('Source followed')
  })

  it('ignores a followed list that arrives after a newer refresh', async () => {
    type Followed = Awaited<ReturnType<typeof sourcesApi.followed>>
    let finishOlder!: (rows: Followed) => void
    const followed = { ...source({ id: 'shared', name: 'Old followed monitor' }), subscription_status: 'subscribed' as const }
    vi.mocked(sourcesApi.followed)
      .mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve }))
      .mockResolvedValueOnce([{ ...followed, name: 'New followed monitor' }])
    renderPage()
    const refresh = await screen.findByRole('button', { name: 'Refresh' })
    await waitFor(() => expect(refresh).toBeEnabled())
    fireEvent.click(refresh)
    const region = await screen.findByRole('region', { name: 'Followed sources' })
    await waitFor(() => expect(region).toHaveTextContent('New followed monitor'))
    await act(async () => finishOlder([followed]))
    expect(region).toHaveTextContent('New followed monitor')
    expect(region).not.toHaveTextContent('Old followed monitor')
  })

  it('keeps a successful leave when a pre-write followed snapshot arrives', async () => {
    const followed = { ...source({ id: 'shared' }), subscription_status: 'subscribed' as const }
    let finishRefresh!: (rows: [typeof followed]) => void
    vi.mocked(sourcesApi.followed)
      .mockResolvedValueOnce([followed])
      .mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve }))
    vi.mocked(sourcesApi.setChannelSubscription).mockResolvedValueOnce({} as never)
    renderPage()

    const leave = await screen.findByRole('button', { name: 'Leave' })
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    await waitFor(() => expect(refresh).toBeEnabled())
    fireEvent.click(refresh)
    fireEvent.click(leave)
    expect(await screen.findByRole('button', { name: 'Follow again' })).toBeEnabled()

    await act(async () => finishRefresh([followed]))
    expect(screen.getByRole('button', { name: 'Follow again' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Leave' })).not.toBeInTheDocument()
  })

  it.each([
    ['Follow', 'subscribed', 'Leave'],
    ['Mute', 'muted', 'Follow again'],
  ] as const)('keeps a successful %s when pre-write snapshots arrive', async (action, status, nextAction) => {
    const recommendation = {
      ...source({ id: 'recommended', name: 'Handled recommendation' }),
      subscription_status: 'pending' as const, recommendation_message: null, last_notified_at: null,
    }
    const newRecommendation = { ...recommendation, id: 'new-recommendation', name: 'New recommendation' }
    let finishRecommendations!: (rows: [typeof recommendation, typeof newRecommendation]) => void
    const existing = { ...source({ id: 'existing', name: 'Existing followed monitor' }), subscription_status: 'muted' as const }
    let finishFollowed!: (rows: [typeof existing]) => void
    vi.mocked(sourcesApi.recommendations)
      .mockResolvedValueOnce([recommendation])
      .mockImplementationOnce(() => new Promise(resolve => { finishRecommendations = resolve }))
    vi.mocked(sourcesApi.followed)
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise(resolve => { finishFollowed = resolve }))
    let finishDecision!: () => void
    vi.mocked(sourcesApi.decideRecommendation).mockImplementationOnce(() => new Promise(resolve => {
      finishDecision = () => resolve({ source_channel_id: 'recommended', status, updated_at: '' })
    }))
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: action }))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await act(async () => finishDecision())
    expect(await screen.findByRole('button', { name: nextAction })).toBeEnabled()

    await act(async () => {
      finishRecommendations([recommendation, newRecommendation])
      finishFollowed([existing])
    })
    expect(screen.getByRole('region', { name: 'Followed sources' })).toHaveTextContent('Existing followed monitor')
    expect(screen.getAllByRole('button', { name: nextAction })).toHaveLength(status === 'muted' ? 2 : 1)
    const recommendations = screen.getByRole('region', { name: 'Source recommendations' })
    expect(recommendations).toHaveTextContent('New recommendation')
    expect(recommendations).not.toHaveTextContent('Handled recommendation')
  })

  it('still shows the page when only the followed list fails to load, in either language', async () => {
    vi.mocked(sourcesApi.followed).mockRejectedValue(new Error('Followed unavailable'))
    renderPage()
    expect(await screen.findByText(/Sources you follow could not be loaded/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Source settings' })).toBeInTheDocument()

    await i18n.changeLanguage('zh-CN')
    try {
      expect(await screen.findByText(/无法加载你关注的来源/)).toBeInTheDocument()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('shows a paused source even when its monitor is active', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([source({ connection_status: 'paused' })])
    renderPage()
    await screen.findByText('Agent memory')
    expect(screen.getByText('Paused')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scan now' })).toBeDisabled()
  })

  it.each(['archived', 'paused'] as const)('checks manual scan availability for a %s monitor on an active connection', async status => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([source({ status })])
    renderPage()
    await screen.findByText('Agent memory')
    const scan = screen.getByRole('button', { name: 'Scan now' })
    if (status === 'archived') expect(scan).toBeDisabled()
    else expect(scan).toBeEnabled()
  })

  it('shows an archived source as Archived in the list', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([
      source({ id: 'archived-1', name: 'Archived monitor', status: 'archived' }),
    ])
    renderPage()
    await screen.findByText('Archived monitor')
    expect(screen.getAllByText('Archived')).toHaveLength(2)
    expect(screen.queryByText('Paused')).not.toBeInTheDocument()
  })

  it.each(['paused', 'archived'] as const)('disables monitor actions for a %s connection', async status => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([
      source({ status: 'paused', connection_status: status }),
    ])
    renderPage()
    await screen.findByText('Agent memory')
    expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Scan now' })).toBeDisabled()
  })

  it('calls a source whose monitors are all stopped Paused, whatever order they come in', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([
      source({ id: 'source-1', name: 'Agent memory', status: 'paused' }),
      source({ id: 'source-2', name: 'Agent planning', status: 'archived' }),
    ])
    renderPage()

    await screen.findByText('Agent memory')
    expect(screen.queryByText('Mixed')).not.toBeInTheDocument()
    expect(screen.getAllByText('Paused').length).toBeGreaterThan(0)
  })

  it('lets a follower leave another member\'s source and follow it again', async () => {
    const followedChannel = { ...source({ id: 'channel-shared', name: 'Team feed' }), subscription_status: 'subscribed' as const }
    vi.mocked(sourcesApi.followed).mockResolvedValue([followedChannel])
    vi.mocked(sourcesApi.setChannelSubscription).mockResolvedValue({ source_channel_id: 'channel-shared', status: 'muted', updated_at: '2026-10-14T00:00:00Z' })
    renderPage()
    const leave = await screen.findByRole('button', { name: 'Leave' })
    fireEvent.click(leave)
    await waitFor(() => expect(sourcesApi.setChannelSubscription).toHaveBeenCalledWith('channel-shared', 'muted'))
    expect(await screen.findByRole('button', { name: 'Follow again' })).toBeInTheDocument()
  })
  it('orders a changed monitor by its new timestamp even after an older list arrives', async () => {
    const first = source({ updated_at: '2026-11-02T00:00:00.000Z' })
    const second = source({ id: 'second', name: 'Second monitor', updated_at: '2026-11-01T00:00:00.000Z' })
    let finishRefresh!: () => void
    vi.mocked(sourcesApi.channels)
      .mockResolvedValueOnce([first, second])
      .mockImplementationOnce(() => new Promise(resolve => {
        finishRefresh = () => resolve([first, second])
      }))
    vi.mocked(sourcesApi.updateChannel).mockResolvedValueOnce({
      ...second, status: 'paused', updated_at: '2026-11-03T00:00:00.000Z',
    })
    renderPage()

    const pause = await screen.findAllByRole('button', { name: 'Pause' })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    fireEvent.click(pause[1]!)
    const resume = await screen.findByRole('button', { name: 'Resume' })
    expect(resume.compareDocumentPosition(pause[0]!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    await act(async () => finishRefresh())
    expect(screen.getByRole('button', { name: 'Resume' }).compareDocumentPosition(pause[0]!))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it.each(['list', 'update'] as const)('keeps the newer monitor when the %s responds first', async first => {
    const monitor = source({ updated_at: '2026-11-01T00:00:00.000Z' })
    let finishList!: () => void
    let finishUpdate!: () => void
    vi.mocked(sourcesApi.channels)
      .mockResolvedValueOnce([monitor])
      .mockImplementationOnce(() => new Promise(resolve => {
        finishList = () => resolve([{ ...monitor, updated_at: '2026-11-03T00:00:00.000Z' }])
      }))
    vi.mocked(sourcesApi.updateChannel).mockImplementationOnce(() => new Promise(resolve => {
      finishUpdate = () => resolve({ ...monitor, status: 'paused', updated_at: '2026-11-02T00:00:00.000Z' })
    }))
    renderPage()

    const pause = await screen.findByRole('button', { name: 'Pause' })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    fireEvent.click(pause)
    await act(async () => (first === 'list' ? finishList : finishUpdate)())
    await act(async () => (first === 'list' ? finishUpdate : finishList)())

    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
  })

  it.each(['list', 'update'] as const)('keeps the latest scan with matching monitor timestamps when the %s responds first', async first => {
    const monitor = source({ updated_at: '2026-11-01T00:00:00.000Z' })
    const lastRun = '2026-11-03T00:00:00.000Z'
    let finishList!: () => void
    let finishUpdate!: () => void
    vi.mocked(sourcesApi.channels)
      .mockResolvedValueOnce([monitor])
      .mockImplementationOnce(() => new Promise(resolve => {
        finishList = () => resolve([{ ...monitor, scan_state: { ...monitor.scan_state, last_run_at: lastRun } }])
      }))
    vi.mocked(sourcesApi.updateChannel).mockImplementationOnce(() => new Promise(resolve => {
      finishUpdate = () => resolve({
        ...monitor, status: 'paused',
        scan_state: { ...monitor.scan_state, last_run_at: '2026-11-02T00:00:00.000Z' },
      })
    }))
    renderPage()

    const pause = await screen.findByRole('button', { name: 'Pause' })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    fireEvent.click(pause)
    await act(async () => (first === 'list' ? finishList : finishUpdate)())
    await act(async () => (first === 'list' ? finishUpdate : finishList)())

    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled()
    expect(screen.getByText(`Last scan: ${new Date(lastRun).toLocaleString()}`)).toBeVisible()
  })

  it('keeps a pending monitor busy when a second monitor finishes', async () => {
    const first = source()
    const second = source({ id: 'second', name: 'Second monitor' })
    vi.mocked(sourcesApi.channels).mockResolvedValue([first, second])
    let finishFirst!: () => void
    vi.mocked(sourcesApi.updateChannel)
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = () => resolve(first) }))
      .mockResolvedValueOnce(second)
    renderPage()
    const pause = await screen.findAllByRole('button', { name: 'Pause' })
    fireEvent.click(pause[0]!)
    await act(async () => { fireEvent.click(pause[1]!) })
    expect(sourcesApi.updateChannel).toHaveBeenCalledWith('second', { status: 'paused' })
    expect(pause[0]).toBeDisabled()
    expect(pause[1]).toBeEnabled()
    await act(async () => finishFirst())
    expect(screen.getAllByRole('button', { name: 'Pause' })[0]).toBeEnabled()
  })

  it('dispatches a scan in its original Space after switching while the receipt is pending', async () => {
    let finishReceipt!: () => void
    vi.mocked(sourcesApi.scanChannel).mockImplementationOnce(() => new Promise(resolve => {
      finishReceipt = () => resolve({ id: 'extraction' } as never)
    }))
    vi.mocked(sourcesApi.runJob).mockResolvedValueOnce({
      job_id: 'dispatch', status: 'pending', source_channel_id: null, extraction_job_id: 'extraction', extraction_status: 'pending',
    })
    const { rerender } = render(<MemoryRouter><SourceChannelsPage /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Scan now' }))
    expect(sourcesApi.scanChannel).toHaveBeenCalledWith('source-1', { spaceId: 'space-1' })

    scope.activeSpaceId = 'space-2'
    rerender(<MemoryRouter><SourceChannelsPage /></MemoryRouter>)
    await act(async () => finishReceipt())

    expect(sourcesApi.runJob).toHaveBeenCalledWith('extraction', { spaceId: 'space-1' })
    expect(waitForJobResult).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it.each(['completed', 'failed'])('refreshes the scan timestamp after the queued job reports %s', async status => {
    const monitor = source()
    const lastRun = '2026-11-03T00:00:00.000Z'
    let finishJob!: () => void
    vi.mocked(waitForJobResult).mockImplementationOnce(() => new Promise(resolve => {
      finishJob = () => resolve({ status } as never)
    }))
    vi.mocked(sourcesApi.channels).mockResolvedValueOnce([monitor]).mockResolvedValueOnce([
      { ...monitor, scan_state: { ...monitor.scan_state, last_run_at: lastRun } },
    ])
    vi.mocked(sourcesApi.scanChannel).mockResolvedValueOnce({ id: 'extraction' } as never)
    vi.mocked(sourcesApi.runJob).mockResolvedValueOnce({
      job_id: 'dispatch', status: 'pending', source_channel_id: null, extraction_job_id: 'extraction', extraction_status: 'pending',
    })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Scan now' }))
    await waitFor(() => expect(waitForJobResult).toHaveBeenCalledWith(
      { job_id: 'dispatch', space_id: monitor.space_id }, 'Monitor scan', expect.anything(),
    ))
    expect(screen.getByText('Last scan: Not yet scanned')).toBeVisible()
    expect(sourcesApi.channels).toHaveBeenCalledTimes(1)

    await act(async () => finishJob())
    expect(screen.getByText(`Last scan: ${new Date(lastRun).toLocaleString()}`)).toBeVisible()
    expect(sourcesApi.recommendations).toHaveBeenCalledTimes(1)
    if (status === 'failed') expect(toast.error).toHaveBeenCalledWith('Monitor scan failed')
    else expect(toast.error).not.toHaveBeenCalled()
  })

  it('reports queued dispatch on the parent Source surface without claiming completion',async()=>{
    vi.mocked(waitForJobResult).mockResolvedValueOnce({ status: 'completed' } as never)
    renderPage();await screen.findByText('Agent memory');
    vi.mocked(sourcesApi.scanChannel).mockResolvedValue({id:'job-1'} as never);
    vi.mocked(sourcesApi.runJob).mockResolvedValue({job_id:'dispatch-1',status:'pending',source_channel_id:null,extraction_job_id:'job-1',extraction_status:'pending'});
    fireEvent.click(screen.getByRole('button', {name:/Scan now/}));
    await waitFor(()=>expect(toast.success).toHaveBeenCalledWith('Monitor scan queued'));
    expect(toast.success).not.toHaveBeenCalledWith('Monitor scan completed');
    expect(screen.getByTestId('source-dispatch-notice')).toHaveTextContent('Last scan shows when it finished');
    expect(screen.getByTestId('source-dispatch-notice').querySelector('a')).toBeNull();
  });

})
