import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import ExperimentAreaPage from '../ExperimentAreaPage'
import { agentsApi, experimentsApi, inquiryApi, projectFoldersApi, projectsApi } from '../../../api/client'
import { deferred } from './deferred.test-support'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...props }: { to: string; children: ReactNode }) => <a href={`/spaces/space-1${to}`} {...props}>{children}</a>,
}))
vi.mock('../../../api/client', () => ({
  projectsApi: { get: vi.fn() },
  inquiryApi: {
    listOpenSteps: vi.fn().mockResolvedValue([]), listThreads: vi.fn() },
  agentsApi: { list: vi.fn() },
  projectFoldersApi: { list: vi.fn(), listExecutionReady: vi.fn() },
  experimentsApi: {
    listDefinitions: vi.fn(),
    createDefinition: vi.fn(),
    getDefinition: vi.fn(),
    updateDefinition: vi.fn(),
    createVersion: vi.fn(),
    approveVersion: vi.fn(),
    listRuns: vi.fn(),
    listObservations: vi.fn(),
    createRun: vi.fn(),
    completeRun: vi.fn(),
    listInterpretations: vi.fn(),
    createInterpretation: vi.fn(),
    reviewInterpretation: vi.fn(),
    convertInterpretation: vi.fn(),
  },
}))

const PROJECT = {
  id: 'project-1', space_id: 'space-1', owner_user_id: 'user-1', name: 'Lab',
  description: null, status: 'active' as const, current_focus: null, settings_json: null, active_brief_version_id: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z', archived_at: null,
}
const DEFINITION = {
  id: 'definition-1', project_id: 'project-1', name: 'Cache test', objective: 'Measure latency',
  primary_hypothesis_thread_id: null, status: 'draft' as const, baseline_run_id: null,
  best_run_id: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(projectsApi.get).mockResolvedValue(PROJECT)
  vi.mocked(inquiryApi.listThreads).mockResolvedValue([])
  vi.mocked(agentsApi.list).mockResolvedValue([])
  vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
  vi.mocked(projectFoldersApi.listExecutionReady).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 } as never)
  vi.mocked(experimentsApi.listDefinitions).mockResolvedValue([DEFINITION])
  vi.mocked(experimentsApi.getDefinition).mockResolvedValue({ ...DEFINITION, versions: [] })
  vi.mocked(experimentsApi.listRuns).mockResolvedValue([])
  vi.mocked(experimentsApi.listObservations).mockResolvedValue([])
  vi.mocked(experimentsApi.listInterpretations).mockResolvedValue([])
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/experiments']}>
      <Routes>
        <Route path="/spaces/:spaceId/projects/:projectId/experiments" element={<ExperimentAreaPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ExperimentAreaPage', () => {
  it('shows the experiment selected last, not one whose slower detail arrived later', async () => {
    const second = { ...DEFINITION, id: 'definition-2', name: 'Second test', objective: 'Measure throughput' }
    vi.mocked(experimentsApi.listDefinitions).mockResolvedValue([DEFINITION, second])
    const firstDetail = deferred<typeof DEFINITION & { versions: never[] }>()
    vi.mocked(experimentsApi.getDefinition).mockImplementation((_projectId, id) => id === DEFINITION.id
      ? firstDetail.promise
      : Promise.resolve({ ...second, versions: [] }))
    renderPage()

    // The first experiment is selected on load and its detail is still loading
    // when the person picks the second.
    await waitFor(() => expect(experimentsApi.getDefinition).toHaveBeenCalledWith('project-1', DEFINITION.id))
    fireEvent.click(await screen.findByRole('button', { name: /Second test/ }))
    expect(await screen.findByRole('heading', { name: 'Second test' })).toBeInTheDocument()

    await act(async () => firstDetail.resolve({ ...DEFINITION, versions: [] }))
    expect(screen.getByRole('heading', { name: 'Second test' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Cache test' })).not.toBeInTheDocument()
  })

  it('keeps the selected experiment when a save on another experiment finishes', async () => {
    const second = { ...DEFINITION, id: 'definition-2', name: 'Second test' }
    vi.mocked(experimentsApi.listDefinitions).mockResolvedValue([DEFINITION, second])
    vi.mocked(experimentsApi.getDefinition).mockImplementation(async (_projectId, id) => ({
      ...(id === DEFINITION.id ? DEFINITION : second), versions: [],
    }))
    let finishSave!: () => void
    vi.mocked(experimentsApi.createVersion).mockImplementation(() => new Promise(resolve => {
      finishSave = () => resolve({} as never)
    }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /new manual protocol version/i }))
    fireEvent.click(screen.getByRole('button', { name: /Second test/ }))
    await screen.findByRole('heading', { name: 'Second test' })
    await act(async () => finishSave())
    expect(experimentsApi.getDefinition).toHaveBeenLastCalledWith('project-1', second.id)
    expect(screen.getByRole('heading', { name: 'Second test' })).toBeInTheDocument()
  })

  it('offers manual completion only for a Run that allows it', async () => {
    vi.mocked(experimentsApi.listRuns).mockResolvedValue([
      { id: 'governed', status: 'running', run_id: null, manual_completion_allowed: false, is_baseline: true },
      { id: 'manual', status: 'running', run_id: null, manual_completion_allowed: true },
    ] as never)
    renderPage()
    expect(await screen.findByText('Baseline')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Complete' })).toHaveLength(1)
  })

  it('shows recorded observations under their Run', async () => {
    vi.mocked(experimentsApi.listRuns).mockResolvedValue([{ id: 'run-1', status: 'completed' }] as never)
    vi.mocked(experimentsApi.listObservations).mockResolvedValue([
      { id: 'observation-1', metric_name: 'accuracy', value_number: 0, is_primary: true },
    ] as never)
    renderPage()
    expect(await screen.findByText('accuracy')).toBeInTheDocument()
    expect(screen.getByText('0')).toBeInTheDocument()
    expect(screen.getByText('Primary')).toBeInTheDocument()
    expect(experimentsApi.listObservations).toHaveBeenCalledWith('project-1', DEFINITION.id, 'run-1')
  })

  it('unblocks editing after a save even while observation reads are pending', async () => {
    vi.mocked(experimentsApi.listRuns).mockResolvedValue([{ id: 'run-1', status: 'completed' }] as never)
    vi.mocked(experimentsApi.listObservations).mockImplementation(() => new Promise(() => {}))
    vi.mocked(experimentsApi.createVersion).mockResolvedValue({} as never)
    renderPage()
    const button = await screen.findByRole('button', { name: /new manual protocol version/i })
    fireEvent.click(button)
    await waitFor(() => expect(experimentsApi.listObservations).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('shows a completed Run even when the following detail refresh fails', async () => {
    vi.mocked(experimentsApi.listRuns)
      .mockResolvedValueOnce([{ id: 'run-1', status: 'running', manual_completion_allowed: true }] as never)
      .mockRejectedValueOnce(new Error('Refresh unavailable'))
    vi.mocked(experimentsApi.completeRun).mockResolvedValue({ id: 'run-1' } as never)
    renderPage()
    fireEvent.change(await screen.findByLabelText('Metric value'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Complete' }))
    expect(await screen.findByText('completed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Complete' })).toBeNull()
  })

  it('keeps a newly created experiment when an older background index read returns', async () => {
    const created = { ...DEFINITION, id: 'new-definition', name: 'New experiment' }
    let finishOldIndex!: () => void
    vi.mocked(experimentsApi.listDefinitions)
      .mockResolvedValueOnce([DEFINITION])
      .mockImplementationOnce(() => new Promise(resolve => { finishOldIndex = () => resolve([DEFINITION]) }))
      .mockResolvedValue([DEFINITION, created])
    vi.mocked(experimentsApi.listRuns).mockResolvedValueOnce([
      { id: 'run-1', status: 'running', manual_completion_allowed: true },
    ] as never)
    vi.mocked(experimentsApi.completeRun).mockResolvedValue({ id: 'run-1' } as never)
    vi.mocked(experimentsApi.createDefinition).mockResolvedValue(created as never)
    renderPage()
    fireEvent.change(await screen.findByLabelText('Metric value'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Complete' }))
    await waitFor(() => expect(experimentsApi.listDefinitions).toHaveBeenCalledTimes(2))
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: created.name } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await screen.findByRole('button', { name: /New experiment/ })
    await act(async () => finishOldIndex())
    expect(screen.getByRole('button', { name: /New experiment/ })).toBeInTheDocument()
  })

  it('links to a preselected Hypothesis creation flow when none exist', async () => {
    renderPage()

    const links = await screen.findAllByRole('link', { name: /create (a )?hypothesis in inquiry/i })
    expect(links.length).toBeGreaterThan(0)
    expect(links.every(link => link.getAttribute('href') === '/spaces/space-1/projects/project-1/inquiry?new=hypothesis')).toBe(true)
    expect(screen.queryByRole('button', { name: /link hypothesis/i })).not.toBeInTheDocument()
  })

  it('loads the manual Experiment surface and creates a protocol Version', async () => {
    vi.mocked(experimentsApi.createVersion).mockResolvedValue({
      id: 'version-1', definition_id: DEFINITION.id, version: 1, executor_type: 'manual',
      config: {}, planned_summary: 'Manual observation protocol', status: 'draft',
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    })
    renderPage()

    expect(await screen.findByText('Cache test')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /new manual protocol version/i }))

    await waitFor(() => expect(experimentsApi.createVersion).toHaveBeenCalledWith(
      'project-1',
      DEFINITION.id,
      expect.objectContaining({ executor_type: 'manual' }),
    ))
    expect(experimentsApi.approveVersion).not.toHaveBeenCalled()
  })

  it('requires a separate review action to approve a draft protocol Version', async () => {
    const draft = {
      id: 'version-1', definition_id: DEFINITION.id, version: 1, executor_type: 'manual' as const,
      config: {}, planned_summary: 'Manual observation protocol', status: 'draft' as const,
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    }
    vi.mocked(experimentsApi.getDefinition).mockResolvedValue({ ...DEFINITION, versions: [draft] })
    vi.mocked(experimentsApi.approveVersion).mockResolvedValue({ ...draft, status: 'approved' })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(experimentsApi.approveVersion).toHaveBeenCalledWith(
      'project-1', DEFINITION.id, 'version-1',
    ))
  })

  it('selects managed execution resources by user-facing names', async () => {
    vi.mocked(projectFoldersApi.listExecutionReady).mockResolvedValue({
      items: [{ id: 'folder-1', name: 'Analysis repo', is_primary: true } as never],
      total: 1, limit: 100, offset: 0,
    })
    vi.mocked(agentsApi.list).mockResolvedValue([
      { id: 'agent-1', name: 'Data analyst', status: 'active', current_version_id: 'version-1', runtime_key: 'opencode_cli' } as never,
    ])
    renderPage()

    // The shared `Select` reveals its options on open, so each list is opened
    // in turn; the assertion is still that the names are the user-facing ones.
    fireEvent.click(await screen.findByRole('button', { name: 'Execution folder' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Analysis repo (primary)' }))
    expect(screen.getByRole('button', { name: 'Execution folder' })).toHaveTextContent('Analysis repo (primary)')

    fireEvent.click(screen.getByRole('button', { name: 'Execution agent' }))
    expect(screen.getByRole('option', { name: /Data analyst · opencode cli/ })).toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/Folder ID|Agent ID/i)).not.toBeInTheDocument()
  })
})
