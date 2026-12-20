import { toast } from 'sonner'
import { ApiRequestError } from '../../../api/transport'
import { clearTabResidue } from '../../../lib/sessionResidue'
import { formatDate } from '../../../i18n/format'
import userEvent from '@testing-library/user-event'
import { artifactsApi } from '../../../api/client'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRuntimeProfileOut, Task } from '../../../types/api'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn(), message: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', activeSpaceName: 'Space One', userId: mocked.userId }),
}))
vi.mock('../../../core/spaceNav', () => ({
  useSpaceNavigate: () => mocked.navigate,
  SpaceLink: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={typeof to === 'string' ? to : '#'}>{children}</a>,
}))
vi.mock('../TaskWorkTab', () => ({
  default: ({ refreshToken }: { refreshToken?: number }) => <div data-testid="task-work-tab">{refreshToken ?? ''}</div>,
}))
vi.mock('../../../components/ContentAccessControl', () => ({ ContentAccessControl: () => null }))
vi.mock('react-router-dom', async orig => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useParams: () => ({ taskId: mocked.taskId, projectId: '' }),
}))

const mocked = vi.hoisted(() => ({
  taskId: 'task-1',
  userId: 'user-1',
  navigate: vi.fn(),
  delete: vi.fn(),
  get: vi.fn(),
  updateCommand: vi.fn(),
  artifacts: vi.fn(),
  proposals: vi.fn(),
  plan: vi.fn(),
  createRun: vi.fn(),
  requestPlan: vi.fn(),
  listRuntimeProfiles: vi.fn(),
}))

vi.mock('../../../api/client', () => ({
  tasksApi: {
    get: mocked.get,
    delete: mocked.delete,
    artifacts: mocked.artifacts,
    proposals: mocked.proposals,
    plan: mocked.plan,
    createRun: mocked.createRun,
    requestPlan: mocked.requestPlan,
    updateCommand: mocked.updateCommand,
  },
  agentsApi: { list: vi.fn(async () => []), listRuntimeProfiles: mocked.listRuntimeProfiles },
  artifactsApi: { export: vi.fn() },
  boardsApi: { list: vi.fn(async () => ({ items: [] })) },
}))

import TaskDetailPage from '../TaskDetailPage'

const TASK = {
  id: 'task-1', space_id: 'space-1', task_role: 'subtask', owner_user_id: 'user-1',
  project_folder_id: null, board_id: null, column_id: null, parent_task_id: null,
  title: 'Ship it', description: null, task_type: 'build', status: 'open',
  priority: 'normal', risk_level: 'low', visibility: 'private', access_level: 'full',
  created_by_user_id: 'user-1', created_by_agent_id: null, assigned_user_id: null,
  assigned_agent_id: 'agent-1', claimed_by_user_id: null, claimed_by_agent_id: null,
  source_activity_id: null, source_run_id: null, source_proposal_id: null, source_artifact_id: null,
  due_at: null, start_after: null, completed_at: null, cancelled_at: null, blocked_reason: null,
  created_at: '', updated_at: '', deleted_at: null,
} as unknown as Task

function profile(overrides: Partial<AgentRuntimeProfileOut>): AgentRuntimeProfileOut {
  return {
    id: 'profile-default', space_id: 'space-1', agent_id: 'agent-1', name: 'Default',
    runtime_key: 'opencode', backend_mode: 'runtime_native', execution_host_id: 'host-server',
    workspace_location_id: null, workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
    model: null, provider_binding: { state: 'unbound', provider_id: null, model: null },
    runtime_config_json: {}, runtime_policy_json: {}, enabled: true, is_default: true,
    created_at: '', updated_at: '',
    ...overrides,
  } as AgentRuntimeProfileOut
}

function renderPage() {
  return render(<MemoryRouter><TaskDetailPage /></MemoryRouter>)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.taskId = 'task-1'
  mocked.userId = 'user-1'
  mocked.get.mockResolvedValue(TASK)
  mocked.artifacts.mockResolvedValue({ items: [] })
  mocked.proposals.mockResolvedValue({ items: [] })
  mocked.plan.mockResolvedValue(null)
  mocked.createRun.mockResolvedValue({ id: 'run-1' })
  mocked.requestPlan.mockResolvedValue({ id: 'run-2' })
})

describe('TaskDetailPage — runtime profile on the default path', () => {
  it('displays a date-only deadline as a calendar date', async () => {
    mocked.get.mockResolvedValue({ ...TASK, due_at: '2026-12-01T00:00:00.000Z', due_date_only: true })
    mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
    renderPage()
    expect(await screen.findByText(`Due ${formatDate('2026-12-01T00:00:00.000Z', { timeZone: 'UTC' })}`)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link for Notes' })).toBeVisible()
  })

  it('discards the previous task when its response arrives after navigation', async () => {
    let finishFirst!: (task: Task) => void
    mocked.get.mockImplementationOnce(() => new Promise<Task>(resolve => { finishFirst = resolve }))
      .mockResolvedValueOnce({ ...TASK, id: 'task-2', title: 'Task two' })
    mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
    const page = renderPage()
    mocked.taskId = 'task-2'
    page.rerender(<MemoryRouter><TaskDetailPage /></MemoryRouter>)
    await screen.findByText('Task two')
    await act(async () => finishFirst(TASK))
    expect(screen.queryByText(TASK.title)).toBeNull()
    expect(screen.getByText('Task two')).toBeVisible()
  })

  it('starts work with no runtime form and no runtime_profile_id when the Agent has one Profile', async () => {
    // The default path needs no runtime form, and the Run must
    // be recorded as a `default` selection rather than an explicit one.
    mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
    renderPage()

    const create = await screen.findByRole('button', { name: 'Start work' })
    await waitFor(() => expect(mocked.listRuntimeProfiles).toHaveBeenCalledWith('agent-1'))
    expect(screen.queryByRole('button', { name: 'Runtime profile' })).toBeNull()
    expect(create).toBeEnabled()

    fireEvent.click(create)
    await waitFor(() => expect(mocked.createRun).toHaveBeenCalledWith('task-1', { mode: 'live', agent_id: 'agent-1' }))
  })

  it('offers the picker and sends an explicit Profile only when a second one is chosen', async () => {
    mocked.listRuntimeProfiles.mockResolvedValue([
      profile({}),
      profile({ id: 'profile-alt', name: 'Alternate', is_default: false, backend_mode: 'model_provider' }),
    ])
    renderPage()

    const picker = await screen.findByRole('button', { name: 'Runtime profile' })
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('option', { name: /Alternate/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }))

    await waitFor(() => expect(mocked.createRun).toHaveBeenCalledWith('task-1', {
      mode: 'live', runtime_profile_id: 'profile-alt', agent_id: 'agent-1',
    }))
  })

  it('shows a Profile load failure as an alert instead of a disabled placeholder', async () => {
    mocked.listRuntimeProfiles.mockRejectedValue(new Error('offline'))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Runtime profiles could not be loaded.')
    // The server still resolves the Agent's default, so the button stays live.
    expect(screen.getByRole('button', { name: 'Start work' })).toBeEnabled()
  })

  it.each(['navigation', 'account switch'])('does not report a late side-load error after %s', async (reason) => {
    const { toast } = await import('sonner')
    let rejectOlder!: (error: Error) => void
    mocked.artifacts.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOlder = reject }))
    mocked.get.mockResolvedValueOnce(TASK)
      .mockResolvedValueOnce({ ...TASK, id: 'task-2', title: 'Task two' })
    mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
    const page = renderPage()
    if (reason === 'navigation') mocked.taskId = 'task-2'
    else mocked.userId = 'user-2'
    page.rerender(<MemoryRouter><TaskDetailPage /></MemoryRouter>)
    await screen.findByText('Task two')
    await act(async () => rejectOlder(new Error('old task read failed')))
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByText('Task two')).toBeVisible()
  })

  it('keeps the Task on screen when one of its side lists fails to load', async () => {
    mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
    mocked.proposals.mockRejectedValue(new Error('proposals unavailable'))
    renderPage()

    expect(await screen.findByText('Ship it')).toBeInTheDocument()
    expect(screen.queryByText('Task not found or not accessible')).not.toBeInTheDocument()
    expect((await import('sonner')).toast.error).toHaveBeenCalledWith('proposals unavailable')
  })

  it('asks the Work view to reload after work is started from the page', async () => {
    mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
    renderPage()

    const create = await screen.findByRole('button', { name: 'Start work' })
    const before = screen.getByTestId('task-work-tab').textContent
    fireEvent.click(create)
    await waitFor(() => expect(mocked.createRun).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId('task-work-tab').textContent).not.toBe(before))
  })
})

 it('deletes only after confirmation and navigates back, while cancellation does nothing',async()=>{
  mocked.delete.mockResolvedValue({status:'succeeded',data:{task_id:'task-1',deleted:true}});
  renderPage();
  fireEvent.click(await screen.findByRole('button',{name:'Delete task'}));
  expect(mocked.delete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
  expect(mocked.delete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Delete task'}));
  const buttons=screen.getAllByRole('button',{name:'Delete task'});
  fireEvent.click(buttons[buttons.length-1]!);
  await waitFor(()=>expect(mocked.delete).toHaveBeenCalledWith('task-1',expect.any(String)));
  expect(mocked.navigate).toHaveBeenCalledWith('/tasks',{replace:true});
 });

it('keeps the Task and confirmation open when deletion is refused',async()=>{
 mocked.delete.mockRejectedValue(new Error('Stop unfinished Runs first'));
 renderPage();
 fireEvent.click(await screen.findByRole('button',{name:'Delete task'}));
 const buttons=screen.getAllByRole('button',{name:'Delete task'});fireEvent.click(buttons[buttons.length-1]!);
 await waitFor(()=>expect(mocked.delete).toHaveBeenCalledWith('task-1',expect.any(String)));
 expect(toast.error).toHaveBeenCalledWith('Stop unfinished Runs first');
 expect(mocked.navigate).not.toHaveBeenCalled();
 expect(screen.getByRole('dialog')).toBeInTheDocument();
});


it('shows the Task without an execution list, execution links or raw identifiers', async () => {
  mocked.get.mockResolvedValue({ ...TASK, source_run_id: 'run-origin-1', project_folder_id: 'folder-raw-1' })
  renderPage()
  await screen.findByText('Ship it')
  expect(screen.queryByRole('tab', { name: /Runs|Executions/ })).not.toBeInTheDocument()
  expect(document.body.textContent).not.toMatch(/\bRuns?\b|run-origin-1|folder-raw-1|task-1|space-1/)
  for (const link of document.querySelectorAll('a[href*="/runs"]')) expect(link).toHaveTextContent('View source work')
})

it('refreshes the Task artifact list after an export returns 404', async () => {
  mocked.artifacts.mockResolvedValue({ items: [{
    id: 'link', artifact: { id: 'artifact', title: 'Linked artifact', artifact_type: 'context_brief' },
  }] })
  vi.mocked(artifactsApi.export).mockRejectedValueOnce(Object.assign(new Error('Artifact not found'), { status: 404 }))
  renderPage()
  await userEvent.click(await screen.findByRole('tab', { name: 'Artifacts' }))
  const exportButton = await screen.findByRole('button', { name: 'Export' })
  const initialReads = mocked.artifacts.mock.calls.length
  mocked.artifacts.mockResolvedValue({ items: [] })
  await userEvent.click(exportButton)
  expect(await screen.findByText('No artifacts linked.')).toBeVisible()
  expect(mocked.artifacts).toHaveBeenCalledTimes(initialReads + 1)
})

it('keeps the refreshed artifacts when an older Task reload finishes later', async () => {
  const linked = { items: [{
    id: 'link', artifact: { id: 'artifact', title: 'Linked artifact', artifact_type: 'context_brief' },
  }] }
  mocked.artifacts.mockResolvedValue(linked)
  mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
  vi.mocked(artifactsApi.export).mockRejectedValueOnce(Object.assign(new Error('Artifact not found'), { status: 404 }))
  renderPage()
  const createRun = await screen.findByRole('button', { name: 'Start work' })
  let finishReload!: () => void
  mocked.plan.mockImplementationOnce(() => new Promise(resolve => { finishReload = () => resolve(null) }))
  fireEvent.click(createRun)
  await waitFor(() => expect(finishReload).toBeDefined())
  mocked.artifacts.mockResolvedValue({ items: [] })
  await userEvent.click(screen.getByRole('tab', { name: 'Artifacts' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Export' }))
  await screen.findByText('No artifacts linked.')
  await act(async () => finishReload())
  expect(screen.getByText('No artifacts linked.')).toBeVisible()
})

it('disables export when the Task artifact is marked unavailable', async () => {
  mocked.artifacts.mockResolvedValue({ items: [{
    id: 'link', artifact: { id: 'artifact', title: 'Linked summary', artifact_type: 'context_brief', exportable: false },
  }] })
  renderPage()
  await userEvent.click(await screen.findByRole('tab', { name: 'Artifacts' }))
  expect(await screen.findByRole('button', { name: 'Export' })).toBeDisabled()
})

it('retries only reads after a contract save succeeds and the detail read fails', async () => {
  mocked.listRuntimeProfiles.mockResolvedValue([profile({})])
  mocked.get.mockResolvedValueOnce(TASK).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({...TASK,title:'Saved contract'})
  renderPage()
  fireEvent.click(await screen.findByRole('button',{name:'Edit contract'}))
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Saved contract'}})
  fireEvent.click(screen.getByRole('button',{name:'Save contract'}))
  const retry = await screen.findByRole('button',{name:'Retry refresh'})
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(retry)
  expect(await screen.findByRole('heading',{name:'Saved contract'})).toBeVisible()
  expect(mocked.updateCommand).toHaveBeenCalledTimes(1)
  expect(mocked.get).toHaveBeenCalledTimes(3)
})

it('keeps a refused contract edit available without starting a refresh', async () => {
  mocked.listRuntimeProfiles.mockResolvedValue([])
  mocked.updateCommand.mockRejectedValueOnce(new Error('Contract update refused'))
  renderPage()
  fireEvent.click(await screen.findByRole('button',{name:'Edit contract'}))
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Draft contract'}})
  fireEvent.click(screen.getByRole('button',{name:'Save contract'}))
  await waitFor(() => expect(screen.getByRole('button',{name:'Save contract'})).toBeEnabled())
  expect(toast.error).toHaveBeenCalledWith('Contract update refused')
  expect(screen.getByLabelText('Title')).toHaveValue('Draft contract')
  expect(mocked.get).toHaveBeenCalledTimes(1)
  expect(mocked.updateCommand).toHaveBeenCalledTimes(1)
})

describe.each(['delete', 'save contract'] as const)('pending Task Detail %s', action => {
  it.each([
    ['unmount', 'success'], ['unmount', 'failure'],
    ['switch', 'success'], ['switch', 'failure'],
    ['mounted', 'account_switched'],
  ])('handles %s before %s settles', async (lifecycle, result) => {
    const command = action === 'delete' ? mocked.delete : mocked.updateCommand
    let succeed!: () => void
    let reject!: (cause: Error) => void
    command.mockImplementationOnce(() => new Promise((resolve, fail) => {
      succeed = () => resolve({status: 'succeeded', data: {task_id: TASK.id, deleted: true}})
      reject = fail
    }))
    mocked.listRuntimeProfiles.mockResolvedValue([])
    const page = renderPage()
    const deleting = action === 'delete'
    fireEvent.click(await screen.findByRole('button', {name: deleting ? 'Delete task' : 'Edit contract'}))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', {name: deleting ? 'Delete task' : 'Save contract'}))
    expect(command).toHaveBeenCalledTimes(1)

    if (lifecycle === 'unmount') page.unmount()
    if (lifecycle === 'switch') clearTabResidue()
    await act(async () => {
      if (result === 'success') succeed()
      else reject(new ApiRequestError('Late refusal', 409, result))
    })
    expect(mocked.navigate).not.toHaveBeenCalled()
    expect(mocked.get).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    if (lifecycle !== 'unmount') expect(dialog).toBeVisible()
  })
})
