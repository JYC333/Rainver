import { MemoryRouter } from 'react-router-dom'
import type { ReactNode } from 'react'
import { act, fireEvent, render as testingRender, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  UsageDimensionsResponse,
  UsageDashboardResponse,
  UsageBudgetPreviewResponse,
  UsageEventsResponse,
  UsageSessionsResponse,
  UsageSubjectsResponse,
  UsageSummaryResponse,
  UsageTimeseriesResponse,
  UsageTotals,
} from '@rainver/protocol'
import UsagePage from '../UsagePage'
import { usageApi } from '../../../api/client'
import i18n from '../../../i18n'

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: 'space-1',
    activeSpaceName: 'Space One',
  }),
}))

vi.mock('../../../contexts/AuthContext', () => ({
  useAuth: () => ({
    currentUser: { id: 'user-1', is_instance_admin: true },
  }),
}))

vi.mock('../../../api/client', () => ({
  usageApi: {
    summary: vi.fn(),
    dashboard: vi.fn(),
  },
}))

const totals: UsageTotals = {
  event_count: 2,
  request_count: 3,
  input_tokens: 1000,
  output_tokens: 500,
  cache_creation_input_tokens: 20,
  cache_creation_1h_input_tokens: 5,
  cache_read_input_tokens: 100,
  reasoning_tokens: 50,
  total_tokens: 1670,
  estimated_cost_usd: null,
  observed_event_percentage: 50,
}

function summary(groupBy = 'provider'): UsageSummaryResponse {
  const isSessionPath = groupBy === 'session_path'
  return {
    view: 'mine',
    from: '2026-07-01T00:00:00.000Z',
    to: '2026-07-10T00:00:00.000Z',
    group_by: groupBy,
    totals,
    items: [{
      group_key: isSessionPath ? 'sessions/main' : 'provider-1',
      group_label: isSessionPath ? 'sessions/main' : 'OpenAI',
      totals,
      accuracy_mix: {
        provider_reported: 1,
        proxy_observed: 0,
        transcript_lower_bound: 1,
        estimated: 0,
        quota_snapshot: 0,
        unknown: 0,
      },
      last_seen_at: '2026-07-09T12:00:00.000Z',
    }],
    total: 1,
    limit: 100,
    offset: 0,
  }
}

const dimensions: UsageDimensionsResponse = {
  providers: [{ id: 'provider-1', label: 'OpenAI', total_tokens: 1670 }],
  models: [{ model: 'gpt-4o', total_tokens: 1670 }],
  tasks: [{ task: 'runtime_host', total_tokens: 1670 }],
  execution_channels: [{ execution_channel: 'managed_api', total_tokens: 1670 }],
  accuracies: [{ usage_accuracy: 'provider_reported', event_count: 1 }],
  custom_dimension_keys: ['workflow'],
}

const timeseries: UsageTimeseriesResponse = {
  from: '2026-07-01T00:00:00.000Z',
  to: '2026-07-10T00:00:00.000Z',
  granularity: 'day',
  group_by: 'provider',
  items: [{
    bucket_start: '2026-07-09T00:00:00.000Z',
    group_key: 'provider-1',
    group_label: 'OpenAI',
    totals,
    accuracy_mix: {
      provider_reported: 1,
      proxy_observed: 0,
      transcript_lower_bound: 1,
      estimated: 0,
      quota_snapshot: 0,
      unknown: 0,
    },
  }],
}

const subjects: UsageSubjectsResponse = {
  items: [{
    meter_subject_type: 'agent',
    meter_subject_id: 'agent-1',
    totals,
    last_seen_at: '2026-07-09T12:00:00.000Z',
  }],
  total: 1,
}

const sessions: UsageSessionsResponse = {
  items: [{
    session_id: 'session-1',
    external_session_id: null,
    session_path: 'sessions/main',
    session_name: 'Main session',
    run_ids: ['run-1'],
    totals,
    last_seen_at: '2026-07-09T12:00:00.000Z',
  }],
  total: 1,
  totals,
}

const events: UsageEventsResponse = {
  items: [{
    id: 'event-1',
    space_id: 'space-1',
    owner_user_id: 'user-1',
    visibility: 'private',
    access_level: 'full',
    event_type: 'llm.generation',
    source_type: 'local_run',
    source_resource_type: 'run',
    source_resource_id: 'run-1',
    execution_channel: 'managed_api',
    meter_subject_type: 'agent',
    meter_subject_id: 'agent-1',
    provider_id: 'provider-1',
    provider_type: 'openai',
    provider_name_snapshot: 'OpenAI',
    vendor: 'openai',
    model: 'gpt-4o',
    task: 'runtime_host',
    run_id: 'run-1',
    session_id: 'session-1',
    external_session_id: null,
    session_path: 'sessions/main',
    session_name: 'Main session',
    agent_id: 'agent-1',
    project_id: null,
    project_folder_id: null,
    occurred_at: '2026-07-09T12:00:00.000Z',
    recorded_at: '2026-07-09T12:00:01.000Z',
    usage_details: { input: 1000, output: 500, total: 1500 },
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    cache_creation_input_tokens: 0,
    cache_creation_1h_input_tokens: 0,
    cache_read_input_tokens: 0,
    reasoning_tokens: 0,
    request_count: 1,
    estimated_cost_usd: null,
    cost_accuracy: 'unknown',
    usage_accuracy: 'provider_reported',
    total_tokens_source: 'provider_total',
    dimensions: { workflow: 'chat' },
    metadata: {},
    created_at: '2026-07-09T12:00:01.000Z',
  }],
  total: 1,
  limit: 25,
  offset: 0,
}

const budgetPreview: UsageBudgetPreviewResponse = {
  from: '2026-07-01T00:00:00.000Z',
  to: '2026-07-10T00:00:00.000Z',
  observed_days: 9,
  projection_window_days: 30,
  total_projected_estimated_cost_usd: 12.5,
  items: [{
    meter_subject_type: 'agent',
    meter_subject_id: 'agent-1',
    current_estimated_cost_usd: 3.75,
    projected_estimated_cost_usd: 12.5,
    costed_event_percentage: 100,
    totals,
    last_seen_at: '2026-07-09T12:00:00.000Z',
  }],
}

const payload = (overrides: Partial<UsageDashboardResponse> = {}): UsageDashboardResponse => ({
  summary: summary(), timeseries, dimensions, subjects, sessions, events: events.items,
  dimension_summary: null, budget_preview: budgetPreview, ...overrides,
})

describe('UsagePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(usageApi.dashboard).mockImplementation(async params => payload({ summary: summary(params.group_by) }))
    vi.mocked(usageApi.summary).mockImplementation(async (params = {}) => summary(params.group_by))
  })

  it('scales each day against the largest daily token total and keeps a minimum bar width', async () => {
    const point = timeseries.items[0]!
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({ timeseries: {
      ...timeseries,
      items: [
        { ...point, group_label: 'Large day', totals: { ...totals, total_tokens: 200 } },
        { ...point, bucket_start: '2026-07-08T00:00:00.000Z', group_label: 'Half day', totals: { ...totals, total_tokens: 100 } },
        { ...point, bucket_start: '2026-07-07T00:00:00.000Z', group_label: 'Small day', totals: { ...totals, total_tokens: 1 } },
      ],
    } }))
    render(<UsagePage />)
    expect((await screen.findByTitle(/^Large day:/)).parentElement).toHaveStyle({ width: '100%' })
    expect(screen.getByTitle(/^Half day:/).parentElement).toHaveStyle({ width: '50%' })
    expect(screen.getByTitle(/^Small day:/).parentElement).toHaveStyle({ width: '4%' })
  })

  it.each(['run_attempt_aggregate', 'unrecognized_scope'])('distinguishes model calls, token scope %s, estimates and occupancy', async usageScope => {
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({
      summary: { ...summary(), totals: { ...totals, request_count: 0, unknown_request_count_events: 1 } },
      events: [{
      ...events.items[0]!, execution_channel: 'local_cli', request_count: 0, request_count_known: false,
      cache_creation_input_tokens: 200, cache_creation_1h_input_tokens: 50, cache_read_input_tokens: 100,
      dimensions: { run_purpose: 'handoff', run_outcome: 'failed', run_attempt_number: 2 },
      metadata: { cli_usage: { acp_turns: 2, occupancy_used: 9000, occupancy_size: 1000000, usage_scope: usageScope, usage_updates: 7, usage_updates_used_total: 61000, estimated_total: 500, estimate_instructions: 100, resumed_session: false } },
    }] }))
    render(<UsagePage />)
    expect(await screen.findByText('1 record did not report internal model calls')).toBeInTheDocument()
    const diagnostics = (await screen.findByText('Usage diagnostics')).closest('details')!
    fireEvent.click(within(diagnostics).getByText('Usage diagnostics'))
    expect(within(diagnostics).getByText('Cumulative reported input (including cache)').parentElement).toHaveTextContent('1,300')
    expect(within(diagnostics).getByText('Model calls').parentElement).toHaveTextContent('Unknown')
    expect(within(diagnostics).getByText('ACP requests').parentElement).toHaveTextContent('2')
    expect(within(diagnostics).getByText('Context used / capacity').parentElement).toHaveTextContent('9,000 / 1,000,000')
    expect(within(diagnostics).getByText('Token counts cover').parentElement).toHaveTextContent(usageScope === 'run_attempt_aggregate' ? 'Whole turn reported by the runtime' : 'Unknown for this adapter version')
    expect(within(diagnostics).getByText('Context occupancy reports').parentElement).toHaveTextContent('7')
    expect(within(diagnostics).getByText('Sum of occupancy samples (not token spend)').parentElement).toHaveTextContent('61,000')
    expect(within(diagnostics).getByText('This delivery estimate').parentElement).toHaveTextContent('500')
    expect(within(diagnostics).getByText('Native session').parentElement).toHaveTextContent('Started fresh')
    expect(within(diagnostics).getByText('Purpose').parentElement).toHaveTextContent('Session handoff')
    expect(diagnostics).not.toHaveTextContent(/attempt|outcome/i)
  })

  it('names work, sessions and groups without identifiers or a row per execution', async () => {
    const id = '4a1ca5d1-f6cc-4e67-9d3b-57f5f6a1e0aa'
    const base = summary()
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({
      summary: { ...base, items: [{ ...base.items[0]!, group_key: id, group_label: id }] },
      events: [{ ...events.items[0]!, meter_subject_type: 'run', meter_subject_id: id, run_id: id }],
      budget_preview: { ...budgetPreview, items: [{ ...budgetPreview.items[0]!, meter_subject_type: 'run', meter_subject_id: id }] },
      sessions: { ...sessions, items: [{ ...sessions.items[0]!, session_id: id, session_path: null, session_name: null }] },
    }))
    const view = render(<UsagePage />)
    expect(await screen.findByText(/^Unknown session · /)).toBeInTheDocument()
    expect(screen.getByText('Unnamed')).toBeInTheDocument()
    expect(screen.getByText('Projected total').parentElement).toHaveTextContent('$12.50')
    expect(view.container).not.toHaveTextContent(id)
    expect(view.container).not.toHaveTextContent(id.slice(0, 8))
    expect(screen.queryByLabelText('Subject')).not.toBeInTheDocument()
  })

  it('shows a lower bound when only part of the model call count is known', async () => {
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({ summary: { ...summary(), totals: { ...totals, unknown_request_count_events: 1 } } }))
    render(<UsagePage />)
    expect(await screen.findByText('≥ 3')).toBeInTheDocument()
  })

  it('renders grouped usage and sends group and accuracy filters', async () => {
    render(<UsagePage />)

    expect((await screen.findAllByText('OpenAI')).length).toBeGreaterThan(0)
    expect(usageApi.dashboard).toHaveBeenCalledWith(expect.objectContaining({ view: 'mine' }), expect.anything())

    fireEvent.click(screen.getByRole('button', { name: 'Shared in space' }))
    await waitFor(() => {
      expect(usageApi.dashboard).toHaveBeenCalledWith(expect.objectContaining({ view: 'shared' }), expect.anything())
    })

    fireEvent.click(screen.getByRole('button', { name: 'Group by' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Session path' }))

    await waitFor(() => {
      expect(usageApi.dashboard).toHaveBeenCalledWith(expect.objectContaining({
        group_by: 'session_path',
      }), expect.anything())
    })

    fireEvent.click(screen.getByRole('button', { name: 'Accuracy' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Transcript lower bound' }))

    await waitFor(() => {
      expect(usageApi.dashboard).toHaveBeenCalledWith(expect.objectContaining({
        group_by: 'session_path',
        accuracy: 'transcript_lower_bound',
      }), expect.anything())
    })
  })

  it('keeps the latest filter answer when an earlier window answers later', async () => {
    let answerEarlier: (value: UsageDashboardResponse) => void = () => {}
    let earlierSignal: AbortSignal | undefined
    vi.mocked(usageApi.dashboard).mockImplementation(async (params, options) => {
      if (params.from?.startsWith('2025-01')) {
        earlierSignal = options?.signal
        return new Promise(resolve => { answerEarlier = resolve })
      }
      return payload({ summary: params.from?.startsWith('2026-06')
        ? { ...summary(), items: [{ ...summary().items[0], group_label: 'June Provider' }] } : summary() })
    })
    render(<UsagePage />)
    expect((await screen.findAllByText('OpenAI')).length).toBeGreaterThan(0)

    fireEvent.change(screen.getByLabelText('From (UTC)'), { target: { value: '2025-01-01' } })
    fireEvent.change(screen.getByLabelText('From (UTC)'), { target: { value: '2026-06-01' } })
    expect((await screen.findAllByText('June Provider')).length).toBeGreaterThan(0)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh usage' })).toBeEnabled())

    await act(async () => {
      expect(earlierSignal?.aborted).toBe(true)
      answerEarlier(payload({ summary: { ...summary(), items: [{ ...summary().items[0], group_label: 'Year-Old Provider' }] } }))
    })
    expect(screen.queryByText('Year-Old Provider')).not.toBeInTheDocument()
    expect(screen.getAllByText('June Provider').length).toBeGreaterThan(0)
  })

  it('averages per session over every matched session, from the sessions\' own totals', async () => {
    // One session on the page, four matched: their 1670 tokens average to 418
    // per session. The summary's larger total also counts usage seen only at
    // summary level, which no session in the list stands for.
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({
      summary: { ...summary(), totals: { ...totals, total_tokens: 99_999 } }, sessions: { ...sessions, total: 4 },
    }))
    render(<UsagePage />)

    const row = (await screen.findByRole('cell', { name: 'Session' })).closest('tr')!
    expect(within(row).getAllByRole('cell')[1]).toHaveTextContent('418')
  })

  it('pages through every matched group instead of stopping at the first page', async () => {
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({ summary: { ...summary(), total: 150 } }))
    vi.mocked(usageApi.summary).mockImplementation(async params => ({ ...summary(), total: 150, limit: 100, offset: params?.offset ?? 0 }))
    render(<UsagePage />)

    expect(await screen.findByText('1–100 of 150')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(usageApi.summary).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 100 }), expect.anything()))

    expect(await screen.findByText('101–150 of 150')).toBeInTheDocument()

    // Back to the first page reads it again, rather than keeping page 2's rows.
    vi.mocked(usageApi.summary).mockClear()
    fireEvent.click(await screen.findByRole('button', { name: 'Previous page' }))
    await waitFor(() => expect(usageApi.summary).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }), expect.anything()))

    // Refresh starts again from the first page.
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(usageApi.summary).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 100 }), expect.anything()))
    vi.mocked(usageApi.summary).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }))
    await waitFor(() => expect(usageApi.dashboard).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }), expect.anything()))
    expect(await screen.findByText('1–100 of 150')).toBeInTheDocument()
  })

  it('returns to the last valid group page when the requested page becomes empty', async () => {
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({ summary: { ...summary(), total: 150 } }))
    vi.mocked(usageApi.summary)
      .mockResolvedValueOnce({ ...summary(), items: [], total: 50, limit: 100, offset: 100 })
      .mockResolvedValueOnce({ ...summary(), total: 50, limit: 100, offset: 0 })
    render(<UsagePage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(usageApi.summary).toHaveBeenCalledTimes(2))
    expect(usageApi.summary).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }), expect.anything())
    expect(screen.queryByText('No grouped usage.')).not.toBeInTheDocument()
  })

  it('keeps the displayed group page on failure and retries that page', async () => {
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({ summary: { ...summary(), total: 250 } }))
    vi.mocked(usageApi.summary)
      .mockRejectedValueOnce(new Error('Page unavailable'))
      .mockResolvedValueOnce({ ...summary(), total: 250, limit: 100, offset: 100 })
    render(<UsagePage />)
    expect(await screen.findByText('1–100 of 250')).toBeInTheDocument()
    const next = screen.getByRole('button', { name: 'Next page' })
    fireEvent.click(next)
    await waitFor(() => expect(usageApi.summary).toHaveBeenCalledTimes(1))
    expect(screen.getByText('1–100 of 250')).toBeInTheDocument()
    fireEvent.click(next)
    expect(await screen.findByText('101–200 of 250')).toBeInTheDocument()
    expect(usageApi.summary).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 100 }), expect.anything())
  })

  it('renders shared empty-state panels instead of empty tables when there is no usage', async () => {
    vi.mocked(usageApi.dashboard).mockResolvedValue(payload({
      summary: { ...summary(), totals: { ...totals, event_count: 0, request_count: 0, total_tokens: 0 }, items: [] },
      timeseries: { ...timeseries, items: [] },
      dimensions: { ...dimensions, execution_channels: [] },
      sessions: { items: [], total: 0, totals: { ...totals, total_tokens: 0, event_count: 0, request_count: 0 } },
      events: [],
    }))

    render(<UsagePage />)

    for (const message of [
      'No usage events in this range.',
      'No grouped usage.',
      'No events.',
      'No platform data.',
      'No sessions.',
    ]) {
      expect(await screen.findByText(message)).toBeInTheDocument()
    }
    expect(screen.queryByText('provider')).not.toBeInTheDocument()
    expect((await screen.findAllByText('Provider')).length).toBeGreaterThan(0)
  })

  it('counts events, runs and the budget window in the right plural form', async () => {
    render(<UsagePage />)

    expect(await screen.findByText('2 events')).toBeInTheDocument()
    expect(screen.getByText('1 Agent turn')).toBeInTheDocument()
    expect(screen.getByText('30 days')).toBeInTheDocument()
    expect(screen.getAllByText('50.0% observed').length).toBeGreaterThan(0)
  })

  it('reads in Chinese, with dates, numbers and costs in Chinese form', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    try {
      render(<UsagePage />)

      expect(await screen.findByRole('heading', { name: 'Token 用量' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '空间内共享' })).toBeInTheDocument()
      expect(screen.getByText('2 个事件')).toBeInTheDocument()
      expect(screen.getByText('1 个 Agent 回合')).toBeInTheDocument()
      expect(screen.getByText('30 天')).toBeInTheDocument()
      expect(screen.getAllByText('已观测 50.0%').length).toBeGreaterThan(0)
      // The timeseries day is the stored day, written the Chinese way.
      expect(screen.getByText('7月9日')).toBeInTheDocument()
      expect(screen.getAllByText(/7月9日 \d{2}:\d{2}/).length).toBeGreaterThan(0)
      expect(screen.getAllByText('US$12.50').length).toBeGreaterThan(0)
      // Provider names and model ids are data, not copy.
      expect(screen.getAllByText('OpenAI').length).toBeGreaterThan(0)
      expect(screen.getByRole('cell', { name: '每个会话' })).toBeInTheDocument()
    } finally {
      await act(async () => { await i18n.changeLanguage('en') })
    }
  })
})

function render(ui: ReactNode) { return testingRender(ui, { wrapper: ({ children }) => <MemoryRouter initialEntries={['/usage?tab=history']}>{children}</MemoryRouter> }) }
