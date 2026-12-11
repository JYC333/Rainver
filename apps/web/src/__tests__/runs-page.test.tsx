import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({
  ApiRequestError: class ApiRequestError extends Error { status = 0 },
  agentsApi: {
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn(),
  },
  projectsApi: {
    list: vi.fn().mockResolvedValue({ items: [] }),
  },
  projectFoldersApi: {
    list: vi.fn().mockResolvedValue({ items: [] }),
  },
  runsApi: {
    list: vi.fn().mockResolvedValue([]),
    requestStop: vi.fn(),
  },
}))

vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: null,
    activeSpaceName: null,
    preferredSpaceId: 'personal-1',
    spaces: [
      { id: 'personal-1', name: 'Personal Space', type: 'personal' },
    ],
  }),
}))

import { agentsApi, runsApi } from '../api/client'
import RunsPage from '../modules/runs/RunsPage'
import type { Run } from '../types/api'

const routerFuture = { v7_relativeSplatPath: true, v7_startTransition: true } as const

function run(overrides: Partial<Run>): Run {
  return {
    id: 'run-1', space_id: 'personal-1', agent_id: null, agent_version_id: null,
    run_role: 'execution', project_folder_id: null, session_id: null, parent_run_id: null,
    run_type: 'agent', trigger_origin: 'user', status: 'succeeded', mode: 'live',
    prompt: null, instruction: null, scheduled_at: null, started_at: null, ended_at: null,
    created_at: '2026-09-20T00:00:00.000Z', updated_at: '2026-09-20T00:00:00.000Z',
    error_message: null, error_json: null, output_json: null, usage: null,
    ...overrides,
  } as Run
}

describe('RunsPage', () => {
  it('loads runs from the preferred space when opened from a user-scoped route', async () => {
    vi.mocked(runsApi.list).mockResolvedValue([])
    render(
      <MemoryRouter future={routerFuture}>
        <RunsPage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(runsApi.list).toHaveBeenCalled())
    expect(await screen.findByText('Viewing: Personal Space')).toBeInTheDocument()
  })

  it('keeps the stopped Run visible when the list refresh fails', async () => {
    vi.mocked(runsApi.list).mockClear()
      .mockResolvedValueOnce([run({ status: 'running' })])
      .mockRejectedValueOnce(new Error('List refresh unavailable'))
    vi.mocked(runsApi.requestStop).mockResolvedValueOnce({ id: 'run-1', run_id: 'run-1', space_id: 'personal-1', status: 'cancelling' })
    render(<MemoryRouter future={routerFuture}><RunsPage /></MemoryRouter>)

    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('List refresh unavailable')
    expect(await screen.findByText('cancelling')).toBeInTheDocument()
    expect(runsApi.requestStop).toHaveBeenCalledExactlyOnceWith('run-1')
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('filters runs by the agent in the URL', async () => {
    vi.mocked(runsApi.list).mockClear().mockResolvedValue([])
    render(
      <MemoryRouter initialEntries={['/runs?agent_id=a1']} future={routerFuture}>
        <RunsPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(runsApi.list).toHaveBeenCalledWith(expect.objectContaining({ agent_id: 'a1' })))
  })

  it('names an Agent selected from its work history even when the active list omits it', async () => {
    // A stopped Agent, one past the first page, or a Project's Assistant: the
    // filter and its Runs name it through the single-Agent read, not a raw id.
    vi.mocked(agentsApi.list).mockResolvedValue([])
    vi.mocked(agentsApi.get).mockReset().mockResolvedValue({ id: 'a-stopped', name: 'Stopped Helper', status: 'disabled' } as never)
    vi.mocked(runsApi.list).mockClear().mockResolvedValue([run({ id: 'run-a', execution_kind: 'agent', agent_id: 'a-stopped' })])
    render(
      <MemoryRouter initialEntries={['/runs?agent_id=a-stopped']} future={routerFuture}>
        <RunsPage />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('button', { name: 'Stopped Helper' })).toBeInTheDocument()
    expect(await screen.findByText(/Stopped Helper · created/)).toBeInTheDocument()
    expect(screen.queryByText('a-stopped')).toBeNull()
    expect(agentsApi.get).toHaveBeenCalledWith('a-stopped')
    expect(agentsApi.get).toHaveBeenCalledTimes(1)
  })

  it('does not show a raw id when the selected Agent cannot be read', async () => {
    vi.mocked(agentsApi.list).mockResolvedValue([])
    vi.mocked(agentsApi.get).mockReset().mockRejectedValue(new Error('Agent not found'))
    vi.mocked(runsApi.list).mockClear().mockResolvedValue([])
    render(
      <MemoryRouter initialEntries={['/runs?agent_id=hidden-1']} future={routerFuture}>
        <RunsPage />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('button', { name: 'Selected Agent (unavailable)' })).toBeInTheDocument()
    expect(screen.queryByText('hidden-1')).toBeNull()
  })

  it('names a bounded provider task instead of reporting a missing Agent', async () => {
    // A `provider_task` Run has no Agent by construction (research ad-hoc
    // analysis, notebook chat, daily reports); "Agent unavailable" read as a
    // fault for what is the normal shape of that Run.
    vi.mocked(runsApi.list).mockResolvedValue([
      // `run_type` is the durable Run classification `ck_runs_run_type`
      // constrains; `provider_task` is not one of its values. A real bounded
      // provider task carries the run_type its writer uses — `agent` for
      // research ad-hoc analysis — and is marked by `execution_kind`.
      run({ id: 'run-pt', execution_kind: 'provider_task', capability_id: 'research.adhoc_analyze', run_type: 'agent' }),
      run({ id: 'run-agent', execution_kind: 'agent', agent_id: 'agent-gone' }),
    ])
    render(
      <MemoryRouter future={routerFuture}>
        <RunsPage />
      </MemoryRouter>,
    )

    expect(await screen.findByText(/Bounded provider task · research\.adhoc_analyze/)).toBeInTheDocument()
    expect(screen.getByText('provider task')).toBeInTheDocument()
    // An `agent` Run whose Agent really is missing still says so.
    expect(screen.getByText(/Agent unavailable/)).toBeInTheDocument()
  })

  it('ignores a slower answer for a filter that is no longer selected', async () => {
    // Unfiltered reads hang until released; the filtered read answers at once.
    const pendingUnfiltered: Array<(runs: Run[]) => void> = []
    vi.mocked(runsApi.list).mockImplementation((params?: { status?: string }) => (params?.status === 'failed'
      ? Promise.resolve([run({ id: 'run-failed', status: 'failed', agent_id: null, error_message: 'the filtered answer' })])
      : new Promise<Run[]>(resolve => { pendingUnfiltered.push(resolve) })))
    render(
      <MemoryRouter future={routerFuture}>
        <RunsPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(runsApi.list).toHaveBeenCalled())

    // The status filter is the first "Any" select on the page.
    fireEvent.click(screen.getAllByRole('button', { name: 'Any' })[0]!)
    fireEvent.click(await screen.findByRole('option', { name: 'failed' }))
    await waitFor(() => expect(runsApi.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' })))
    expect(await screen.findByText(/the filtered answer/)).toBeInTheDocument()

    await act(async () => {
      for (const finish of pendingUnfiltered) finish([run({ id: 'run-stale', status: 'failed', agent_id: null, error_message: 'the stale answer' })])
    })
    expect(screen.queryByText(/the stale answer/)).not.toBeInTheDocument()
    expect(screen.getByText(/the filtered answer/)).toBeInTheDocument()
  })
})
