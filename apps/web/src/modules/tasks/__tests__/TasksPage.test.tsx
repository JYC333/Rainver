import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '../../../types/api'
import i18n from '../../../i18n'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: mocked.activeSpaceId, activeSpaceName: 'Team', personalSpaceId: 'personal-1' }),
}))

const mocked = vi.hoisted(() => ({
  activeSpaceId: 'team-1',
  listTasks: vi.fn(),
  setStatus:vi.fn(),
  updateTask:vi.fn(),
  createTask: vi.fn(),
  listBoards: vi.fn(),
  listAgents: vi.fn(),
}))

vi.mock('../../../api/client', () => ({
  tasksApi: { list: mocked.listTasks, create: mocked.createTask, update: mocked.updateTask, setStatus: mocked.setStatus },
  boardsApi: { list: mocked.listBoards },
  agentsApi: { list: mocked.listAgents },
}))

import TasksPage from '../TasksPage'

const TASK = {
  id: 'task-1', space_id: 'team-1', board_id: null, title: 'Ship it', description: null,
  task_type: 'build', status: 'open', priority: 'normal', risk_level: 'low', visibility: 'space',
  assigned_user_id: null, assigned_agent_id: null, acceptance_criteria_json: null,
} as unknown as Task

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>
}

function page() {
  return (
    <MemoryRouter initialEntries={['/spaces/team-1/tasks']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <Routes>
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
    await waitFor(()=>expect(mocked.setStatus).toHaveBeenCalledWith('task-1',{status:'in_progress'},expect.any(String)))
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
    expect(mocked.listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ offset: '50' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Any' })[0]!)
    fireEvent.click(screen.getByRole('option', { name: 'done' }))
    expect(await screen.findByText('Completed task')).toBeInTheDocument()
    expect(mocked.listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ offset: '0', status: 'done' }))
  })

  it('clears the Board filter when switching Spaces', async () => {
    const { rerender } = renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'All boards' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Team board' }))
    await waitFor(() => expect(mocked.listTasks).toHaveBeenLastCalledWith(
      expect.objectContaining({ board_id: 'board-team' }),
    ))

    mocked.activeSpaceId = 'team-2'
    await act(async () => { rerender(page()) })
    expect(screen.getByRole('button', { name: 'All boards' })).toBeInTheDocument()
    expect(mocked.listTasks).toHaveBeenLastCalledWith({ limit: '50', offset: '0', assigned_to_me: 'true' })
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
})
