import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '../../../types/api'
import i18n from '../../../i18n'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: mocked.activeSpaceId, activeSpaceName: 'Team', personalSpaceId: 'personal-1', userId: 'user-1', spaces: mocked.spaces,
    spacesLoading: mocked.spacesLoading, spacesError: mocked.spacesError, reloadSpaces: mocked.reloadSpaces }),
}))

const mocked = vi.hoisted(() => ({
  activeSpaceId: 'team-1' as string | null,
  listTasks: vi.fn(),
  listAll: vi.fn(),
  spaces: [
    { id: 'personal-1', name: 'Mine', type: 'personal', role: 'owner' },
    { id: 'team-1', name: 'Research', type: 'team', role: 'member' },
    { id: 'team-2', name: 'Research', type: 'team', role: 'member' },
  ],
  spacesLoading: false,
  spacesError: null as 'failed' | 'denied' | null,
  reloadSpaces: vi.fn(),
  setStatus:vi.fn(),
  updateTask:vi.fn(),
  createTask: vi.fn(),
  listBoards: vi.fn(),
  listAllBoards: vi.fn(),
  listAgents: vi.fn(),
}))

vi.mock('../../../api/client', () => ({
  allSpacesApi: { list: (list: string, ...rest: unknown[]) => list === 'boards' ? mocked.listAllBoards(...rest) : mocked.listAll(list, ...rest) },
  tasksApi: { list: mocked.listTasks, create: mocked.createTask, update: mocked.updateTask, setStatus: mocked.setStatus },
  boardsApi: { list: mocked.listBoards },
  agentsApi: { list: mocked.listAgents },
}))

import TasksPage from '../TasksPage'
import { ApiRequestError } from '../../../api/transport'

const TASK = {
  id: 'task-1', space_id: 'team-1', board_id: null, title: 'Ship it', description: null,
  task_type: 'build', status: 'open', priority: 'normal', risk_level: 'low', visibility: 'space',
  assigned_user_id: null, assigned_agent_id: null, acceptance_criteria_json: null,
} as unknown as Task

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>
}

function page(path = '/spaces/team-1/tasks') {
  return (
    <MemoryRouter initialEntries={[path]} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <Link to="/spaces/team-2/tasks">Go to team-2</Link>
      <Routes>
        <Route path="/tasks" element={<TasksPage />} />
        <Route path="/spaces/:spaceId/tasks" element={<TasksPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  )
}

function renderPage() {
  return render(page())
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.activeSpaceId = 'team-1'
  mocked.spacesLoading = false
  mocked.spacesError = null
  mocked.listTasks.mockResolvedValue({ items: [TASK] })
  mocked.listBoards.mockImplementation(async (_params: unknown, options?: { spaceId?: string }) => ({
    items: options?.spaceId === 'personal-1'
      ? [{ id: 'board-personal', name: 'Personal board' }]
      : [{ id: 'board-team', name: 'Team board' }],
  }))
  mocked.listAgents.mockImplementation(async (_params: unknown, options?: { spaceId?: string }) => (
    options?.spaceId === 'personal-1'
      ? [{ id: 'agent-personal', name: 'Personal agent' }]
      : [{ id: 'agent-team', name: 'Team agent' }]
  ))
})

describe('TasksPage', () => {
  it('updates a timed due date when the app language changes', async () => {
    const due = new Date('2026-12-08T15:45:00Z')
    const formattedDue = (locale: string) =>
      `Due ${new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(due)}`
    mocked.listTasks.mockResolvedValue({ items: [{ ...TASK, due_at: due.toISOString() }] })
    const originalLanguage = i18n.language
    await i18n.changeLanguage('en')
    try {
      renderPage()
      expect(await screen.findByText(formattedDue('en'))).toBeInTheDocument()
      await act(() => i18n.changeLanguage('zh-CN'))
      expect(screen.getByText(formattedDue('zh-CN'))).toBeInTheDocument()
    } finally {
      await act(() => i18n.changeLanguage(originalLanguage))
    }
  })

  it('opens a Task in the Space that holds it', async () => {
    renderPage()
    fireEvent.click(await screen.findByText('Ship it'))
    expect(await screen.findByTestId('where')).toHaveTextContent('/spaces/team-1/tasks/task-1')
  })

  it('offers only Boards and Agents from the Personal Space a new Task is written to', async () => {
    mocked.createTask.mockResolvedValue({ task_id: 'task-2', space_id: 'personal-1', project_id: null, title: 'Plan launch', status: 'inbox', column_id: null })
    renderPage()
    await screen.findByText('Ship it')
    fireEvent.click(screen.getByRole('button', { name: /New task/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('What needs to be done?'), { target: { value: 'Plan launch' } })

    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'No board' })).toBeInTheDocument())
    fireEvent.click(within(dialog).getByRole('button', { name: 'No board' }))
    expect(within(dialog).queryByRole('option', { name: 'Team board' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('option', { name: 'Personal board' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose later' }))
    expect(within(dialog).queryByRole('option', { name: 'Team agent' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('option', { name: 'Personal agent' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create task' }))

    await waitFor(() => expect(mocked.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Plan launch', board_id: 'board-personal', assigned_agent_id: 'agent-personal' }),
      { spaceId: 'personal-1' },
    ))
    expect(await screen.findByTestId('where')).toHaveTextContent('/spaces/personal-1/tasks/task-2')
  })

  it('uses an explicit core key for quick status and reloads the parent list',async()=>{
    mocked.listTasks.mockResolvedValue({items:[{...TASK,status:'ready'}]})
    mocked.setStatus.mockResolvedValue({status:'succeeded',data:{task_id:'task-1',status:'in_progress'}})
    renderPage()
    fireEvent.click(await screen.findByRole('button',{name:'In progress'}))
    await waitFor(()=>expect(mocked.setStatus).toHaveBeenCalledWith('task-1',{status:'in_progress'},expect.any(String),{spaceId:'team-1'}))
    await waitFor(()=>expect(mocked.listTasks).toHaveBeenCalledTimes(2))
    expect(mocked.updateTask).not.toHaveBeenCalled()
  })

  it('pages through Tasks and applies a status filter from the first page', async () => {
    mocked.listTasks.mockImplementation(async (params: Record<string, string>) => {
      if (params.status === 'done') return { items: [{ ...TASK, title: 'Completed task' }], total: 1 }
      if (params.offset === '50') return { items: [{ ...TASK, title: 'Older task' }], total: 201 }
      return { items: [TASK], total: 201 }
    })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Older task')).toBeInTheDocument()
    expect(mocked.listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ offset: '50' }), expect.objectContaining({ spaceId: 'team-1' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Any' })[0]!)
    fireEvent.click(screen.getByRole('option', { name: 'done' }))
    expect(await screen.findByText('Completed task')).toBeInTheDocument()
    expect(mocked.listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ offset: '0', status: 'done' }), expect.objectContaining({ spaceId: 'team-1' }))
  })

  it('clears the Board filter when switching Spaces', async () => {
    const { rerender } = renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'All boards' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Team board' }))
    await waitFor(() => expect(mocked.listTasks).toHaveBeenLastCalledWith(
      expect.objectContaining({ board_id: 'board-team' }), expect.objectContaining({ spaceId: 'team-1' }),
    ))

    mocked.activeSpaceId = 'team-2'
    await act(async () => { rerender(page()) })
    fireEvent.click(screen.getByRole('link', { name: 'Go to team-2' }))
    expect(await screen.findByRole('button', { name: 'All boards' })).toBeInTheDocument()
    expect(mocked.listTasks).toHaveBeenLastCalledWith({ limit: '50', offset: '0', assigned_to_me: 'true' }, expect.objectContaining({ spaceId: 'team-2' }))
  })

  it('ignores Boards that arrive after switching Spaces', async () => {
    let finishOld!: (result: { items: { id: string; name: string }[] }) => void
    mocked.listBoards
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
      .mockResolvedValueOnce({ items: [{ id: 'board-new', name: 'New board' }] })
    const { rerender } = renderPage()
    await waitFor(() => expect(mocked.listBoards).toHaveBeenCalledTimes(1))

    mocked.activeSpaceId = 'team-2'
    await act(async () => { rerender(page()) })
    fireEvent.click(screen.getByRole('button', { name: 'All boards' }))
    expect(await screen.findByRole('option', { name: 'New board' })).toBeInTheDocument()
    await act(async () => { finishOld({ items: [{ id: 'board-old', name: 'Old board' }] }) })
    expect(screen.getByRole('option', { name: 'New board' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Old board' })).not.toBeInTheDocument()
  })

  it('ignores a slower answer for a filter that is no longer selected', async () => {
    let finishMine!: (page: { items: Task[] }) => void
    mocked.listTasks
      .mockImplementationOnce(() => new Promise(resolve => { finishMine = resolve }))
      .mockResolvedValueOnce({ items: [{ ...TASK, id: 'task-9', title: 'Everyone task' }] })
    renderPage()
    await waitFor(() => expect(mocked.listTasks).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Mine' }))
    expect(await screen.findByText('Everyone task')).toBeInTheDocument()

    await act(async () => { finishMine({ items: [{ ...TASK, title: 'Stale mine task' }] }) })
    expect(screen.queryByText('Stale mine task')).not.toBeInTheDocument()
    expect(screen.getByText('Everyone task')).toBeInTheDocument()
  })

  describe('over all Spaces', () => {
    const spacesOf = (status: 'ok' | 'failed') => [{ space_id: 'personal-1', status: 'ok', total: 1 }, { space_id: 'team-2', status, total: null }]
    /** One answer for the Boards of every Space: each names its own; a Space that failed is only named. */
    const boardsOf = (rows: Record<string, string[]>, failed: string[] = []) => ({
      items: Object.entries(rows).flatMap(([space_id, names]) => names.map((name, index) => ({ id: names.length > 1 ? `${space_id}-${index}` : `board-${space_id}`, name, space_id }))),
      has_more: false, spaces: [...Object.keys(rows).map(space_id => ({ space_id, status: 'ok' })), ...failed.map(space_id => ({ space_id, status: 'failed' }))],
    })
    const everyWork = () => boardsOf({ 'personal-1': ['Work'], 'team-1': ['Work'], 'team-2': ['Work'] })
    beforeEach(() => {
      mocked.activeSpaceId = null
      mocked.listAllBoards.mockImplementation(async () => everyWork())
      mocked.listAll.mockResolvedValue({ items: [
        { ...TASK, id: 'task-a', space_id: 'team-1', title: 'Team one task', status: 'ready' },
        { ...TASK, id: 'task-b', space_id: 'team-2', title: 'Team two task', status: 'ready' },
      ], total: 2, limit: 50, offset: 0, has_more: false, spaces: spacesOf('ok') })
      mocked.setStatus.mockResolvedValue({})
    })

    it('tells two Spaces of one name apart, opens and changes each Task in its own', async () => {
      render(page('/tasks?status=ready&mine=false'))
      const card = (await screen.findByText('Team two task')).closest<HTMLElement>('[class*="cursor-pointer"]')!
      expect(mocked.listAll).toHaveBeenCalledWith('tasks', { limit: '50', offset: '0', status: 'ready' }, expect.anything())
      expect(mocked.listTasks).not.toHaveBeenCalled()
      expect(within(card).getByText('Research · Team Space · am-2')).toBeInTheDocument()
      expect(screen.getByText('Research · Team Space · am-1')).toBeInTheDocument()
      fireEvent.click(within(card).getByRole('button', { name: 'In progress' }))
      await waitFor(() => expect(mocked.setStatus).toHaveBeenCalledWith('task-b', { status: 'in_progress' }, expect.any(String), { spaceId: 'team-2' }))
      fireEvent.click(screen.getByText('Team two task'))
      expect(await screen.findByTestId('where')).toHaveTextContent('/spaces/team-2/tasks/task-b')
    })

    it('reads a Board in the one Space that has it', async () => {
      render(page('/tasks'))
      fireEvent.click(await screen.findByRole('button', { name: 'All boards' }))
      fireEvent.click(await screen.findByRole('option', { name: 'Work · Research · Team Space · am-2' }))
      await waitFor(() => expect(mocked.listTasks).toHaveBeenLastCalledWith(
        expect.objectContaining({ board_id: 'board-team-2' }), expect.objectContaining({ spaceId: 'team-2' })))
      // One read for the Boards of every Space, none per Space.
      expect(mocked.listAllBoards).toHaveBeenCalledTimes(1)
      expect(mocked.listBoards).not.toHaveBeenCalled()
    })

    const openBoards = async () => fireEvent.click(await screen.findByRole('button', { name: 'All boards' }))
    it('offers every Board when there is more than one page of them', async () => {
      const all = boardsOf({ 'team-1': Array.from({ length: 205 }, (_, index) => `Plan ${index}`), 'team-2': ['Plan x'], 'personal-1': ['Plan y'] })
      mocked.listAllBoards.mockImplementation(async ({ limit, offset }: { limit: number; offset: number }) =>
        ({ ...all, items: all.items.slice(offset, offset + limit), has_more: offset + limit < all.items.length }))
      render(page('/tasks'))
      await openBoards()
      expect(await screen.findByRole('option', { name: 'Plan 204 · Research · Team Space · am-1' })).toBeInTheDocument()
      expect(screen.getAllByRole('option', { name: /^Plan / })).toHaveLength(207)
    })

    it('says which Space\'s Boards are missing and reads them again, leaving out a Space that refuses', async () => {
      // The Space that refuses is not named at all.
      mocked.listAllBoards.mockImplementationOnce(async () => boardsOf({ 'personal-1': ['Work'] }, ['team-2']))
        .mockImplementation(async () => boardsOf({ 'personal-1': ['Work'], 'team-2': ['Work'] }))
      render(page('/tasks'))
      const notice = await screen.findByRole('alert')
      expect(notice).toHaveTextContent('Could not read the boards of Research · Team Space · am-2.')
      expect(notice).not.toHaveTextContent('am-1')
      fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
      await openBoards()
      expect(screen.getAllByRole('option', { name: /^Work/ })).toHaveLength(2)
    })

    it('drops the Boards of a Space the person has left, and says a chosen one is unavailable', async () => {
      const all = mocked.spaces
      const view = render(page('/tasks?board=team-1~gone'))
      try {
        fireEvent.click(await screen.findByRole('button', { name: 'Unavailable board' }))
        fireEvent.click(screen.getByRole('option', { name: 'All boards' }))
        const late = new Promise<never>(() => {})
        mocked.listAllBoards.mockReturnValue(late)
        mocked.spaces = all.filter(space => space.id !== 'team-2')
        view.rerender(page('/tasks'))
        await openBoards()
        expect(screen.queryByRole('option', { name: /^Work/ })).not.toBeInTheDocument()
      } finally { mocked.spaces = all }
    })

    it('says which Spaces may have Boards when none could be read, and nothing once it is refused', async () => {
      const all = mocked.spaces
      mocked.spaces = all.filter(space => space.id !== 'personal-1')
      mocked.listAllBoards.mockRejectedValueOnce(new ApiRequestError('Down', 503)).mockRejectedValue(new ApiRequestError('Not a member', 403))
      try {
        render(page('/tasks'))
        const notice = await screen.findByRole('alert')
        for (const id of ['team-1', 'team-2']) expect(notice).toHaveTextContent(id.slice(-4))
        fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }))
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
      } finally { mocked.spaces = all }
    })

    it('waits for the memberships before it reads a Board named in the address', async () => {
      const all = mocked.spaces
      mocked.spaces = []
      mocked.spacesLoading = true
      mocked.listBoards.mockResolvedValue({ items: [{ id: 'board-x', name: 'Work' }] })
      const view = render(page('/tasks?board=team-2~board-x'))
      try {
        expect(await screen.findByRole('button', { name: 'Checking space access…' })).toBeInTheDocument()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        // Memberships that could not be read say nothing about the Board: it can be tried again.
        mocked.spacesLoading = false
        mocked.spacesError = 'failed'
        view.rerender(page('/tasks?board=team-2~board-x'))
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not check your spaces')
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(mocked.reloadSpaces).toHaveBeenCalled()
        expect(mocked.listTasks).not.toHaveBeenCalled()
        mocked.spacesError = null
        mocked.spaces = all
        view.rerender(page('/tasks?board=team-2~board-x'))
        expect(await screen.findByText('Ship it')).toBeInTheDocument()
        expect(mocked.listTasks).toHaveBeenCalledWith(expect.objectContaining({ board_id: 'board-x' }), expect.objectContaining({ spaceId: 'team-2' }))
        expect(mocked.listAll).not.toHaveBeenCalled()
      } finally { mocked.spaces = all }
    })

    it('keeps a chosen Board of a Space the person has left, reads nothing for it, and lists every Task only once it is cleared', async () => {
      const all = mocked.spaces
      let answer!: (page: { items: Task[]; total: number }) => void
      mocked.listTasks.mockImplementation(() => new Promise(resolve => { answer = resolve }))
      const view = render(page('/tasks?board=team-2~board-x'))
      try {
        await waitFor(() => expect(mocked.listTasks).toHaveBeenCalledTimes(1))
        mocked.spaces = all.filter(space => space.id !== 'team-2')
        view.rerender(page('/tasks?board=team-2~board-x'))
        expect(await screen.findByRole('alert')).toHaveTextContent('The chosen board is no longer available to you')
        await act(async () => { answer({ items: [{ ...TASK, title: 'Late task' }], total: 1 }) })
        expect(screen.queryByText('Late task')).not.toBeInTheDocument()
        expect(mocked.listAll).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: 'Unavailable board' }))
        fireEvent.click(screen.getByRole('option', { name: 'All boards' }))
        expect(await screen.findByText('Team one task')).toBeInTheDocument()
        expect(mocked.listAll).toHaveBeenCalledTimes(1)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      } finally { mocked.spaces = all }
    })

    it.each(['team-2~', 'board-x', 'elsewhere~board-x'])('never takes the Board filter %s for none', async board => {
      render(page(`/tasks?board=${board}`))
      expect(await screen.findByRole('alert')).toHaveTextContent('The chosen board is no longer available to you')
      expect(mocked.listAll).not.toHaveBeenCalled()
      expect(mocked.listTasks).not.toHaveBeenCalled()
    })

    it('names the Space that could not be read and tries again', async () => {
      mocked.listAll.mockResolvedValueOnce({ items: [], total: null, limit: 50, offset: 0, has_more: false, spaces: spacesOf('failed') })
      render(page('/tasks'))
      expect(await screen.findByRole('alert')).toHaveTextContent('Research · Team Space · am-2')
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByText('Team two task')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })
})
