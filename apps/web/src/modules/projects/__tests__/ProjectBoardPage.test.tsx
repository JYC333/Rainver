import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectBoardPage from '../board/ProjectBoardPage'
import { ApiRequestError, projectsApi, tasksApi } from '../../../api/client'
import { blockedCompletion, completionReasonLabel, moveCardStatus } from '../board/completionOverride'
import type { ProjectBoard, ProjectBoardCard } from '../../../types/api'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ spaceId: 'space-1', userId: 'user-1' }),
}))
vi.mock('../../../api/client', async () => {
  const actual = await vi.importActual<typeof import('../../../api/client')>('../../../api/client')
  return {
    ApiRequestError: actual.ApiRequestError,
    projectsApi: { streamUpdates:vi.fn(()=>new Promise<void>(()=>{})), getBoard: vi.fn(), configureBoard: vi.fn() },
    tasksApi: { moveToColumn: vi.fn(), update: vi.fn(), create: vi.fn(), get: vi.fn(), delete: vi.fn() },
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
    { key: 'in_progress', board_id: null, status_key: 'in_progress', label: 'In Progress', wip_limit: 2, count: 1 },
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
      <Routes>
        <Route path="/projects/:projectId/board" element={<ProjectBoardPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(projectsApi.getBoard).mockResolvedValue(board)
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
  const renamed = { ...board, columns: board.columns.map(column => column.key === 'ready' ? { ...column, label: 'Backlog' } : column) }
  vi.mocked(projectsApi.configureBoard).mockResolvedValue(renamed)
  renderBoard()
  await screen.findByTestId('board-card-task-ready')
  drop('task-ready', 'in_progress')
  act(() => dnd.onDragEnd?.({ active: { id: 'ready', data: { current: { type: 'column', key: 'ready' } } }, over: { id: 'done' } }))
  fireEvent.click(screen.getByRole('button', { name: 'Rename column Ready' }))
  fireEvent.change(screen.getByLabelText('Column name'), { target: { value: 'Backlog' } })
  fireEvent.blur(screen.getByLabelText('Column name'))
  expect(projectsApi.configureBoard).not.toHaveBeenCalled()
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
    let changed:(frame:{type:'changed'})=>void=()=>{}
    vi.mocked(projectsApi.streamUpdates).mockImplementation(async(_project,emit)=>{changed=emit;await new Promise<void>(()=>{})})
    renderBoard()
    await waitFor(()=>expect(screen.getByText('Run the depth repair')).toBeInTheDocument())
    expect(projectsApi.getBoard).toHaveBeenCalledTimes(1)
    changed({type:'changed'})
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
      expect.objectContaining({ title: 'Write the summary', project_id: 'project-1', status: 'ready' }),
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
    expect(await screen.findByRole('dialog')).toHaveTextContent('Execution and audit records are retained')
    fireEvent.click(screen.getByRole('button',{name:'Delete task'}))
    await waitFor(()=>expect(tasksApi.delete).toHaveBeenCalledWith('task-ready',expect.any(String)))
  })

  it('edits a Task in place and preserves it when the API refuses deletion', async () => {
    vi.mocked(tasksApi.get).mockResolvedValue({title:'Draft the protocol',description:'Original'} as Awaited<ReturnType<typeof tasksApi.get>>)
    renderBoard()
    fireEvent.contextMenu(await screen.findByTestId('board-card-task-ready'))
    fireEvent.click(await screen.findByRole('menuitem',{name:'Edit task'}))
    await waitFor(()=>expect(screen.getByLabelText('Title')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Revised title'}})
    fireEvent.click(screen.getByRole('button',{name:'Save'}))
    await waitFor(()=>expect(tasksApi.update).toHaveBeenCalledWith('task-ready',{title:'Revised title',description:'Original'}))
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
    vi.mocked(projectsApi.configureBoard).mockResolvedValue(renamed)
    renderBoard()
    fireEvent.click(await screen.findByRole('button',{name:'Rename column Ready'}))
    expect(screen.queryByRole('button',{name:'Save'})).not.toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'Cancel'})).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Column name'),{target:{value:'Backlog'}})
    fireEvent.blur(screen.getByLabelText('Column name'))
    expect(await screen.findByRole('button',{name:'Rename column Backlog'})).toBeInTheDocument()
    expect(projectsApi.configureBoard).toHaveBeenCalledTimes(1)
    expect(vi.mocked(projectsApi.configureBoard).mock.calls[0]![1]).toMatchObject({revision:'fixture',columns:[{key:'ready',label:'Backlog'},{key:'in_progress'},{key:'waiting_for_review'},{key:'done'}]})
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
    expect(projectsApi.configureBoard).not.toHaveBeenCalled()
  })

  it('keeps a refused automatic rename for retry instead of losing the edit', async () => {
    vi.mocked(projectsApi.configureBoard).mockRejectedValueOnce(new Error('Board changed'))
    renderBoard()
    fireEvent.click(await screen.findByRole('button',{name:'Rename column Ready'}))
    fireEvent.change(screen.getByLabelText('Column name'),{target:{value:'Backlog'}})
    fireEvent.blur(screen.getByLabelText('Column name'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Board changed')
    expect(screen.getByLabelText('Column name')).toHaveValue('Backlog')
    fireEvent.focus(screen.getByLabelText('Column name'))
    fireEvent.blur(screen.getByLabelText('Column name'))
    await waitFor(()=>expect(projectsApi.configureBoard).toHaveBeenCalledTimes(2))
  })

  it('shows each column meaning and confirms edits to existing state mappings', async () => {
    vi.mocked(projectsApi.configureBoard).mockRejectedValueOnce(new Error('Completion requirements unmet'))
    renderBoard()
    fireEvent.click(await screen.findByRole('button',{name:'Status meaning for Ready'}))
    fireEvent.click(screen.getByRole('option',{name:'Done'}))
    const dialog=screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Current Tasks in this column will move')
    fireEvent.click(within(dialog).getByRole('button',{name:'Save'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('Completion requirements unmet')
    expect(projectsApi.configureBoard).toHaveBeenCalledWith('project-1',expect.objectContaining({columns:expect.arrayContaining([expect.objectContaining({key:'ready',status_key:'done'})])}),expect.any(String))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('adds from the column header and deletes with an explicit task destination', async () => {
    vi.mocked(projectsApi.configureBoard).mockResolvedValue(board)
    renderBoard()
    fireEvent.keyDown(await screen.findByRole('button',{name:'Column actions for Ready'}),{key:'Enter'})
    fireEvent.click(await screen.findByRole('menuitem',{name:'Add column to the right'}))
    const form=screen.getByRole('form',{name:'Add column'})
    fireEvent.change(within(form).getByLabelText('Column name'),{target:{value:'Design'}})
    fireEvent.click(within(form).getByRole('button',{name:'Add column'}))
    await waitFor(()=>expect(projectsApi.configureBoard).toHaveBeenCalledTimes(1))
    const creation=vi.mocked(projectsApi.configureBoard).mock.calls[0]![1] as {columns:{label:string}[]}
    expect(creation.columns.map(c=>c.label)).toEqual(['Ready','Design','In Progress','Waiting','Done'])
    await waitFor(()=>expect(screen.queryByRole('form',{name:'Add column'})).not.toBeInTheDocument())
    fireEvent.keyDown(screen.getByRole('button',{name:'Column actions for In Progress'}),{key:'Enter'})
    fireEvent.click(await screen.findByRole('menuitem',{name:'Delete column'}))
    const dialog=screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button',{name:'Move tasks to'}))
    fireEvent.click(screen.getByRole('option',{name:'Ready'}))
    fireEvent.click(within(dialog).getByRole('button',{name:'Delete column'}))
    await waitFor(()=>expect(projectsApi.configureBoard).toHaveBeenCalledTimes(2))
    expect(vi.mocked(projectsApi.configureBoard).mock.calls[1]![1]).toMatchObject({moves:{in_progress:'ready'}})
  })

  it('reorders columns by dragging and restores their order after a refused save', async () => {
    vi.mocked(projectsApi.configureBoard).mockRejectedValueOnce(new Error('Board changed'))
    renderBoard()
    await screen.findByText('Draft the protocol')
    act(()=>dnd.onDragEnd?.({active:{id:'column:ready',data:{current:{type:'column',key:'ready'}}},over:{id:'done'}}))
    await waitFor(()=>expect(projectsApi.configureBoard).toHaveBeenCalledTimes(1))
    const body=vi.mocked(projectsApi.configureBoard).mock.calls[0]![1] as {columns:{key:string}[]}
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
