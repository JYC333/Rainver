import { deferred } from './deferred.test-support'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectAreaLayout from '../ProjectAreaLayout'
import { agentsApi, automationsApi, projectsApi, runsApi, tasksApi } from '../../../api/client'
import { notifyReviewAttentionChanged } from '../../../core/reviewAttention'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'user-1' }),
}))

vi.mock('../../../api/client', () => ({
  projectsApi: { streamUpdates:vi.fn(()=>new Promise<void>(()=>{})), get: vi.fn(), getOverview: vi.fn(), operations: vi.fn() },
  tasksApi: { list: vi.fn(), create: vi.fn(), update: vi.fn() },
  agentsApi: { list: vi.fn() },
  pluginsApi: { effective: vi.fn().mockResolvedValue({ plugins: {} }) },
  automationsApi: { list: vi.fn(), update: vi.fn(), fire: vi.fn() },
  runsApi: { list: vi.fn() },
  projectResearchApi: {
    workflows: vi.fn().mockResolvedValue([]),
    checkpoints: vi.fn().mockResolvedValue([]),
    decideCheckpoint: vi.fn(),
    retryOperation: vi.fn(),
    reconcileOperation: vi.fn(),
  },
  inquiryApi: {
    listOpenSteps: vi.fn().mockResolvedValue([]), listThreads: vi.fn().mockResolvedValue([]) },
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(projectsApi.get).mockResolvedValue({
    id: 'project-1',
    space_id: 'space-1',
    owner_user_id: 'user-1',
    name: 'Execution Project',
    description: null,
    status: 'active',
    current_focus: null,
    settings_json: null,
    active_brief_version_id: null,
    created_at: '2026-07-24T00:00:00.000Z',
    updated_at: '2026-07-24T00:00:00.000Z',
    archived_at: null,
  })
  // clearAllMocks keeps queued once-values; a test that fails before using its
  // queue must not hand them to the next test.
  vi.mocked(projectsApi.getOverview).mockReset().mockResolvedValue({
    project: { id: 'project-1', name: 'Execution Project', status: 'active' },
    brief: null,
    attention: [
      { id: 'task:task-1', area_kind: 'delivery', title: 'Ship release', summary: null, href: '/tasks/task-1', attention_class: 'gate', severity: 'high', source_type: 'task', source_id: 'task-1' },
      { id: 'operational_alert:alert-1', area_kind: 'operations', title: 'Health check failed', summary: 'Deployment is unhealthy', href: '/projects/project-1/operations?alert=alert-1', attention_class: 'gate', severity: 'high', source_type: 'operational_alert', source_id: 'alert-1' },
    ],
  })
  vi.mocked(tasksApi.list).mockResolvedValue({
    items: [{
      id: 'task-1',
      space_id: 'space-1',
      project_id: 'project-1',
      title: 'Ship release',
      status: 'in_progress',
      blocked_reason: null,
      due_at: null,
    }],
    total: 1,
    limit: 100,
    offset: 0,
  } as never)
  vi.mocked(tasksApi.update).mockImplementation(async (id, patch) => ({
    ...(await tasksApi.list({})).items[0],
    id,
    ...patch,
  }) as never)
  vi.mocked(agentsApi.list).mockResolvedValue([{ id: 'agent-1', name: 'Builder', status: 'active' }] as never)
  vi.mocked(automationsApi.list).mockResolvedValue([{
    id: 'automation-1',
    name: 'Monitor release',
    status: 'active',
  }] as never)
  vi.mocked(runsApi.list).mockResolvedValue([{
    id: 'run-1',
    status: 'failed',
    instruction: 'Check deployment health',
    error_message: 'Health endpoint timed out',
  }] as never)
  vi.mocked(projectsApi.operations).mockResolvedValue([{
    id: 'operation-1',
    project_id: 'project-1',
    kind: 'custom',
    title: 'Release review',
    status: 'waiting_review',
    progress_json: {},
    created_at: '',
    updated_at: '',
    steps: [],
  }])
})

// The badge text is committed before React runs that commit's effects. The
// review-event listener and the live subscription that can refresh the badge
// are both attached by effects of the same commit (both wait for the loaded
// Project), so under a loaded event loop an event fired as soon as the badge
// shows reaches the listener from before the load and is dropped. Wait for the
// subscription request as well, which proves those effects have run.
async function waitForLoadedPulseBadge() {
  await waitFor(() => expect(screen.getByRole('link', { name: /^Overview/ })).toHaveTextContent('2'))
  await waitFor(() => expect(projectsApi.streamUpdates).toHaveBeenCalledWith('project-1', expect.any(Function), expect.anything()))
}

describe('Project execution Areas', () => {
  it('keeps every Project domain reachable through persistent grouped navigation', async () => {
    const overview = vi.mocked(projectsApi.getOverview)
    const base = await overview.getMockImplementation()!('project-1')
    overview.mockResolvedValue({ ...base, attention: [...base.attention,
      { id: 'workspace:change-1', title: 'Workspace cleanup needs attention', summary: 'repo · Laptop · Refactor login · Workspace #101', reason: 'workspace_cleanup_blocked', area_kind: 'workspaces', href: '/runs/run-1', attention_class: 'gate', severity: 'normal', source_type: 'run', source_id: 'run-1' },
    ] })
    render(
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/board']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}>
            <Route index element={<div>Overview content</div>} />
            <Route path="inquiry" element={<div>Inquiry content</div>} />
            <Route path="board" element={<div>Board content</div>} />
            <Route path="operations" element={<div>Operations content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('Execution Project')).toBeInTheDocument()
    // Four promoted destinations, then everything else under Areas. Do not
    // drop a route when promoting one. Every route stays one click away.
    expect(screen.getByRole('link', { name: /^Overview/ })).toBeInTheDocument()
    for (const gone of ['Explore', 'Decide & learn', 'Digest', 'Raw material', 'Experiments', 'Knowledge review', 'Learning', 'Operations']) {
      expect(screen.queryByText(gone)).not.toBeInTheDocument()
    }
    // Five Areas, flat. Reading keeps the existing Sources route. Every previous
    // route stays reachable.
    const destinations = [
      ['Overview', ''],
      ['Board', '/board'],
      ['Updates', '/updates'],
      // Agents and Rooms are parallel entries; the cross-Room list is reached from Rooms.
      ['Agents', '/agents'],
      ['Rooms', '/rooms'],
      ['Notes', '/notes'],
      ['Problems', '/inquiry'],
      ['Reading', '/sources'],
      ['Files & Code', '/files'],
      ['Decisions', '/decisions'],
    ] as const
    for (const [destination, suffix] of destinations) {
      expect(screen.getByRole('link', {
        name: destination === 'Overview' ? /^Overview/ : destination,
      })).toHaveAttribute('href', `/spaces/space-1/projects/project-1${suffix}`)
    }
    expect(screen.getByText('Board content')).toBeInTheDocument()
    // The shell names the Project and the way into its Room, and nothing about
    // how it advances: Mode changes only the Loop's wording and lives in
    // Settings. The header does not badge a Template.
    expect(screen.queryByText(/mode$/)).toBeNull()
    expect(screen.queryByText(/template/i)).toBeNull()
    // No readiness checklist in the shell: it listed configuration state as
    // to-dos from every Area. The one Project-level fact — a missing goal —
    // is Pulse's to say.
    expect(screen.queryByText('Setup')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Execution-enabled Folder/ })).not.toBeInTheDocument()

    // The "Needs attention" list is the one surface visible from every Area
    // (not just the landing tab) that points back at exactly what's pending
    // and where.
    // It stays one line until asked for.
    expect(screen.queryByRole('link', { name: /Ship release/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Needs attention/ }))
    // A Project's Task opens inside the Project, from here too — this list is
    // the one nav element on screen from every Area, so a raw /tasks href here
    // would drop the person out of the shell from anywhere.
    expect(screen.getByRole('link', { name: /Ship release/ })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/tasks/task-1')
    expect(screen.getByRole('link', { name: /Health check failed/ })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/operations?alert=alert-1')

    const workspaceAlert = screen.getByRole('link', { name: /Workspace cleanup needs attention/ })
    expect(workspaceAlert).toHaveTextContent('repo · Laptop · Refactor login · Workspace #101')
    expect(workspaceAlert).not.toHaveTextContent('workspace_cleanup_blocked')

    fireEvent.click(screen.getByRole('link', { name: 'Problems' }))
    expect(screen.getByText('Inquiry content')).toBeInTheDocument()
    expect(screen.getByText('Needs attention')).toBeInTheDocument()
  })

  it('can put the Areas list away and remembers that', async () => {
    render(
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/board']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}>
            <Route path="board" element={<div>Board content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByRole('link', { name: 'Problems' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Project tools' }))
    // The three promoted destinations stay; the Areas do not.
    expect(screen.queryByRole('link', { name: 'Problems' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Board' })).toBeInTheDocument()
    expect(localStorage.getItem('project.areas.open')).toBe('false')
  })

  it('refreshes the sidebar attention badge after navigating within the Project, without a page reload', async () => {
    const baseOverview = await projectsApi.getOverview('project-1')
    vi.mocked(projectsApi.getOverview)
      .mockReset()
      .mockResolvedValueOnce(baseOverview)
      .mockResolvedValueOnce({ ...baseOverview, attention: [] })

    render(
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}>
            <Route index element={<div>Overview content</div>} />
            <Route path="inquiry" element={<div>Inquiry content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(()=>expect(screen.getByRole('link', { name: /^Overview/ })).toHaveTextContent('2'))

    fireEvent.click(screen.getByRole('link', { name: 'Problems' }))
    expect(await screen.findByText('Inquiry content')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('link', { name: /^Overview/ })).not.toHaveTextContent('2'))
  })

  it.each(['success', 'failure'])('discards a stale navigation %s after a newer overview read', async outcome => {
    const base = await projectsApi.getOverview('project-1')
    const stale = deferred<typeof base>()
    const overview = vi.mocked(projectsApi.getOverview)
    overview.mockClear().mockResolvedValueOnce(base).mockReturnValueOnce(stale.promise)

    render(
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1']}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}>
            <Route index element={<div>Overview content</div>} />
            <Route path="inquiry" element={<div>Inquiry content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('link', { name: 'Problems' }))
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(2))

    if (outcome === 'success') {
      overview.mockRejectedValue(Object.assign(new Error('Read revoked'), { status: 403 }))
      await act(async () => notifyReviewAttentionChanged())
      expect(screen.queryByRole('link', { name: 'Problems' })).not.toBeInTheDocument()
      expect(screen.queryByText('Inquiry content')).not.toBeInTheDocument()
      await act(async () => stale.resolve(base))
      expect(screen.queryByRole('link', { name: 'Problems' })).not.toBeInTheDocument()
      expect(screen.queryByText('Inquiry content')).not.toBeInTheDocument()
    } else {
      overview.mockResolvedValue({ ...base, attention: [] })
      await act(async () => notifyReviewAttentionChanged())
      await act(async () => stale.reject(new Error('Stale navigation failure')))
      expect(screen.getByRole('link', { name: 'Problems' })).toBeVisible()
      expect(screen.getByText('Inquiry content')).toBeVisible()
      expect(screen.queryByText('Ship release')).not.toBeInTheDocument()
    }
  })

  it('refreshes the sidebar attention badge immediately after a review decision event', async () => {
    const baseOverview = await projectsApi.getOverview('project-1')
    vi.mocked(projectsApi.getOverview)
      .mockReset()
      .mockResolvedValueOnce(baseOverview)
      .mockResolvedValueOnce({ ...baseOverview, attention: [] })

    render(
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/inquiry']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}>
            <Route path="inquiry" element={<div>Inquiry content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    await waitForLoadedPulseBadge()
    notifyReviewAttentionChanged()
    await waitFor(() => expect(screen.getByRole('link', { name: /^Overview/ })).not.toHaveTextContent('2'))
  })
  it('updates the Pulse badge for closed and newly waiting Tasks from events without changing route',async()=>{
    const base=await projectsApi.getOverview('project-1')
    let changed:(frame:{type:'changed'})=>void=()=>{}
    vi.mocked(projectsApi.streamUpdates).mockImplementation(async(_project,emit)=>{changed=emit;await new Promise<void>(()=>{})})
    render(<MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/inquiry']}><Routes><Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout/>}><Route path="inquiry" element={<div>Stay here</div>}/></Route></Routes></MemoryRouter>)
    await waitForLoadedPulseBadge()
    vi.mocked(projectsApi.getOverview).mockResolvedValue({...base,attention:[]})
    changed({type:'changed'})
    await waitFor(()=>expect(screen.getByRole('link',{name:/^Overview/})).not.toHaveTextContent('2'))
    vi.mocked(projectsApi.getOverview).mockResolvedValue(base)
    changed({type:'changed'})
    await waitFor(()=>expect(screen.getByRole('link',{name:/^Overview/})).toHaveTextContent('2'))
    expect(screen.getByText('Stay here')).toBeInTheDocument()
  })

})
