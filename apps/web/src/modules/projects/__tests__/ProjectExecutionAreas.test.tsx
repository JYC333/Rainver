import { deferred } from './deferred.test-support'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useOutletContext } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectAreaLayout, { type ProjectAreaOutletContext } from '../ProjectAreaLayout'
import { agentsApi, automationsApi, projectsApi, runsApi, tasksApi } from '../../../api/client'
import { notifyReviewAttentionChanged } from '../../../core/reviewAttention'
import { clearTabResidue } from '../../../lib/sessionResidue'
import { fakeProjectStream } from '../../../test/projectStream'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'user-1', activeSpaceId: 'space-1' }),
}))

vi.mock('../../../api/client', () => ({
  projectsApi: { streamUpdates:vi.fn(()=>new Promise<void>(()=>{})), get: vi.fn(), getOverview: vi.fn(), operations: vi.fn(), update: vi.fn(), archive: vi.fn() },
  tasksApi: { list: vi.fn(), create: vi.fn(), update: vi.fn() },
  agentsApi: { list: vi.fn() },
  pluginsApi: { effectiveBySpace: vi.fn().mockResolvedValue({ spaces: [] }) },
  queryOperation: vi.fn().mockResolvedValue({ status: 'succeeded', data: { project_id: 'project-1', can_manage: false, items: [] } }),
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
  await waitFor(() => expect(projectsApi.streamUpdates).toHaveBeenCalledWith(['space-1:project-1'], expect.any(Function), expect.anything()))
}

async function openMenu() {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Project options' }), { key: 'Enter' })
  return screen.findByRole('menu')
}
const menuItem = async (name: string) => within(await openMenu()).getByRole('menuitem', { name })

describe('Project execution Areas', () => {
  it('opens an Area on the Project read alone and keeps it when only the overview fails', async () => {
    let failOverview!: (cause: Error) => void
    vi.mocked(projectsApi.getOverview).mockReturnValueOnce(new Promise((_resolve, reject) => { failOverview = reject }))
    render(
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/board']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}>
            <Route path="board" element={<div>Board content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('Board content')).toBeInTheDocument()
    await waitFor(() => expect(projectsApi.getOverview).toHaveBeenCalled())
    await act(async () => { failOverview(new Error('Service unavailable')) })
    expect(screen.getByText('Board content')).toBeInTheDocument()
  })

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
    // Six tabs, flat, and no second Project level beside the page.
    const nav = screen.getByRole('navigation', { name: 'Project navigation' })
    // The Area opens on the Project read; the count follows with the overview.
    expect(await within(nav).findByText('3')).toBeInTheDocument()
    expect(within(nav).getAllByRole('link').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Overview3', '/spaces/space-1/projects/project-1'],
      ['Chat', '/spaces/space-1/projects/project-1/conversations'],
      ['Tasks', '/spaces/space-1/projects/project-1/board'],
      ['Notes', '/spaces/space-1/projects/project-1/notes'],
      ['Materials', '/spaces/space-1/projects/project-1/sources'],
      ['Automations', '/spaces/space-1/projects/project-1/automations'],
    ])
    expect(within(nav).getByRole('link', { current: 'page' })).toHaveTextContent('Tasks')
    expect(screen.queryByRole('button', { name: 'Project tools' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to projects' })).toHaveAttribute('href', '/spaces/space-1/projects')
    // What is not a tab stays one menu away from every page.
    const menu = await openMenu()
    expect(within(menu).getByRole('menuitem', { name: 'Updates' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/updates')
    expect(within(menu).getByRole('menuitem', { name: 'Problems' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/inquiry')
    expect(within(menu).getByRole('menuitem', { name: 'Decisions' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/decisions')
    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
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

    fireEvent.click(await menuItem('Problems'))
    expect(await screen.findByText('Inquiry content')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Needs attention/ })).toBeInTheDocument()
  })

  it.each([
    ['', 'Overview'], ['updates', 'Overview'], ['decisions', 'Overview'], ['inquiry/records', 'Overview'],
    ['conversations', 'Chat'], ['rooms', 'Chat'], ['agents/agent-1/chat', 'Chat'], ['imported-sessions/s-1', 'Chat'],
    ['board', 'Tasks'], ['tasks/task-1', 'Tasks'], ['notes/note-1', 'Notes'],
    ['sources/goals', 'Materials'], ['files/workspaces', 'Materials'], ['folders/f-1', 'Materials'], ['automations', 'Automations'],
  ])('says which tab an existing link belongs to: %s', async (path, tab) => {
    render(
      <MemoryRouter initialEntries={[`/spaces/space-1/projects/project-1/${path}`]}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}>
            <Route index element={<div>Page</div>} /><Route path="*" element={<div>Page</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Page')
    const current = within(screen.getByRole('navigation', { name: 'Project navigation' })).getAllByRole('link', { current: 'page' })
    expect(current).toHaveLength(1)
    expect(current[0]).toHaveTextContent(tab)
  })

  it('refreshes the attention count after navigating within the Project, without a page reload', async () => {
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

    fireEvent.click(await menuItem('Problems'))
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
    await screen.findByText('Overview content')
    fireEvent.click(await menuItem('Problems'))
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(2))

    if (outcome === 'success') {
      overview.mockRejectedValue(Object.assign(new Error('Read revoked'), { status: 403 }))
      await act(async () => notifyReviewAttentionChanged())
      expect(screen.queryByRole('link', { name: 'Chat' })).not.toBeInTheDocument()
      expect(screen.queryByText('Inquiry content')).not.toBeInTheDocument()
      await act(async () => stale.resolve(base))
      expect(screen.queryByRole('link', { name: 'Chat' })).not.toBeInTheDocument()
      expect(screen.queryByText('Inquiry content')).not.toBeInTheDocument()
    } else {
      overview.mockResolvedValue({ ...base, attention: [] })
      await act(async () => notifyReviewAttentionChanged())
      await act(async () => stale.reject(new Error('Stale navigation failure')))
      expect(screen.getByRole('link', { name: 'Chat' })).toBeVisible()
      expect(screen.getByText('Inquiry content')).toBeVisible()
      expect(screen.queryByText('Ship release')).not.toBeInTheDocument()
    }
  })

  it('refreshes the attention count immediately after a review decision event', async () => {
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
    const stream=fakeProjectStream(projectsApi.streamUpdates)
    render(<MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/inquiry']}><Routes><Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout/>}><Route path="inquiry" element={<div>Stay here</div>}/></Route></Routes></MemoryRouter>)
    await waitForLoadedPulseBadge()
    vi.mocked(projectsApi.getOverview).mockResolvedValue({...base,attention:[]})
    stream.say('changed')
    await waitFor(()=>expect(screen.getByRole('link',{name:/^Overview/})).not.toHaveTextContent('2'))
    vi.mocked(projectsApi.getOverview).mockResolvedValue(base)
    stream.say('changed')
    await waitFor(()=>expect(screen.getByRole('link',{name:/^Overview/})).toHaveTextContent('2'))
    expect(screen.getByText('Stay here')).toBeInTheDocument()
  })

})

type Overview = Awaited<ReturnType<typeof projectsApi.getOverview>>
/** Two Projects, `1` with two waiting items and `2` with one, whose overviews answer when the test says so. */
describe('a Project opened after another one', () => {
  const waiting = (n: number, ...titles: string[]) => ({ project: { id: `project-${n}`, name: `Project ${n}`, status: 'active' }, brief: null,
    attention: titles.map((title, i) => ({ id: `task:${n}-${i}`, area_kind: 'delivery', title, summary: null, href: `/tasks/${n}-${i}`, attention_class: 'gate', severity: 'high', source_type: 'task', source_id: `${n}-${i}` })) }) as unknown as Overview
  const first = waiting(1, 'First release', 'First alert'), second = waiting(2, 'Second release')
  let reads: { id: string; answer: ReturnType<typeof deferred<Overview>> }[]
  let handedOut: Record<string, ProjectAreaOutletContext['snapshot'] & { readAgain: () => void }>
  /** Every name the Area was drawn with. */
  let drawn: string[]
  /** The Projects' names on the server, and those it does not answer for. */
  let names: Record<string, string>, unanswered: Set<string>
  const settle = async (id: string, act_: (answer: ReturnType<typeof deferred<Overview>>) => void, nth = -1) => {
    const mine = reads.filter(read => read.id === id)
    await act(async () => { act_(mine.at(nth)!.answer) })
  }
  const asked = (id: string, times = 1) => waitFor(() => expect(reads.filter(read => read.id === id)).toHaveLength(times))
  /** A page that was left asks for the overview. Anything it sends is refused, which must not take away what is open; and it sends nothing. */
  const askLate = async (page: Pick<ProjectAreaOutletContext['snapshot'], 'refreshOverview'>) => {
    let sent: typeof reads = []
    await act(async () => { const before = reads.length; void page.refreshOverview(); sent = reads.slice(before) })
    for (const { answer } of sent) await act(async () => refusal(403)(answer))
    expect(screen.queryByText('Project access required')).not.toBeInTheDocument()
    expect(sent).toEqual([])
  }
  function Area() {
    const { snapshot, onAccessChanged } = useOutletContext<ProjectAreaOutletContext>()
    handedOut[snapshot.project!.id] = { ...snapshot, readAgain: onAccessChanged }; drawn.push(snapshot.project!.name)
    return <div data-testid="area">{snapshot.project!.name}: {snapshot.overview ? snapshot.overview.attention.map(item => item.title).join(', ') : 'not read'}</div>
  }
  /** What the header, its list and the overview tab say, and what the Area is given. */
  const shown = () => {
    const button = screen.queryByRole('button', { name: /Needs attention/ })
    if (button && button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button)
    return { name: document.querySelector('[data-project-name]')?.textContent, count: button?.getAttribute('aria-label') ?? null,
      items: screen.queryAllByRole('link', { name: /release|alert/ }).map(link => link.textContent), tab: screen.getByRole('link', { name: /^Overview/, hidden: true }).textContent, area: screen.getByTestId('area').textContent }
  }
  const firstShown = { name: 'Project 1', count: 'Needs attention 2', items: ['First release', 'First alert'], tab: 'Overview2', area: 'Project 1: First release, First alert' }
  const secondShown = { name: 'Project 2', count: 'Needs attention 1', items: ['Second release'], tab: 'Overview1', area: 'Project 2: Second release' }
  const secondUnread = { name: 'Project 2', count: null, items: [], tab: 'Overview', area: 'Project 2: not read' }
  const refusal = (status: number) => (answer: ReturnType<typeof deferred<Overview>>) => answer.reject(Object.assign(new Error('Refused'), { status }))
  const lateAnswers: [string, (answer: ReturnType<typeof deferred<Overview>>) => void][] = [
    ['an answer', answer => answer.resolve(waiting(1, 'Long done release'))], ['a refusal', refusal(404)], ['a failure', answer => answer.reject(new Error('Service unavailable'))]]

  beforeEach(() => {
    reads = []; handedOut = {}; drawn = []; names = { 'project-1': 'Project 1', 'project-2': 'Project 2' }; unanswered = new Set()
    const metadata = vi.mocked(projectsApi.get).getMockImplementation()!
    vi.mocked(projectsApi.get).mockImplementation(id => unanswered.has(id) ? new Promise(() => {})
      : metadata(id).then(project => ({ ...project, id, name: names[id]!, current_user_can_write: true })))
    vi.mocked(projectsApi.getOverview).mockReset().mockImplementation(id => { const answer = deferred<Overview>(); reads.push({ id, answer }); return answer.promise })
    render(<MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/board']}>
      {[1, 2].map(n => <Link key={n} to={`/spaces/space-1/projects/project-${n}/board`}>Open {n}</Link>)}
      <Link to="/spaces/space-1/projects">Open the list</Link>
      <Routes>
        <Route path="/spaces/:spaceId/projects" element={<div>Every Project</div>} />
        <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}><Route path="board" element={<Area />} /></Route>
      </Routes>
    </MemoryRouter>)
  })
  const open = async (n: number) => {
    fireEvent.click(screen.getByText(`Open ${n}`))
    if (unanswered.has(`project-${n}`)) await screen.findByText('Loading Project…')
    else await waitFor(() => expect(screen.getByTestId('area')).toHaveTextContent(`${names[`project-${n}`]}:`))
  }

  it('shows nothing of the first one while its own overview is slow', async () => {
    await asked('project-1'); await settle('project-1', answer => answer.resolve(first))
    expect(shown()).toEqual(firstShown)
    await open(2)
    expect(shown()).toEqual(secondUnread)
    await asked('project-2'); await settle('project-2', answer => answer.resolve(second))
    expect(shown()).toEqual(secondShown)
  })

  it('shows nothing of the first one when its own overview fails, and its own once that can be read', async () => {
    await asked('project-1'); await settle('project-1', answer => answer.resolve(first))
    await open(2); await asked('project-2')
    await settle('project-2', answer => answer.reject(new Error('Service unavailable')))
    expect(shown()).toEqual(secondUnread)
    await act(async () => notifyReviewAttentionChanged()); await asked('project-2', 2)
    await settle('project-2', answer => answer.resolve(second))
    expect(shown()).toEqual(secondShown)
    // A failure of its own does not follow the person back either.
    await open(1); await asked('project-1', 2)
    expect(shown().items).toEqual([]); await settle('project-1', answer => answer.resolve(first))
    expect(shown()).toEqual(firstShown)
  })

  it.each(lateAnswers)('is left as it is by %s that comes late from the first one', async (_what, late) => {
    await asked('project-1'); await open(2); await asked('project-2')
    await settle('project-1', late)
    expect(shown()).toEqual(secondUnread)
    await settle('project-2', answer => answer.resolve(second))
    expect(shown()).toEqual(secondShown)
  })

  it('is left as it is by what pages of the first one still do, and its own read under way counts', async () => {
    await asked('project-1'); await settle('project-1', answer => answer.resolve(first))
    const before = handedOut['project-1']!
    await act(async () => { void before.refreshOverview() }); await asked('project-1', 2)
    await open(2); await asked('project-2')
    await act(async () => { before.setOverview(first); before.setProject(current => current && { ...current, name: 'Renamed' }) })
    await askLate(before)
    expect(shown()).toEqual(secondUnread); expect(vi.mocked(projectsApi.get).mock.calls.filter(([id]) => id === 'project-2')).toHaveLength(1)
    await settle('project-2', answer => answer.resolve(second)); await settle('project-1', answer => answer.resolve(first))
    expect(shown()).toEqual(secondShown)
    // Its own page may change it, and a read asked for earlier does not take that back.
    await act(async () => notifyReviewAttentionChanged()); await asked('project-2', 2)
    await act(async () => handedOut['project-2']!.setOverview(current => current && { ...current, attention: [] }))
    await settle('project-2', answer => answer.resolve(second))
    expect(shown()).toMatchObject({ name: 'Project 2', count: null, tab: 'Overview' })
  })

  it('keeps the newest of several reads, also across a visit elsewhere', async () => {
    await asked('project-1')
    await open(2); await open(1); await asked('project-1', 2)
    await settle('project-1', answer => answer.resolve(first))
    // The first visit's read answers last, and with what was true then.
    await settle('project-1', answer => answer.resolve(waiting(1, 'Long done release')), 0)
    expect(shown()).toEqual(firstShown)
    await act(async () => { notifyReviewAttentionChanged(); notifyReviewAttentionChanged() }); await asked('project-1', 4)
    await settle('project-1', answer => answer.resolve(waiting(1, 'Newest release')))
    await settle('project-1', answer => answer.resolve(first), 2)
    expect(shown().items).toEqual(['Newest release'])
  })

  it('keeps what is saved while the Project is being read, and then shows what that is by now', async () => {
    await asked('project-1')
    const before = await projectsApi.get('project-1'), read = deferred<typeof before>(), after = deferred<typeof before>()
    vi.mocked(projectsApi.get).mockReturnValueOnce(read.promise).mockReturnValueOnce(after.promise)
    await act(async () => handedOut['project-1']!.readAgain())
    await act(async () => handedOut['project-1']!.setProject(current => current && { ...current, name: 'Saved now' }))
    await act(async () => read.resolve(before))
    expect(shown().name).toBe('Saved now')
    await act(async () => after.resolve({ ...before, name: 'As it is now' }))
    expect(shown().name).toBe('As it is now')
  })

  describe.each([['had been read', false], ['had not been read yet', true]])('and opened again after the other one %s', (_case, unread) => {
    /** The first Project, left for the second one, opened again and read as it was by then. */
    const away = async () => { if (unread) unanswered.add('project-2'); await open(2); names['project-1'] = 'Renamed since'; await open(1) }
    const nothing = { name: 'Renamed since', count: null, items: [], tab: 'Overview', area: 'Renamed since: not read' }

    it.each(['Settings', 'Archive'])('shows the Project as it is, not what was begun under %s in the earlier visit', async action => {
      await asked('project-1'); await settle('project-1', answer => answer.resolve(first))
      const saved = deferred<Awaited<ReturnType<typeof projectsApi.get>>>(), earlier = { ...await projectsApi.get('project-1'), name: 'Named in the earlier visit' }
      const call = vi.mocked(action === 'Settings' ? projectsApi.update : projectsApi.archive)
      call.mockReset().mockReturnValue(saved.promise)
      fireEvent.click(await menuItem(action))
      if (action === 'Settings') {
        fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: earlier.name } })
        fireEvent.click(screen.getByRole('button', { name: 'Save changes' })); fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      } else fireEvent.click(await screen.findByRole('button', { name: 'Archive project' }))
      await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
      await away()
      // It counted only after this visit had read the Project, and somebody changed that once more.
      names['project-1'] = 'As it is now'
      await act(async () => saved.resolve(earlier))
      expect(shown()).toMatchObject({ name: 'As it is now', area: expect.stringMatching(/^As it is now:/) }); expect(drawn).not.toContain(earlier.name)
      // What is edited in this visit is shown at once, as ever.
      await act(async () => handedOut['project-1']!.setProject(current => current && { ...current, name: 'Edited now' }))
      expect(shown().name).toBe('Edited now')
    })

    it.each(lateAnswers)('is left as it is by %s to a read of the earlier visit, and its own counts', async (_what, late) => {
      await asked('project-1'); await away(); await asked('project-1', 2)
      expect(shown()).toEqual(nothing)
      await settle('project-1', late, 0)
      expect(shown()).toEqual(nothing)
      await settle('project-1', answer => answer.resolve(first))
      expect(shown()).toEqual({ ...firstShown, name: 'Renamed since', area: 'Renamed since: First release, First alert' })
    })

    it('is left as it is by what pages of the earlier visit still do, and its own reads count', async () => {
      await asked('project-1')
      const before = handedOut['project-1']!, own = { ...firstShown, name: 'Renamed since', area: 'Renamed since: First release, First alert' }
      await away(); await asked('project-1', 2)
      await act(async () => before.setOverview(waiting(1, 'Edited in the earlier visit')))
      await askLate(before); expect(shown()).toEqual(nothing)
      await settle('project-1', answer => answer.resolve(first)); expect(shown()).toEqual(own)
      // Nor once this visit has read all there is to show.
      await askLate(before); expect(shown()).toEqual(own)
      // Its own page asks as ever: an answer is shown, and a refusal takes the content away.
      const now = handedOut['project-1']!
      await act(async () => { void now.refreshOverview() }); await asked('project-1', 3)
      await settle('project-1', answer => answer.resolve(waiting(1, 'Newest release'))); expect(shown().items).toEqual(['Newest release'])
      await act(async () => { void now.refreshOverview() }); await asked('project-1', 4)
      await askLate(before); await settle('project-1', refusal(403))
      expect(screen.getByText('Project access required')).toBeInTheDocument(); expect(screen.queryByTestId('area')).not.toBeInTheDocument()
    })
  })

  it.each([['while the other one was open', false], ['when it was open again, but not read yet', true]])('shows nothing more of a Project whose read was refused %s', async (_when, back) => {
    await asked('project-1'); await settle('project-1', answer => answer.resolve(first))
    await act(async () => notifyReviewAttentionChanged()); await asked('project-1', 2)
    const earlier = reads.at(-1)!.answer
    unanswered = new Set(['project-1', 'project-2'])
    await open(2)
    const again = async () => { fireEvent.click(screen.getByText('Open 1')); await act(async () => {}) }
    if (back) { await again(); expect(shown()).toEqual(firstShown) }
    await act(async () => refusal(403)(earlier))
    if (!back) await again()
    expect(screen.getByText('Project access required')).toBeInTheDocument()
    expect(screen.queryByTestId('area')).not.toBeInTheDocument(); expect(document.querySelector('[data-project-name]')).toBeNull()
  })

  it('is asked for nothing by its pages once the list is open instead', async () => {
    await asked('project-1')
    const before = handedOut['project-1']!
    fireEvent.click(screen.getByText('Open the list')); await screen.findByText('Every Project')
    await askLate(before)
  })

  it('shows nothing read or saved in an earlier session, whose pages ask for nothing more', async () => {
    await asked('project-1'); await act(async () => notifyReviewAttentionChanged()); await asked('project-1', 2)
    const before = handedOut['project-1']!, earlier = waiting(1, 'Earlier person’s release')
    // Not even before the next session has drawn anything.
    await act(async () => { clearTabResidue(); void before.refreshOverview(); expect(reads).toHaveLength(2) }); await asked('project-1', 3)
    await settle('project-1', answer => answer.resolve(earlier), 0); await settle('project-1', refusal(401), 1)
    await act(async () => { before.setOverview(earlier); before.setProject(current => current && { ...current, name: 'Earlier name' }) })
    await askLate(before)
    expect(shown()).toEqual({ name: 'Project 1', count: null, items: [], tab: 'Overview', area: 'Project 1: not read' })
    await settle('project-1', answer => answer.resolve(first))
    expect(shown()).toEqual(firstShown)
  })
})

/** Two reads of one overview under way at the same time, answered in either order. */
describe('several overview reads', () => {
  const gone = () => Object.assign(new Error('Read revoked'), { status: 403 }), unavailable = () => new Error('Service unavailable')
  let answers: ReturnType<typeof deferred<Overview>>[], readAgain: () => void
  const overview = (title: string) => ({ project: { id: 'project-1', name: 'Execution Project', status: 'active' }, brief: null,
    attention: [{ id: 'task:1', area_kind: 'delivery', title, summary: null, href: '/tasks/1', attention_class: 'gate', severity: 'high', source_type: 'task', source_id: '1' }] }) as unknown as Overview
  const settle = (read: number, act_: (answer: ReturnType<typeof deferred<Overview>>) => void) => act(async () => { act_(answers[read]!) })
  /** The Project's page, with its first overview read answered (`null`: failed) and two more under way. */
  async function show(path: string, held: string | null) {
    answers = []
    vi.mocked(projectsApi.getOverview).mockReset().mockImplementation(() => { const answer = deferred<Overview>(); answers.push(answer); return answer.promise })
    render(<MemoryRouter initialEntries={[`/spaces/space-1/projects/project-1${path}`]}>
      <Routes><Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectAreaLayout />}><Route index element={<Area />} /><Route path="board" element={<Area />} /></Route></Routes>
    </MemoryRouter>)
    await waitFor(() => expect(answers).toHaveLength(1))
    await settle(0, answer => held === null ? answer.reject(unavailable()) : answer.resolve(overview(held)))
    await act(async () => { notifyReviewAttentionChanged(); notifyReviewAttentionChanged() })
    await waitFor(() => expect(answers).toHaveLength(3))
  }
  function Area() {
    const { snapshot, onAccessChanged } = useOutletContext<ProjectAreaOutletContext>()
    readAgain = onAccessChanged
    return <div data-testid="area">{snapshot.overview ? snapshot.overview.attention.map(item => item.title).join() : 'not read'}</div>
  }
  const area = () => screen.queryByTestId('area')?.textContent ?? null, failure = () => screen.queryByText('Could not load project') !== null

  it.each([['', null, null, true], ['/board', null, 'not read', false], ['', 'Shown so far', 'Shown so far', false]])(
    'keeps to the newest one when that fails for the moment and an earlier one answers after it (%s, %s)', async (path, held, shown, failed) => {
      await show(path, held)
      await settle(2, answer => answer.reject(unavailable()))
      expect([area(), failure()]).toEqual([shown, failed])
      await settle(1, answer => answer.resolve(overview('Long done')))
      expect([area(), failure()]).toEqual([shown, failed])
      // The next one that answers is shown, and says that the overview can be read again.
      await act(async () => notifyReviewAttentionChanged()); await waitFor(() => expect(answers).toHaveLength(4))
      await settle(3, answer => answer.resolve(overview('Newest')))
      expect([area(), failure()]).toEqual(['Newest', false])
    })

  it.each([['', 'Shown so far'], ['/board', 'Shown so far'], ['/board', null]])(
    'takes the content away for an earlier refusal after a newer one that only failed (%s, %s)', async (path, held) => {
      await show(path, held)
      await settle(2, answer => answer.reject(unavailable())); await settle(1, answer => answer.reject(gone()))
      expect(screen.getByText('Project access required')).toBeInTheDocument(); expect(area()).toBeNull()
    })

  it('shows what a slow one brings although the Project was read again meanwhile', async () => {
    await show('/board', 'Shown so far'); const projects = vi.mocked(projectsApi.get).mock.calls.length
    await act(async () => readAgain())
    expect(projectsApi.get).toHaveBeenCalledTimes(projects + 1); expect(area()).toBe('Shown so far')
    await settle(2, answer => answer.resolve(overview('Slow'))); expect(area()).toBe('Slow')
  })

  it('goes on saying that access is gone when a newer read fails after the refusal', async () => {
    await show('/board', null)
    await settle(1, answer => answer.reject(gone())); await settle(2, answer => answer.reject(unavailable()))
    expect(screen.getByText('Project access required')).toBeInTheDocument(); expect([area(), failure()]).toEqual([null, false])
  })

  it('shows nothing that was asked for before a refusal, not even once access is back', async () => {
    await show('/board', 'Shown so far')
    await settle(2, answer => answer.reject(gone())); await settle(1, answer => answer.resolve(overview('Long done')))
    expect(screen.getByText('Project access required')).toBeInTheDocument(); expect(area()).toBeNull()
    await act(async () => readAgain()); expect(area()).toBe('not read')
    await waitFor(() => expect(answers).toHaveLength(4)); await settle(3, answer => answer.resolve(overview('Newest')))
    expect(area()).toBe('Newest')
  })

  it('does not take a newer answer back for an earlier failure or refusal', async () => {
    await show('/board', 'Shown so far')
    await settle(2, answer => answer.resolve(overview('Newest'))); await settle(1, answer => answer.reject(gone()))
    expect(area()).toBe('Newest')
    await act(async () => { notifyReviewAttentionChanged(); notifyReviewAttentionChanged() }); await waitFor(() => expect(answers).toHaveLength(5))
    await settle(4, answer => answer.resolve(overview('Newer still'))); await settle(3, answer => answer.reject(unavailable()))
    expect(area()).toBe('Newer still')
  })
})
