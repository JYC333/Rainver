import { describe, expect, it, vi, beforeEach } from 'vitest'
import { toast } from 'sonner'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { artifactsApi } from '../../../api/client'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'

const { runsApiMock, evolutionApiMock, useRunMock } = vi.hoisted(() => ({
  runsApiMock: {
    get: vi.fn(),
    requestStop: vi.fn(),
    activities: vi.fn(),
    artifacts: vi.fn(),
    proposals: vi.fn(),
    authorizationRequests: vi.fn(),
    attempts: vi.fn(),
    evaluations: vi.fn(),
    verifications: vi.fn(),
    finalizations: vi.fn(),
    routeDecision: vi.fn(),
    resume: vi.fn(),
    abandon: vi.fn(),
  },
  evolutionApiMock: {
    previewWorkflowFromRun: vi.fn(),
    saveWorkflowFromRun: vi.fn(),
  },
  useRunMock: vi.fn(),
}))

vi.mock('../../../api/client', () => ({
  runsApi: runsApiMock,
  authorizationRequestsApi: { approve: vi.fn(), reject: vi.fn() },
  artifactsApi: { export: vi.fn() },
  agentsApi: { get: vi.fn().mockResolvedValue({ name: 'Research Assistant' }), getVersion: vi.fn().mockResolvedValue({ version_label: 'Revision 2' }) },
  projectFoldersApi: { get: vi.fn().mockResolvedValue({ name: 'Research notes' }) },
  evolutionApi: evolutionApiMock,
}))
vi.mock('../../../hooks/useRun', () => ({
  useRun: useRunMock,
  RUN_TERMINAL_STATUSES: new Set(['succeeded', 'failed', 'cancelled', 'degraded']),
}))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    spaces: [{ id: 'space-1', name: 'Test Space', role: 'owner' }],
    activeSpaceId: 'space-1',
    activeSpaceName: 'Test Space',
    personalSpaceId: 'space-1',
    userId: 'user-1',
  }),
}))
vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a>,
}))
vi.mock('../PersonalContextPanel', () => ({ PersonalContextPanel: () => null }))
vi.mock('../../../components/ContentAccessControl', () => ({ ContentAccessControl: () => null }))

import RunDetailPage from '../RunDetailPage'

const run = {
  id: 'run-1', status: 'succeeded', mode: 'live', run_type: 'agent',
  trigger_origin: 'user', space_id: 'space-1', project_folder_id: null,
  agent_id: 'agent-1', agent_version_id: 'agent-version-1',
  instructed_by_user_id: 'user-1', instructed_by_agent_id: null, owner_user_id: 'user-1',
  created_at: '2026-07-12T00:00:00Z', started_at: '2026-07-12T00:00:01Z', ended_at: '2026-07-12T00:00:02Z',
  error_message: null, task_id: null, visibility: 'space_shared',
  resolved_model: null, prompt_asset_key: null, prompt_version_id: null, prompt_content_hash: null,
  output_json: null, required_sandbox_level: 'worktree', workflow_version_id: null,
  contract_snapshot_json: { run_id: 'run-1' },
} as never

const run2 = { ...(run as Record<string, unknown>), id: 'run-2', instruction: 'Second run request', contract_snapshot_json: { run_id: 'run-2' } } as never
const waitingRun = { ...(run as Record<string, unknown>), status: 'waiting_for_review', error_message: 'Supervisor review required', error_json: {supervisor_review:true} } as never

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/spaces/space-1/runs/run-1']}>
      <Routes>
        <Route path="/spaces/:spaceId/runs/:runId" element={<RunDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

function renderPageWithSwitcher() {
  return render(
    <MemoryRouter initialEntries={['/spaces/space-1/runs/run-1']}>
      <RunSwitcher />
      <Routes>
        <Route path="/spaces/:spaceId/runs/:runId" element={<RunDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

function RunSwitcher() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate('/spaces/space-1/runs/run-2')}>Switch run</button>
}

describe('RunDetailPage route decision panel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useRunMock.mockReturnValue({ run, loading: false, error: null })
    runsApiMock.get.mockResolvedValue(run)
    runsApiMock.activities.mockResolvedValue({ items: [] })
    runsApiMock.artifacts.mockResolvedValue({ items: [] })
    runsApiMock.proposals.mockResolvedValue({ items: [] })
    runsApiMock.authorizationRequests.mockResolvedValue([])
    runsApiMock.attempts.mockResolvedValue({ attempts: [], supervisor_decisions: [] })
    runsApiMock.evaluations.mockResolvedValue([])
    runsApiMock.verifications.mockResolvedValue([])
    runsApiMock.finalizations.mockResolvedValue([])
  })

  it('refreshes only the artifact list after export returns 404', async () => {
    const artifact = { id: 'artifact-1', title: 'Run artifact', artifact_type: 'context_brief', exportable: true }
    runsApiMock.routeDecision.mockResolvedValue({})
    runsApiMock.artifacts.mockResolvedValue({ items: [artifact] })
    vi.mocked(artifactsApi.export).mockRejectedValueOnce(Object.assign(new Error('Artifact not found'), { status: 404 }))
    renderPage()
    await userEvent.click(screen.getByRole('tab', { name: 'Artifacts' }))
    const button = await screen.findByRole('button', { name: 'Export' })
    expect(button).toBeEnabled()
    const initialReads = runsApiMock.artifacts.mock.calls.length
    const initialActivityReads = runsApiMock.activities.mock.calls.length
    runsApiMock.artifacts.mockResolvedValueOnce({ items: [{ ...artifact, exportable: false }] })
    await userEvent.click(button)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled())
    expect(runsApiMock.artifacts).toHaveBeenCalledTimes(initialReads + 1)
    expect(runsApiMock.activities).toHaveBeenCalledTimes(initialActivityReads)
  })

  it('reports an export failure even after the same Run reloads', async () => {
    const notify = vi.spyOn(toast, 'error')
    let rejectExport!: (error: Error) => void
    vi.mocked(artifactsApi.export).mockImplementationOnce(() => new Promise((_, reject) => { rejectExport = reject }))
    useRunMock.mockReturnValue({ run: waitingRun, loading: false, error: null })
    runsApiMock.authorizationRequests.mockRejectedValue(new Error('Authorization unavailable'))
    runsApiMock.routeDecision.mockResolvedValue({})
    runsApiMock.artifacts.mockResolvedValue({ items: [{ id: 'artifact', title: 'Artifact', artifact_type: 'context_brief', exportable: true }] })
    try {
      renderPage()
      const retry = await screen.findByRole('button', { name: 'Retry authorization requests' })
      await userEvent.click(screen.getByRole('tab', { name: 'Artifacts' }))
      await userEvent.click(await screen.findByRole('button', { name: 'Export' }))
      runsApiMock.authorizationRequests.mockResolvedValue([])
      await userEvent.click(retry)
      await waitFor(() => expect(retry).not.toBeInTheDocument())
      rejectExport(Object.assign(new Error('Export unavailable'), { status: 404 }))
      await waitFor(() => expect(notify).toHaveBeenCalledWith('Export unavailable'))
    } finally {
      notify.mockRestore()
    }
  })

  it('disables export for summary-only artifacts', async () => {
    runsApiMock.routeDecision.mockResolvedValue({})
    runsApiMock.artifacts.mockResolvedValue({ items: [{
      id: 'summary-only', title: 'Summary only', artifact_type: 'context_brief', exportable: false,
    }] })
    renderPage()
    await userEvent.click(screen.getByRole('tab', { name: 'Artifacts' }))
    expect(await screen.findByRole('link', { name: 'Summary only' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled()
  })

  it('names a bounded provider task instead of leaving the Agent identifiers blank', async () => {
    // A `provider_task` Run has no Agent, AgentVersion or runtime snapshot.
    // Name the kind of Run. Do not render those fields as empty strings.
    useRunMock.mockReturnValue({
      run: {
        ...(run as unknown as Record<string, unknown>),
        execution_kind: 'provider_task',
        agent_id: null,
        agent_version_id: null,
        capability_id: 'research.adhoc_analyze',
      } as never,
      loading: false,
      error: null,
    })
    runsApiMock.routeDecision.mockResolvedValue({})
    renderPage()

    expect(await screen.findByText('provider task')).toBeInTheDocument()
    expect(screen.getByText(/Bounded provider task · research\.adhoc_analyze/)).toBeInTheDocument()
    expect(screen.queryByText('Technical identifiers')).not.toBeInTheDocument()
  })

  it('keeps internal identifiers and the Work Skill hash out of the run context', async () => {
    const hash = 'f'.repeat(64)
    useRunMock.mockReturnValue({ run: { ...(run as Record<string, unknown>), project_id: 'project-1', project_folder_id: 'folder-1', work_skill: { content_hash: hash } } as never, loading: false, error: null })
    runsApiMock.routeDecision.mockResolvedValue({})
    renderPage()

    expect(await screen.findByText('Research Assistant')).toBeInTheDocument()
    expect(screen.getByText('Revision 2')).toBeInTheDocument()
    expect(screen.getByText('Research notes')).toBeInTheDocument()
    expect(screen.getByText('Rainver Work Skill')).toBeInTheDocument()
    expect(screen.queryByText('Technical identifiers')).not.toBeInTheDocument()
    expect(screen.queryByText('agent_id')).not.toBeInTheDocument()
    expect(screen.queryByText(hash)).not.toBeInTheDocument()
    expect(screen.queryByText('provider task')).not.toBeInTheDocument()
  })

  it('renders the persisted decision when the route API returns one', async () => {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1', trust_level: 'high' })
    const user = userEvent.setup({ delay: null })
    renderPage()

    await user.click(screen.getByRole('tab', { name: 'Route' }))
    expect(await screen.findByText(/adapter_id/)).toBeInTheDocument()
    expect(screen.getByText(/adapter-1/)).toBeInTheDocument()
    expect(runsApiMock.routeDecision).toHaveBeenCalledWith('run-1', expect.objectContaining({ spaceId: 'space-1' }))
  })

  it('shows an explicit unavailable state instead of an empty JSON placeholder', async () => {
    runsApiMock.routeDecision.mockRejectedValue(new Error('route decision unavailable'))
    const user = userEvent.setup({ delay: null })
    renderPage()

    await user.click(screen.getByRole('tab', { name: 'Route' }))
    expect(await screen.findByText('Route decision unavailable')).toBeInTheDocument()
    expect(screen.getByText('route decision unavailable')).toBeInTheDocument()
  })

  it('does not turn optional subresource failures into empty history', async () => {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    runsApiMock.attempts.mockRejectedValue(new Error('attempt history unavailable'))
    runsApiMock.evaluations.mockRejectedValue(new Error('evaluation history unavailable'))
    runsApiMock.verifications.mockRejectedValue(new Error('verification history unavailable'))
    runsApiMock.finalizations.mockRejectedValue(new Error('finalization history unavailable'))
    const user = userEvent.setup({ delay: null })
    renderPage()

    await user.click(screen.getByRole('tab', { name: /Attempts/ }))
    expect(await screen.findByText('Attempts unavailable')).toBeInTheDocument()
    expect(screen.getAllByText('attempt history unavailable')).toHaveLength(2)
    await user.click(screen.getByRole('tab', { name: 'Verification' }))
    expect(await screen.findByText('Evaluations unavailable')).toBeInTheDocument()
    expect(screen.getByText('Verification results unavailable')).toBeInTheDocument()
    expect(screen.getByText('Finalization history unavailable')).toBeInTheDocument()
  })

  it('invalidates a workflow preview when its inputs change', async () => {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    evolutionApiMock.previewWorkflowFromRun.mockResolvedValue({ display_name: 'Original preview' })
    const user = userEvent.setup({ delay: null })
    renderPage()

    await user.click(screen.getByRole('button', { name: 'Save as workflow' }))
    await user.type(screen.getByPlaceholderText('Saved workflow'), 'Original')
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByText(/Original preview/)).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText('Saved workflow'), ' changed')
    expect(screen.queryByText(/Original preview/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save workflow' })).toBeDisabled()
  })

  it('ignores a preview response when its inputs change while the request is pending', async () => {
    let resolvePreview: (value: Record<string, unknown>) => void = () => {}
    evolutionApiMock.previewWorkflowFromRun.mockReturnValue(new Promise(resolve => {
      resolvePreview = resolve
    }))
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    const user = userEvent.setup({ delay: null })
    renderPage()

    await user.click(screen.getByRole('button', { name: 'Save as workflow' }))
    const nameInput = screen.getByPlaceholderText('Saved workflow')
    await user.type(nameInput, 'Original')
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled()

    await user.type(nameInput, ' changed')
    expect(screen.getByRole('button', { name: 'Save workflow' })).toBeDisabled()

    resolvePreview({ display_name: 'Stale preview' })
    await waitFor(() => expect(screen.queryByText(/Stale preview/)).not.toBeInTheDocument())
  })

  it('clears the previous preview when a subsequent preview fails', async () => {
    evolutionApiMock.previewWorkflowFromRun
      .mockResolvedValueOnce({ display_name: 'Initial preview' })
      .mockRejectedValueOnce(new Error('preview failed'))
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    const user = userEvent.setup({ delay: null })
    renderPage()

    await user.click(screen.getByRole('button', { name: 'Save as workflow' }))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByText(/Initial preview/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await waitFor(() => expect(screen.queryByText(/Initial preview/)).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Save workflow' })).toBeDisabled()
  })

  async function saveWorkflowFromDialog() {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    evolutionApiMock.previewWorkflowFromRun.mockResolvedValue({ display_name: 'Preview' })
    const user = userEvent.setup({ delay: null })
    renderPageWithSwitcher()
    await user.click(screen.getByRole('button', { name: 'Save as workflow' }))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByText(/"display_name": "Preview"/)
    await user.click(screen.getByRole('button', { name: 'Save workflow' }))
  }

  it('links a saved low-risk draft to its asset in Evolution after the dialog closes', async () => {
    evolutionApiMock.saveWorkflowFromRun.mockResolvedValue({
      status: 'draft_saved', asset_id: 'asset-7', version_id: 'version-7', version_status: 'draft', risk_level: 'low',
    })
    await saveWorkflowFromDialog()

    const link = await screen.findByRole('link', { name: 'Open draft' })
    expect(link).toHaveAttribute('href', '/evolution?asset=asset-7')
    expect(screen.getByText('Workflow draft saved')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(evolutionApiMock.saveWorkflowFromRun).toHaveBeenCalledWith(expect.objectContaining({ run_id: 'run-1' }))
  })

  it('links a save that needs review to its Proposal, and only on the Run it came from', async () => {
    evolutionApiMock.saveWorkflowFromRun.mockResolvedValue({
      status: 'proposal_required', proposal_id: 'proposal-9', proposal_type: 'workflow_save', risk_level: 'high',
    })
    useRunMock.mockImplementation((requestedId: string | null) => ({
      run: requestedId === 'run-2' ? run2 : run,
      loading: false,
      error: null,
    }))
    await saveWorkflowFromDialog()

    const link = await screen.findByRole('link', { name: 'Review proposal' })
    expect(link).toHaveAttribute('href', '/proposals/proposal-9')
    expect(screen.queryByRole('link', { name: 'Open draft' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Switch run', hidden: true }))
    expect(await screen.findByRole('heading', { name: 'Second run request' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Review proposal' })).not.toBeInTheDocument()
  })

  it('resets the workflow dialog when switching to another run', async () => {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    evolutionApiMock.previewWorkflowFromRun.mockResolvedValue({ display_name: 'Run A preview' })
    useRunMock.mockImplementation((requestedId: string | null) => ({
      run: requestedId === 'run-2' ? run2 : run,
      loading: false,
      error: null,
    }))
    const user = userEvent.setup({ delay: null })
    renderPageWithSwitcher()

    await user.click(screen.getByRole('button', { name: 'Save as workflow' }))
    await user.type(screen.getByPlaceholderText('Saved workflow'), 'Run A')
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByText(/Run A preview/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Switch run', hidden: true }))
    expect(await screen.findByRole('heading', { name: 'Second run request' })).toBeInTheDocument()
    expect(screen.queryByText(/Run A preview/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save as workflow' }))
    expect(screen.getByPlaceholderText('Saved workflow')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Save workflow' })).toBeDisabled()
  })

  it('says a run switched to could not be loaded instead of showing a skeleton forever', async () => {
    useRunMock.mockImplementation((requestedId: string | null) => (requestedId === 'run-2'
      ? { run, loading: false, error: 'Run not found' }
      : { run, loading: false, error: null }))
    renderPageWithSwitcher()
    await screen.findByRole('heading', { name: 'Run Context' })

    fireEvent.click(screen.getByRole('button', { name: 'Switch run' }))
    expect(await screen.findByText('Run not found or not in this space')).toBeInTheDocument()
  })

  it('ignores a late child-resource response from the previous run', async () => {
    let resolveRunAActivities: (value: { items: Array<Record<string, unknown>>; total: number; limit: number; offset: number }) => void = () => {}
    const runAActivities = new Promise<{ items: Array<Record<string, unknown>>; total: number; limit: number; offset: number }>(resolve => {
      resolveRunAActivities = resolve
    })
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    runsApiMock.activities.mockImplementation((id: string) => id === 'run-1'
      ? runAActivities
      : Promise.resolve({
          items: [{ id: 'activity-b', title: 'Run B activity', source_type: 'run_event', occurred_at: '2026-07-12T00:00:00Z', visibility: 'space_shared', content: null }],
          total: 1, limit: 100, offset: 0,
        }))
    useRunMock.mockImplementation((requestedId: string | null) => ({
      run: requestedId === 'run-2' ? run2 : run,
      loading: false,
      error: null,
    }))
    const user = userEvent.setup({ delay: null })
    renderPageWithSwitcher()

    await user.click(screen.getByRole('button', { name: 'Switch run' }))
    await user.click(screen.getByRole('tab', { name: 'Activities' }))
    expect(await screen.findByText('Run B activity')).toBeInTheDocument()
    resolveRunAActivities({
      items: [{ id: 'activity-a', title: 'Run A activity', source_type: 'run_event', occurred_at: '2026-07-12T00:00:00Z', visibility: 'space_shared', content: null }],
      total: 1, limit: 100, offset: 0,
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.queryByText('Run A activity')).not.toBeInTheDocument()
  })

  it('keeps the loaded page mounted while an action refreshes the Run', async () => {
    const { useRun: actualUseRun } = await vi.importActual<typeof import('../../../hooks/useRun')>('../../../hooks/useRun')
    useRunMock.mockImplementation(actualUseRun)
    runsApiMock.get.mockResolvedValue(waitingRun)
    runsApiMock.resume.mockResolvedValue({})
    const user = userEvent.setup({ delay: null })
    const view = renderPage()
    await screen.findByRole('button', { name: 'Retry execution' })
    const heading = view.container.querySelector('h1')!
    // The action's canonical GET completes; the subsequent background GET stays pending.
    runsApiMock.get.mockResolvedValueOnce(waitingRun).mockImplementation(() => new Promise(() => {}))
    await user.click(screen.getByRole('button', { name: 'Retry execution' }))
    await waitFor(() => expect(runsApiMock.get).toHaveBeenCalledTimes(3))
    expect(heading.isConnected).toBe(true)
    expect(screen.getByRole('button', { name: 'Retry execution' })).toBeInTheDocument()
  })

  it('does not add a stop entry to the Run detail page', async () => {
    useRunMock.mockReturnValue({ run: { ...(run as unknown as Record<string, unknown>), status: 'cancelling' }, loading: false, error: null })
    renderPage()
    await waitFor(() => expect(runsApiMock.attempts).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /stop|停止/i })).not.toBeInTheDocument()
  })

  it.each(['resume','abandon'] as const)('uses the shared %s decision for a supervisor hold', async action => {
    runsApiMock.routeDecision.mockResolvedValue({adapter_id:'adapter-1'})
    const held={...(waitingRun as Record<string,unknown>),error_json:{supervisor_review:true}} as never
    useRunMock.mockReturnValue({run:held,loading:false,error:null})
    runsApiMock.get.mockResolvedValue(held)
    runsApiMock[action].mockResolvedValue({id:'run-1',status:action==='resume'?'queued':'cancelled'})
    renderPage()
    fireEvent.click(await screen.findByRole('button',{name:action==='resume'?'Retry execution':'Abandon Run'}))
    await waitFor(()=>expect(runsApiMock[action]).toHaveBeenCalledWith('run-1',...(action==='abandon'?[{reason:undefined}]:[]),expect.objectContaining({spaceId:'space-1'})))
  })

  it('requires the authorization decision instead of exposing generic resume', async () => {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    const authorizationWaitingRun = {
      ...(waitingRun as Record<string, unknown>),
      error_json: {
        error_code: 'authorization_request_pending',
        authorization_request_id: 'request-1',
      },
    } as never
    useRunMock.mockReturnValue({ run: authorizationWaitingRun, loading: false, error: null })
    runsApiMock.authorizationRequests.mockResolvedValue([{
      id: 'request-1',
      space_id: 'space-1',
      run_id: 'run-1',
      agent_id: 'agent-1',
      instructed_by_user_id: 'user-1',
      policy_decision_record_id: 'decision-1',
      action_id: 'project.source.propose_bind',
      policy_action: 'project.source.bind',
      project_id: null,
      resource_kind: 'projects',
      resource_id: 'project-1',
      reason: 'Need source binding approval',
      status: 'pending',
      resulting_action_grant_id: null,
      decided_by_user_id: null,
      requested_at: '2026-07-12T00:00:00Z',
      decided_at: null,
    }])
    renderPage()

    expect(await screen.findByText('Authorization requests')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Abandon' })).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Approve authorization' })).toBeInTheDocument()
  })

  it('reloads authorization requests when polling reaches waiting_for_review', async () => {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    const running = { ...(run as Record<string, unknown>), status: 'running' } as never
    const polledWaiting = {
      ...(running as Record<string, unknown>),
      status: 'waiting_for_review',
      error_json: null,
    } as never
    const request = {
      id: 'request-1',
      space_id: 'space-1',
      run_id: 'run-1',
      agent_id: 'agent-1',
      instructed_by_user_id: 'user-1',
      policy_decision_record_id: 'decision-1',
      action_id: 'project.source.propose_bind',
      policy_action: 'project.source.bind',
      project_id: 'project-1',
      resource_kind: 'projects',
      resource_id: 'project-1',
      reason: 'Need source binding approval',
      status: 'pending',
      resulting_action_grant_id: null,
      decided_by_user_id: null,
      requested_at: '2026-07-12T00:00:00Z',
      decided_at: null,
    }
    useRunMock.mockReturnValue({ run: running, loading: false, error: null })
    runsApiMock.authorizationRequests
      .mockResolvedValueOnce([])
      .mockResolvedValue([request])
    const rendered = renderPage()
    await waitFor(() => expect(runsApiMock.authorizationRequests).toHaveBeenCalledTimes(1))

    useRunMock.mockReturnValue({ run: polledWaiting, loading: false, error: null })
    rendered.rerender(
      <MemoryRouter initialEntries={['/spaces/space-1/runs/run-1']}>
        <Routes>
          <Route path="/spaces/:spaceId/runs/:runId" element={<RunDetailPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByRole('button', { name: 'Approve authorization' })).toBeInTheDocument()
    expect(runsApiMock.authorizationRequests).toHaveBeenCalledWith('run-1', expect.objectContaining({spaceId:'space-1'}))
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
  })

  it('shows a retry action when authorization requests cannot be loaded', async () => {
    runsApiMock.routeDecision.mockResolvedValue({ adapter_id: 'adapter-1' })
    const authorizationWaitingRun = {
      ...(waitingRun as Record<string, unknown>),
      error_json: {
        error_code: 'authorization_request_pending',
        authorization_request_id: 'request-1',
      },
    } as never
    useRunMock.mockReturnValue({ run: authorizationWaitingRun, loading: false, error: null })
    runsApiMock.authorizationRequests.mockRejectedValue(new Error('authorization service unavailable'))
    renderPage()

    expect(await screen.findByText('Authorization requests unavailable')).toBeInTheDocument()
    expect(screen.getByText('authorization service unavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry authorization requests' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
  })
})
