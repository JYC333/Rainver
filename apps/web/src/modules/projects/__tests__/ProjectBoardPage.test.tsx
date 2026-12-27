import { toast } from 'sonner'
import { clearTabResidue } from '../../../lib/sessionResidue'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectBoardPage from '../board/ProjectBoardPage'
import { ApiRequestError, projectsApi, tasksApi } from '../../../api/client'
import { blockedCompletion, completionReasonLabel, moveCardStatus } from '../board/completionOverride'
import type { ProjectBoard, ProjectBoardCard } from '../../../types/api'
import { fakeProjectStream } from '../../../test/projectStream'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ spaceId: 'space-1', userId: 'user-1' }),
}))
vi.mock('../../../api/client', async () => {
  const actual = await vi.importActual<typeof import('../../../api/client')>('../../../api/client')
  return {
    ApiRequestError: actual.ApiRequestError,
    projectsApi: { streamUpdates:vi.fn(()=>new Promise<void>(()=>{})), getBoard: vi.fn(), configureBoardCommand: vi.fn() },
    tasksApi: { moveToColumn: vi.fn(), updateCommand: vi.fn(), create: vi.fn(), get: vi.fn(), delete: vi.fn() },
    agentsApi: { list: vi.fn().mockResolvedValue([]) },
  }
})

// A drop is a pointer gesture jsdom cannot produce; the Board's own drop
// handler is captured from the context it hands it to and called directly.
const dnd = vi.hoisted(() => ({ onDragEnd: null as null | ((event: unknown) => void) }))
vi.mock('@dnd-kit/core', async () => {
  const actual = await vi.importActual<typeof import('@dnd-kit/core')>('@dnd-kit/core')
  return {
    ...actual,
    DndContext: (props: Parameters<typeof actual.DndContext>[0]) => {
      dnd.onDragEnd = props.onDragEnd as (event: unknown) => void
      return <actual.DndContext {...props} />
    },
  }
})

function drop(cardId: string, columnKey: string) {
  act(() => dnd.onDragEnd?.({ active: { id: cardId }, over: { id: columnKey } }))
}

function card(overrides: Partial<ProjectBoardCard> & Pick<ProjectBoardCard, 'id' | 'title' | 'status'>): ProjectBoardCard {
  return {
    column_key: overrides.status,
    priority: 'normal',
    risk_level: 'low',
    due_at: null,
    updated_at: '2026-08-27T00:00:00.000Z',
    responsible: { kind: null, id: null, display_name: null },
    active_run_count: 0,
    latest_run_status: null,
    evaluation_recommendation: null,
    blocked_reason: null,
    completion: { ok: true, missing: [] },
    ...overrides,
  }
}

const board: ProjectBoard = {
  columns_revision: 'fixture',
  project: { id: 'project-1', name: 'Thin branch mapping' },
  columns: [
    { key: 'ready', board_id: null, status_key: 'ready', label: 'Ready', wip_limit: null, count: 1 },
    { key: 'in_progress', board_id: null, status_key: 'in_progress', label: 'In Progress', wip_limit: 2, count: 2 },
    { key: 'waiting_for_review', board_id: null, status_key: 'waiting_for_review', label: 'Waiting', wip_limit: null, count: 1 },
    { key: 'done', board_id: null, status_key: 'done', label: 'Done', wip_limit: null, count: 0 },
  ],
  cards: [
    card({ id: 'task-ready', title: 'Draft the protocol', status: 'ready' }),
    card({
      id: 'task-active',
      title: 'Run the depth repair',
      status: 'in_progress',
      responsible: { kind: 'agent', id: 'agent-1', display_name: 'Research specialist' },
      active_run_count: 1,
      completion: { ok: false, missing: ['evaluation'] },
    }),
    // Held up by something else: no lane of its own, drawn where the work sits.
    card({
      id: 'task-blocked',
      title: 'Wait on the vendor',
      status: 'blocked',
      column_key: 'in_progress',
      blocked_reason: 'Waiting for the licence',
      responsible: { kind: 'user', id: 'user-2', display_name: 'Teammate' },
    }),
    card({
      id: 'task-waiting',
      title: 'Decide on the baseline',
      status: 'waiting_for_review',
      responsible: { kind: 'user', id: 'user-1', display_name: 'Owner' },
      completion: { ok: false, missing: ['evaluation', 'required_output:report'] },
    }),
  ],
  viewer_user_id: 'user-1',
  viewer_can_write: true,
  filters: { all: 4, mine: 1, agent_held: 1, needs_me: 1 },
}

function renderBoard() {
  return render(
    <MemoryRouter initialEntries={['/projects/project-1/board']}>
      <Link to="/projects/project-2/board">Other Project</Link>
      <Routes>
        <Route path="/projects/:projectId/board" element={<ProjectBoardPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  fakeProjectStream(projectsApi.streamUpdates)
  vi.mocked(projectsApi.getBoard).mockResolvedValue(board)
  vi.mocked(tasksApi.delete).mockResolvedValue({status:'succeeded',data:{}} as never)
  vi.mocked(tasksApi.moveToColumn).mockResolvedValue({status:'succeeded',data:{}} as never)
})

it.each([false, true])('handles a quiet refresh failure ahead of the initial read (access refused: %s)', async refused => {
  let finishInitial!: (value: ProjectBoard) => void
  vi.mocked(projectsApi.getBoard)
    .mockImplementationOnce(() => new Promise(resolve => { finishInitial = resolve }))
    .mockRejectedValueOnce(refused ? new ApiRequestError('Not allowed', 403) : new Error('temporary network failure'))
  renderBoard()
  fireEvent.focus(window)
  await waitFor(() => expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
  await act(async () => finishInitial(board))
  if (refused) {
    expect(screen.queryByText('Draft the protocol')).not.toBeInTheDocument()
    expect(screen.getByText('Board unavailable')).toBeVisible()
  } else {
    expect(screen.getByText('Draft the protocol')).toBeVisible()
  }
})

it('blocks column changes while a card move is pending', async () => {
  let finishMove!: () => void
  vi.mocked(tasksApi.moveToColumn).mockImplementationOnce(() =>
    new Promise(resolve => { finishMove = () => resolve({ status: 'succeeded', data: {} } as never) }))
  renderBoard()
  await screen.findByTestId('board-card-task-ready')
  drop('task-ready', 'in_progress')
  act(() => dnd.onDragEnd?.({ active: { id: 'ready', data: { current: { type: 'column', key: 'ready' } } }, over: { id: 'done' } }))
  fireEvent.click(screen.getByRole('button', { name: 'Rename column Ready' }))
  fireEvent.change(screen.getByLabelText('Column name'), { target: { value: 'Backlog' } })
  fireEvent.blur(screen.getByLabelText('Column name'))
  expect(projectsApi.configureBoardCommand).not.toHaveBeenCalled()
  await act(async () => finishMove())
})

it('protects a pending card move from older reads and duplicate drags', async () => {
  let finishOlder!: (value: ProjectBoard) => void
  let finishMove!: () => void
  vi.mocked(projectsApi.getBoard)
    .mockResolvedValueOnce(board)
    .mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve }))
    .mockRejectedValueOnce(new Error('temporary network failure'))
  vi.mocked(tasksApi.moveToColumn).mockImplementationOnce(() =>
    new Promise(resolve => { finishMove = () => resolve({ status: 'succeeded', data: {} } as never) }))
  renderBoard()
  await screen.findByTestId('board-card-task-ready')
  fireEvent.focus(window)
  await waitFor(() => expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
  drop('task-ready', 'in_progress')
  drop('task-ready', 'waiting_for_review')
  expect(tasksApi.moveToColumn).toHaveBeenCalledTimes(1)
  await act(async () => finishOlder(board))
  const expectMoved = () => expect(screen.getByTestId('board-column-in_progress'))
    .toContainElement(screen.getByTestId('board-card-task-ready'))
  expectMoved()
  await act(async () => finishMove())
  await waitFor(() => expect(projectsApi.getBoard).toHaveBeenCalledTimes(3))
  expectMoved()
})

it('does not undo a committed move with a read started before the write', async () => {
  let finishOlder!: (value: ProjectBoard) => void
  vi.mocked(projectsApi.getBoard)
    .mockResolvedValueOnce(board)
    .mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve }))
    .mockRejectedValueOnce(new Error('temporary network failure'))
  renderBoard()
  await screen.findByTestId('board-card-task-ready')
  fireEvent.focus(window)
  await waitFor(() => expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
  drop('task-ready', 'in_progress')
  await waitFor(() => expect(projectsApi.getBoard).toHaveBeenCalledTimes(3))
  await act(async () => finishOlder(board))
  expect(screen.getByTestId('board-column-in_progress')).toContainElement(screen.getByTestId('board-card-task-ready'))
})

it('keeps a newer live Board read when the initial response arrives last', async () => {
  let finishInitial!: (value: ProjectBoard) => void
  vi.mocked(projectsApi.getBoard)
    .mockImplementationOnce(() => new Promise(resolve => { finishInitial = resolve }))
    .mockResolvedValueOnce({ ...board, cards: [{ ...board.cards[0]!, title: 'Updated protocol' }] })
  renderBoard()
  fireEvent.focus(window)
  expect(await screen.findByText('Updated protocol')).toBeVisible()
  await act(async () => finishInitial(board))
  expect(screen.getByText('Updated protocol')).toBeVisible()
  expect(screen.queryByText('Draft the protocol')).not.toBeInTheDocument()
})


describe('Project Board', () => {
  it('re-reads the Board on a Project event and foreground return without a skeleton',async()=>{
    const stream=fakeProjectStream(projectsApi.streamUpdates,{ready:true})
    renderBoard()
    await waitFor(()=>expect(screen.getByText('Run the depth repair')).toBeInTheDocument())
    expect(projectsApi.getBoard).toHaveBeenCalledTimes(1)
    stream.say('changed')
    await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
    expect(screen.getByText('Run the depth repair')).toBeInTheDocument()
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenCalledTimes(3))
  })

  it('renders one lane per column with its cards and status meanings', async () => {
    renderBoard()

    expect(await screen.findByText('Draft the protocol')).toBeInTheDocument()
    for (const label of ['Ready', 'In Progress', 'Waiting', 'Done']) {
      expect(screen.getByRole('button',{name:`Rename column ${label}`})).toBeInTheDocument()
    }
    // The stage label comes from the server in the Project's own Mode; the
    // Board never maps stage keys to words itself.
    expect(screen.queryByText('Investigate')).toBeNull()
    expect(screen.getByText('Research specialist')).toBeInTheDocument()
    expect(screen.getByTestId('board-column-waiting_for_review')).toContainElement(
      screen.getByTestId('board-card-task-waiting'),
    )
  })

  it('makes the whole card the drag surface, without making it a button', async () => {
    renderBoard()
    const card = await screen.findByTestId('board-card-task-waiting')
    // Reaching for a four-pixel grip is not how a board is used, so the card
    // itself takes the pointer. It must not become a focusable control in the
    // process — it holds the title link, and a button wrapping a link is not a
    // structure a keyboard or a screen reader can work with.
    expect(card).toHaveAttribute('data-testid')
    expect(card.tagName).toBe('DIV')
    expect(card).not.toHaveAttribute('role', 'button')
    expect(card).not.toHaveAttribute('tabindex')
    // The keyboard target stays its own control, and keeps the drag attributes.
    const handle = screen.getByTestId('board-card-handle-task-waiting')
    expect(handle.tagName).toBe('BUTTON')
    expect(card).toContainElement(handle)
  })

  it('shows the WIP limit without preventing anything', async () => {
    renderBoard()
    // The limit is information. Refusing a move because of it would override a
    // person's judgement about their own work.
    // Two cards sit in In Progress against a limit of 2 — one of them the
    // blocked card, drawn there rather than nowhere.
    expect(await screen.findByText('2 / 2')).toBeInTheDocument()
  })

  it('keeps the full lane WIP warning when the filter hides its cards', async () => {
    const columns = board.columns.map(column => column.key === 'in_progress' ? {...column, wip_limit: 1} : column)
    vi.mocked(projectsApi.getBoard).mockResolvedValueOnce({...board, columns})
    renderBoard()
    fireEvent.click(await screen.findByRole('button', { name: /Mine/ }))
    const lane = within(screen.getByTestId('board-column-in_progress'))
    expect(lane.queryAllByTestId(/^board-card-/)).toHaveLength(0)
    expect(lane.getByText('2 / 1')).toHaveClass('text-destructive')
  })

  it('keeps Needs me membership and count together after a saved move fails to refresh', async () => {
    vi.mocked(projectsApi.getBoard).mockResolvedValueOnce(board).mockRejectedValueOnce(new Error('offline'))
    renderBoard()
    fireEvent.click(await screen.findByRole('button', {name: /Needs me.*1/}))
    drop('task-waiting', 'ready')
    await screen.findByRole('button', {name: 'Retry refresh'})
    expect(screen.getByRole('button', {name: /Needs me.*0/})).toBeVisible()
    expect(screen.queryByText('Decide on the baseline')).toBeNull()
    fireEvent.click(screen.getByRole('button', {name: /Mine.*1/}))
    expect(within(screen.getByTestId('board-column-ready')).getByText('Decide on the baseline')).toBeVisible()
    expect(tasksApi.moveToColumn).toHaveBeenCalledTimes(1)
  })

  it('narrows to the cards a filter names, with the server counts', async () => {
    renderBoard()
    fireEvent.click(await screen.findByRole('button', { name: /Agent working/ }))

    expect(screen.getByText('Run the depth repair')).toBeInTheDocument()
    expect(screen.queryByText('Draft the protocol')).not.toBeInTheDocument()
  })

  it('scopes Mine to the viewer the server named, not to anyone with a name', async () => {
    renderBoard()
    fireEvent.click(await screen.findByRole('button', { name: /Mine/ }))

    // Two cards are held by a person; only one is held by this person, and the
    // badge already said so.
    expect(screen.getByText('Decide on the baseline')).toBeInTheDocument()
    expect(screen.queryByText('Wait on the vendor')).not.toBeInTheDocument()
  })

  it('draws a blocked card in the lane its work sits in, wearing the overlay', async () => {
    renderBoard()
    // `blocked` is not a column, so without a lane assignment the card would be
    // fetched, counted, and drawn nowhere — invisible and undraggable.
    const blocked = await screen.findByTestId('board-card-task-blocked')
    expect(screen.getByTestId('board-column-in_progress')).toContainElement(blocked)
    expect(screen.getByText('Waiting for the licence')).toBeInTheDocument()
  })

  it('leaves a blocked card blocked when it is dropped back into its own lane', async () => {
    renderBoard()
    await screen.findByTestId('board-card-task-blocked')
    drop('task-blocked', 'in_progress')
    await act(() => Promise.resolve())
    expect(tasksApi.moveToColumn).not.toHaveBeenCalled()
  })

  it('puts a refused blocked card back still blocked', async () => {
    vi.mocked(tasksApi.moveToColumn).mockRejectedValue(new ApiRequestError('Not allowed', 409))
    renderBoard()
    await screen.findByTestId('board-card-task-blocked')
    drop('task-blocked', 'done')
    await waitFor(() => expect(tasksApi.moveToColumn).toHaveBeenCalledWith('task-blocked', {column_key:'done',columns_revision:'fixture'},expect.any(String)))

    await waitFor(() => expect(screen.getByTestId('board-column-in_progress')).toContainElement(screen.getByTestId('board-card-task-blocked')))
    expect(screen.getByText('Waiting for the licence')).toBeInTheDocument()
  })

  it('treats a refusal that names nothing as an ordinary error', () => {
    // An empty dialog whose only button re-fails is worse than a message.
    expect(blockedCompletion(new ApiRequestError('x', 422, 'completion_requirements_unmet', {}))).toBeNull()
  })

  it('does not send an empty acknowledgement as an override', async () => {
    vi.mocked(tasksApi.moveToColumn).mockResolvedValue({status:'succeeded',data:{}} as never)
    await moveCardStatus('task-waiting',{column_key:'done',columns_revision:'fixture'},'move-key',[])
    expect(tasksApi.moveToColumn).toHaveBeenCalledWith('task-waiting',{column_key:'done',columns_revision:'fixture'},'move-key')
  })

  it('reads a refused close as the requirements it is missing', () => {
    // The dialog is driven by this mapping, and drag-and-drop is a pointer
    // gesture jsdom cannot produce — so the refusal path is exercised where it
    // actually lives rather than through a simulated drop that proves nothing.
    const refusal = new ApiRequestError(
      'Task completion requirements are not met',
      422,
      'completion_requirements_unmet',
      { code: 'completion_requirements_unmet', missing: ['evaluation', 'required_output:report'] },
    )
    expect(blockedCompletion(refusal)).toEqual(['evaluation', 'required_output:report'])
    expect(blockedCompletion(new ApiRequestError('Task not found', 404))).toBeNull()
    expect(blockedCompletion(new Error('network'))).toBeNull()
  })

  it('acknowledges exactly the reasons it was refused for', async () => {
    vi.mocked(tasksApi.moveToColumn).mockResolvedValue({status:'succeeded',data:{}} as never)
    await moveCardStatus('task-waiting',{column_key:'done',columns_revision:'fixture'},'move-key',['evaluation', 'required_output:report'])
    // A bare force flag would record that it closed and lose what was skipped.
    expect(tasksApi.moveToColumn).toHaveBeenCalledWith('task-waiting', {
      column_key:'done',columns_revision:'fixture',
      override_completion: { acknowledged: ['evaluation', 'required_output:report'] },
    },'move-key')
  })

  it('words each refusal reason for a person', () => {
    expect(completionReasonLabel('evaluation')).toMatch(/evaluation/i)
    expect(completionReasonLabel('required_output:report')).toContain('report')
  })

  it('creates a Task here, in the Project', async () => {
    // A Task is created on the Board, in the Project. Do not send the person
    // to the cross-Project Tasks list for that.
    vi.mocked(tasksApi.create).mockResolvedValue({ id: 'task-new' } as never)
    renderBoard()
    fireEvent.click(await screen.findByRole('button', { name: 'New Task' }))
    fireEvent.change(await screen.findByLabelText('What needs to be done?'), { target: { value: 'Write the summary' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }))
    await waitFor(() => expect(tasksApi.create).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Write the summary', project_id: 'project-1', board_column: { column_key: 'ready', columns_revision: 'fixture' } }),
    ))
    await waitFor(() => expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
  })

  it('offers a viewer no New Task', async () => {
    vi.mocked(projectsApi.getBoard).mockResolvedValue({ ...board, viewer_can_write: false })
    renderBoard()
    expect(await screen.findByText('Draft the protocol')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New Task' })).not.toBeInTheDocument()
  })

  it('gives a writer a keyboard-reachable handle and a viewer none', async () => {
    renderBoard()
    // The handle is a real button, so a keyboard has something to focus: Space
    // picks the card up, arrows change lane, Space drops it. It is separate
    // from the title link, so the card is not a "button" with a link inside.
    const handle = await screen.findByRole('button', { name: 'Actions for Draft the protocol' })
    expect(handle).toHaveAttribute('aria-roledescription', 'draggable')
    expect(screen.getByRole('link', { name: 'Draft the protocol' })).toBeInTheDocument()
  })

  it('shows a viewer the Board without any way to move a card', async () => {
    vi.mocked(projectsApi.getBoard).mockResolvedValue({ ...board, viewer_can_write: false })
    renderBoard()
    expect(await screen.findByText('Draft the protocol')).toBeInTheDocument()
    // A viewer is offered no drag. Do not let them drag a card to Done and
    // answer 403 after the drop.
    expect(screen.queryByRole('button', { name: /^Move / })).not.toBeInTheDocument()
  })

  it('opens the same actions from the grip and the card context menu', async () => {
    renderBoard()
    const handle=await screen.findByRole('button',{name:'Actions for Draft the protocol'})
    fireEvent.click(handle)
    expect(await screen.findByRole('menuitem',{name:'Edit task'})).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('menu'),{key:'Escape'})
    fireEvent.contextMenu(screen.getByTestId('board-card-task-ready'))
    fireEvent.click(await screen.findByRole('menuitem',{name:'Delete task'}))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Its records are retained')
    fireEvent.click(screen.getByRole('button',{name:'Delete task'}))
    await waitFor(()=>expect(tasksApi.delete).toHaveBeenCalledWith('task-ready',expect.any(String)))
  })

  it.each(['account_switched', 'read_failed'])('handles a delayed %s when opening the Task editor', async code => {
    let reject!: (error: Error) => void
    vi.mocked(tasksApi.get).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    renderBoard()
    fireEvent.contextMenu(await screen.findByTestId('board-card-task-ready'))
    fireEvent.click(await screen.findByRole('menuitem', {name: 'Edit task'}))
    expect(tasksApi.get).toHaveBeenCalledWith('task-ready')
    await act(async () => reject(new ApiRequestError('Task read refused', 409, code)))
    if (code === 'account_switched') expect(screen.queryByRole('alert')).toBeNull()
    else expect(screen.getByRole('alert')).toHaveTextContent('Task read refused')
  })

  it('edits a Task in place and preserves it when the API refuses deletion', async () => {
    vi.mocked(tasksApi.get).mockResolvedValue({title:'Draft the protocol',description:'Original'} as Awaited<ReturnType<typeof tasksApi.get>>)
    renderBoard()
    fireEvent.contextMenu(await screen.findByTestId('board-card-task-ready'))
    fireEvent.click(await screen.findByRole('menuitem',{name:'Edit task'}))
    await waitFor(()=>expect(screen.getByLabelText('Title')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Revised title'}})
    fireEvent.click(screen.getByRole('button',{name:'Save'}))
    await waitFor(()=>expect(tasksApi.updateCommand).toHaveBeenCalledWith('task-ready',{title:'Revised title',description:'Original'}))
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    vi.mocked(tasksApi.delete).mockRejectedValueOnce(new Error('Stop unfinished Runs first'))
    fireEvent.contextMenu(screen.getByTestId('board-card-task-ready'))
    fireEvent.click(await screen.findByRole('menuitem',{name:'Delete task'}))
    fireEvent.click(screen.getByRole('button',{name:'Delete task'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('Stop unfinished Runs first')
    expect(screen.getByTestId('board-card-task-ready')).toBeInTheDocument()
  })

  it('automatically saves a changed column name on blur without Save or Cancel controls', async () => {
    const renamed={...board,columns:board.columns.map(c=>c.key==='ready'?{...c,label:'Backlog'}:c)}
    vi.mocked(projectsApi.getBoard).mockResolvedValueOnce(board).mockResolvedValue(renamed)
    renderBoard()
    fireEvent.click(await screen.findByRole('button',{name:'Rename column Ready'}))
    expect(screen.queryByRole('button',{name:'Save'})).not.toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'Cancel'})).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Column name'),{target:{value:'Backlog'}})
    fireEvent.blur(screen.getByLabelText('Column name'))
    expect(await screen.findByRole('button',{name:'Rename column Backlog'})).toBeInTheDocument()
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1)
    expect(vi.mocked(projectsApi.configureBoardCommand).mock.calls[0]![1]).toMatchObject({revision:'fixture',columns:[{key:'ready',label:'Backlog'},{key:'in_progress'},{key:'waiting_for_review'},{key:'done'}]})
  })

  it('does not save unchanged or empty column names, or a cancelled edit', async () => {
    renderBoard()
    const button=await screen.findByRole('button',{name:'Rename column Ready'})
    fireEvent.click(button)
    fireEvent.blur(screen.getByLabelText('Column name'))
    fireEvent.click(screen.getByRole('button',{name:'Rename column Ready'}))
    fireEvent.change(screen.getByLabelText('Column name'),{target:{value:'   '}})
    fireEvent.blur(screen.getByLabelText('Column name'))
    fireEvent.click(screen.getByRole('button',{name:'Rename column Ready'}))
    fireEvent.change(screen.getByLabelText('Column name'),{target:{value:'Unsaved'}})
    fireEvent.keyDown(screen.getByLabelText('Column name'),{key:'Escape'})
    expect(screen.getByRole('button',{name:'Rename column Ready'})).toBeInTheDocument()
    expect(projectsApi.configureBoardCommand).not.toHaveBeenCalled()
  })

  it('keeps a refused automatic rename for retry instead of losing the edit', async () => {
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(new Error('Board changed'))
    renderBoard()
    fireEvent.click(await screen.findByRole('button',{name:'Rename column Ready'}))
    fireEvent.change(screen.getByLabelText('Column name'),{target:{value:'Backlog'}})
    fireEvent.blur(screen.getByLabelText('Column name'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Board changed')
    expect(screen.getByLabelText('Column name')).toHaveValue('Backlog')
    fireEvent.focus(screen.getByLabelText('Column name'))
    fireEvent.blur(screen.getByLabelText('Column name'))
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(2))
  })

  it('shows each column meaning and confirms edits to existing state mappings', async () => {
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(new Error('Completion requirements unmet'))
    renderBoard()
    fireEvent.click(await screen.findByRole('button',{name:'Status meaning for Ready'}))
    fireEvent.click(screen.getByRole('option',{name:'Done'}))
    const dialog=screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Current Tasks in this column will move')
    fireEvent.click(within(dialog).getByRole('button',{name:'Save'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('Completion requirements unmet')
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledWith('project-1',expect.objectContaining({columns:expect.arrayContaining([expect.objectContaining({key:'ready',status_key:'done'})])}),expect.any(String))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('adds from the column header and deletes with an explicit task destination', async () => {
    renderBoard()
    fireEvent.keyDown(await screen.findByRole('button',{name:'Column actions for Ready'}),{key:'Enter'})
    fireEvent.click(await screen.findByRole('menuitem',{name:'Add column to the right'}))
    const form=screen.getByRole('form',{name:'Add column'})
    fireEvent.change(within(form).getByLabelText('Column name'),{target:{value:'Design'}})
    fireEvent.click(within(form).getByRole('button',{name:'Add column'}))
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1))
    const creation=vi.mocked(projectsApi.configureBoardCommand).mock.calls[0]![1] as {columns:{label:string}[]}
    expect(creation.columns.map(c=>c.label)).toEqual(['Ready','Design','In Progress','Waiting','Done'])
    await waitFor(()=>expect(screen.queryByRole('form',{name:'Add column'})).not.toBeInTheDocument())
    fireEvent.keyDown(screen.getByRole('button',{name:'Column actions for In Progress'}),{key:'Enter'})
    fireEvent.click(await screen.findByRole('menuitem',{name:'Delete column'}))
    const dialog=screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button',{name:'Move tasks to'}))
    fireEvent.click(screen.getByRole('option',{name:'Ready'}))
    fireEvent.click(within(dialog).getByRole('button',{name:'Delete column'}))
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(2))
    expect(vi.mocked(projectsApi.configureBoardCommand).mock.calls[1]![1]).toMatchObject({moves:{in_progress:'ready'}})
  })

  const changeMeaning=(column:string,to:string)=>{
    fireEvent.click(screen.getByRole('button',{name:`Status meaning for ${column}`}))
    fireEvent.click(screen.getByRole('option',{name:to}))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Save'}))
  }
  const deferredRead=()=>{
    let settle!:{resolve:(value:ProjectBoard)=>void;reject:(error:unknown)=>void}
    vi.mocked(projectsApi.getBoard).mockImplementationOnce(()=>new Promise((resolve,reject)=>{settle={resolve,reject}}))
    return ()=>settle
  }

  it('sends nothing against the old columns between a saved column change and the read of the new ones', async () => {
    renderBoard()
    await screen.findByText('Draft the protocol')
    const read=deferredRead()
    changeMeaning('In Progress','Blocked')
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(projectsApi.getBoard).toHaveBeenCalledTimes(2)
    // Saved, but the Board still draws the revision that save replaced.
    for(const name of ['Status meaning for Ready','Column actions for Ready','Rename column Ready','Move column Ready','New Task in Ready','New Task'])expect(screen.getByRole('button',{name})).toBeDisabled()
    act(()=>dnd.onDragEnd?.({active:{id:'column:ready',data:{current:{type:'column',key:'ready'}}},over:{id:'done'}}))
    drop('task-ready','in_progress')
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1)
    expect(tasksApi.moveToColumn).not.toHaveBeenCalled()
    await act(async()=>read().resolve({...board,columns_revision:'second'}))
    changeMeaning('Ready','Inbox')
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(2))
    expect(vi.mocked(projectsApi.configureBoardCommand).mock.calls.map(call=>(call[1] as {revision:string}).revision)).toEqual(['fixture','second'])
  })

  it('does not take a read sent before a refused creation for the new columns', async () => {
    renderBoard()
    await screen.findByText('Draft the protocol')
    fireEvent.click(screen.getByRole('button',{name:'New Task in Ready'}))
    fireEvent.change(screen.getByLabelText('What needs to be done?'),{target:{value:'Synthetic task'}})
    const earlier=deferredRead()
    fireEvent.focus(window)
    await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
    const later=deferredRead()
    vi.mocked(tasksApi.create).mockRejectedValueOnce(new ApiRequestError('Board columns changed',409))
    fireEvent.click(screen.getByRole('button',{name:'Create Task'}))
    await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenCalledTimes(3))
    const meaning=()=>screen.getByRole('button',{name:'Status meaning for Ready',hidden:true})
    await act(async()=>earlier().resolve(board))
    expect(meaning()).toBeDisabled()
    await act(async()=>later().resolve({...board,columns_revision:'second'}))
    expect(meaning()).toBeEnabled()
  })

  it('offers a retry when the new columns cannot be read, and is usable again after it', async () => {
    renderBoard()
    await screen.findByText('Draft the protocol')
    vi.mocked(projectsApi.getBoard).mockRejectedValueOnce(new Error('offline'))
    changeMeaning('Ready','Inbox')
    expect(await screen.findByRole('alert')).toHaveTextContent('Changes saved.')
    expect(screen.getByRole('button',{name:'Status meaning for Ready'})).toBeDisabled()
    vi.mocked(projectsApi.getBoard).mockResolvedValueOnce({...board,columns_revision:'second'})
    fireEvent.click(screen.getByRole('button',{name:'Retry refresh'}))
    await waitFor(()=>expect(screen.getByRole('button',{name:'Status meaning for Ready'})).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('reads the Board again after a refused revision, and its dialog can be left while that read fails', async () => {
    renderBoard()
    await screen.findByText('Draft the protocol')
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(new ApiRequestError('The Board changed',409))
    const read=deferredRead()
    changeMeaning('Ready','Inbox')
    const dialog=screen.getByRole('dialog')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The Board changed')
    expect(within(dialog).getByRole('button',{name:'Save'})).toBeDisabled()
    await act(async()=>read().reject(new Error('offline')))
    fireEvent.click(within(dialog).getByRole('button',{name:'Cancel'}))
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('alert')).toHaveTextContent('The Board changed elsewhere.')
    expect(screen.getByRole('button',{name:'Status meaning for Ready'})).toBeDisabled()
    // The Board may have become read-only since: the read decides, and nothing stays locked behind it.
    vi.mocked(projectsApi.getBoard).mockResolvedValueOnce({...board,columns_revision:'second',viewer_can_write:false})
    fireEvent.click(screen.getByRole('button',{name:'Retry refresh'}))
    await waitFor(()=>expect(screen.queryByRole('button',{name:'Status meaning for Ready'})).not.toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1)
  })

  const conflict=()=>new ApiRequestError('Board columns changed',409)
  const submitTask=()=>fireEvent.submit(screen.getByLabelText('What needs to be done?').closest('form')!)
  const pick=(label:string,option:string)=>{
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:label}))
    fireEvent.click(screen.getByRole('option',{name:option}))
  }
  /** Leaves the create dialog open on a creation the server refused, with the read that follows it still held. */
  const refusedCreation=async()=>{
    renderBoard()
    fireEvent.click(await screen.findByRole('button',{name:'New Task in In Progress'}))
    fireEvent.change(screen.getByLabelText('What needs to be done?'),{target:{value:'Synthetic task'}})
    const read=deferredRead()
    vi.mocked(tasksApi.create).mockRejectedValueOnce(conflict())
    submitTask()
    await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
    await waitFor(()=>expect(screen.getByRole('button',{name:'Create Task'})).toBeEnabled())
    return read
  }
  const settle=()=>act(async()=>{await Promise.resolve()})
  const expectDraft=()=>expect(screen.getByLabelText('What needs to be done?')).toHaveValue('Synthetic task')

  it('sends a refused creation again only to a column chosen from the ones read since', async () => {
    vi.mocked(tasksApi.create).mockResolvedValue({id:'task-new'} as never)
    const read=await refusedCreation()
    // Not while the new columns are on their way.
    submitTask()
    await settle()
    expect(toast.error).toHaveBeenLastCalledWith('The columns are being updated. Try again in a moment.')
    expect(tasksApi.create).toHaveBeenCalledTimes(1)
    await act(async()=>read().resolve({...board,columns_revision:'second'}))
    // Nor to the old choice once they are here, though a column of that name is still among them.
    submitTask()
    await settle()
    expect(toast.error).toHaveBeenLastCalledWith('The columns have changed. Choose again to continue.')
    expect(tasksApi.create).toHaveBeenCalledTimes(1)
    expectDraft()
    pick('Column','Waiting')
    // Two submits before the first is answered are one creation.
    submitTask()
    submitTask()
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(tasksApi.create).toHaveBeenCalledTimes(2)
    expect(vi.mocked(tasksApi.create).mock.calls[1]![0]).toMatchObject({title:'Synthetic task',board_column:{column_key:'waiting_for_review',columns_revision:'second'}})
  })

  it('does not move a refused creation to another column when its own was deleted', async () => {
    const read=await refusedCreation()
    await act(async()=>read().resolve({...board,columns_revision:'second',columns:board.columns.filter(c=>c.key!=='in_progress')}))
    submitTask()
    await settle()
    expect(tasksApi.create).toHaveBeenCalledTimes(1)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Column'}))
    expect(screen.getAllByRole('option').map(option=>option.textContent)).toEqual(['Choose a column','Ready','Waiting'])
    // A choice is only good for the columns it was made from.
    fireEvent.click(screen.getByRole('option',{name:'Ready'}))
    vi.mocked(projectsApi.getBoard).mockResolvedValueOnce({...board,columns_revision:'third'})
    fireEvent.focus(window)
    await waitFor(()=>expect(within(screen.getByRole('dialog')).getByRole('button',{name:'Column'})).toHaveTextContent('Choose a column'))
    submitTask()
    await settle()
    expect(tasksApi.create).toHaveBeenCalledTimes(1)
    expectDraft()
  })

  it('keeps the refused draft through a failed read, and can read again from its dialog', async () => {
    vi.mocked(tasksApi.create).mockResolvedValue({id:'task-new'} as never)
    const read=await refusedCreation()
    await act(async()=>read().reject(new Error('offline')))
    submitTask()
    await settle()
    expect(tasksApi.create).toHaveBeenCalledTimes(1)
    vi.mocked(projectsApi.getBoard).mockResolvedValue({...board,columns_revision:'second'})
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Retry refresh'}))
    await waitFor(()=>expect(within(screen.getByRole('dialog')).getByRole('button',{name:'Column'})).toBeEnabled())
    expectDraft()
    pick('Column','Ready')
    submitTask()
    await waitFor(()=>expect(tasksApi.create).toHaveBeenCalledTimes(2))
    expect(vi.mocked(tasksApi.create).mock.calls[1]![0]).toMatchObject({board_column:{column_key:'ready',columns_revision:'second'}})
  })

  it('sends no creation once the Board has become read-only', async () => {
    const read=await refusedCreation()
    await act(async()=>read().resolve({...board,columns_revision:'second',viewer_can_write:false}))
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('You can no longer change this Board.')
    submitTask()
    await settle()
    expect(toast.error).toHaveBeenLastCalledWith('You can no longer change this Board.')
    expect(tasksApi.create).toHaveBeenCalledTimes(1)
    expectDraft()
  })

  it('has a refused status meaning chosen again from the new columns instead of sending the old one', async () => {
    renderBoard()
    await screen.findByText('Draft the protocol')
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(conflict())
    const read=deferredRead()
    changeMeaning('Ready','Inbox')
    const save=()=>within(screen.getByRole('dialog')).getByRole('button',{name:'Save'})
    await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
    await act(async()=>read().resolve({...board,columns_revision:'second',columns:board.columns.map(c=>c.key==='ready'?{...c,label:'Backlog',status_key:'blocked'}:c)}))
    expect(save()).toBeDisabled()
    fireEvent.click(save())
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1)
    pick('Status meaning','Inbox')
    expect(screen.getByRole('dialog')).toHaveTextContent('Blocked → Inbox')
    fireEvent.click(save())
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(vi.mocked(projectsApi.configureBoardCommand).mock.calls[1]![1]).toMatchObject({revision:'second',columns:expect.arrayContaining([expect.objectContaining({key:'ready',label:'Backlog',status_key:'inbox'})])})
  })

  it('asks again where a deleted column\'s Tasks go after the columns changed', async () => {
    renderBoard()
    fireEvent.keyDown(await screen.findByRole('button',{name:'Column actions for In Progress'}),{key:'Enter'})
    fireEvent.click(await screen.findByRole('menuitem',{name:'Delete column'}))
    pick('Move tasks to','Ready')
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(conflict())
    vi.mocked(projectsApi.getBoard).mockResolvedValue({...board,columns_revision:'second',columns:board.columns.filter(c=>c.key!=='ready')})
    const remove=()=>within(screen.getByRole('dialog')).getByRole('button',{name:'Delete column'})
    fireEvent.click(remove())
    expect(await screen.findByText('The columns have changed. Choose again to continue.')).toBeVisible()
    expect(remove()).toBeDisabled()
    pick('Move tasks to','Waiting')
    fireEvent.click(remove())
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(2))
    expect(vi.mocked(projectsApi.configureBoardCommand).mock.calls[1]![1]).toMatchObject({revision:'second',moves:{in_progress:'waiting_for_review'}})
  })

  it('keeps a refused new column and saves it where it stands among the new columns', async () => {
    renderBoard()
    fireEvent.keyDown(await screen.findByRole('button',{name:'Column actions for Ready'}),{key:'Enter'})
    fireEvent.click(await screen.findByRole('menuitem',{name:'Add column to the right'}))
    fireEvent.change(within(screen.getByRole('form',{name:'Add column'})).getByLabelText('Column name'),{target:{value:'Design'}})
    const add=()=>within(screen.getByRole('form',{name:'Add column'})).getByRole('button',{name:'Add column'})
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(conflict())
    const [ready,...rest]=board.columns
    vi.mocked(projectsApi.getBoard).mockResolvedValue({...board,columns_revision:'second',columns:[rest[0]!,ready!,...rest.slice(1)]})
    fireEvent.click(add())
    await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenCalledTimes(2))
    await waitFor(()=>expect(add()).toBeEnabled())
    fireEvent.click(add())
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(2))
    const body=vi.mocked(projectsApi.configureBoardCommand).mock.calls[1]![1] as {revision:string;columns:{label:string}[]}
    expect(body.revision).toBe('second')
    expect(body.columns.map(c=>c.label)).toEqual(['In Progress','Ready','Design','Waiting','Done'])
  })

  /** Leaves a filled draft refused after Ready, whose deletion elsewhere the read since has shown. */
  const refusedBesideDeletedColumn=async()=>{
    const view=renderBoard()
    fireEvent.keyDown(await screen.findByRole('button',{name:'Column actions for Ready'}),{key:'Enter'})
    fireEvent.click(await screen.findByRole('menuitem',{name:'Add column to the right'}))
    const form=()=>screen.getByRole('form',{name:'Add column'})
    fireEvent.change(within(form()).getByLabelText('Column name'),{target:{value:'Design'}})
    fireEvent.click(within(form()).getByRole('button',{name:'Status meaning'}))
    fireEvent.click(screen.getByRole('option',{name:'Blocked'}))
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(conflict())
    vi.mocked(projectsApi.getBoard).mockResolvedValue({...board,columns_revision:'second',columns:board.columns.slice(1),cards:board.cards.slice(1)})
    fireEvent.click(within(form()).getByRole('button',{name:'Add column'}))
    await waitFor(()=>expect(screen.queryByTestId('board-column-ready')).not.toBeInTheDocument())
    await waitFor(()=>expect(within(form()).getByRole('button',{name:'Add column'})).toBeEnabled())
    return {view,form}
  }

  it('keeps both fields of a refused new column when the column it stood beside was deleted, and saves it at the end', async () => {
    const {form}=await refusedBesideDeletedColumn()
    expect(within(form()).getByLabelText('Column name')).toHaveValue('Design')
    expect(within(form()).getByRole('button',{name:'Status meaning'})).toHaveTextContent('Blocked')
    expect(within(form()).getByRole('alert')).toHaveTextContent('Board columns changed')
    // Nothing is sent again until the person asks.
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1)
    fireEvent.click(within(form()).getByRole('button',{name:'Add column'}))
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(2))
    const body=vi.mocked(projectsApi.configureBoardCommand).mock.calls[1]![1] as {revision:string;columns:{label:string;status_key:string}[]}
    expect(body.revision).toBe('second')
    expect(body.columns.map(c=>[c.label,c.status_key])).toEqual([['In Progress','in_progress'],['Waiting','waiting_for_review'],['Done','done'],['Design','blocked']])
    await waitFor(()=>expect(screen.queryByRole('form',{name:'Add column'})).not.toBeInTheDocument())
  })

  it.each(['cancelled','another Project'])('starts a new column empty after a refused one was left: %s', async left => {
    const {view,form}=await refusedBesideDeletedColumn()
    if(left==='cancelled')fireEvent.click(within(form()).getByRole('button',{name:'Cancel'}))
    else {
      fireEvent.click(screen.getByRole('link',{name:'Other Project'}))
      await waitFor(()=>expect(projectsApi.getBoard).toHaveBeenLastCalledWith('project-2'))
    }
    expect(screen.queryByRole('form',{name:'Add column'})).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button',{name:'+ Add column'}))
    expect(within(form()).getByLabelText('Column name')).toHaveValue('')
    expect(within(form()).getByRole('button',{name:'Status meaning'})).toHaveTextContent('Ready')
    expect(within(form()).queryByRole('alert')).not.toBeInTheDocument()
    view.unmount()
  })

  it('reorders columns by dragging and restores their order after a refused save', async () => {
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(new Error('Board changed'))
    renderBoard()
    await screen.findByText('Draft the protocol')
    act(()=>dnd.onDragEnd?.({active:{id:'column:ready',data:{current:{type:'column',key:'ready'}}},over:{id:'done'}}))
    await waitFor(()=>expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1))
    const body=vi.mocked(projectsApi.configureBoardCommand).mock.calls[0]![1] as {columns:{key:string}[]}
    expect(body.columns.map(c=>c.key)).toEqual(['in_progress','waiting_for_review','done','ready'])
    await waitFor(()=>expect(screen.getAllByTestId(/^board-column-/).map(node=>node.dataset.testid)).toEqual(['board-column-ready','board-column-in_progress','board-column-waiting_for_review','board-column-done']))
  })

  it('opens a card inside the Project, so the Board and the chat panel survive the click', async () => {
    // A Task reached from the Board is Project work. Sending it to the
    // top-level /tasks route unmounted the Project shell — and with it the
    // chat panel whose focus hint is derived from being on a Task page.
    vi.mocked(projectsApi.getBoard).mockResolvedValue(board)
    renderBoard()
    expect(await screen.findByText('Draft the protocol')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Draft the protocol' }))
      .toHaveAttribute('href', '/projects/project-1/tasks/task-ready')
  })
})

it('keeps canonical completion refusal metadata usable by the Board confirmation dialog',()=>{
 const refusal=new ApiRequestError('operation invalid input',422,'operation_invalid_input',{
   error:{code:'operation_invalid_input',metadata:{code:'completion_requirements_unmet',missing:['required_output:report'],unacknowledged:['required_output:report']}},
 });
 expect(blockedCompletion(refusal)).toEqual(['required_output:report']);
});

it('retries only the Board read after a committed reorder', async () => {
  const reordered = [board.columns[1]!, board.columns[2]!, board.columns[3]!, board.columns[0]!]
  vi.mocked(projectsApi.getBoard).mockResolvedValueOnce(board)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ...board, columns: reordered, columns_revision: 'after' })
  renderBoard()
  await screen.findByText('Draft the protocol')
  act(() => dnd.onDragEnd?.({active:{id:'column:ready',data:{current:{type:'column',key:'ready'}}},over:{id:'done'}}))
  const retry = await screen.findByRole('button', {name:'Retry refresh'})
  expect(screen.getAllByTestId(/^board-column-/).at(-1)).toHaveAttribute('data-testid','board-column-ready')
  fireEvent.click(retry)
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1)
  expect(projectsApi.getBoard).toHaveBeenCalledTimes(3)
})

it.each(['rename','create'])('retains the selected column and revision across refresh during %s', async mode => {
  const initial = {...board, columns: board.columns.map((c,i) => i === 0 ? {...c,key:'custom-ready',board_id:'custom-board'} : c)}
  const newer = {...initial, columns_revision:'later', filters:{...board.filters,all:77}}
  vi.mocked(projectsApi.getBoard).mockResolvedValueOnce(initial).mockResolvedValue(newer)
  const conflict = new ApiRequestError('Board columns changed',409)
  renderBoard()
  if (mode === 'rename') {
    fireEvent.click(await screen.findByRole('button',{name:'Rename column Ready'}))
    fireEvent.change(screen.getByLabelText('Column name'),{target:{value:'Drafts'}})
  } else {
    fireEvent.click(await screen.findByRole('button',{name:'New Task in Ready'}))
    fireEvent.change(screen.getByLabelText('What needs to be done?'),{target:{value:'Synthetic task'}})
  }
  fireEvent.focus(window)
  await screen.findByText('77')
  if (mode === 'rename') {
    vi.mocked(projectsApi.configureBoardCommand).mockRejectedValueOnce(conflict)
    fireEvent.blur(screen.getByLabelText('Column name'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Board columns changed')
    expect(projectsApi.getBoard).toHaveBeenCalledTimes(3)
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledWith('project-1',expect.objectContaining({
      revision:'fixture',columns:expect.arrayContaining([expect.objectContaining({key:'custom-ready',label:'Drafts'})])
    }),expect.any(String))
    expect(projectsApi.configureBoardCommand).toHaveBeenCalledTimes(1)
  } else {
    vi.mocked(tasksApi.create).mockRejectedValueOnce(conflict)
    fireEvent.click(screen.getByRole('button',{name:'Create Task'}))
    await waitFor(() => expect(projectsApi.getBoard).toHaveBeenCalledTimes(3))
    expect(tasksApi.create).toHaveBeenCalledTimes(1)
    const [body] = vi.mocked(tasksApi.create).mock.calls[0]!
    expect(body.board_column).toEqual({column_key:'custom-ready',columns_revision:'fixture'})
    expect(body).not.toHaveProperty('board_id')
    expect(body).not.toHaveProperty('column_id')
    expect(screen.getByRole('dialog')).toBeVisible()
  }
})

describe.each(['reorder', 'create', 'delete'] as const)('pending Board %s', write => {
  it.each([
    ['switch', 'success'], ['switch', 'conflict'],
    ['unmount', 'success'], ['unmount', 'conflict'],
    ['mounted', 'account_switched'],
  ])('handles %s before %s settles', async (lifecycle, result) => {
    const command = {reorder: projectsApi.configureBoardCommand, create: tasksApi.create, delete: tasksApi.delete}[write]
    let succeed!: () => void
    let reject!: (error: Error) => void
    vi.mocked(command).mockImplementationOnce(() => new Promise<never>((resolve, fail) => {
      succeed = () => resolve({status: 'succeeded', data: {}} as never)
      reject = fail
    }))
    const view = renderBoard()
    await screen.findByTestId('board-card-task-ready')
    if (write === 'create') {
      fireEvent.click(screen.getByRole('button', {name: 'New Task in Ready'}))
      fireEvent.change(screen.getByLabelText('What needs to be done?'), {target: {value: 'Pending task'}})
      fireEvent.click(screen.getByRole('button', {name: 'Create Task'}))
    } else if (write === 'delete') {
      fireEvent.contextMenu(screen.getByTestId('board-card-task-ready'))
      fireEvent.click(await screen.findByRole('menuitem', {name: 'Delete task'}))
      fireEvent.click(screen.getByRole('button', {name: 'Delete task'}))
    } else {
      act(() => dnd.onDragEnd?.({active: {data: {current: {type: 'column', key: 'ready'}}}, over: {id: 'done'}}))
      // A foreground refresh is now owed. A stale write must not drain it.
      fireEvent.focus(window)
    }
    expect(command).toHaveBeenCalledTimes(1)
    if (lifecycle === 'switch') clearTabResidue()
    if (lifecycle === 'unmount') view.unmount()
    await act(async () => {
      if (result === 'success') succeed()
      else reject(new ApiRequestError('Late refusal', 409, result))
    })
    expect(projectsApi.getBoard).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    if (lifecycle !== 'unmount') {
      if (write === 'reorder') expect(screen.getAllByTestId(/^board-column-/).at(-1)).toHaveAttribute('data-testid', 'board-column-ready')
      else expect(screen.getByRole('dialog')).toBeVisible()
    }
  })
})
