import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TodayPage from '../TodayPage'
import { homeApi, projectsApi, proposalsApi, sessionsApi } from '../../../api/client'
import i18n from '../../../i18n'
import type { HomeSummaryOut, Project } from '../../../types/api'

const { spaceState } = vi.hoisted(() => ({
  spaceState: { activeSpaceId: 'space-a', activeSpaceName: 'Alpha' },
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ ...spaceState, preferredSpaceId: spaceState.activeSpaceId }),
}))

vi.mock('../../../api/client', () => ({
  homeApi: { summary: vi.fn() },
  sessionsApi: { list: vi.fn() },
  projectsApi: { list: vi.fn() },
  proposalsApi: { get: vi.fn(), accept: vi.fn(), reject: vi.fn() },
}))

const routerFuture = { v7_relativeSplatPath: true, v7_startTransition: true } as const

function summaryWithSourceItems(openItems: number): HomeSummaryOut {
  return {
    recent_runs: [], active_runs: [], pending_proposals: { count: 0, items: [] }, recent_artifacts: [],
    task_summary: { by_status: {}, total_open: 0, needs_review_count: 0, blocked_count: 0, done_count: 0 },
    active_tasks: [], activity_summary: { recent_count: 0, raw_count: 0, today_count: 0 },
    run_stats_today: { created: 0, queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, dry_run_count: 0 },
    job_queue_status: { queued: 0, running: 0, failed: 0, retryable: 0, recent_error_preview: null },
    runtime_status: { real_adapters_configured_count: 0, configured_runtime_keys: [], message: '' },
    model_provider_status: { model_providers_count: 0, enabled_model_providers_count: 0, missing_model_provider_config: true, message: '' },
    suggested_actions: [],
    operations_in_progress: [],
    source_summary: { pending_reading_items: openItems, new_items_today: 0, pending_extraction_jobs: 0, failed_extraction_jobs: 0, candidate_evidence: 0, active_evidence: 0, due_connections: 0 },
  } as HomeSummaryOut
}

function projects(name: string) {
  return { items: [{ id: `project-${name}`, name, current_focus: null } as Project] }
}

function page() {
  return <MemoryRouter future={routerFuture}><TodayPage /></MemoryRouter>
}

function switchToBeta(view: ReturnType<typeof render>) {
  spaceState.activeSpaceId = 'space-b'
  spaceState.activeSpaceName = 'Beta'
  view.rerender(page())
}

describe('TodayPage Space switch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    spaceState.activeSpaceId = 'space-a'
    spaceState.activeSpaceName = 'Alpha'
    vi.mocked(homeApi.summary).mockResolvedValue(summaryWithSourceItems(0))
    vi.mocked(sessionsApi.list).mockResolvedValue({ items: [] } as never)
  })

  it('distinguishes loading and failed summaries from a successful empty result', async () => {
    let failInitial!: () => void
    vi.mocked(homeApi.summary)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        failInitial = () => reject(new Error('offline'))
      }))
      .mockResolvedValueOnce(summaryWithSourceItems(0))
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] } as never)
    render(page())

    expect(screen.getByText('Loading space summary…')).toHaveAttribute('role', 'status')
    expect(screen.queryByText('No pending proposals.')).not.toBeInTheDocument()
    await act(async () => { failInitial() })
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the space summary.')
    expect(screen.queryByText('No pending proposals.')).not.toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(homeApi.summary).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('No pending proposals.')).toBeInTheDocument()
  })

  it('keeps the new Space\'s summary and projects when the previous Space answers later', async () => {
    let answerAlphaSummary: (value: HomeSummaryOut) => void = () => {}
    let answerAlphaProjects: (value: ReturnType<typeof projects>) => void = () => {}
    vi.mocked(homeApi.summary)
      .mockImplementationOnce(() => new Promise(resolve => { answerAlphaSummary = resolve }))
      .mockResolvedValueOnce(summaryWithSourceItems(222))
    vi.mocked(projectsApi.list)
      .mockImplementationOnce(() => new Promise(resolve => { answerAlphaProjects = resolve }) as never)
      .mockResolvedValueOnce(projects('Beta project') as never)
    const view = render(page())

    switchToBeta(view)
    expect(await screen.findByText('Beta project')).toBeInTheDocument()
    expect(await screen.findByText('222')).toBeInTheDocument()

    await act(async () => {
      answerAlphaSummary(summaryWithSourceItems(111))
      answerAlphaProjects(projects('Alpha project'))
    })
    expect(screen.queryByText('Alpha project')).not.toBeInTheDocument()
    expect(screen.queryByText('111')).not.toBeInTheDocument()
    expect(screen.getByText('Beta project')).toBeInTheDocument()
  })

  it('shows project loading and failure, then retries only the project list', async () => {
    let failProjects!: () => void
    vi.mocked(projectsApi.list)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        failProjects = () => reject(new Error('offline'))
      }))
      .mockResolvedValueOnce({ items: [] } as never)
    render(page())

    expect(screen.getByText('Loading projects…')).toHaveAttribute('role', 'status')
    expect(screen.queryByText(/No active projects/)).not.toBeInTheDocument()
    await act(async () => { failProjects() })
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load active projects.')
    expect(screen.queryByText(/No active projects/)).not.toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
    expect(screen.getByText(/No active projects/)).toBeInTheDocument()
    expect(projectsApi.list).toHaveBeenCalledTimes(2)
    expect(homeApi.summary).toHaveBeenCalledTimes(1)
  })

  it('shows queued extractions when they are the only source activity', async () => {
    const summary = summaryWithSourceItems(0)
    vi.mocked(homeApi.summary).mockResolvedValue({
      ...summary, source_summary: { ...summary.source_summary, pending_extraction_jobs: 2 },
    })
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] } as never)
    render(page())

    expect(await screen.findByText('2 queued extractions')).toBeInTheDocument()
  })

  it('shows no recent empty state until the artifact read succeeds', async () => {
    vi.mocked(homeApi.summary)
      .mockRejectedValueOnce(new Error('summary offline'))
      .mockResolvedValueOnce(summaryWithSourceItems(0))
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] } as never)
    await act(async () => { render(page()) })

    expect(screen.getByText('Could not load the space summary.')).toBeInTheDocument()
    expect(screen.queryByText('Nothing yet.')).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument()
  })

  it('keeps session retry and results available when the summary fails', async () => {
    vi.mocked(homeApi.summary).mockRejectedValueOnce(new Error('summary offline'))
    vi.mocked(sessionsApi.list)
      .mockRejectedValueOnce(new Error('sessions offline'))
      .mockResolvedValueOnce({ items: [
        { id: 'session', title: 'Recent conversation', updated_at: '2026-11-30T10:00:00Z' },
      ] } as never)
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] } as never)
    render(page())

    expect(await screen.findByText('Could not load the space summary.')).toBeInTheDocument()
    expect(homeApi.summary).toHaveBeenCalledWith(expect.objectContaining({ recent_artifacts: 'reports' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry recent sessions' }))
    expect(await screen.findByRole('button', { name: /Recent conversation/ })).toBeInTheDocument()
    expect(screen.getByText('Could not load the space summary.')).toBeInTheDocument()
    expect(homeApi.summary).toHaveBeenCalledTimes(1)
  })

  it('retries recent sessions independently and shows an empty state only after success', async () => {
    let failSessions!: () => void
    vi.mocked(sessionsApi.list)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        failSessions = () => reject(new Error('offline'))
      }))
      .mockResolvedValueOnce({ items: [] } as never)
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] } as never)
    render(page())

    expect(await screen.findByText('Loading recent sessions…')).toHaveAttribute('role', 'status')
    expect(screen.queryByText('Nothing yet.')).not.toBeInTheDocument()
    await act(async () => { failSessions() })
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load recent sessions.')
    expect(screen.queryByText('Nothing yet.')).not.toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry recent sessions' })) })
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument()
    expect(sessionsApi.list).toHaveBeenCalledTimes(2)
    expect(sessionsApi.list).toHaveBeenLastCalledWith({ limit: '5' }, { spaceId: 'space-a' })
    expect(homeApi.summary).toHaveBeenCalledTimes(1)
    expect(projectsApi.list).toHaveBeenCalledTimes(1)
  })

  it('drops the previous Space\'s projects when the new Space\'s list fails', async () => {
    vi.mocked(projectsApi.list)
      .mockResolvedValueOnce(projects('Alpha project') as never)
      .mockRejectedValueOnce(new Error('projects unavailable'))
    const view = render(page())
    expect(await screen.findByText('Alpha project')).toBeInTheDocument()

    switchToBeta(view)
    expect(await screen.findByRole('heading', { name: 'Beta' })).toBeInTheDocument()
    await vi.waitFor(() => expect(projectsApi.list).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(screen.queryByText('Alpha project')).not.toBeInTheDocument()
  })
})

describe('TodayPage pending review', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    spaceState.activeSpaceId = 'space-a'
    spaceState.activeSpaceName = 'Alpha'
    vi.mocked(sessionsApi.list).mockResolvedValue({ items: [] } as never)
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] } as never)
  })

  it('blocks a second decision on the same proposal until the first settles', async () => {
    vi.mocked(homeApi.summary).mockResolvedValue({
      ...summaryWithSourceItems(0),
      pending_proposals: { count: 1, items: [
        { id: 'pending', title: 'Pending update', proposal_type: 'memory_update', status: 'pending' },
      ] },
    } as HomeSummaryOut)
    let finishDecision!: () => void
    vi.mocked(proposalsApi.accept).mockImplementationOnce(() => new Promise(resolve => {
      finishDecision = () => resolve({ result_type: 'memory' } as never)
    }))
    render(page())

    const accept = await screen.findByRole('button', { name: 'Accept' })
    const reject = screen.getByRole('button', { name: 'Reject' })
    act(() => {
      fireEvent.click(accept)
      fireEvent.click(accept)
      fireEvent.click(reject)
    })
    expect(proposalsApi.accept).toHaveBeenCalledTimes(1)
    expect(proposalsApi.reject).not.toHaveBeenCalled()
    expect(accept).toBeDisabled()
    expect(reject).toBeDisabled()

    await act(async () => { finishDecision() })
    expect(accept).toBeEnabled()
    expect(reject).toBeEnabled()
  })

  it('keeps a patch decision in the Space it started in after switching Spaces', async () => {
    vi.mocked(homeApi.summary)
      .mockResolvedValueOnce({
        ...summaryWithSourceItems(0),
        pending_proposals: { count: 1, items: [
          { id: 'patch', title: 'Pending patch', proposal_type: 'code_patch', status: 'pending' },
        ] },
      } as HomeSummaryOut)
      .mockResolvedValue(summaryWithSourceItems(222))
    let finishDetail!: () => void
    vi.mocked(proposalsApi.get).mockImplementationOnce(() => new Promise(resolve => {
      finishDetail = () => resolve({ proposal_type: 'code_patch' } as never)
    }))
    vi.mocked(proposalsApi.accept).mockResolvedValueOnce({ result_type: 'memory' } as never)

    const view = render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(proposalsApi.get).toHaveBeenCalledWith('patch', { spaceId: 'space-a' })
    switchToBeta(view)
    expect(await screen.findByText('222')).toBeInTheDocument()

    await act(async () => { finishDetail() })

    expect(proposalsApi.accept).toHaveBeenCalledWith('patch', { spaceId: 'space-a' })
    expect(homeApi.summary).toHaveBeenCalledTimes(2)
    expect(screen.getByText('222')).toBeInTheDocument()
  })

  it('offers no quick accept for a maintenance update that still needs its revision', async () => {
    const item = (id: string, awaiting_revision: boolean) => ({
      id, title: `Update ${id}`, proposal_type: 'memory_update', status: 'pending', risk_level: 'low', urgency: 'normal',
      review_deadline: null, expires_at: null, expired: false, preview: false, created_by_run_id: null, awaiting_revision,
    })
    vi.mocked(homeApi.summary).mockResolvedValue({
      ...summaryWithSourceItems(0),
      pending_proposals: { count: 2, items: [item('revised', false), item('unrevised', true)] },
    } as HomeSummaryOut)
    render(page())

    await screen.findByRole('link', { name: 'Update unrevised' })
    // Only the revised one can be accepted from here; the other opens to be revised.
    expect(screen.getAllByTitle('Accept')).toHaveLength(1)
  })
})


describe('TodayPage language', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    spaceState.activeSpaceId = 'space-a'
    spaceState.activeSpaceName = 'Alpha'
    vi.mocked(sessionsApi.list).mockResolvedValue({ items: [] } as never)
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] } as never)
  })
  afterEach(async () => { await i18n.changeLanguage('en') })

  function withProviders(enabled: number): HomeSummaryOut {
    const summary = summaryWithSourceItems(enabled)
    return {
      ...summary,
      model_provider_status: { ...summary.model_provider_status, enabled_model_providers_count: enabled },
      recent_artifacts: [{ id: 'artifact-1', title: 'Week notes', artifact_type: 'daily_capture_report', created_at: '2026-08-06T12:00:00Z' }],
    } as HomeSummaryOut
  }

  async function expectCountLines(lines: ReadonlyArray<readonly [number, string, string]>) {
    for (const [enabled, providerLine, toReadLine] of lines) {
      vi.mocked(homeApi.summary).mockResolvedValue(withProviders(enabled))
      const view = render(page())
      expect(await screen.findByText(providerLine)).toBeInTheDocument()
      expect(screen.getByText(toReadLine)).toBeInTheDocument()
      view.unmount()
    }
  }

  it('words counts and labels in English by default', async () => {
    vi.mocked(homeApi.summary).mockResolvedValue(withProviders(0))
    const view = render(page())
    expect(await screen.findByText('0 enabled providers')).toBeInTheDocument()
    expect(screen.getByText('daily report · Aug 6')).toBeInTheDocument()
    view.unmount()
    await expectCountLines([[1, '1 enabled provider', '1 item to read'], [7, '7 enabled providers', '7 items to read']])
  })

  it('shows the page in Chinese, with its counts and dates', async () => {
    await i18n.changeLanguage('zh-CN')
    vi.mocked(homeApi.summary).mockResolvedValue(withProviders(0))
    const view = render(page())
    expect(await screen.findByText('已启用 0 个提供方')).toBeInTheDocument()
    expect(screen.getByText('待审核')).toBeInTheDocument()
    expect(screen.getByText('没有待审核提案。')).toBeInTheDocument()
    expect(screen.getByText('配置模型提供方')).toBeInTheDocument()
    expect(screen.getByText('日报 · 8月6日')).toBeInTheDocument()
    view.unmount()

    await expectCountLines([[1, '已启用 1 个提供方', '1 条待读'], [7, '已启用 7 个提供方', '7 条待读']])
  })
})
