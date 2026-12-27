import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectPulse from '../ProjectPulse'
import { projectsApi } from '../../../api/client'
import type { ProjectBoard, ProjectOverview } from '../../../types/api'
import { fakeProjectStream } from '../../../test/projectStream'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
const space = vi.hoisted(() => ({ type: 'team' }))
vi.mock('../../../api/calendar', () => ({ calendarApi: { list: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', userId: 'user-1', spaces: [{ id: 'space-1', name: 'Mine', type: space.type, role: 'owner' }] }),
}))
vi.mock('../../../api/client', () => ({
  projectsApi: { streamUpdates:vi.fn(()=>new Promise<void>(()=>{})), getMovingCards: vi.fn(), getTasksAhead: vi.fn(), conversations: vi.fn(), updates: vi.fn() },
  inquiryApi: { adoptAdvice: vi.fn() },
}))

const board = {
  project: { id: 'project-1', name: 'Thin branch mapping' },
  columns: [],
  cards: [
    {
      id: 'task-active', title: 'Run the depth repair', status: 'in_progress',
      column_key: 'in_progress', priority: 'normal', risk_level: 'low', due_at: null,
      updated_at: '2026-08-27T00:00:00.000Z', responsible: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
      active_run_count: 1, latest_run_status: 'running', evaluation_recommendation: null,
      blocked_reason: null, completion: { ok: true, missing: [] },
    },
    {
      id: 'task-finished', title: 'Old agent work', status: 'done',
      column_key: 'done', priority: 'normal', risk_level: 'low', due_at: null,
      updated_at: '2026-08-26T00:00:00.000Z', // Still carries the Agent that did it — but it is finished, not moving.
      responsible: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
      active_run_count: 0, latest_run_status: 'succeeded', evaluation_recommendation: null,
      blocked_reason: null, completion: { ok: true, missing: [] },
    },
  ],
  filters: { mine: 0, needs_me: 0, blocked: 0 },
  viewer_user_id: 'user-1',
  viewer_can_write: true,
} as unknown as ProjectBoard

const overview = {
  definition_status: { status: 'initialized', basis: 'published_brief_goal', goal_or_problem: 'Map the branches' },
  attention: [
    { id: 'alert-1', title: 'Health check failed', summary: null, href: '/projects/project-1/operations?alert=alert-1', attention_class: 'gate', severity: 'high', reason: 'operational alert' },
    { id: 'task:task-1', title: 'Ship release', summary: null, href: '/tasks/task-1', attention_class: 'gate', severity: 'normal', reason: 'waiting_for_review' },
  ],
} as unknown as ProjectOverview

function renderPulse(over: ProjectOverview | null = overview) {
  return render(
    <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1']}>
      <Routes>
        <Route
          path="/spaces/:spaceId/projects/:projectId"
          element={<ProjectPulse projectId="project-1" overview={over} canWrite />}
        />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  space.type = 'team'
  vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards: board.cards, more_ahead: false })
  vi.mocked(projectsApi.conversations).mockResolvedValue({ items: [] } as never)
  vi.mocked(projectsApi.getMovingCards).mockResolvedValue({ cards: [board.cards[0]] })
  vi.mocked(projectsApi.updates).mockResolvedValue({
    items: [{
      id: 'event-1', event_kind: 'task.reported', occurred_at: '2026-08-27T09:00:00.000Z',
      actor: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
      summary: 'Repaired the depth estimate', outcome: 'progress',
      task: { id: 'task-active', title: 'Run the depth repair' },
    }],
    next_cursor: null,
    viewer_can_write: true,
  } as never)
})

describe('Project Pulse', () => {
  it('re-reads on a Project event without navigating',async()=>{
    const stream=fakeProjectStream(projectsApi.streamUpdates)
    renderPulse()
    await waitFor(()=>expect(projectsApi.getMovingCards).toHaveBeenCalledTimes(1))
    stream.say('changed')
    await waitFor(()=>expect(projectsApi.getMovingCards).toHaveBeenCalledTimes(2))
  })

  it('points at Files & Code while no Folder is connected, and stops once one is', async () => {
    // The only place a Folder is connected is Files & Code, two clicks away.
    // Do not leave the missing Folder unsaid. An Agent would work in a managed
    // workspace instead of the Project's code. A Folder is optional, so it is a quiet line.
    renderPulse({ ...overview, has_project_folder: false } as unknown as ProjectOverview)
    expect(await screen.findByTestId('pulse-needs-folder')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connect a Folder' }))
      .toHaveAttribute('href', '/spaces/space-1/projects/project-1/files?setup=folder')
    cleanup()
    renderPulse({ ...overview, has_project_folder: true } as unknown as ProjectOverview)
    await screen.findByText('Health check failed')
    expect(screen.queryByTestId('pulse-needs-folder')).not.toBeInTheDocument()
  })

  it('shows every attention item, not just the Task-shaped ones', async () => {
    // The shell renders the same list unfiltered a few pixels away. Two
    // surfaces on one screen disagreeing about whether anything is pending is
    // worse than either alone — and only the Task adapter emits the token
    // reasons an earlier filter matched on.
    renderPulse()
    expect(await screen.findByText('Health check failed')).toBeInTheDocument()
    expect(screen.getByText('Ship release')).toBeInTheDocument()
    expect(screen.queryByText('Nothing is waiting on you.')).not.toBeInTheDocument()
  })

  it('keeps a Task reached from here inside the Project', async () => {
    renderPulse()
    expect(await screen.findByRole('link', { name: 'Ship release' }))
      .toHaveAttribute('href', '/spaces/space-1/projects/project-1/tasks/task-1')
    expect(await screen.findByRole('link', { name: 'Run the depth repair' }))
      .toHaveAttribute('href', '/spaces/space-1/projects/project-1/tasks/task-active')
  })

  it('says on each row why it needs a person, with the waiting decisions first', async () => {
    // ADR 0017 §4: a decision, a spend and a suggestion read differently and
    // are acted on differently, so each row states which it is.
    renderPulse({
      ...overview,
      attention: [
        { id: 'a1', attention_class: 'gate', title: 'Decide the proposal', summary: null, href: '/proposals', severity: 'high' },
        { id: 'a2', attention_class: 'remainder', title: 'Read the earlier 673', summary: null, href: '/projects/project-1/research', severity: 'normal' },
        { id: 'a3', attention_class: 'next_step', source_type: 'inquiry_advice', source_id: 'thread-7', title: 'Split this question', summary: null, href: '/projects/project-1/inquiry', severity: 'normal' },
      ],
    } as ProjectOverview)

    expect(await screen.findByTestId('attention-gate')).toHaveTextContent('Decide the proposal')
    expect(screen.getByTestId('attention-remainder')).toHaveTextContent('Read the earlier 673')
    expect(screen.getByTestId('attention-next_step')).toHaveTextContent('Split this question')
    expect(screen.getByTestId('attention-gate')).toHaveTextContent('Waiting on your decision')
    expect(screen.getByTestId('attention-remainder')).toHaveTextContent('More work available')
    expect(screen.getByTestId('attention-next_step')).toHaveTextContent('Suggested next step')
    expect(screen.queryByRole('button', {name:'Adopt'})).not.toBeInTheDocument()
    expect(screen.queryByTestId('attention-uncertain')).not.toBeInTheDocument()
  })

  it('shows a running Operation, what it is doing, and how far in', async () => {
    // In progress includes Operations. Do not source this panel only from the
    // Task board: an Operation is not a Task, and the panel would say nothing
    // is being worked on while acquisition is running.
    renderPulse({
      ...overview,
      in_progress: [{
        id: 'op-1', project_id: 'project-1', kind: 'research', title: 'Start initial material intake',
        status: 'active', created_at: '2026-08-27T16:00:00.000Z', updated_at: '2026-08-27T20:00:00.000Z',
        progress_json: {
          current_stage: 'screening',
          screening_progress: {
            phase: 'screening_batches', total_items: 873, classified_items: 848,
            total_batches: 88, completed_batches: 85, running_batches: 2, queued_batches: 1,
          },
        },
      }],
    } as ProjectOverview)

    const row = await screen.findByTestId('in-progress-op-1')
    expect(within(row).getByText(/848\/873 materials classified/)).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: 'Start initial material intake' }))
      .toHaveAttribute('href', '/spaces/space-1/projects/project-1/inquiry/records?tab=runs&open=op-1')
    // A bar and a spinner say "something is happening" and nothing else; a
    // stage with no item counts of its own must still say where it is.
    expect(within(row).getByText(/% · step 3\/5/)).toBeInTheDocument()
    expect(screen.queryByText('Nothing is being worked on right now.')).not.toBeInTheDocument()
  })

  it('shows how far along a stage that counts nothing is', async () => {
    // Synthesis has no item counts of its own. The row still says where it is
    // in the pipeline and how far.
    renderPulse({
      ...overview,
      in_progress: [{
        id: 'op-2', project_id: 'project-1', kind: 'research', title: 'Start initial material intake',
        status: 'active', created_at: '2026-08-27T16:00:00.000Z', updated_at: '2026-08-27T22:20:00.000Z',
        progress_json: {
          current_stage: 'synthesis',
          synthesis_progress: { run_status: 'queued', queued_at: '2026-08-27T22:19:40.000Z' },
        },
      }],
    } as ProjectOverview)

    const row = await screen.findByTestId('in-progress-op-2')
    expect(within(row).getByText(/Synthesis queued/)).toBeInTheDocument()
    expect(within(row).getByText(/% · step 4\/5/)).toBeInTheDocument()
  })

  it('does not call finished work "in progress"', async () => {
    renderPulse()
    expect(await screen.findByText('Run the depth repair')).toBeInTheDocument()
    expect(screen.queryByText('Old agent work')).not.toBeInTheDocument()
  })

  it('says it could not load rather than that nothing is happening', async () => {
    // The one surface whose whole job is situational awareness must never
    // report a failed read as an all-clear.
    vi.mocked(projectsApi.getMovingCards).mockRejectedValue(new Error('boom'))
    renderPulse()
    expect(await screen.findByText(/Could not load/)).toBeInTheDocument()
    expect(screen.queryByText('Nothing is being worked on right now.')).not.toBeInTheDocument()
    expect(screen.queryByText('Nobody has reported on this Project yet.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Try again/ })).toBeInTheDocument()
  })

  it('keeps a pending decision on screen when another read fails', async () => {
    vi.mocked(projectsApi.updates).mockRejectedValue(new Error('boom'))
    renderPulse()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load everything')
    expect(screen.getByText('Ship release')).toBeInTheDocument()
    expect(screen.queryByText('Nobody has reported on this Project yet.')).not.toBeInTheDocument()
    vi.mocked(projectsApi.updates).mockResolvedValue({ items: [], next_cursor: null, viewer_can_write: true } as never)
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    expect(await screen.findByText('Nobody has reported on this Project yet.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows the first few and gives the rest with their count', async () => {
    renderPulse({ ...overview, attention: Array.from({ length: 9 }, (_, index) => ({ id: `p-${index}`, attention_class: 'gate', source_type: 'proposal', source_id: `p-${index}`, title: `Change ${index}`, summary: null, href: '/proposals', severity: 'normal' })) } as ProjectOverview)
    expect(await screen.findAllByTestId('attention-gate')).toHaveLength(5)
    const more = screen.getByRole('button', { name: '4 more' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(more)
    expect(screen.getAllByTestId('attention-gate')).toHaveLength(9)
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }))
    expect(screen.getAllByTestId('attention-gate')).toHaveLength(5)
  })

  it('lists one Task once: due work under Coming up, the server’s item under Priorities', async () => {
    const tomorrow = new Date(Date.now() + 86_400_000)
    const mine = { kind: 'user', id: 'user-1', display_name: 'Me' }
    const card = (id: string, title: string, fields = {}) => ({ ...board.cards[0], id, title, responsible: mine, active_run_count: 0, ...fields })
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards: [card('task-1', 'Ship release', { due_at: tomorrow.toISOString() }), card('task-soon', 'Book the room', { due_at: tomorrow.toISOString() }), card('task-mine', 'Write the outline')] } as never)
    vi.mocked(projectsApi.getMovingCards).mockResolvedValue({ cards: [card('task-1', 'Ship release'), card('task-soon', 'Book the room'), card('task-mine', 'Write the outline')] } as never)
    renderPulse({ ...overview, attention: [{ ...overview.attention[1], source_type: 'task', source_id: 'task-1' }] } as ProjectOverview)
    expect(within(await screen.findByTestId('overview-schedule')).getByText('Book the room')).toBeInTheDocument()
    expect(within(screen.getByTestId('overview-continue')).getByText('Write the outline')).toBeInTheDocument()
    expect(screen.getAllByText('Ship release')).toHaveLength(1)
    expect(screen.getAllByText('Book the room')).toHaveLength(1)
    expect(screen.getAllByText('Write the outline')).toHaveLength(1)
    expect(screen.queryByTestId('pulse-in-progress')).not.toBeInTheDocument()
  })

  it('lists no Space Calendar event, whose Project nobody recorded, and keeps the way to the Calendar', async () => {
    const { calendarApi } = await import('../../../api/calendar')
    vi.mocked(calendarApi.list).mockResolvedValue([{ id: 'event-1', title: 'Dentist', schedule: { kind: 'all_day', start_date: '2000-01-01', end_date: '2100-01-01' } }] as never)
    const first = renderPulse()
    await screen.findByText('Repaired the depth estimate')
    // This Space has no Calendar, and nothing in the Project is due: no heading over nothing.
    expect(screen.queryByTestId('overview-schedule')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Open calendar/ })).not.toBeInTheDocument()
    first.unmount()
    for (const type of ['personal', 'household']) {
      space.type = type
      const view = renderPulse()
      const schedule = await screen.findByTestId('overview-schedule')
      expect(schedule).toHaveTextContent('No task in this Project is due in the next seven days.')
      expect(within(schedule).getByRole('link', { name: 'Open calendar' })).toHaveAttribute('href', '/spaces/space-1/calendar')
      view.unmount()
    }
    const tomorrow = new Date(Date.now() + 86_400_000)
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards: [{ ...board.cards[0], id: 'task-real', title: 'Send the survey', active_run_count: 0, due_at: tomorrow.toISOString() }] } as never)
    vi.mocked(projectsApi.getMovingCards).mockResolvedValue({ cards: [] })
    renderPulse()
    const schedule = await screen.findByTestId('overview-schedule')
    expect(within(schedule).getAllByRole('listitem')).toHaveLength(1)
    expect(within(schedule).getByRole('link', { name: /Send the survey/ })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/tasks/task-real')
    expect(within(schedule).getByRole('link', { name: 'Open calendar' })).toBeInTheDocument()
    expect(screen.queryByText('Dentist')).not.toBeInTheDocument()
    expect(calendarApi.list).not.toHaveBeenCalled()
  })

  it('keeps a Task an Agent is running under In progress with its date, whether it is due this week or today', async () => {
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
    const mine = { kind: 'user', id: 'user-1', display_name: 'Me' }
    const cards = [
      { ...board.cards[0], id: 'task-run', title: 'Render the atlas', due_at: inDays(2) },
      { ...board.cards[0], id: 'task-idle', title: 'Book the room', active_run_count: 0, due_at: inDays(2) },
      { ...board.cards[0], id: 'task-today', title: 'Check the links', responsible: mine, due_at: new Date().toISOString() },
    ]
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards } as never)
    vi.mocked(projectsApi.getMovingCards).mockResolvedValue({ cards: cards.map(({ id, title, due_at, responsible, active_run_count }) => ({ id, title, due_at, responsible, active_run_count })) } as never)
    renderPulse({ ...overview, attention: [] } as ProjectOverview)
    const row = within(await screen.findByTestId('pulse-in-progress')).getByRole('listitem')
    expect(row).toHaveTextContent(/^Render the atlas.*Research specialist.*Running.*Due \w{3}, /)
    expect(within(screen.getByTestId('overview-schedule')).getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByTestId('overview-schedule')).toHaveTextContent('Book the room')
    expect(screen.getByTestId('due-today')).toHaveTextContent(/Check the links.*due today.*Running/)
    for (const card of cards) expect(screen.getAllByText(card.title)).toHaveLength(1)
  })

  it('dates an item that needs attention and says it is running from the item alone, whatever else could be read', async () => {
    vi.mocked(projectsApi.getTasksAhead).mockRejectedValue(new Error('boom'))
    renderPulse({ ...overview, attention: [{ ...overview.attention[1], source_type: 'task', source_id: 'task-1', reason: 'overdue', due_at: '2026-08-20T00:00:00.000Z', due_date_only: true, active_run_count: 1 }] } as ProjectOverview)
    await screen.findByRole('alert')
    expect(screen.getByTestId('attention-gate')).toHaveTextContent(/Ship release.*Aug 20.*Running/)
  })

  it('asks for the seven days of whoever is looking, and again when their day changes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date(2026, 11, 24, 23, 59, 30) })
    try {
      const stream = fakeProjectStream(projectsApi.streamUpdates)
      renderPulse()
      await act(() => vi.advanceTimersByTimeAsync(1000))
      stream.say('ready')
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(projectsApi.getTasksAhead).toHaveBeenLastCalledWith('project-1', { first_day: '2026-12-24', last_day: '2026-12-30',
        starts_at: new Date(2026, 11, 24).toISOString(), ends_at: new Date(2026, 11, 31).toISOString() })
      const asked = vi.mocked(projectsApi.getTasksAhead).mock.calls.length
      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(vi.mocked(projectsApi.getTasksAhead).mock.calls.length).toBe(asked + 1)
      expect(projectsApi.getTasksAhead).toHaveBeenLastCalledWith('project-1', expect.objectContaining({ first_day: '2026-12-25', last_day: '2026-12-31', ends_at: new Date(2027, 0, 1).toISOString() }))
    } finally { vi.useRealTimers() }
  })

  it('says so when more is due than it was given, with the way to the rest', async () => {
    const cards = [{ ...board.cards[0], active_run_count: 0, due_at: new Date(Date.now() + 2 * 86_400_000).toISOString() }]
    vi.mocked(projectsApi.getMovingCards).mockResolvedValue({ cards: [] })
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards, more_ahead: true } as never)
    const cut = renderPulse()
    const schedule = within(await screen.findByTestId('overview-schedule'))
    expect(schedule.getByText(/More tasks are due in the next seven days than are listed here/)).toBeVisible()
    expect(schedule.getByRole('link', { name: 'Open the Board' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/board')
    cut.unmount()
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards, more_ahead: false } as never)
    renderPulse()
    expect(await screen.findByTestId('overview-schedule')).not.toHaveTextContent('More tasks are due')
  })

  it('still says a dated Task is running when the moving list could not be read', async () => {
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards: [{ ...board.cards[0], due_at: new Date(Date.now() + 2 * 86_400_000).toISOString() }] } as never)
    vi.mocked(projectsApi.getMovingCards).mockRejectedValue(new Error('boom'))
    renderPulse()
    expect(await screen.findByTestId('overview-schedule')).toHaveTextContent(/Run the depth repair.*Running/)
  })

  it('offers the weekly review in an empty Project, beside one with no updates, and after the updates read failed', async () => {
    const review = () => screen.findByRole('button', { name: 'This week’s review' })
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards: [], more_ahead: false })
    vi.mocked(projectsApi.getMovingCards).mockResolvedValue({ cards: [] })
    vi.mocked(projectsApi.updates).mockResolvedValue({ items: [], next_cursor: null, viewer_can_write: true })
    const empty = renderPulse({ ...overview, attention: [] } as ProjectOverview)
    await screen.findByTestId('overview-empty')
    expect(await review()).toBeInTheDocument()
    empty.unmount()
    const without = renderPulse()
    await screen.findByText('Nobody has reported on this Project yet.')
    expect(await review()).toBeInTheDocument()
    without.unmount()
    vi.mocked(projectsApi.updates).mockRejectedValue(new Error('boom'))
    renderPulse()
    await screen.findByRole('alert')
    expect(await review()).toBeInTheDocument()
  })

  it('picks up the last conversation without joining a Room', async () => {
    vi.mocked(projectsApi.conversations).mockResolvedValue({ items: [
      { id: 'c-old', room_id: 'room-1', title: 'Earlier', last_message_at: '2026-08-01T00:00:00.000Z' },
      { id: 'c-new', room_id: 'room-2', title: 'Where we stopped', last_message_at: '2026-08-27T00:00:00.000Z' },
    ] } as never)
    renderPulse()
    const section = await screen.findByTestId('overview-continue')
    expect(within(section).getByText('Where we stopped')).toBeInTheDocument()
    expect(within(section).getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/rooms?room=room-2&conversation=c-new')
    expect(projectsApi.conversations).toHaveBeenCalledWith('project-1', { limit: 3, enrol: false })
  })

  it('offers a next step while the Project holds nothing', async () => {
    vi.mocked(projectsApi.getTasksAhead).mockResolvedValue({ cards: [], more_ahead: false })
    vi.mocked(projectsApi.getMovingCards).mockResolvedValue({ cards: [] })
    vi.mocked(projectsApi.updates).mockResolvedValue({ items: [], next_cursor: null, viewer_can_write: true })
    renderPulse({ ...overview, attention: [] } as ProjectOverview)
    expect(within(await screen.findByTestId('overview-empty')).getByRole('link', { name: 'Add the first task' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/board')
    // Said once: no "nothing is waiting" or "nobody has reported" beside it.
    expect(screen.queryByText('Nothing is waiting on you.')).not.toBeInTheDocument()
    expect(screen.queryByText('Nobody has reported on this Project yet.')).not.toBeInTheDocument()
  })

  it('asks for only the updates it shows', async () => {
    renderPulse()
    await waitFor(() => expect(projectsApi.updates).toHaveBeenCalledWith('project-1', { limit: 3 }))
  })
})

it('shows only authorized status for withheld research, without inventing a stage or percent',async()=>{
 renderPulse({...overview,in_progress:[{id:'withheld',kind:'research',title:'Research invocation',status:'active',progress_json:{content_withheld:true}}]} as never);
 const row=await screen.findByTestId('in-progress-withheld');expect(within(row).getByText('Research content unavailable · status only')).toBeInTheDocument();expect(within(row).queryByText(/step.*\/5/)).not.toBeInTheDocument();
});
