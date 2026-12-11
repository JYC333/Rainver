import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionRun, AgentAttentionStreamFrame, AgentWorkItem } from '@rainver/protocol'
import { agentAttentionApi, agentsApi, authorizationRequestsApi, projectsApi, roomsApi, runsApi, sessionsApi, ApiRequestError } from '../../api/client'
import { useConversationScope } from '../conversation/ConversationScope'
import { deferred, page, run, turn, work, workRun } from './fixtures.test-support'
import { useRunActions } from '../runs/useRunActions'
import { useLocalActivityReporter } from './useLocalActivity'
import AgentWorkPage from './AgentWorkPage'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import { readWholeList, summarizeSpaceAttention, usePagedNode, type PageRequest } from './conversationDirectory'
import i18n from '../../i18n'

vi.mock('../../api/client', async original => {
  const actual = await original<typeof import('../../api/client')>()
  return { ...actual, agentAttentionApi: { list: vi.fn(), item: vi.fn(), itemResults: vi.fn(), conversation: vi.fn(), setReadState: vi.fn(), recordViews: vi.fn(), stream: vi.fn(), snapshot: vi.fn() },
    runsApi: { get: vi.fn(), turn: vi.fn(), authorizationRequests: vi.fn(), requestStop: vi.fn(), resume: vi.fn(), abandon: vi.fn(), artifacts: vi.fn() },
    authorizationRequestsApi: { approve: vi.fn(), reject: vi.fn() },
    roomsApi: { get: vi.fn() },
    agentsApi: { get: vi.fn(), conversationBackends: vi.fn() },
    sessionsApi: { messages: vi.fn(), list: vi.fn() },
    projectsApi: { list: vi.fn(), conversations: vi.fn(), streamUpdates: vi.fn() },
  }
})
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: null, preferredSpaceId: 'space-a',
  spaces: [{ id: 'space-a', name: 'Home', role: 'member' }, { id: 'space-b', name: 'Team', role: 'owner' }] }) }))
// The shared surface is covered by its own suites; here it shows which conversation and Space it was given.
vi.mock('../conversation/ConversationSurface', () => ({ ConversationSurface: (props: { conversationId: string; spaceId: string; readOnly?: boolean; pendingControls?: ReactNode; onMessagesDisplayed?: (ids: string[]) => void }) => {
  const scope = useConversationScope()
  useEffect(() => { props.onMessagesDisplayed?.(['message-q']) }, [props.onMessagesDisplayed])
  // Like the real surface: a read-only viewer gets no composer.
  return <div data-testid="surface" data-session={props.conversationId} data-space={scope.spaceId}>
    <div data-message-id="message-q">Which branch should I use?</div>
    {props.pendingControls}
    {!props.readOnly && <textarea aria-label="Reply editor" />}
  </div>
} }))
vi.mock('../conversation/ConversationRunControls', async original => ({
  ...await original<typeof import('../conversation/ConversationRunControls')>(),
  ConversationRunControls: (props: { runId: string }) => <div data-testid="run-controls" data-run={props.runId} />,
}))
vi.mock('../conversation/ConversationExecutionPreflight', () => ({ ConversationExecutionPreflight: () => null }))
vi.mock('../agents/ChatPanel', () => ({ default: (props: { agent: { id: string }; initialSessionId?: string }) =>
  <div data-testid="direct-chat" data-agent={props.agent.id} data-session={props.initialSessionId} /> }))

const conversation = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, room_id: 'room-b', room_title: 'Room', room_is_mainline: true, room_other_member_names: [], room_agent_count: 1, title: `Conversation ${id}`,
  created_at: '2026-10-20T10:00:00Z', last_message_at: null, last_message_role: null, last_message_preview: null, message_count: 0, ...overrides,
})
const question = (session: string): AgentWorkItem => work({
  identity: { kind: 'session', source_id: session }, work_key: `work-${session}`, title: 'Pick a branch', group: 'needs_you', unread: false, read_states: [],
  reasons: [{ kind: 'awaiting_answer', message_id: 'message-q', session_id: session, agent_id: 'agent-b', responsible: { kind: 'user', id: 'user', display_name: 'Reader' } }],
  operations: [{ kind: 'open_session', space_id: 'space-b', session_id: session, room_id: 'room-b', agent_id: 'agent-b' }],
})

function renderPage() {
  return render(<MemoryRouter initialEntries={['/agent-work']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
    <AgentAttentionProvider userId="user"><AgentWorkPage /></AgentAttentionProvider>
  </MemoryRouter>)
}
async function openDirectory() {
  fireEvent.mouseDown(await screen.findByRole('tab', { name: /All conversations/ }), { button: 0 })
  return screen.findByRole('region', { name: 'All conversations' })
}
const toggle = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name, expanded: false }))

let personal = page([])
let visible: AgentWorkItem[] = []
/** Sends a later stream frame, as a committed source or ACL change would. */
let emit: (frame: AgentAttentionStreamFrame) => void = () => {}
/** The Project's own live invalidation, which a member-row change (a role change) also sends. */
let emitProject: (frame: { type: 'ready' | 'changed' | 'denied' }) => void = () => {}
const conversationRead = (session = 'session-old', overrides: Partial<Awaited<ReturnType<typeof agentAttentionApi.conversation>>> = {}) =>
  ({ space_id: 'space-b', session_id: session, reasons: [], task_ids: [], runs: [], next_cursor: null, ...overrides })
beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  void i18n.changeLanguage('en')
  personal = page([])
  visible = []
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (onFrame, options) => {
    emit = onFrame
    onFrame({ type: 'attention.snapshot', seq: 1, version: 'initial', page: personal, unread_count: 0, notices: [] })
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.snapshot).mockRejectedValue(new Error('snapshot unavailable'))
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  emitProject = () => {}
  vi.mocked(projectsApi.streamUpdates).mockImplementation(async (_project, onFrame, options) => {
    emitProject = onFrame
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.recordViews).mockResolvedValue({ read_count: 0, read_states: [] })
  vi.mocked(agentAttentionApi.list).mockImplementation(async query => query?.scope === 'all_visible' ? page(visible) : personal)
  vi.mocked(agentAttentionApi.item).mockRejectedValue(new ApiRequestError('missing', 404))
  vi.mocked(agentAttentionApi.conversation).mockImplementation(async target => conversationRead(target.session_id))
  vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [], next_cursor: null })
  vi.mocked(projectsApi.list).mockImplementation(async (_params, options) => ({ items: options?.spaceId === 'space-b'
    ? [{ id: 'project-b', space_id: 'space-b', name: 'Launch' }] : [], total: options?.spaceId === 'space-b' ? 1 : 0, limit: 50, offset: 0 }) as never)
  vi.mocked(projectsApi.conversations).mockResolvedValue({ items: [conversation('session-old')], empty_rooms: [], total: 1, limit: 50, offset: 0, viewer_can_write: true })
  vi.mocked(sessionsApi.list).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 })
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
  vi.mocked(roomsApi.get).mockResolvedValue({ room: { id: 'room-b', project_id: 'project-b' }, agent_members: [], viewer_can_write: true } as never)
  vi.mocked(agentsApi.get).mockResolvedValue({ id: 'agent-d', space_id: 'space-b', name: 'Direct agent' } as never)
  vi.mocked(runsApi.get).mockResolvedValue(run())
  vi.mocked(runsApi.turn).mockResolvedValue(turn())
  vi.mocked(runsApi.authorizationRequests).mockResolvedValue([])
  Element.prototype.scrollTo = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { vi.restoreAllMocks() })

describe('summarizeSpaceAttention', () => {
  it('counts distinct works once, keeps needs-action and unread apart, and marks the asked conversation', () => {
    const task = work({ identity: { kind: 'task', source_id: 'task-1' }, work_key: 'task-1', group: 'recently_finished', unread: true, project_id: 'project-b',
      unread_session_ids: ['session-1', 'session-2'], operations: [{ kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }] })
    const asked = { ...question('session-3'), unread: true }
    const direct = work({ identity: { kind: 'session', source_id: 'direct-1' }, work_key: 'direct-1', project_id: null, unread: true,
      operations: [{ kind: 'open_session', space_id: 'space-b', session_id: 'direct-1', room_id: null, agent_id: 'agent-d' }] })
    const elsewhere = work({ space_id: 'space-a', work_key: 'other-space', unread: true })
    const summary = summarizeSpaceAttention([task, asked, direct, elsewhere], 'space-b')
    // The Task replying in two conversations is one unread work; the question needing action is not also unread.
    expect(summary.counts({ kind: 'project', projectId: 'project-b' })).toEqual({ needs: 1, unread: 1 })
    expect(summary.counts({ kind: 'direct' })).toEqual({ needs: 0, unread: 1 })
    expect(summary.counts()).toEqual({ needs: 1, unread: 2 })
    expect(summary.sessions.get('session-1')).toMatchObject({ unread: true, needs: false })
    expect(summary.sessions.get('session-3')).toMatchObject({ needs: true })
    expect(summary.sessionWork.get('session-3')?.work_key).toBe('work-session-3')
    expect(summary.sessions.has('task-1')).toBe(false)
  })
})

describe('Agent Work conversation directory', () => {
  it('loads each level only when expanded, in its own source Space, including conversations that never ran', async () => {
    renderPage()
    const directory = await openDirectory()
    expect(projectsApi.list).not.toHaveBeenCalled()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    expect(projectsApi.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'active', offset: 0 }), expect.objectContaining({ spaceId: 'space-b' }))
    expect(projectsApi.list).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ spaceId: 'space-a' }))
    expect(projectsApi.conversations).not.toHaveBeenCalled()
    toggle(/Launch/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    // A pure read: the directory never enters the Project (no mainline enrolment or roster change).
    expect(projectsApi.conversations).toHaveBeenCalledWith('project-b', { limit: 50, offset: 0, enrol: false }, expect.objectContaining({ spaceId: 'space-b' }))
    expect(vi.mocked(projectsApi.conversations).mock.calls.every(([, params]) => params?.enrol === false)).toBe(true)
    // No Agent Work entry: the original conversation opens on its own, in its source Space.
    const surface = await screen.findByTestId('surface')
    expect(surface).toHaveAttribute('data-session', 'session-old')
    expect(surface).toHaveAttribute('data-space', 'space-b')
    expect(screen.getByRole('heading', { name: 'Conversation session-old' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open full conversation' })).toHaveAttribute('href', '/spaces/space-b/rooms/room-b?conversation=session-old')
    expect(screen.queryByRole('button', { name: 'Mark unread and return' })).not.toBeInTheDocument()
    expect(sessionsApi.list).not.toHaveBeenCalled()
  })

  it('lists direct chats outside Projects and continues pages under the same list version', async () => {
    const direct = (id: string, agent: string | null) => ({ id, space_id: 'space-b', user_id: 'user', title: `Chat ${id}`, status: 'active' as const, project_folder_id: null, project_id: null,
      agent_id: agent, created_at: '2026-10-20T10:00:00Z', updated_at: '2026-10-20T10:00:00Z' })
    const rows = Array.from({ length: 52 }, (_, index) => direct(`d-${index + 1}`, index === 1 ? null : 'agent-d'))
    vi.mocked(sessionsApi.list).mockImplementation(async params => {
      const offset = Number(params?.offset), limit = Number(params?.limit)
      const items = rows.slice(offset, offset + limit)
      return { items, total: rows.length, limit, offset, list_version: items.length ? 'list-1' : null }
    })
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    toggle(/Direct chats/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Load more \(50 of 52\)/ }))
    await within(directory).findByRole('button', { name: /Chat d-52/ })
    // The next page continues where the first ended; its version proves the list did not change in between.
    expect(sessionsApi.list).toHaveBeenLastCalledWith({ limit: '50', offset: '50' }, expect.objectContaining({ spaceId: 'space-b' }))
    expect(within(directory).getAllByRole('button', { name: /^Chat d-50\b/ })).toHaveLength(1)
    expect(within(directory).queryByRole('button', { name: /Load more/ })).not.toBeInTheDocument()

    fireEvent.click(within(directory).getByRole('button', { name: /^Chat d-1\b/ }))
    expect(await screen.findByTestId('direct-chat')).toHaveAttribute('data-agent', 'agent-d')
    expect(agentsApi.get).toHaveBeenCalledWith('agent-d', expect.objectContaining({ spaceId: 'space-b' }))
    // A chat with no Agent is not given one: it points to its own Sessions page.
    fireEvent.click(within(directory).getByRole('button', { name: /^Chat d-2\b/ }))
    expect(await screen.findByText(/This conversation has no Agent/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open full conversation' })).toHaveAttribute('href', '/spaces/space-b/sessions?open=d-2')
  })

  it('keeps the open conversation and its draft when switching views', async () => {
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Reply editor' }), { target: { value: 'half-written reply' } })
    fireEvent.mouseDown(screen.getByRole('tab', { name: /For me/ }), { button: 0 })
    expect(await screen.findByRole('region', { name: 'Work list' })).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Reply editor' })).toHaveValue('half-written reply')
    fireEvent.mouseDown(screen.getByRole('tab', { name: /All conversations/ }), { button: 0 })
    // The expanded directory and its selection survived the switch.
    expect(within(directory).getByRole('button', { name: /Conversation session-old/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('textbox', { name: 'Reply editor' })).toHaveValue('half-written reply')
  })

  it('opens a conversation that needs an answer as its work and brings the question into view', async () => {
    const asked = question('session-old')
    visible = [asked]
    personal = page([asked], { counts: { needs_you: 1, recently_finished: 0, working: 0, waiting: 0, idle: 0 } })
    vi.mocked(agentAttentionApi.item).mockResolvedValue(asked)
    renderPage()
    const directory = await openDirectory()
    toggle(/Team/)
    // Counts are distinct works with distinct labels, on every level down to the row.
    expect(await within(directory).findByRole('button', { name: /Team.*1 need action · 0 unread/ })).toBeVisible()
    expect(await within(directory).findByRole('button', { name: /Launch.*1 need action · 0 unread/ })).toBeVisible()
    toggle(/Launch/)
    const row = await within(directory).findByRole('button', { name: /Conversation session-old/ })
    expect(within(row).getByText('Needs action')).toBeVisible()
    fireEvent.click(row)
    await screen.findByTestId('surface')
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: 'center' }))
    expect(screen.getByText('Which branch should I use?')).toHaveAttribute('data-located-message', '')
    // Opened as its work: the reason and its in-detail action come with it.
    expect(screen.getByRole('group', { name: 'Where to handle this' })).toBeVisible()
    // The question can be found again from the detail.
    vi.mocked(Element.prototype.scrollIntoView).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Go to question' }))
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1))
  })

  it('pages a work’s results on the server, newest first, without re-sorting loaded rows', async () => {
    const finished = work({ identity: { kind: 'run', source_id: 'run-b' }, runs: [workRun({ agent_name: 'Builder' })] })
    personal = page([finished])
    vi.mocked(agentAttentionApi.list).mockResolvedValue(personal)
    vi.mocked(agentAttentionApi.item).mockResolvedValue(finished)
    let resolveMore: (value: { runs: ReturnType<typeof workRun>[]; next_cursor: null }) => void = () => {}
    vi.mocked(agentAttentionApi.itemResults).mockImplementation(async (_identity, pageRequest) => pageRequest?.cursor
      ? new Promise(resolve => { resolveMore = resolve })
      : { runs: [workRun({ agent_name: 'Builder' })], next_cursor: 'cursor-1' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Results' }))
    const drawer = await screen.findByRole('dialog', { name: 'Execution results' })
    expect(await within(drawer).findByText('This execution recorded no workspace changes.')).toBeVisible()
    expect(agentAttentionApi.itemResults).toHaveBeenCalledWith({ kind: 'run', source_id: 'run-b', space_id: 'space-b' }, { cursor: null, limit: 5 }, expect.anything())
    expect(within(drawer).getByRole('link', { name: 'Execution details' })).toHaveAttribute('href', '/spaces/space-b/runs/run-b')
    expect(runsApi.get).toHaveBeenCalledWith('run-b', expect.objectContaining({ spaceId: 'space-b' }))
    // A second click while the page is in flight sends nothing more.
    const more = within(drawer).getByRole('button', { name: 'Show earlier executions' })
    fireEvent.click(more)
    fireEvent.click(more)
    expect(vi.mocked(agentAttentionApi.itemResults).mock.calls.filter(([, request]) => request?.cursor === 'cursor-1')).toHaveLength(1)
    await act(async () => resolveMore({ runs: [workRun({ run_id: 'run-earlier', agent_name: 'Earlier' }), workRun({ agent_name: 'Builder' })], next_cursor: null }))
    // Server order is kept, a repeated row is shown once and nothing more is offered.
    expect(within(drawer).getAllByRole('region').map(region => region.getAttribute('aria-label'))).toEqual(['Builder', 'Earlier'])
    expect(within(drawer).queryByRole('button', { name: 'Show earlier executions' })).not.toBeInTheDocument()
  })

  it('shows a Task conversation’s own results and never turns a refusal into “no results”', async () => {
    vi.mocked(agentAttentionApi.conversation).mockImplementation(async (target, request) => conversationRead(target.session_id, request?.limit === 5
      ? { runs: [workRun({ run_id: 'run-task', agent_name: 'Task agent' })], next_cursor: null } : {}))
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Results' }))
    let drawer = await screen.findByRole('dialog', { name: 'Execution results' })
    // The Task's Run in this conversation, read through the conversation's own gate.
    expect(await within(drawer).findByRole('region', { name: 'Task agent' })).toBeVisible()
    expect(agentAttentionApi.conversation).toHaveBeenCalledWith({ space_id: 'space-b', session_id: 'session-old' }, { cursor: null, limit: 5 }, expect.anything())
    fireEvent.keyDown(drawer, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    vi.mocked(agentAttentionApi.conversation).mockImplementation(async (target, request) => {
      if (request?.limit === 5) throw new ApiRequestError('server', 500)
      return conversationRead(target.session_id)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Results' }))
    drawer = await screen.findByRole('dialog', { name: 'Execution results' })
    expect(await within(drawer).findByRole('alert')).toBeVisible()
    expect(within(drawer).queryByText('No execution results are recorded for this item.')).not.toBeInTheDocument()
    expect(within(drawer).getByRole('button', { name: 'Retry' })).toBeVisible()
  })

  it('opens a Task’s conversation with only its own pending items, located and kept after reading', async () => {
    const task = work({ identity: { kind: 'task', source_id: 'task-1' }, work_key: 'task-1', group: 'needs_you', project_id: 'project-b',
      unread_session_ids: ['session-old'], operations: [{ kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }] })
    visible = [task]
    const asked = { kind: 'awaiting_answer' as const, message_id: 'message-q', session_id: 'session-old', agent_id: 'agent-b', responsible: { kind: 'user' as const, id: 'user', display_name: 'Reader' } }
    const decision = { kind: 'run_decision' as const, run_id: 'run-here', responsible: { kind: 'user' as const, id: 'user', display_name: 'Reader' } }
    // The server sends only this conversation's items; a repeated reason (a promoted child) is shown once.
    vi.mocked(agentAttentionApi.conversation).mockImplementation(async target => conversationRead(target.session_id, { reasons: [asked, decision, asked], task_ids: ['task-1'] }))
    renderPage()
    const directory = await openDirectory()
    toggle(/Team/)
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    await screen.findByTestId('surface')
    await waitFor(() => expect(screen.getByText('Which branch should I use?')).toHaveAttribute('data-located-message', ''))
    const actions = screen.getByRole('group', { name: 'Where to handle this' })
    expect(within(actions).getAllByRole('button', { name: 'Go to question' })).toHaveLength(1)
    expect(within(actions).getByRole('button', { name: 'Go to decision' })).toBeVisible()
    expect(screen.getAllByTestId('run-controls').map(node => node.getAttribute('data-run'))).toEqual(['run-here'])
    // The Task is a navigation link in More actions, never a command.
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Open Task' })).toHaveAttribute('href', '/spaces/space-b/tasks/task-1')
    await userEvent.keyboard('{Escape}')
    // The surface displayed the question (it reports its own views); a later recheck still finds it open:
    // reading is not handling, and only the server's next answer could close it.
    const checks = vi.mocked(agentAttentionApi.conversation).mock.calls.length
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(vi.mocked(agentAttentionApi.conversation).mock.calls.length).toBeGreaterThan(checks))
    expect(within(screen.getByRole('group', { name: 'Where to handle this' })).getByRole('button', { name: 'Go to question' })).toBeVisible()
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })

  it('reverifies an open directory conversation: keeps the draft, drops controls on downgrade, clears on refusal and recovers on Refresh', async () => {
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Reply editor' }), { target: { value: 'half-written reply' } })
    const checks = () => vi.mocked(agentAttentionApi.conversation).mock.calls.filter(([, request]) => request?.limit === 1).length
    const before = checks()

    // An unchanged recheck after an attention change keeps the mounted conversation and its draft.
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(checks()).toBeGreaterThan(before))
    expect(screen.getByRole('textbox', { name: 'Reply editor' })).toHaveValue('half-written reply')

    // Write access is withdrawn: once a reread confirms it, the composer goes.
    vi.mocked(roomsApi.get).mockResolvedValue({ room: { id: 'room-b', project_id: 'project-b' }, agent_members: [], viewer_can_write: false } as never)
    await act(async () => emit({ type: 'attention.snapshot', seq: 3, version: 'v3', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reply editor' })).not.toBeInTheDocument())
    expect(screen.getByText('You can view this work but cannot reply in this conversation.')).toBeVisible()

    // Moved to another Space or Room access lost: the content, title and actions go.
    vi.mocked(agentAttentionApi.conversation).mockRejectedValue(new ApiRequestError('gone', 404))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.queryByTestId('surface')).not.toBeInTheDocument())
    expect(screen.queryByRole('heading', { name: 'Conversation session-old' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Results' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open full conversation' })).not.toBeInTheDocument()

    // Access restored: a manual Refresh brings the conversation back.
    vi.mocked(agentAttentionApi.conversation).mockImplementation(async target => conversationRead(target.session_id))
    vi.mocked(roomsApi.get).mockResolvedValue({ room: { id: 'room-b', project_id: 'project-b' }, agent_members: [], viewer_can_write: true } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByTestId('surface')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Conversation session-old' })).toBeVisible()
    expect(await screen.findByRole('textbox', { name: 'Reply editor' })).toBeVisible()
  })

  it('rereads access when only the Project role changes, with no attention change at all', async () => {
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    expect(await screen.findByRole('textbox', { name: 'Reply editor' })).toBeVisible()
    // The open conversation listens to its own Project in its own source Space, not the route's.
    await waitFor(() => expect(projectsApi.streamUpdates).toHaveBeenCalledWith('project-b', expect.any(Function), expect.objectContaining({ spaceId: 'space-b' })))
    const checks = vi.mocked(agentAttentionApi.conversation).mock.calls.length
    const roomReads = vi.mocked(roomsApi.get).mock.calls.length
    const attentionReads = vi.mocked(agentAttentionApi.list).mock.calls.length

    // An editor becomes a viewer: the attention projection is identical, so no attention frame is sent.
    // Only the Project member row changed, and its live invalidation is what arrives.
    vi.mocked(roomsApi.get).mockResolvedValue({ room: { id: 'room-b', project_id: 'project-b' }, agent_members: [], viewer_can_write: false } as never)
    await act(async () => emitProject({ type: 'changed' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reply editor' })).not.toBeInTheDocument())
    expect(screen.getByText('You can view this work but cannot reply in this conversation.')).toBeVisible()
    expect(vi.mocked(agentAttentionApi.conversation).mock.calls.length).toBeGreaterThan(checks)
    expect(vi.mocked(roomsApi.get).mock.calls.length).toBeGreaterThan(roomReads)
    expect(vi.mocked(agentAttentionApi.list).mock.calls.length).toBe(attentionReads)

    // The Project then refuses this reader: the stream says so and the gate's refusal clears the content.
    vi.mocked(agentAttentionApi.conversation).mockRejectedValue(new ApiRequestError('gone', 404))
    await act(async () => emitProject({ type: 'denied' }))
    await waitFor(() => expect(screen.queryByTestId('surface')).not.toBeInTheDocument())
    expect(screen.queryByRole('link', { name: 'Open full conversation' })).not.toBeInTheDocument()
  })

  it('removes a level whose read is refused and keeps other levels', async () => {
    vi.mocked(projectsApi.conversations).mockRejectedValue(new ApiRequestError('gone', 403))
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    expect(await within(directory).findByText('No longer accessible.')).toBeVisible()
    expect(within(directory).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(within(directory).getByRole('button', { name: /Direct chats/ })).toBeVisible()
  })
})

describe('usePagedNode', () => {
  type Row = { id: string }
  /** A live server list: offset/limit over whatever order it has at the time of each request. */
  function server(initial: string[]) {
    const state = { order: initial, requests: [] as PageRequest[] }
    const load = vi.fn(async (request: PageRequest) => {
      state.requests.push(request)
      const items = state.order.slice(request.offset, request.offset + request.limit).map(id => ({ id }))
      // Like the server: a version of the whole list (rows and order) this page was cut from.
      return { items, total: state.order.length, list_version: items.length ? state.order.join(',') : null }
    })
    return { state, load }
  }
  const ids = (rows: Row[]) => rows.map(row => row.id)

  it('reads a whole list as one version, rereading from the start when it changed between pages', async () => {
    const { state, load } = server(['A', 'B', 'C', 'D', 'E'])
    let moved = false
    load.mockImplementation(async (request: PageRequest) => {
      state.requests.push(request)
      // E moves first after the first page: the joined pages would not be one list.
      if (request.offset > 0 && !moved) { moved = true; state.order = ['E', 'A', 'B', 'C', 'D'] }
      const items = state.order.slice(request.offset, request.offset + request.limit).map(id => ({ id }))
      return { items, total: state.order.length, list_version: state.order.join(',') }
    })
    expect(ids((await readWholeList<Row>(load, 2, new AbortController().signal))!)).toEqual(['E', 'A', 'B', 'C', 'D'])
    expect(state.requests.map(request => request.offset)).toEqual([0, 2, 0, 2, 4])
  })
  it('gives up reading a whole list that never holds still', async () => {
    let version = 0
    const load = vi.fn(async (request: PageRequest) => ({ items: [{ id: `row-${request.offset}` }], total: 3, list_version: String(version++) }))
    expect(await readWholeList<Row>(load, 1, new AbortController().signal)).toBeNull()
    expect(load).toHaveBeenCalledTimes(6)
  })
  it('does not lose D when it moves ahead of A B C between pages', async () => {
    const { state, load } = server(['A', 'B', 'C', 'D'])
    const { result } = renderHook(() => usePagedNode<Row>(load, true, 0, 2))
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B']))
    state.order = ['D', 'A', 'B', 'C']
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.loading).toBe(false))
    // The list's version changed, so a consistent prefix was reread instead of skipping D.
    expect(ids(result.current.items)).toEqual(['D', 'A', 'B', 'C'])
    expect(result.current.total).toBe(4)
    expect(result.current.error).toBeNull()
    expect(state.requests[1]).toEqual({ offset: 2, limit: 2 })
  })

  it('never joins A B to C D after the list became X B C D with the same total', async () => {
    const { state, load } = server(['A', 'B', 'C', 'D'])
    const { result } = renderHook(() => usePagedNode<Row>(load, true, 0, 2))
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B']))
    // A left and X arrived first: B is still where it was and the total is unchanged.
    state.order = ['X', 'B', 'C', 'D']
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(ids(result.current.items)).toEqual(['X', 'B', 'C', 'D'])
    expect(ids(result.current.items)).not.toContain('A')
    expect(result.current.total).toBe(4)
    expect(result.current.error).toBeNull()
  })

  it('continues under the same version when nothing moved', async () => {
    const { state, load } = server(['A', 'B', 'C', 'D', 'E'])
    const { result } = renderHook(() => usePagedNode<Row>(load, true, 0, 2))
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B']))
    act(() => result.current.loadMore())
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B', 'C', 'D']))
    expect(state.requests).toEqual([{ offset: 0, limit: 2 }, { offset: 2, limit: 2 }])
  })

  it('stops a server that makes no progress after bounded attempts, without repeating requests forever', async () => {
    // Always the same rows, whatever is asked for: the total says more exist but no page adds any.
    const load = vi.fn(async () => ({ items: [{ id: 'A' }, { id: 'B' }], total: 5 }))
    const { result } = renderHook(() => usePagedNode<Row>(load, true, 0, 2))
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B']))
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.error).toBe('changed'))
    expect(ids(result.current.items)).toEqual(['A', 'B'])
    expect(load.mock.calls.length).toBeLessThanOrEqual(1 + 2 + 3 * 2)
  })

  it('ignores Load more while a page is in flight', async () => {
    const { state, load } = server(['A', 'B', 'C', 'D', 'E'])
    const { result } = renderHook(() => usePagedNode<Row>(load, true, 0, 2))
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B']))
    act(() => { result.current.loadMore(); result.current.loadMore(); result.current.retry() })
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B', 'C', 'D']))
    expect(state.requests).toHaveLength(2)
  })

  it('rereads the loaded count on refresh, replaces only after success and clears on refusal', async () => {
    const { state, load } = server(['A', 'B', 'C', 'D', 'E'])
    const { result, rerender } = renderHook(({ token }) => usePagedNode<Row>(load, true, token, 2), { initialProps: { token: 0 } })
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B']))
    act(() => result.current.loadMore())
    await waitFor(() => expect(ids(result.current.items)).toEqual(['A', 'B', 'C', 'D']))
    state.order = ['E', 'A', 'B', 'C', 'D']
    rerender({ token: 1 })
    await waitFor(() => expect(ids(result.current.items)).toEqual(['E', 'A', 'B', 'C']))
    load.mockRejectedValueOnce(new ApiRequestError('offline', 503))
    rerender({ token: 2 })
    await waitFor(() => expect(result.current.error).toBe('failed'))
    expect(ids(result.current.items)).toEqual(['E', 'A', 'B', 'C'])
    load.mockRejectedValueOnce(new ApiRequestError('gone', 403))
    rerender({ token: 3 })
    await waitFor(() => expect(result.current.error).toBe('denied'))
    expect(result.current.items).toEqual([])
  })
})

/** A conversation's directory row, by its source Space and Session. */
const treeRow = (space: string, session: string) => document.querySelector<HTMLElement>(`[data-tree-row="${space}:${session}"]`)
const isRunning = (row: HTMLElement | null) => Boolean(row && within(row).queryByLabelText('Conversation running'))

/** The shared Run commands, as a conversation's controls use them, beside the list. */
function RunCommands({ spaceId, runId }: { spaceId: string; runId: string }) {
  const scope = useMemo(() => ({ spaceId }), [spaceId])
  const actions = useRunActions(runId, scope, () => {})
  return <div>
    <button type="button" onClick={() => void actions.perform({ kind: 'approve', requestId: 'auth-1' })}>Approve here</button>
    <button type="button" onClick={() => void actions.perform({ kind: 'stop' })}>Stop here</button>
    {actions.error && <p role="alert">{actions.error}</p>}
  </div>
}
/** A message sender reporting the way the Room and direct surfaces do: begin, confirm the accepted Runs, end. */
function Sender({ label, spaceId, sessionId, send }: { label: string; spaceId: string; sessionId: string; send: () => Promise<string[]> }) {
  const report = useLocalActivityReporter()
  return <button type="button" onClick={() => {
    const activity = report({ kind: 'sending', spaceId, sessionId })
    void send().then(runIds => activity.confirm({ runIds }), () => undefined).finally(() => activity.end())
  }}>{label}</button>
}
function renderWith(extra: ReactNode) {
  return render(<MemoryRouter initialEntries={['/agent-work']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
    <AgentAttentionProvider userId="user"><AgentWorkPage />{extra}</AgentAttentionProvider>
  </MemoryRouter>)
}
/** Two Spaces each with a Project whose conversation has the same id, so only the source Space tells them apart. */
function twoSpaces(isRunning: (space: string) => boolean | Promise<boolean> = () => false) {
  vi.mocked(projectsApi.list).mockImplementation(async (_params, options) => ({
    items: [{ id: `project-${options?.spaceId}`, space_id: options?.spaceId, name: options?.spaceId === 'space-a' ? 'Garden' : 'Launch' }],
    total: 1, limit: 50, offset: 0 }) as never)
  vi.mocked(projectsApi.conversations).mockImplementation(async (_project, _params, options) => {
    const running = await isRunning(options!.spaceId!)
    return { items: [conversation('session-old', { is_running: running })], empty_rooms: [], total: 1, limit: 50, offset: 0, list_version: 'v', viewer_can_write: true }
  })
}
async function expandBoth() {
  const directory = await openDirectory()
  // A Space or Project already opened (by a row needing action) stays open.
  for (const name of [/^Home/, /^Team/]) {
    const level = await within(directory).findByRole('button', { name })
    if (level.getAttribute('aria-expanded') === 'false') fireEvent.click(level)
  }
  for (const name of [/Garden/, /Launch/]) {
    const level = await within(directory).findByRole('button', { name })
    if (level.getAttribute('aria-expanded') === 'false') fireEvent.click(level)
  }
  await waitFor(() => expect(treeRow('space-a', 'session-old')).not.toBeNull())
  await waitFor(() => expect(treeRow('space-b', 'session-old')).not.toBeNull())
}
const sessionWork = (overrides: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'session', source_id: 'session-old' }, work_key: 'work-session', unread: false, read_states: [],
  operations: [{ kind: 'open_session', space_id: 'space-b', session_id: 'session-old', room_id: 'room-b', agent_id: 'agent-b' }], ...overrides })

/** A directory page whose row is running on these Runs at these status versions (null: one is unreadable). */
const listing = (running: boolean, runs: [string, number][] | null) => ({ items: [conversation('session-old', {
  is_running: running, running_runs: runs?.map(([run_id, status_version]) => ({ run_id, status_version })) ?? null,
})], empty_rooms: [], total: 1, limit: 50, offset: 0, list_version: 'v', viewer_can_write: true })

describe('Agent Work directory running status', () => {
  it('stops a conversation once the projection sees its Run end, even while a slow directory reread still reports it running', async () => {
    visible = [sessionWork({ group: 'working', runs: [workRun({ run_id: 'run-r', status: 'running', status_version: 1, session_id: 'session-old', ended_at: null })] })]
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, [['run-r', 1]]))
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    fireEvent.click(await within(directory).findByRole('button', { name: /Launch/ }))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    // The change triggers a directory reread that starts first, is slow, and was read before the Run ended.
    const reread = deferred<Awaited<ReturnType<typeof projectsApi.conversations>>>()
    vi.mocked(projectsApi.conversations).mockReturnValue(reread.promise)
    const projection = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockImplementation(query => query?.scope === 'all_visible' ? projection.promise : Promise.resolve(personal))
    const reads = vi.mocked(projectsApi.conversations).mock.calls.length
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(vi.mocked(projectsApi.conversations).mock.calls.length).toBeGreaterThan(reads))
    // The projection then sees that same Run end: the row stops without waiting for the directory.
    await act(async () => projection.resolve(page([sessionWork({ runs: [workRun({ run_id: 'run-r', status: 'succeeded', status_version: 2, session_id: 'session-old' })] })])))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
    // The older directory answer arrives late and cannot drag the row back to running.
    await act(async () => reread.resolve(listing(true, [['run-r', 1]])))
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false)
    visible = [sessionWork({ runs: [workRun({ run_id: 'run-r', status: 'succeeded', status_version: 2, session_id: 'session-old' })] })]
    vi.mocked(agentAttentionApi.list).mockImplementation(async query => query?.scope === 'all_visible' ? page(visible) : personal)
    // A newer directory read naming a Run the projection has not listed yet stands.
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, [['run-s', 1]]))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
  })

  it('keeps a conversation running while another Run in it still runs, or while a Run the read named is unlisted', async () => {
    const task = work({ identity: { kind: 'task', source_id: 'task-1' }, work_key: 'task-1', group: 'working', unread: false, read_states: [],
      runs: [workRun({ run_id: 'run-y', status: 'running', status_version: 1, session_id: 'session-old', ended_at: null })] })
    visible = [sessionWork({ group: 'working', runs: [workRun({ run_id: 'run-r', status: 'running', status_version: 1, session_id: 'session-old', ended_at: null })] }), task]
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, [['run-r', 1], ['run-y', 1]]))
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    fireEvent.click(await within(directory).findByRole('button', { name: /Launch/ }))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    visible = [sessionWork({ runs: [workRun({ run_id: 'run-r', status: 'succeeded', status_version: 2, session_id: 'session-old' })] }), task]
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(vi.mocked(agentAttentionApi.list).mock.calls.filter(([query]) => query?.scope === 'all_visible').length).toBeGreaterThan(1))
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    // The parallel Run leaves the projection unlisted (and another seen ended is not one the read named):
    // the directory's claim about run-y is unanswered, so the row keeps running.
    visible = [sessionWork({ runs: [workRun({ run_id: 'run-r', status: 'succeeded', status_version: 2, session_id: 'session-old' }), workRun({ run_id: 'run-z', status: 'failed', status_version: 2, session_id: 'session-old' })] }), { ...task, group: 'recently_finished', runs: [] }]
    await act(async () => emit({ type: 'attention.snapshot', seq: 3, version: 'v3', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(vi.mocked(agentAttentionApi.list).mock.calls.filter(([query]) => query?.scope === 'all_visible').length).toBeGreaterThan(2))
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
  })
})

describe('Agent Work immediate command feedback', () => {
  it('marks only the source Space row while a slow send is pending, clears a failure, and keeps a concurrent send', async () => {
    twoSpaces()
    const first = deferred<string[]>()
    const second = deferred<string[]>()
    renderWith(<>
      <Sender label="Send first" spaceId="space-b" sessionId="session-old" send={() => first.promise} />
      <Sender label="Send second" spaceId="space-b" sessionId="session-old" send={() => second.promise} />
    </>)
    await expandBoth()
    fireEvent.click(screen.getByRole('button', { name: 'Send first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send second' }))
    await waitFor(() => expect(within(treeRow('space-b', 'session-old')!).getByText('Sending…')).toBeVisible())
    // The same conversation id in another Space is a different conversation.
    expect(within(treeRow('space-a', 'session-old')!).queryByText('Sending…')).toBeNull()
    // One send fails: only its hint ends; the other is still waiting for its answer.
    await act(async () => first.reject(new Error('offline')))
    expect(within(treeRow('space-b', 'session-old')!).getByText('Sending…')).toBeVisible()
    // Accepted: no premature "done"; the row keeps running until the projection shows that Run.
    await act(async () => second.resolve(['run-new']))
    expect(within(treeRow('space-b', 'session-old')!).queryByText('Sending…')).toBeNull()
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    visible = [sessionWork({ runs: [workRun({ run_id: 'run-new', status: 'succeeded', session_id: 'session-old' })] })]
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
    expect(isRunning(treeRow('space-a', 'session-old'))).toBe(false)
  })

  it('ends a pending hint when its sender unmounts, so a switched conversation leaves no stuck row', async () => {
    twoSpaces()
    const never = deferred<string[]>()
    function Switchable() {
      const [shown, setShown] = useState(true)
      return <>{shown && <Sender label="Send" spaceId="space-b" sessionId="session-old" send={() => never.promise} />}
        <button type="button" onClick={() => setShown(false)}>Switch away</button></>
    }
    renderWith(<Switchable />)
    await expandBoth()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(within(treeRow('space-b', 'session-old')!).getByText('Sending…')).toBeVisible())
    fireEvent.click(screen.getByRole('button', { name: 'Switch away' }))
    await waitFor(() => expect(within(treeRow('space-b', 'session-old')!).queryByText('Sending…')).toBeNull())
  })

  it('shows a slow decision on the exact work row without hiding its reasons, reverts on failure, and converges after a retry', async () => {
    const reasons = (space: string) => [
      { kind: 'authorization' as const, run_id: 'run-b', authorization_request_id: 'auth-1', responsible: { kind: 'user' as const, id: 'user', display_name: 'Reader' } },
      ...(space === 'space-b' ? [{ kind: 'awaiting_answer' as const, message_id: 'message-q', session_id: 'session-old', agent_id: 'agent-b', responsible: { kind: 'user' as const, id: 'user', display_name: 'Reader' } }] : []),
    ]
    const held = (space: string) => sessionWork({ space_id: space, work_key: `work-${space}`, title: `Held in ${space}`, group: 'needs_you', reasons: reasons(space),
      runs: [workRun({ run_id: 'run-b', status: 'waiting_for_review', session_id: 'session-old', ended_at: null })] })
    personal = page([held('space-b'), held('space-a')], { counts: { needs_you: 2, recently_finished: 0, working: 0, waiting: 0, idle: 0 } })
    const approve = deferred<unknown>()
    vi.mocked(authorizationRequestsApi.approve).mockReturnValueOnce(approve.promise as never)
    vi.mocked(runsApi.get).mockResolvedValue(run({ status: 'running' }))
    renderWith(<RunCommands spaceId="space-b" runId="run-b" />)
    const rowB = () => document.querySelector<HTMLElement>('[data-work-row="work-space-b"]')!
    const rowA = () => document.querySelector<HTMLElement>('[data-work-row="work-space-a"]')!
    await waitFor(() => expect(rowB()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Approve here' }))
    await waitFor(() => expect(within(rowB()).getByText('Submitting decision…')).toBeVisible())
    // Not reported as done, and nothing the server still lists is hidden.
    expect(within(rowB()).getByText('Needs action')).toBeVisible()
    expect(within(rowB()).getByText('Authorization required')).toBeVisible()
    expect(within(rowB()).getByText('Waiting for an answer')).toBeVisible()
    expect(within(rowA()).queryByText('Submitting decision…')).toBeNull()
    await act(async () => approve.reject(new ApiRequestError('Approval failed', 500)))
    expect(await screen.findByRole('alert')).toHaveTextContent('Approval failed')
    expect(within(rowB()).queryByText('Submitting decision…')).toBeNull()
    expect(within(rowB()).getByText('Authorization required')).toBeVisible()
    // Retry is the same control; once confirmed, only the answered request leaves the row.
    vi.mocked(authorizationRequestsApi.approve).mockResolvedValueOnce({} as never)
    fireEvent.click(screen.getByRole('button', { name: 'Approve here' }))
    await waitFor(() => expect(within(rowB()).queryByText('Authorization required')).toBeNull())
    expect(within(rowB()).getByText('Waiting for an answer')).toBeVisible()
    expect(within(rowB()).getByText('Needs action')).toBeVisible()
    expect(within(rowA()).getByText('Authorization required')).toBeVisible()
    // The projection catches up: the server's own state governs again.
    const after = { ...held('space-b'), reasons: reasons('space-b').slice(1), runs: [workRun({ run_id: 'run-b', status: 'running', session_id: 'session-old', ended_at: null })] }
    personal = page([after, held('space-a')], { counts: { needs_you: 2, recently_finished: 0, working: 0, waiting: 0, idle: 0 } })
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    expect(within(rowB()).getByText('Waiting for an answer')).toBeVisible()
    expect(within(rowB()).queryByText('Authorization required')).toBeNull()
  })

  it('keeps a stop labelled until the projection shows the Run stopping, and drops it on failure', async () => {
    const active = (status: string) => sessionWork({ group: 'working', title: 'Running work', runs: [workRun({ run_id: 'run-b', status: status as never, session_id: 'session-old', ended_at: null })] })
    personal = page([active('running')], { counts: { needs_you: 0, recently_finished: 0, working: 1, waiting: 0, idle: 0 } })
    const stop = deferred<unknown>()
    vi.mocked(runsApi.requestStop).mockReturnValueOnce(stop.promise as never).mockResolvedValueOnce({} as never)
    vi.mocked(runsApi.get).mockResolvedValue(run({ status: 'cancelling' }))
    renderWith(<RunCommands spaceId="space-b" runId="run-b" />)
    const row = () => document.querySelector<HTMLElement>('[data-work-row="work-session"]')!
    await waitFor(() => expect(row()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Stop here' }))
    await waitFor(() => expect(within(row()).getByText('Stopping…')).toBeVisible())
    await act(async () => stop.reject(new ApiRequestError('Stop failed', 500)))
    expect(within(row()).queryByText('Stopping…')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Stop here' }))
    await waitFor(() => expect(runsApi.requestStop).toHaveBeenCalledTimes(2))
    // Accepted but still running in the projection: still stopping, never shown as stopped.
    await waitFor(() => expect(runsApi.get).toHaveBeenCalled())
    expect(within(row()).getByText('Stopping…')).toBeVisible()
    personal = page([active('cancelling')], { counts: { needs_you: 0, recently_finished: 0, working: 1, waiting: 0, idle: 0 } })
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(within(row()).queryByText('Stopping…')).toBeNull())
  })
})

describe('Agent Work running state never follows response order', () => {
  const allVisibleReads = () => vi.mocked(agentAttentionApi.list).mock.calls.filter(([query]) => query?.scope === 'all_visible').length

  it('counterexample: A ending while B starts keeps the directory row running for B', async () => {
    visible = [sessionWork({ group: 'working', runs: [workRun({ run_id: 'run-a', status: 'running', status_version: 1, session_id: 'session-old', ended_at: null })] })]
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, [['run-a', 1]]))
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    fireEvent.click(await within(directory).findByRole('button', { name: /Launch/ }))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    // A change starts a slow directory reread; it is answered after A ended and B started.
    const reread = deferred<Awaited<ReturnType<typeof projectsApi.conversations>>>()
    vi.mocked(projectsApi.conversations).mockReturnValue(reread.promise)
    const projection = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockImplementation(query => query?.scope === 'all_visible' ? projection.promise : Promise.resolve(personal))
    const reads = vi.mocked(projectsApi.conversations).mock.calls.length
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(vi.mocked(projectsApi.conversations).mock.calls.length).toBeGreaterThan(reads))
    // The projection sees A end but has not listed B yet.
    await act(async () => projection.resolve(page([sessionWork({ runs: [workRun({ run_id: 'run-a', status: 'succeeded', status_version: 2, session_id: 'session-old' })] })])))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
    // The directory answer arrives last and rests on B, which nothing has shown stopping: B is kept.
    await act(async () => reread.resolve(listing(true, [['run-b2', 1]])))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    // Only B's own end, once the projection lists it, answers that claim.
    visible = [sessionWork({ runs: [workRun({ run_id: 'run-a', status: 'succeeded', status_version: 2, session_id: 'session-old' }), workRun({ run_id: 'run-b2', status: 'succeeded', status_version: 2, session_id: 'session-old' })] })]
    vi.mocked(agentAttentionApi.list).mockImplementation(async query => query?.scope === 'all_visible' ? page(visible) : personal)
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, [['run-b2', 1]]))
    const before = allVisibleReads()
    await act(async () => emit({ type: 'attention.snapshot', seq: 3, version: 'v3', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(allVisibleReads()).toBeGreaterThan(before))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
  })

  it('keeps the directory answer when it cannot name every Run (an unreadable one)', async () => {
    visible = [sessionWork({ runs: [workRun({ run_id: 'run-a', status: 'succeeded', status_version: 2, session_id: 'session-old' })] })]
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, null))
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    fireEvent.click(await within(directory).findByRole('button', { name: /Launch/ }))
    await waitFor(() => expect(treeRow('space-b', 'session-old')).not.toBeNull())
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
  })

  /**
   * Opens the directory on `run-r` running at version 1, then has one attention change start a slow
   * directory reread and a slow projection read. The directory answers first, from a later server
   * state (`directoryVersion`); the projection answers last with `late`, an older state of the same Run.
   */
  async function lateProjection(directoryVersion: number, late: AgentAttentionRun) {
    visible = [sessionWork({ group: 'working', runs: [workRun({ run_id: 'run-r', status: 'running', status_version: 1, session_id: 'session-old', ended_at: null })] })]
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, [['run-r', 1]]))
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    fireEvent.click(await within(directory).findByRole('button', { name: /Launch/ }))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    const reread = deferred<Awaited<ReturnType<typeof projectsApi.conversations>>>()
    vi.mocked(projectsApi.conversations).mockReturnValue(reread.promise)
    const projection = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockImplementation(query => query?.scope === 'all_visible' ? projection.promise : Promise.resolve(personal))
    const reads = vi.mocked(projectsApi.conversations).mock.calls.length
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(vi.mocked(projectsApi.conversations).mock.calls.length).toBeGreaterThan(reads))
    vi.mocked(projectsApi.conversations).mockResolvedValue(listing(true, [['run-r', directoryVersion]]))
    await act(async () => reread.resolve(listing(true, [['run-r', directoryVersion]])))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    await act(async () => projection.resolve(page([sessionWork({ runs: [late] })])))
  }
  /** Publishes the projection's next view of `run-r` and waits until the window has reread it. */
  async function project(next: AgentAttentionRun, seq: number) {
    visible = [sessionWork({ group: next.status === 'running' || next.status === 'queued' ? 'working' : 'recently_finished', runs: [next] })]
    vi.mocked(agentAttentionApi.list).mockImplementation(async query => query?.scope === 'all_visible' ? page(visible) : personal)
    const before = allVisibleReads()
    await act(async () => emit({ type: 'attention.snapshot', seq, version: `v${seq}`, page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(allVisibleReads()).toBeGreaterThan(before))
  }
  const runR = (status: AgentAttentionRun['status'], status_version?: number) =>
    workRun({ run_id: 'run-r', status, status_version, session_id: 'session-old', ended_at: status === 'running' || status === 'queued' ? null : '2026-12-06T00:00:00Z' })

  it('counterexample: a failed Run requeued under the same id stays running when its failure arrives late, and clears on its real end', async () => {
    // Failed at version 2, requeued at 3: the directory read the requeue; the projection answers last with the failure.
    await lateProjection(3, runR('failed', 2))
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    // Its run, then its real end at a later version, are answered by the projection at once.
    await project(runR('running', 4), 3)
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    await project(runR('succeeded', 5), 4)
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
  })

  it('counterexample: a review hold arriving after the resumed read does not hide the resumed Run', async () => {
    // Held for review at version 2, resumed after approval at 3: the directory read the resume.
    await lateProjection(3, runR('waiting_for_review', 2))
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    // The same version disagreeing, or no version at all (a stream frame), is not a later state: kept.
    await project(runR('succeeded', 3), 3)
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    await project(runR('succeeded'), 4)
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    // A real hold or end after the read clears it.
    await project(runR('waiting_for_review', 4), 5)
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
  })

  it('counterexample: a send receipt naming A and B is not released when only A is seen ended', async () => {
    twoSpaces()
    const sent = deferred<string[]>()
    personal = page([sessionWork({ title: 'Session work', runs: [] })], { counts: { needs_you: 0, recently_finished: 1, working: 0, waiting: 0, idle: 0 } })
    renderWith(<Sender label="Send" spaceId="space-b" sessionId="session-old" send={() => sent.promise} />)
    await expandBoth()
    const forMe = () => document.querySelector<HTMLElement>('[data-work-row="work-session"]')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => sent.resolve(['run-a', 'run-b2']))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    // Both windows list A ended; B is not listed anywhere yet.
    const onlyA = sessionWork({ title: 'Session work', runs: [workRun({ run_id: 'run-a', status: 'succeeded', session_id: 'session-old' })] })
    visible = [onlyA]
    personal = page([onlyA], { counts: { needs_you: 0, recently_finished: 1, working: 0, waiting: 0, idle: 0 } })
    let before = allVisibleReads()
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(allVisibleReads()).toBeGreaterThan(before))
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    fireEvent.mouseDown(screen.getByRole('tab', { name: /For me/ }), { button: 0 })
    await waitFor(() => expect(forMe()).not.toBeNull())
    expect(isRunning(forMe())).toBe(true)
    // Once B is listed too, the projection governs: both ended, nothing running.
    const both = sessionWork({ title: 'Session work', runs: [workRun({ run_id: 'run-a', status: 'succeeded', session_id: 'session-old' }), workRun({ run_id: 'run-b2', status: 'succeeded', session_id: 'session-old' })] })
    visible = [both]
    personal = page([both], { counts: { needs_you: 0, recently_finished: 1, working: 0, waiting: 0, idle: 0 } })
    before = allVisibleReads()
    await act(async () => emit({ type: 'attention.snapshot', seq: 3, version: 'v3', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(isRunning(forMe())).toBe(false))
    fireEvent.mouseDown(screen.getByRole('tab', { name: /All conversations/ }), { button: 0 })
    await waitFor(() => expect(allVisibleReads()).toBeGreaterThan(before))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
  })
})

describe('Agent Work decisions on a work with later pages', () => {
  it('keeps the server Needs action in For me and the directory when the other approval is on a later page', async () => {
    twoSpaces()
    const reason = { kind: 'authorization' as const, run_id: 'run-b', authorization_request_id: 'auth-1', responsible: { kind: 'user' as const, id: 'user', display_name: 'Reader' } }
    const held = (cursor: string | null) => sessionWork({ title: 'Held work', group: 'needs_you', reasons: [reason], runs_next_cursor: cursor, visible_run_count: cursor ? 2 : 1,
      runs: [workRun({ run_id: 'run-b', status: 'waiting_for_review', session_id: 'session-old', ended_at: null })] })
    const counts = { needs_you: 1, recently_finished: 0, working: 0, waiting: 0, idle: 0 }
    personal = page([held('later')], { counts })
    visible = [held('later')]
    vi.mocked(authorizationRequestsApi.approve).mockResolvedValue({} as never)
    vi.mocked(runsApi.get).mockResolvedValue(run({ status: 'running' }))
    renderWith(<RunCommands spaceId="space-b" runId="run-b" />)
    const row = () => document.querySelector<HTMLElement>('[data-work-row="work-session"]')!
    await waitFor(() => expect(row()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Approve here' }))
    // A's own reason leaves the row once confirmed; B, unread on the next page, still needs the person.
    await waitFor(() => expect(within(row()).queryByText('Authorization required')).toBeNull())
    expect(within(row()).getByText('Needs action')).toBeVisible()
    await expandBoth()
    expect(within(treeRow('space-b', 'session-old')!).getByText('Needs action')).toBeVisible()
    // Contrast: with every reason on this page, the answered one was the only one left.
    personal = page([held(null)], { counts })
    visible = [held(null)]
    const before = vi.mocked(agentAttentionApi.list).mock.calls.length
    await act(async () => emit({ type: 'attention.snapshot', seq: 2, version: 'v2', page: personal, unread_count: 0, notices: [] }))
    await waitFor(() => expect(vi.mocked(agentAttentionApi.list).mock.calls.length).toBeGreaterThan(before))
    await waitFor(() => expect(within(treeRow('space-b', 'session-old')!).queryByText('Needs action')).toBeNull())
    fireEvent.mouseDown(screen.getByRole('tab', { name: /For me/ }), { button: 0 })
    await waitFor(() => expect(within(row()).queryByText('Needs action')).toBeNull())
  })
})

describe('Agent Work stop after its scope is discarded', () => {
  it('ends the stop hint when the Run changes during a slow reread, instead of confirming it late', async () => {
    const active = sessionWork({ group: 'working', title: 'Running work', runs: [workRun({ run_id: 'run-b', status: 'running', session_id: 'session-old', ended_at: null })] })
    personal = page([active], { counts: { needs_you: 0, recently_finished: 0, working: 1, waiting: 0, idle: 0 } })
    vi.mocked(runsApi.requestStop).mockResolvedValue({} as never)
    const reread = deferred<ReturnType<typeof run>>()
    vi.mocked(runsApi.get).mockReturnValueOnce(reread.promise)
    function Switching() {
      const [runId, setRunId] = useState('run-b')
      return <><RunCommands spaceId="space-b" runId={runId} /><button type="button" onClick={() => setRunId('run-other')}>Open another Run</button></>
    }
    renderWith(<Switching />)
    const row = () => document.querySelector<HTMLElement>('[data-work-row="work-session"]')!
    await waitFor(() => expect(row()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Stop here' }))
    await waitFor(() => expect(runsApi.get).toHaveBeenCalled())
    expect(within(row()).getByText('Stopping…')).toBeVisible()
    // The same controls now serve another Run: this command's feedback is no longer theirs.
    fireEvent.click(screen.getByRole('button', { name: 'Open another Run' }))
    await waitFor(() => expect(within(row()).queryByText('Stopping…')).toBeNull())
    // The slow reread answers afterwards (the Run is still running): it must not bring back a confirmed hint.
    await act(async () => reread.resolve(run({ status: 'running' })))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(within(row()).queryByText('Stopping…')).toBeNull()
  })
})
