import i18n from '../../i18n'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Artifact, Run } from '../../types/api'
import {workspaceChange} from '../runs/workspaceFixtures.test-support'

const { artifactsApiMock, runsApiMock, authorizationApiMock } = vi.hoisted(() => ({
  artifactsApiMock: { get: vi.fn() },
  authorizationApiMock: { approve: vi.fn(), reject: vi.fn() },
  runsApiMock: { liveInput: vi.fn().mockResolvedValue({ available: false, binding_id: null }), artifacts: vi.fn(), get: vi.fn(), requestStop: vi.fn(), resume: vi.fn(), authorizationRequests: vi.fn(), quotaRecovery: vi.fn() },
}))

vi.mock('../../api/client', () => ({
  artifactsApi: artifactsApiMock,
  authorizationRequestsApi: authorizationApiMock,
  runsApi: runsApiMock,
}))

vi.mock('../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a>,
}))

import { ConversationRunControls } from './ConversationRunControls'
import { ConversationScope } from './ConversationScope'
import { ConversationActivity } from './ConversationActivity'

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    space_id: 'space-1',
    agent_id: 'agent-1',
    agent_version_id: 'agent-version-1',
    execution_kind: 'agent',
    run_role: 'execution',
    project_folder_id: null,
    session_id: 'session-1',
    parent_run_id: null,
    run_type: 'conversation',
    trigger_origin: 'user',
    status: 'succeeded',
    mode: 'live',
    prompt: null,
    instruction: null,
    scheduled_at: null,
    started_at: null,
    ended_at: null,
    created_at: '2026-09-13T00:00:00Z',
    updated_at: '2026-09-13T00:00:00Z',
    error_message: null,
    error_json: null,
    output_json: null,
    usage: null,
    ...overrides,
  }
}

const diffSummary = {
  id: 'artifact-diff',
  artifact_type: 'remote_diff',
} as never

const diff = {
  id: 'artifact-diff',
  space_id: 'space-1',
  run_id: 'run-1',
  proposal_id: null,
  artifact_type: 'remote_diff',
  surface_role: 'operational',
  title: 'Run diff',
  mime_type: 'text/plain',
  exportable: true,
  preview: true,
  storage_ref: null,
  storage_path: null,
  metadata_json: {},
  has_inline_content: true,
  content: 'diff --git a/src/index.ts b/src/index.ts',
  created_at: '2026-09-13T00:00:01Z',
  updated_at: '2026-09-13T00:00:01Z',
} as Artifact

describe('ConversationRunControls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runsApiMock.artifacts.mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 })
    runsApiMock.get.mockResolvedValue(run({ status: 'cancelled' }))
    runsApiMock.authorizationRequests.mockResolvedValue([])
  })

  it('waits for the current cancellation poll before starting another', async () => {
    vi.useFakeTimers()
    try {
      const cancelling = run({ status: 'cancelling' })
      let fail!: (error: Error) => void
      runsApiMock.get.mockResolvedValue(cancelling)
      runsApiMock.get.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
      const view = render(<MemoryRouter><ConversationRunControls runId={cancelling.id} run={cancelling} /></MemoryRouter>)

      view.rerender(<MemoryRouter><ConversationRunControls runId={cancelling.id} run={{ ...cancelling }} /></MemoryRouter>)
      await act(async () => { await vi.advanceTimersByTimeAsync(1400) })
      expect(runsApiMock.get).toHaveBeenCalledTimes(1)
      await act(async () => { fail(new Error('Temporary read failure')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(700) })
      expect(runsApiMock.get).toHaveBeenCalledTimes(2)
      view.unmount()
      await act(async () => { await vi.advanceTimersByTimeAsync(700) })
      expect(runsApiMock.get).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels an in-flight poll when the parent supplies a terminal Run', async () => {
    vi.useFakeTimers()
    try {
      const cancelling = run({ status: 'cancelling' })
      let finish!: (value: Run) => void
      runsApiMock.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      const view = render(<MemoryRouter><ConversationRunControls runId={cancelling.id} run={cancelling} /></MemoryRouter>)
      const signal = runsApiMock.get.mock.lastCall?.[1].signal
      expect(signal?.aborted).toBe(false)

      view.rerender(<MemoryRouter><ConversationRunControls runId={cancelling.id} run={run({ status: 'cancelled' })} /></MemoryRouter>)
      expect(signal?.aborted).toBe(true)
      await act(async () => { finish(cancelling); await vi.advanceTimersByTimeAsync(1400) })
      expect(screen.getByText(/Turn cancelled; partial output is retained/)).toBeInTheDocument()
      expect(runsApiMock.get).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops the selected old waiting run without stopping the replacement', async () => {
    const changed = vi.fn()
    runsApiMock.requestStop.mockResolvedValue({})
    runsApiMock.get.mockResolvedValue(run({ id: 'old-wait', status: 'cancelled' }))
    render(<ConversationScope spaceId="space-1" actionUserId="owner">
      <ConversationActivity runs={[
        run({ id: 'old-wait', status: 'waiting_for_dependency', instructed_by_user_id: 'owner' }),
        run({ id: 'replacement', status: 'running', instructed_by_user_id: 'owner' }),
      ]} turns={{}} agentName={() => 'Assistant'} onChanged={changed} />
    </ConversationScope>)
    // Both Assistant runs are shown with ordinals; each stop addresses only its own run.
    fireEvent.click(screen.getByRole('button', { name: 'Stop Assistant #1' }))
    await waitFor(() => expect(changed).toHaveBeenCalledWith(expect.objectContaining({ id: 'old-wait', status: 'cancelled' })))
    expect(runsApiMock.requestStop).toHaveBeenCalledTimes(1)
    expect(runsApiMock.requestStop).toHaveBeenCalledWith('old-wait', expect.objectContaining({ spaceId: 'space-1' }))
  })

  it('explains that workspace changes are preserved on the latest failed turn without a binding',async()=>{
    const latest=run({status:'failed',contract_snapshot_json:{execution_workspace_version:1},workspace_changes:[],
      error_json:{error_code:'execution_workspace_unavailable'},error_message:'workspace_permission_violation_needs_review'})
    runsApiMock.get.mockResolvedValue({...latest,workspace_changes:[workspaceChange({state:'blocked',workspace_state:'blocked',source_commit:null,integration_detail:{checkpoint_blocked:true}})]})
    render(<MemoryRouter><ConversationRunControls runId={latest.id} run={latest}/></MemoryRouter>)
    const card = await screen.findByTestId('turn-workspace-summary')
    fireEvent.click(card.querySelector('summary')!)
    expect(screen.getByText(/you can continue the conversation in a fresh workspace/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Keep without merging' })).toBeNull()
  })

  it('does not offer per-run stop to another person or in read-only mode', () => {
    const { rerender } = render(<ConversationScope spaceId="space-1" actionUserId="viewer">
      <ConversationActivity runs={[run({ status: 'queued', instructed_by_user_id: 'owner' })]} turns={{}} agentName={() => 'Claude'} />
    </ConversationScope>)
    expect(screen.queryByRole('button', { name: /^Stop/ })).not.toBeInTheDocument()
    rerender(<ConversationScope spaceId="space-1" actionUserId="owner">
      <ConversationActivity runs={[run({ status: 'queued', instructed_by_user_id: 'owner' })]} turns={{}} agentName={() => 'Claude'} allowCommands={false} />
    </ConversationScope>)
    expect(screen.queryByRole('button', { name: /^Stop/ })).not.toBeInTheDocument()
  })

  const quotaResetAt = new Date(Date.now() + 2 * 3600_000).toISOString()
  const quotaRefusedAt = new Date(Date.now() - 60_000).toISOString()
  const quotaRun = (automatic = true) => run({ status: 'queued', owner_user_id: 'owner', output_json: {
    waiting_for_quota: { resets_at: quotaResetAt, recovery: {
      auto_continue: automatic, refused_at: quotaRefusedAt, intent_at: quotaRefusedAt,
      next_check_at: quotaResetAt, expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(), pause_reason: automatic ? null : 'user',
    } },
  } })

  it('updates the quota recheck time when the interface language changes', async () => {
    const view = render(<MemoryRouter><ConversationRunControls runId="run-1" run={quotaRun()} /></MemoryRouter>)
    const resetTime = (locale: string) => new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(new Date(quotaResetAt))
    try {
      expect(screen.getByText(/next check/)).toHaveTextContent(resetTime('en'))
      await act(async () => { await i18n.changeLanguage('zh-CN') })
      expect(screen.getByText(/复查/)).toHaveTextContent(`${resetTime('zh-CN')} 复查`)
    } finally {
      view.unmount()
      await i18n.changeLanguage('en')
    }
  })

  it('cancels automatic continuation in the source Space and shows the canonical paused choice', async () => {
    runsApiMock.quotaRecovery.mockResolvedValue({})
    runsApiMock.get.mockResolvedValue(quotaRun(false))
    render(<MemoryRouter><ConversationScope spaceId="source" actionUserId="owner">
      <ConversationRunControls runId="run-1" run={quotaRun()} spaceId="source" />
    </ConversationScope></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel automatic continuation' }))
    await waitFor(() => expect(runsApiMock.quotaRecovery).toHaveBeenCalledWith('run-1', false, expect.objectContaining({ spaceId: 'source' })))
    expect(await screen.findByRole('button', { name: 'Continue automatically when quota recovers' })).toBeInTheDocument()
    expect(runsApiMock.requestStop).not.toHaveBeenCalled()
    expect(screen.getByText(/Paused · manual continuation required/)).toBeInTheDocument()
  })

  it('keeps the recovery control in the bottom activity bar and hides it from other viewers', () => {
    const view = render(<MemoryRouter><ConversationScope actionUserId="owner">
      <ConversationActivity runs={[quotaRun()]} turns={{}} agentName={() => 'Claude'} />
    </ConversationScope></MemoryRouter>)
    expect(screen.getByRole('button', { name: 'Cancel automatic continuation' })).toBeInTheDocument()
    view.rerender(<MemoryRouter><ConversationScope actionUserId="viewer">
      <ConversationActivity runs={[quotaRun()]} turns={{}} agentName={() => 'Claude'} />
    </ConversationScope></MemoryRouter>)
    expect(screen.queryByRole('button', { name: 'Cancel automatic continuation' })).not.toBeInTheDocument()
    expect(screen.getByTestId('quota-recovery-run-1')).toHaveTextContent(/Waiting for quota/)
  })

  it('reports an admission race without claiming automatic continuation was cancelled', async () => {
    runsApiMock.quotaRecovery.mockRejectedValue(new Error('Already resumed; stop the current Run.'))
    render(<MemoryRouter><ConversationRunControls runId="run-1" run={quotaRun()} /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel automatic continuation' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Already resumed')
    expect(screen.getByRole('button', { name: 'Cancel automatic continuation' })).toBeInTheDocument()
  })

  it('loads the exact diff for a managed Host Run', async () => {
    runsApiMock.artifacts.mockResolvedValue({ items: [diffSummary], total: 1, limit: 50, offset: 0 })
    artifactsApiMock.get.mockResolvedValue(diff)

    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run({ host_task_thread_id: 'host-thread-1' })} projectId="project-1" />
      </MemoryRouter>,
    )

    await waitFor(() => expect(runsApiMock.artifacts).toHaveBeenCalledWith('run-1', { limit: '50' }, expect.any(Object)))
    expect(await screen.findByText('Open exact diff')).toHaveAttribute('href', '/spaces/space-1/artifacts/artifact-diff')
    expect(screen.getByText('Files & Code')).toHaveAttribute('href', '/spaces/space-1/projects/project-1/files')
    // One default-collapsed line; the exact diff lives inside it.
    const summary = screen.getByTestId('turn-workspace-summary')
    expect(summary).not.toHaveAttribute('open')
    expect(summary).toHaveClass('min-w-0')
    expect(summary.querySelector('summary')).toHaveTextContent(/Changes\s*· Changes recorded/)
  })

  it('omits the Changes card when an uploaded diff is empty', async () => {
    runsApiMock.artifacts.mockResolvedValue({ items: [diffSummary], total: 1, limit: 50, offset: 0 })
    artifactsApiMock.get.mockResolvedValue({ ...diff, content: '', has_inline_content: false })

    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run({ host_task_thread_id: 'host-thread-1' })} projectId="project-1" agentLabel="Reviewer" />
      </MemoryRouter>,
    )

    await waitFor(() => expect(artifactsApiMock.get).toHaveBeenCalledWith('artifact-diff', undefined, expect.any(Object)))
    await waitFor(() => expect(screen.getByTestId('conversation-run-controls-run-1')).toBeEmptyDOMElement())
    expect(screen.queryByTestId('changes-run-1')).not.toBeInTheDocument()
    expect(screen.queryByText('Reviewer')).not.toBeInTheDocument()
    expect(screen.queryByText('Open exact diff')).not.toBeInTheDocument()
  })

  it('keeps the Changes card when diff content is withheld but the artifact has content', async () => {
    runsApiMock.artifacts.mockResolvedValue({ items: [diffSummary], total: 1, limit: 50, offset: 0 })
    artifactsApiMock.get.mockResolvedValue({ ...diff, content: null, has_inline_content: true })

    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run({ host_task_thread_id: 'host-thread-1' })} agentLabel="Reviewer" />
      </MemoryRouter>,
    )

    expect(await screen.findByTestId('changes-run-1')).toHaveTextContent('Changes recorded.')
    // A single Run's summary sits under that Agent's own reply; it is not relabelled.
    expect(screen.queryByText('Reviewer')).not.toBeInTheDocument()
    expect(screen.getByText('Open exact diff')).toBeInTheDocument()
    expect(screen.queryByText('Preview diff')).not.toBeInTheDocument()
  })

  it('omits the Changes card for a terminal Run without a Host diff', async () => {
    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run()} projectId="project-1" />
      </MemoryRouter>,
    )

    expect(screen.queryByTestId('changes-run-1')).not.toBeInTheDocument()
    expect(runsApiMock.artifacts).not.toHaveBeenCalled()
  })

  it('keeps upload failure visible instead of calling it no change', async () => {
    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run({ host_task_thread_id: 'host-thread-1' })} />
      </MemoryRouter>,
    )

    expect(await screen.findByText(/Changes are unavailable\./, {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument()
  })

  it('stops an active Run and renders its cancelled state', async () => {
    runsApiMock.requestStop.mockResolvedValue({})
    runsApiMock.get.mockResolvedValue(run({ status: 'cancelled' }))

    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run({ status: 'running' })} />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: /stop/i }))
    expect(runsApiMock.requestStop).toHaveBeenCalledWith('run-1', expect.any(Object))
    expect(await screen.findByText('Turn cancelled; partial output is retained.')).toBeInTheDocument()
  })

  it('names whose controls these are when told, so a fan-out does not show identical blocks', () => {
    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run({ status: 'running' })} agentLabel="Critical Reviewer" />
      </MemoryRouter>,
    )

    const controls = screen.getByTestId('conversation-run-controls-run-1')
    expect(controls).toHaveTextContent('Critical Reviewer')
    expect(controls).toHaveTextContent('Working…')
  })

  it('surfaces a retry error without changing the transcript itself', async () => {
    const onRetry = vi.fn().mockRejectedValue(new Error('backend changed'))

    render(
      <MemoryRouter>
        <ConversationRunControls runId="run-1" run={run({ status: 'failed' })} onRetry={onRetry} />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: /retry turn/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('backend changed')
    expect(onRetry).toHaveBeenCalledWith('run-1')
  })
  it.each(['succeeded', 'degraded'] as const)('offers no retry for a %s Run whose turn failed, and says why', status => {
    // Its reply could not be delivered, but the Run carried its instruction out: the server refuses to run it again.
    render(<MemoryRouter><ConversationRunControls runId="run-1" run={run({ status })} onRetry={vi.fn()} turnFailed /></MemoryRouter>)
    expect(screen.queryByRole('button', { name: /retry turn/i })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/not run again/i)
  })

  it('approves the exact authorization in its source Space without generic resume', async () => {
    runsApiMock.authorizationRequests.mockResolvedValue([{ id: 'authorization-b', status: 'pending', reason: 'Allow this operation' }])
    runsApiMock.get.mockResolvedValue(run({ status: 'running' }))
    render(<MemoryRouter><ConversationRunControls spaceId="source-b" runId="run-1" run={run({ status: 'waiting_for_review', error_json: { authorization_request_id: 'authorization-b' } })} /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Approve authorization' }))
    await waitFor(() => expect(authorizationApiMock.approve).toHaveBeenCalledWith('authorization-b', expect.objectContaining({ spaceId: 'source-b' })))
    expect(runsApiMock.resume).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
  })
  it('offers a sensitive plugin-data decision only to its data owner, never to a Space owner in their place', async () => {
    const request = { id: 'authorization-d', status: 'pending', reason: 'Read my diary', request_kind: 'plugin_data', approver: 'data_owner', instructed_by_user_id: 'member-1' }
    runsApiMock.authorizationRequests.mockResolvedValue([request])
    const paused = run({ status: 'waiting_for_review', error_json: { authorization_request_id: 'authorization-d' } })
    const { unmount } = render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="owner-1" actionRole="owner"><ConversationRunControls spaceId="source-b" runId="run-1" run={paused} /></ConversationScope></MemoryRouter>)
    expect(await screen.findByText('Read my diary')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Approve authorization' })).not.toBeInTheDocument()
    unmount()
    runsApiMock.get.mockResolvedValue(run({ status: 'running' }))
    render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="member-1" actionRole="member"><ConversationRunControls spaceId="source-b" runId="run-1" run={paused} /></ConversationScope></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Approve authorization' }))
    await waitFor(() => expect(authorizationApiMock.approve).toHaveBeenCalledWith('authorization-d', expect.objectContaining({ spaceId: 'source-b' })))
  })
  it('shows a Gmail consent card the mailbox and Project it allows only while the server projects it approvable', async () => {
    const base = { status: 'pending', request_kind: 'plugin_data', approver: 'data_owner', instructed_by_user_id: 'member-1', action_id: 'source.gmail.mail.read' }
    const paused = run({ status: 'waiting_for_review', error_json: { authorization_request_id: 'gmail-a' } })
    const show = (request: Record<string, unknown>) => {
      runsApiMock.authorizationRequests.mockResolvedValue([{ ...base, ...request }])
      return render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="member-1" actionRole="member"><ConversationRunControls spaceId="source-b" runId="run-1" run={paused} /></ConversationScope></MemoryRouter>)
    }
    let view = show({ id: 'gmail-a', reason: 'Summarize my mail', consent_state: 'approvable', consent_target: { project_id: 'p1', project_name: 'Thesis', mailbox_email: 'me@gmail.example', purpose: 'on_demand_read' } })
    expect(await screen.findByText('Mailbox me@gmail.example · Project Thesis')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Approve authorization' })).toBeVisible()
    expect(screen.queryByText(/The Project also keeps what is organised/)).toBeNull()
    view.unmount()
    // Asked where others hear the answer: the one authorization says what the Project keeps, and that the mail stays closed.
    view = show({ id: 'gmail-e', reason: 'Summarize my mail', consent_state: 'approvable', consent_target: { project_id: 'p1', project_name: 'Thesis', mailbox_email: 'me@gmail.example', purpose: 'project_results' } })
    expect(await screen.findByText(/The Project also keeps what is organised.*cannot search or open the mail itself/)).toBeVisible()
    view.unmount()
    view = show({ id: 'gmail-b', reason: 'Old card', consent_state: 'superseded', consent_target: null })
    expect(await screen.findByText(/earlier per-turn consent/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Approve authorization' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reject authorization' })).toBeVisible()
    view.unmount()
    // Disconnected, reads turned off, reconnected, Project left or Run moved on: the server says it ended.
    view = show({ id: 'gmail-c', reason: 'Ended card', consent_state: 'ended', consent_target: null })
    expect(await screen.findByText(/changed after it was made/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Approve authorization' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reject authorization' })).toBeVisible()
    expect(screen.queryByText(/me@gmail\.example/)).not.toBeInTheDocument()
    view.unmount()
    // No projection (an older server, or not the owner's view): never offer approval on the client's own guess.
    show({ id: 'gmail-d', reason: 'Unprojected card', consent_target: { project_id: 'p1', project_name: 'Thesis', mailbox_email: 'me@gmail.example', purpose: 'on_demand_read' } })
    expect(await screen.findByText('Unprojected card')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Approve authorization' })).not.toBeInTheDocument()
    expect(screen.queryByText(/me@gmail\.example/)).not.toBeInTheDocument()
  })
  it('resumes supervisor review through the shared Run command and refreshes its caller', async () => {
    runsApiMock.get.mockResolvedValue(run({ status: 'running' }))
    const changed = vi.fn()
    render(<MemoryRouter><ConversationRunControls spaceId="source-b" runId="run-1" run={run({ status: 'waiting_for_review', error_json: { supervisor_review: true } })} onChanged={changed} /></MemoryRouter>)
    expect(await screen.findByText(/Execution failed and is paused/)).toBeVisible()
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(changed).toHaveBeenCalledOnce())
    expect(runsApiMock.resume).toHaveBeenCalledWith('run-1', expect.objectContaining({ spaceId: 'source-b' }))
  })
  it('offers action reload after an authorization read fails, without treating the missing read as permission',async()=>{
    runsApiMock.authorizationRequests.mockRejectedValueOnce(new Error('temporary read failure')).mockResolvedValue([])
    render(<MemoryRouter><ConversationRunControls spaceId="source-b" runId="run-1" run={run({status:'waiting_for_review',error_json:{supervisor_review:true}})} /></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent('Actions could not be loaded')
    expect(screen.queryByRole('button',{name:'Try again'})).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button',{name:'Reload actions'}))
    expect(await screen.findByRole('button',{name:'Try again'})).toBeVisible()
  })

  it('keeps a rejected supervisor retry visible in a background decision card',async()=>{
    runsApiMock.resume.mockRejectedValueOnce(new Error('repair still unavailable'))
    render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="viewer" actionRole="owner"><ConversationRunControls spaceId="source-b" runId="run-1" reviewOnly run={run({status:'waiting_for_review',owner_user_id:'viewer',error_json:{supervisor_review:true}})} /></ConversationScope></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button',{name:'Try again'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('repair still unavailable')
    expect(screen.getByRole('button',{name:'Abandon this work'})).toBeEnabled()
  })

  it.each([
    ['owner', 'low', true], ['owner', 'medium', true], ['owner', 'high', true], ['owner', 'critical', true], ['owner', undefined, false],
    ['admin', 'low', true], ['admin', 'medium', true], ['admin', 'high', true], ['admin', 'critical', false], ['admin', undefined, false],
    ['reviewer', 'low', true], ['reviewer', 'medium', true], ['reviewer', 'high', false], ['reviewer', 'critical', false], ['reviewer', undefined, false],
    ['member', 'low', false], ['guest', 'low', false], ['owner', 'invalid', false],
  ] as const)('offers policy resume for %s at %s only with approval authority (%s)', async (role, risk, allowed) => {
    render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="viewer" actionRole={role}>
      <ConversationRunControls spaceId="source-b" runId="run-1" run={run({ status: 'waiting_for_review', owner_user_id: 'viewer', error_json: { risk_level: risk } })} />
    </ConversationScope></MemoryRouter>)
    await screen.findByRole('button', { name: 'Abandon this work' })
    if (allowed) {
      fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
      await waitFor(() => expect(runsApiMock.resume).toHaveBeenCalledWith('run-1', expect.objectContaining({ spaceId: 'source-b' })))
    } else {
      expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
      expect(screen.getByText(risk === undefined || risk === 'invalid'
        ? /no valid recorded risk/ : new RegExp(`approval authority for ${risk} risk`))).toBeVisible()
      expect(runsApiMock.resume).not.toHaveBeenCalled()
    }
  })

  it('allows a qualified policy approver to resume without Run standing, but cannot stop or abandon it', async () => {
    render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="viewer" actionRole="admin">
      <ConversationRunControls spaceId="source-b" runId="run-1" run={run({ status: 'waiting_for_review', owner_user_id: 'other', error_json: { risk_level: 'high' } })} />
    </ConversationScope></MemoryRouter>)
    expect(await screen.findByRole('button', { name: 'Resume' })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Stop/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Abandon this work' })).not.toBeInTheDocument()
  })

  it.each([true, false])('uses the supplied retry callback independently of Run standing (available=%s)', async available => {
    const onRetry = vi.fn().mockResolvedValue(undefined)
    render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="viewer" actionRole="member">
      <ConversationRunControls spaceId="source-b" runId="run-1" run={run({ status: 'failed', owner_user_id: 'other', instructed_by_user_id: 'other' })} onRetry={available ? onRetry : undefined} />
    </ConversationScope></MemoryRouter>)
    if (available) {
      fireEvent.click(screen.getByRole('button', { name: 'Retry turn' }))
      await waitFor(() => expect(onRetry).toHaveBeenCalledWith('run-1'))
    } else expect(screen.queryByRole('button', { name: 'Retry turn' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Only the owner of this work/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Stop/ })).not.toBeInTheDocument()
  })

  it('does not flash a Run authority reason before loading or on a completed Run', async () => {
    runsApiMock.get.mockResolvedValue(run({ owner_user_id: 'other' }))
    render(<MemoryRouter><ConversationScope spaceId="source-b" actionUserId="viewer" actionRole="member">
      <ConversationRunControls runId="run-1" />
    </ConversationScope></MemoryRouter>)
    expect(screen.queryByText(/Only the owner of this work/)).not.toBeInTheDocument()
    await waitFor(() => expect(runsApiMock.get).toHaveBeenCalled())
    expect(screen.queryByText(/Only the owner of this work/)).not.toBeInTheDocument()
  })

})
