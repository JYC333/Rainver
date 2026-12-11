import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TaskWorkTab from '../TaskWorkTab'
import { tasksApi } from '../../../api/client'
import type { TaskWorkView } from '../../../types/api'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ spaceId: 'space-1', userId: 'user-1' }),
}))
vi.mock('../../../api/client', () => ({
  tasksApi: { work: vi.fn() },
}))

function view(overrides: Partial<TaskWorkView> = {}): TaskWorkView {
  return {
    task: {
      id: 'task-1', project_id: 'project-1', title: 'Draft the protocol',
      status: 'waiting_for_review', definition_of_done: null, required_outputs: [],
      completed_at: null,
    },
    responsible: { kind: 'user', id: 'user-1', display_name: 'Test User' },
    completion: { ok: false, missing: ['evaluation'] },
    evaluation: null,
    present_outputs: [],
    links: [],
    events: [],
    runs: [],
    ...overrides,
  } as TaskWorkView
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(tasksApi.work).mockResolvedValue(view() as never)
})

function renderTab() {
  return render(<MemoryRouter><TaskWorkTab taskId="task-1" /></MemoryRouter>)
}

describe('Task work tab', () => {
  it('shows distinct times for responsibility events in the same minute', async () => {
    const actor = { kind: 'user' as const, id: 'user-1', display_name: 'Test User' }
    const events = [1, 59].map(second => ({
      id: String(second),
      event_kind: 'task.responsibility_changed',
      occurred_at: new Date(2026, 11, 8, 15, 45, second).toISOString(),
      data_json: {},
      actor,
    })) as TaskWorkView['events']
    vi.mocked(tasksApi.work).mockResolvedValue(view({ events }) as never)
    renderTab()
    expect(await screen.findByText(/3:45:01 PM/)).toBeInTheDocument()
    expect(screen.getByText(/3:45:59 PM/)).toBeInTheDocument()
  })

  it('shows who is responsible', async () => {
    renderTab()
    expect(await screen.findByText('Responsible')).toBeInTheDocument()
    expect(screen.getByText('Test User')).toBeInTheDocument()
  })

  it('names what is missing before the Task can close', async () => {
    renderTab()
    expect(await screen.findByText(/No evaluation has accepted the result/)).toBeInTheDocument()
  })

  it('keeps the latest Work view when an earlier refresh returns last', async () => {
    let finishOlder!: (value: TaskWorkView) => void
    vi.mocked(tasksApi.work).mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve }))
    const page = render(<MemoryRouter><TaskWorkTab taskId="task-1" refreshToken={0} /></MemoryRouter>)
    page.rerender(<MemoryRouter><TaskWorkTab taskId="task-1" refreshToken={1} /></MemoryRouter>)
    await screen.findByText('Test User')
    await act(async () => finishOlder(view({ responsible: { kind: 'user', id: 'user-2', display_name: 'Previous owner' } })))
    expect(screen.getByText('Test User')).toBeVisible()
    expect(screen.queryByText('Previous owner')).not.toBeInTheDocument()
  })

  it('reloads the Work view when the page asks it to', async () => {
    const view = render(<MemoryRouter><TaskWorkTab taskId="task-1" refreshToken={0} /></MemoryRouter>)
    await waitFor(() => expect(tasksApi.work).toHaveBeenCalledTimes(1))

    view.rerender(<MemoryRouter><TaskWorkTab taskId="task-1" refreshToken={1} /></MemoryRouter>)
    await waitFor(() => expect(tasksApi.work).toHaveBeenCalledTimes(2))
  })
})

it('opens the associated question from the Task parent surface',async()=>{
 vi.mocked(tasksApi.work).mockResolvedValue(view({links:[{entity_type:'inquiry_thread',entity_id:'thread-1',role:'investigates'}]}) as never);
 renderTab();expect(await screen.findByRole('link',{name:'Open question'})).toHaveAttribute('href','/projects/project-1/inquiry?thread=thread-1');
});

it('describes text edits without exposing the internal event kind',async()=>{
 vi.mocked(tasksApi.work).mockResolvedValue(view({events:[{
   id:'edit',event_kind:'task.content_changed',occurred_at:'2026-11-12T10:00:00Z',
   data_json:{fields:['title']},actor:{kind:'agent',id:'agent-1',display_name:'Editor'},
 }]} as never) as never);
 renderTab();
 expect(await screen.findByText('Updated the task title or description')).toBeInTheDocument();
 expect(screen.queryByText('task.content_changed')).toBeNull();
});
