import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useNavigate, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionStreamFrame, AgentWorkItem, ConversationStatusPage } from '@rainver/protocol'
import { agentAttentionApi, agentsApi, authorizationRequestsApi, projectsApi, roomsApi, runsApi, sessionsApi, ApiRequestError } from '../../api/client'
import { useConversationScope } from '../conversation/ConversationScope'
import { deferred, page, run, statusPage, turn, work, workRun } from './fixtures.test-support'
import { SidecarTransfer, useSidecarTransfer, type Transfer } from '../conversation/SidecarTransfer'
import { RecentConversations } from './ConversationTree'
import { readRecent, recentFirst } from './recentConversations'
import { useShownRuns } from '../runs/shownRuns'
import { useRunActions } from '../runs/useRunActions'
import { useLocalActivityReporter } from './useLocalActivity'
import AgentWorkPage from './AgentWorkPage'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import { AttentionStore } from './attentionStore'
import { readWholeList, summarizeAttention, usePagedNode, type PageRequest } from './conversationDirectory'
import i18n from '../../i18n'
import { fakeProjectStream } from '../../test/projectStream'

vi.mock('../../api/client', async original => {
  const actual = await original<typeof import('../../api/client')>()
  return { ...actual, queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })), agentAttentionApi: { conversationStatuses: vi.fn(), list: vi.fn(), item: vi.fn(), itemResults: vi.fn(), conversation: vi.fn(), setReadState: vi.fn(), recordViews: vi.fn(), stream: vi.fn(), snapshot: vi.fn() },
    runsApi: { get: vi.fn(), turn: vi.fn(), authorizationRequests: vi.fn(), requestStop: vi.fn(), resume: vi.fn(), abandon: vi.fn(), artifacts: vi.fn() },
    authorizationRequestsApi: { approve: vi.fn(), reject: vi.fn() },
    roomsApi: { get: vi.fn(), messages: vi.fn(async () => ({ items: [] })) },
    agentsApi: { get: vi.fn(), conversationBackends: vi.fn() },
    sessionsApi: { messages: vi.fn(), recent: vi.fn(), list: vi.fn() },
    projectsApi: { get: vi.fn(), list: vi.fn(), conversations: vi.fn(), streamUpdates: vi.fn() },
  }
})
const reader = vi.hoisted(() => ({ spacesError: null as 'failed' | 'denied' | null, reloadSpaces: vi.fn(), userId: 'user', activeSpaceId: null, preferredSpaceId: 'space-a',
  spaces: [{ id: 'space-a', name: 'Home', role: 'member' }, { id: 'space-b', name: 'Team', role: 'owner' }] }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => reader }))
// The shared surface is covered by its own suites; here it shows which conversation and Space it was given.
vi.mock('../conversation/ConversationSurface', () => ({ ConversationSurface: (props: { focusRefs?: Transfer["focusRefs"]; implicitInputResource?: Transfer["file"]; recipientAgentId?: string; conversationId: string; spaceId: string; readOnly?: boolean; pendingControls?: ReactNode; onMessagesDisplayed?: (ids: string[]) => void }) => {
  const scope = useConversationScope()
  useEffect(() => { props.onMessagesDisplayed?.(['message-q']) }, [props.onMessagesDisplayed])
  // Like the real surface: a read-only viewer gets no composer.
  return <div data-testid="surface" data-task={props.focusRefs?.[0]?.id} data-file={props.implicitInputResource?.displayName}
    data-recipient={props.recipientAgentId} data-session={props.conversationId} data-space={scope.spaceId}>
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
/** What the server has committed when no window lists it yet. */
let committed: AgentWorkItem[] | null = null
/** What the status endpoint knows: that, or every work either window lists, the directory's copy first. */
const serverWorks = () => committed ?? [...new Map([...personal.items, ...visible].map(item => [`${item.space_id}:${item.work_key}`, item])).values()]
let visible: AgentWorkItem[] = []
/** Sends a later stream frame, as a committed source or ACL change would. */
let emit: (frame: AgentAttentionStreamFrame) => void = () => {}
/** The Project's own live invalidation, which a member-row change (a role change) also sends. */
let projectStream: ReturnType<typeof fakeProjectStream>
const conversationRead = (session = 'session-old', overrides: Partial<Awaited<ReturnType<typeof agentAttentionApi.conversation>>> = {}) =>
  ({ space_id: 'space-b', session_id: session, reasons: [], task_ids: [], runs: [], next_cursor: null, ...overrides })
const recentB = vi.fn<typeof sessionsApi.recent>()
function recentPage(ids: string[], space = 'space-b'): Awaited<ReturnType<typeof sessionsApi.recent>> {
  return {
    space_id: space, user_id: reader.userId, list_version: 'stable', total: ids.length,
    items: ids.map(id => ({ id, title: 'Conversation ' + id, room_id: 'room-b', project_id: 'project-b',
      project_name: 'Launch', agent_id: null, activity: '2026-10-20T10:00:00Z' })),
  }
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  void i18n.changeLanguage('en')
  personal = page([])
  visible = []
  committed = null
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (onFrame, options) => {
    emit = onFrame
    onFrame({ type: 'attention.snapshot', seq: 1, version: 'initial', page: personal, unread_count: 0, notices: [] })
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.snapshot).mockRejectedValue(new Error('snapshot unavailable'))
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  projectStream = fakeProjectStream(projectsApi.streamUpdates)
  vi.mocked(agentAttentionApi.recordViews).mockResolvedValue({ read_count: 0, read_states: [] })
  vi.mocked(agentAttentionApi.list).mockImplementation(async query => query?.scope === 'all_visible' ? page(visible) : personal)
  vi.mocked(agentAttentionApi.conversationStatuses).mockImplementation(async keys => statusPage(keys, serverWorks()))
  vi.mocked(agentAttentionApi.item).mockRejectedValue(new ApiRequestError('missing', 404))
  vi.mocked(agentAttentionApi.conversation).mockImplementation(async target => conversationRead(target.session_id))
  vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [], next_cursor: null })
  vi.mocked(projectsApi.get).mockResolvedValue({ id: 'project-b', space_id: 'space-b', name: 'Launch', status: 'archived' } as never)
  vi.mocked(projectsApi.list).mockImplementation(async (_params, options) => ({ items: options?.spaceId === 'space-b'
    ? [{ id: 'project-b', space_id: 'space-b', name: 'Launch' }] : [], total: options?.spaceId === 'space-b' ? 1 : 0, limit: 50, offset: 0 }) as never)
  vi.mocked(projectsApi.conversations).mockResolvedValue({ items: [conversation('session-old')], empty_rooms: [], total: 1, limit: 50, offset: 0, viewer_can_write: true })
  recentB.mockReset().mockImplementation(async () => recentPage(['session-old']))
  vi.mocked(sessionsApi.recent).mockImplementation(async (params, opts) =>
    opts.spaceId === 'space-b' ? recentB(params, opts) : recentPage([], opts.spaceId!))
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

describe('summarizeAttention', () => {
  const project = { kind: 'project', projectId: 'project-b' } as const, direct = { kind: 'direct' } as const
  /** As a store without anything newer counts them. */
  const summarize = (items: AgentWorkItem[]) => { const store = new AttentionStore('user'); return summarizeAttention(items, item => store.marks(item))('space-b') }
  const reply = (id: string, session: string) => ({ subject: { kind: 'message' as const, schema_version: 1 as const, message_id: id, revision: 'r' }, unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: session })
  const task = (sessions: string[], change: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'task', source_id: 'task-1' }, work_key: 'task-1', activity: null, project_id: 'project-b', runs: [], active_session_ids: [],
    unread_session_ids: sessions, read_states: sessions.map(id => reply(`in-${id}`, id)), operations: [{ kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }], ...change })
  const chat = (id: string, change: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'session', source_id: id }, work_key: id, project_id: null, activity: null, unread: false, read_states: [], group: 'idle',
    operations: [{ kind: 'open_session', space_id: 'space-b', session_id: id, room_id: null, agent_id: 'agent-d' }], ...change })

  it('counts distinct works once and keeps needs-action and unread apart', () => {
    const replying = task(['session-1', 'session-2'])
    const asked = { ...question('session-3'), unread: true, unread_session_ids: ['session-3'] }
    const decision = work({ work_key: 'decision', project_id: 'project-b', group: 'needs_you', unread: true,
      reasons: [{ kind: 'proposal', proposal_id: 'p', responsible: { kind: 'user', id: 'user', display_name: 'Reader' } }],
      read_states: [{ subject: { kind: 'proposal', schema_version: 1, proposal_id: 'p', revision: 'pending' }, unread: true, manual_unread: false, read_at: null, state_version: 0 }] })
    const own = chat('direct-1', { unread: true, unread_session_ids: ['direct-1'], read_states: [reply('own', 'direct-1')] })
    const elsewhere = work({ space_id: 'space-a', work_key: 'other-space', unread: true })
    const summary = summarize([replying, asked, decision, own, elsewhere])
    // The Task replying in two conversations is one unread work. An unread reply that asks counts in both, a pending decision only as needing action.
    expect(summary.counts(project)).toEqual({ needs: 2, unread: 2 })
    expect(summary.counts(direct)).toEqual({ needs: 0, unread: 1 })
    expect(summary.counts()).toEqual({ needs: 2, unread: 3 })
    expect(summary.sessionWork.get('session-3')?.work_key).toBe('work-session-3')
    // The same works while Agents go on: nothing is counted as unread, and what the viewer owes stays.
    const active = summarize([{ ...replying, active_session_ids: ['session-1', 'session-2'] }, { ...asked, activity: 'executing' }, decision, { ...own, activity: 'waiting' }])
    expect(active.counts()).toEqual({ needs: 2, unread: 0 })
  })

  it('leaves a Task or Run with neither a Project nor a conversation to its Space alone', () => {
    const alone = task([], { project_id: null, unread_session_ids: [], read_states: [{ subject: { kind: 'task', schema_version: 1, task_id: 'task-1', revision: 'done' }, unread: true, manual_unread: false, read_at: null, state_version: 0 }] })
    const run = work({ work_key: 'run-1', project_id: null, activity: null, group: 'needs_you', unread: false, read_states: [], reasons: [{ kind: 'run_decision', run_id: 'run-b', responsible: { kind: 'user', id: 'user', display_name: 'Reader' } }] })
    const summary = summarize([alone, run])
    expect(summary.counts()).toEqual({ needs: 1, unread: 1 })
    expect(summary.counts(direct)).toEqual({ needs: 0, unread: 0 })
  })

  it('marks where an answer is owed by the viewer, not where somebody else owes one', () => {
    const room = (id: string, project: string) => chat(id, { project_id: project, operations: [{ kind: 'open_session', space_id: 'space-b', session_id: id, room_id: `room-${id}`, agent_id: 'agent-b' }] })
    const asks = (session: string, person: string): AgentWorkItem['reasons'][number] => ({ kind: 'awaiting_answer', message_id: `q-${session}`, session_id: session, agent_id: 'agent-b', responsible: { kind: 'user', id: person, display_name: null } })
    const both = task([], { group: 'needs_you', unread: false, reasons: [asks('mine', 'user'), asks('theirs', 'someone')] })
    const summary = summarize([both, room('mine', 'project-b'), room('theirs', 'project-c')])
    expect([summary.counts(project), summary.counts({ kind: 'project', projectId: 'project-c' }), summary.counts()].map(({ needs }) => needs)).toEqual([1, 0, 1])
  })

  it.each([
    ['by the direct chat’s own work', [chat('direct-1')], []],
    ['by the Task’s Run in it', [], [workRun({ run_id: 'run-d', session_id: 'direct-1', room_id: null })]],
  ] as const)('counts a Task once where the conversation it replies in is listed, and once in its Space: known %s', (_how, own, runs) => {
    const lone = task(['direct-1'], { project_id: null, runs: [...runs] })
    const summary = summarize([lone, ...own])
    expect(summary.counts(direct)).toEqual({ needs: 0, unread: 1 })
    expect(summary.counts()).toEqual({ needs: 0, unread: 1 })
    // Of a Project, it belongs there as well: the row under Direct chats and the Project's own Task are one work.
    const owned = summarize([{ ...lone, project_id: 'project-b' }, ...own])
    expect([owned.counts(project), owned.counts(direct), owned.counts()]).toEqual(Array(3).fill({ needs: 0, unread: 1 }))
  })

  it('marks a node only for the conversations whose reply is shown there now', () => {
    const room = chat('room-1', { project_id: 'project-b', operations: [{ kind: 'open_session', space_id: 'space-b', session_id: 'room-1', room_id: 'room-b', agent_id: 'agent-b' }] })
    const both = task(['direct-1', 'room-1'], { project_id: null, active_session_ids: ['direct-1'] })
    const summary = summarize([both, chat('direct-1', { activity: 'executing', group: 'working' }), room])
    expect([summary.counts(project), summary.counts(direct), summary.counts()]).toEqual([{ needs: 0, unread: 1 }, { needs: 0, unread: 0 }, { needs: 0, unread: 1 }])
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
    expect(screen.getByRole('link', { name: 'Open full conversation' })).toHaveAttribute('href', '/spaces/space-b/projects/project-b/rooms?room=room-b&conversation=session-old')
    expect(screen.queryByRole('button', { name: 'Mark unread and return' })).not.toBeInTheDocument()
    expect(sessionsApi.list).not.toHaveBeenCalled()
  })

  it('routes the notebook marker to the original scoped project and session even after a rename', async () => {
    vi.mocked(sessionsApi.list).mockResolvedValue({items:[{id:'ask',space_id:'space-b',project_id:'project-b',
      user_id:'user',title:'Renamed',status:'active',project_folder_id:null,agent_id:null,notebook_chat:true,
      created_at:'2026-10-20T10:00:00Z',updated_at:'2026-10-20T10:00:00Z'}],total:1,limit:50,offset:0})
    function Address() {
      const location=useLocation()
      return <output>{location.pathname+location.search}</output>
    }
    render(<MemoryRouter initialEntries={['/agent-work']}><Address />
      <AgentAttentionProvider userId="user"><AgentWorkPage /></AgentAttentionProvider>
    </MemoryRouter>)
    const directory=await openDirectory()
    toggle('Team')
    toggle(/Direct chats/)
    fireEvent.click(await within(directory).findByRole('button',{name:/Renamed/}))
    expect(screen.getByText('/spaces/space-b/projects/project-b/notes?notebookSession=ask')).toBeInTheDocument()
    expect(screen.queryByTestId('direct-chat')).toBeNull()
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
    await act(async () => { fireEvent.mouseDown(screen.getByRole('tab', { name: /All conversations/ }), { button: 0 }) })
    // The expanded directory and its selection survived the switch.
    expect(within(directory).getByRole('button', { name: /Conversation session-old/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('textbox', { name: 'Reply editor' })).toHaveValue('half-written reply')
  })

  it('follows what the stream announced to a hidden tab once the person returns: the directory and the open conversation, each once', async () => {
    renderPage()
    const directory = await openDirectory()
    toggle('Team'); await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/); fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    await screen.findByTestId('surface')
    await waitFor(() => expect(agentAttentionApi.conversation).toHaveBeenCalled())
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const asked = () => [projectsApi.list, projectsApi.conversations, agentAttentionApi.conversation].map(read => vi.mocked(read).mock.calls.length)
    const before = asked()
    for (const seq of [2, 3]) await act(async () => emit({ type: 'attention.invalidation', seq, version: `v${seq}`, page: null, unread_count: 0, notices: [] }))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(asked()).toEqual(before)
    visibility.mockReturnValue('visible')
    act(() => { fireEvent(document, new Event('visibilitychange')); fireEvent(window, new Event('focus')) })
    await waitFor(() => expect(asked()).toEqual(before.map(times => times + 1)))
    visibility.mockRestore()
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
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id }))
    vi.mocked(runsApi.artifacts).mockImplementation(async id => id === 'run-empty' ? { items: [], total: 0 } as never : { items: [{ id: 'artifact-1', title: 'Launch report' }], total: 1 } as never)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Outputs and options' }))
    const drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
    expect(await within(drawer).findByRole('link', { name: 'Launch report' })).toHaveAttribute('href', '/spaces/space-b/artifacts/artifact-1')
    expect(agentAttentionApi.itemResults).toHaveBeenCalledWith({ kind: 'run', source_id: 'run-b', space_id: 'space-b' }, { cursor: null, limit: 5 }, expect.anything())
    expect(drawer.querySelector('a[href*="/runs"]')).toBeNull()
    expect(runsApi.get).toHaveBeenCalledWith('run-b', expect.objectContaining({ spaceId: 'space-b' }))
    // A second click while the page is in flight sends nothing more.
    const more = within(drawer).getByRole('button', { name: 'Show earlier outputs' })
    fireEvent.click(more)
    fireEvent.click(more)
    expect(vi.mocked(agentAttentionApi.itemResults).mock.calls.filter(([, request]) => request?.cursor === 'cursor-1')).toHaveLength(1)
    await act(async () => resolveMore({ runs: [workRun({ run_id: 'run-earlier', agent_name: 'Earlier' }), workRun({ run_id: 'run-empty', agent_name: 'Left nothing' }), workRun({ agent_name: 'Builder' })], next_cursor: null }))
    // Server order is kept, a repeated row is shown once, work that left nothing is not listed and nothing more is offered.
    await waitFor(() => expect(within(drawer).queryByRole('region', { name: 'Left nothing' })).not.toBeInTheDocument())
    expect(within(drawer).getAllByRole('region').filter(region => region.getAttribute('aria-label') !== 'Outputs').map(region => region.getAttribute('aria-label'))).toEqual(['Builder', 'Earlier'])
    expect(within(drawer).queryByRole('button', { name: 'Show earlier outputs' })).not.toBeInTheDocument()
  })

  it('shows a Task conversation’s own results and never turns a refusal into “no results”', async () => {
    vi.mocked(agentAttentionApi.conversation).mockImplementation(async (target, request) => conversationRead(target.session_id, request?.limit === 5
      ? { runs: [workRun({ run_id: 'run-task', agent_name: 'Task agent' })], next_cursor: null } : {}))
    vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [{ id: 'artifact-1', title: 'Launch report' }], total: 1 } as never)
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    fireEvent.click(await within(directory).findByRole('button', { name: /Conversation session-old/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Outputs and options' }))
    let drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
    // The Task's Run in this conversation, read through the conversation's own gate.
    expect(await within(drawer).findByRole('region', { name: 'Task agent' })).toBeVisible()
    expect(agentAttentionApi.conversation).toHaveBeenCalledWith({ space_id: 'space-b', session_id: 'session-old' }, { cursor: null, limit: 5 }, expect.anything())
    fireEvent.keyDown(drawer, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    vi.mocked(agentAttentionApi.conversation).mockImplementation(async (target, request) => {
      if (request?.limit === 5) throw new ApiRequestError('server', 500)
      return conversationRead(target.session_id)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Outputs and options' }))
    drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
    expect(await within(drawer).findByRole('alert')).toBeVisible()
    expect(within(drawer).queryByText('No files or code changes were left by this work.')).not.toBeInTheDocument()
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
    expect(screen.queryByRole('button', { name: 'Outputs and options' })).not.toBeInTheDocument()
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
    await waitFor(() => expect(projectsApi.streamUpdates).toHaveBeenCalledWith(['space-b:project-b'], expect.any(Function), expect.anything()))
    const checks = vi.mocked(agentAttentionApi.conversation).mock.calls.length
    const roomReads = vi.mocked(roomsApi.get).mock.calls.length
    const attentionReads = vi.mocked(agentAttentionApi.list).mock.calls.length

    // An editor becomes a viewer: the attention projection is identical, so no attention frame is sent.
    // Only the Project member row changed, and its live invalidation is what arrives.
    vi.mocked(roomsApi.get).mockResolvedValue({ room: { id: 'room-b', project_id: 'project-b' }, agent_members: [], viewer_can_write: false } as never)
    await act(async () => projectStream.say('changed'))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reply editor' })).not.toBeInTheDocument())
    expect(screen.getByText('You can view this work but cannot reply in this conversation.')).toBeVisible()
    expect(vi.mocked(agentAttentionApi.conversation).mock.calls.length).toBeGreaterThan(checks)
    expect(vi.mocked(roomsApi.get).mock.calls.length).toBeGreaterThan(roomReads)
    expect(vi.mocked(agentAttentionApi.list).mock.calls.length).toBe(attentionReads)

    // The Project then refuses this reader: the stream says so and the gate's refusal clears the content.
    vi.mocked(agentAttentionApi.conversation).mockRejectedValue(new ApiRequestError('gone', 404))
    await act(async () => projectStream.say('denied'))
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
  const actions = useRunActions(useShownRuns(scope), runId, scope, () => {})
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
function twoSpaces() {
  vi.mocked(projectsApi.list).mockImplementation(async (_params, options) => ({
    items: [{ id: `project-${options?.spaceId}`, space_id: options?.spaceId, name: options?.spaceId === 'space-a' ? 'Garden' : 'Launch' }],
    total: 1, limit: 50, offset: 0 }) as never)
  vi.mocked(projectsApi.conversations).mockImplementation(async () => (
    { items: [conversation('session-old')], empty_rooms: [], total: 1, limit: 50, offset: 0, list_version: 'v', viewer_can_write: true }))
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

describe('Agent Work directory status', () => {
  const live = (status: 'running' | 'succeeded') => sessionWork({ runs: [workRun({ run_id: 'run-r', status, session_id: 'session-old', ended_at: null })] })
  const next = (seq: number) => act(async () => emit({ type: 'attention.invalidation', seq, version: `v${seq}`, page: null, counts: personal.counts, unread_count: 0, notices: [] }))
  async function openLaunch() {
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    fireEvent.click(await within(directory).findByRole('button', { name: /Launch/ }))
    await waitFor(() => expect(treeRow('space-b', 'session-old')).not.toBeNull())
  }

  it('follows the pushed version while the directory list and the attention window are both still being reread', async () => {
    visible = [live('running')]
    await openLaunch()
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    vi.mocked(projectsApi.conversations).mockReturnValue(new Promise(() => {}))
    vi.mocked(agentAttentionApi.list).mockReturnValue(new Promise(() => {}))
    visible = [{ ...live('succeeded'), unread: true, unread_session_ids: ['session-old'] }]
    await next(2)
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
    expect(within(treeRow('space-b', 'session-old')!).getByLabelText('Unread conversation')).toBeInTheDocument()
  })

  it('never lets an answer the server read earlier replace a later one, whichever arrives last', async () => {
    visible = [live('running')]
    await openLaunch()
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true))
    // One request at a time: the version announced meanwhile is read again after the slow answer, so the end wins.
    const slow = deferred<ConversationStatusPage>()
    const early = statusPage(['space-b:session-old'], [live('running')])
    vi.mocked(agentAttentionApi.conversationStatuses).mockReturnValueOnce(slow.promise)
    await next(2)
    visible = [live('succeeded')]
    await next(3)
    await act(async () => slow.resolve(early))
    await waitFor(() => expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false))
    // An answer stamped earlier than the held one is ignored even as the newest response.
    vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValueOnce(early)
    const reads = vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length
    await next(4)
    await waitFor(() => expect(vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length).toBeGreaterThan(reads))
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(false)
  })

  it('stays active for an Agent this person cannot read, naming nobody', async () => {
    visible = [live('succeeded')]
    vi.mocked(agentAttentionApi.conversationStatuses).mockImplementation(async keys => ({ ...statusPage(keys, []),
      items: [{ space_id: 'space-b', session_id: 'session-old', activity: 'active', needs_you: false, unread: true }] }))
    await openLaunch()
    const row = treeRow('space-b', 'session-old')!
    expect(await within(row).findByLabelText('Conversation active')).toBeInTheDocument()
    expect(within(row).queryByLabelText('Unread conversation')).toBeNull()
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
    // Accepted: no premature "done"; the row keeps running until the server says that Run ended.
    committed = [sessionWork({ runs: [workRun({ run_id: 'run-new', status: 'running', session_id: 'session-old', ended_at: null })] })]
    await act(async () => second.resolve(['run-new']))
    expect(within(treeRow('space-b', 'session-old')!).queryByText('Sending…')).toBeNull()
    expect(isRunning(treeRow('space-b', 'session-old'))).toBe(true)
    committed = null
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

describe('Agent Work accepted sends', () => {
  const allVisibleReads = () => vi.mocked(agentAttentionApi.list).mock.calls.filter(([query]) => query?.scope === 'all_visible').length

  it('counterexample: a send receipt naming A and B is not released when only A is seen ended', async () => {
    twoSpaces()
    const sent = deferred<string[]>()
    personal = page([sessionWork({ title: 'Session work', runs: [] })], { counts: { needs_you: 0, recently_finished: 1, working: 0, waiting: 0, idle: 0 } })
    renderWith(<Sender label="Send" spaceId="space-b" sessionId="session-old" send={() => sent.promise} />)
    await expandBoth()
    const forMe = () => document.querySelector<HTMLElement>('[data-work-row="work-session"]')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    // Both Runs exist once the receipt is given, whatever the windows list.
    committed = [sessionWork({ runs: [workRun({ run_id: 'run-a', status: 'succeeded', session_id: 'session-old' }), workRun({ run_id: 'run-b2', status: 'running', session_id: 'session-old', ended_at: null })] })]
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
    // Once B ended too, nothing is running.
    committed = null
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
    // Contrast: the answered one was the only one left, although both windows still list it.
    committed = [{ ...held(null), group: 'working', reasons: [], runs: [workRun({ run_id: 'run-b', status: 'running', session_id: 'session-old', ended_at: null })] }]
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

describe('Recent conversations', () => {
  const direct = (id: string, updated_at: string) => ({
    id, title: id, activity: updated_at, project_id: null, project_name: null, room_id: null, agent_id: 'agent-d',
  })

  it('lets Recent finish through repeated work refusals and withdraws rows again after recovery', async () => {
    const item = question('denied')
    personal = page([item])
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Pick a branch/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer accessible')
    const slow = deferred<Awaited<ReturnType<typeof recentB>>>()
    const queued = deferred<Awaited<ReturnType<typeof recentB>>>()
    recentB.mockReturnValueOnce(slow.promise).mockReturnValueOnce(queued.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Recent conversations' }))
    await waitFor(() => expect(recentB).toHaveBeenCalledTimes(1))
    const refresh = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
    await refresh()
    await refresh()
    expect(agentAttentionApi.item).toHaveBeenCalledTimes(3)
    await act(async () => slow.resolve(recentPage(['visible'])))
    expect(screen.getByText('Conversation visible')).toBeVisible()
    vi.mocked(agentAttentionApi.item).mockResolvedValueOnce(item)
    await refresh()
    expect(await screen.findByTestId('surface')).toBeVisible()
    await refresh()
    expect(screen.queryByTestId('surface')).toBeNull()
    expect(screen.queryByText('Conversation visible')).toBeNull()
    await act(async () => queued.resolve(recentPage(['stale'])))
    expect(screen.queryByText('Conversation stale')).toBeNull()
  })

  it('finishes a slow scan, coalesces refreshes and keeps the last rows until replaced or refused', async () => {
    const slow = deferred<Awaited<ReturnType<typeof recentB>>>()
    const next = deferred<Awaited<ReturnType<typeof recentB>>>()
    recentB.mockReturnValueOnce(slow.promise).mockReturnValueOnce(next.promise)
    const recent = (token: number) => <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}><AgentAttentionProvider userId="user">
      <RecentConversations active refreshToken={token} onOpenWork={vi.fn()} onOpenConversation={vi.fn()} />
    </AgentAttentionProvider></MemoryRouter>
    const view = render(recent(0))
    await waitFor(() => expect(recentB).toHaveBeenCalledTimes(1))
    view.rerender(recent(1))
    view.rerender(recent(2))
    expect(recentB.mock.calls[0][1]?.signal?.aborted).toBe(false)
    const result = recentPage(['first'])
    await act(async () => slow.resolve(result))
    expect(await screen.findByText('Conversation first')).toBeVisible()
    expect(recentB).toHaveBeenCalledTimes(2)
    view.rerender(recent(3))
    expect(screen.getByText('Conversation first')).toBeVisible()
    recentB.mockRejectedValueOnce(new ApiRequestError('gone', 404))
    await act(async () => next.resolve(recentPage(['second'])))
    expect(recentB).toHaveBeenCalledTimes(3)
    expect(screen.queryByText(/Conversation (first|second)/)).toBeNull()
  })

  it.each(['account', 'membership'])('withdraws old rows immediately on a change of %s and ignores late results', async kind => {
    const initial = { ...reader }
    const recent = (token: number) => <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <AgentAttentionProvider userId={reader.userId}>
        <RecentConversations active refreshToken={token} onOpenWork={vi.fn()} onOpenConversation={vi.fn()} />
      </AgentAttentionProvider>
    </MemoryRouter>
    const view = render(recent(0))
    try {
      await screen.findByText('Conversation session-old')
      const late = deferred<Awaited<ReturnType<typeof recentB>>>()
      recentB.mockReturnValueOnce(late.promise).mockResolvedValue(recentPage([]))
      view.rerender(recent(1))
      await waitFor(() => expect(recentB).toHaveBeenCalledTimes(2))
      if (kind === 'account') reader.userId = 'other'
      else reader.spaces = reader.spaces.slice(0, 1)
      view.rerender(recent(2))
      expect(screen.queryByText('Conversation session-old')).toBeNull()
      await act(async () => late.resolve(recentPage(['late'])))
      expect(screen.queryByText('Conversation late')).toBeNull()
    } finally {
      view.unmount()
      Object.assign(reader, initial)
    }
  })

  it('keeps expanded levels through Recent without reading the hidden tree', async () => {
    renderPage()
    const directory = await openDirectory()
    toggle('Team')
    await within(directory).findByRole('button', { name: /Launch/ })
    toggle(/Launch/)
    await within(directory).findByText('Conversation session-old')
    const recent = screen.getByRole('button', { name: 'Recent conversations' })
    fireEvent.click(recent)
    await within(screen.getByRole('region', { name: 'Recent conversations' })).findByText('Conversation session-old')
    recentB.mockClear()
    vi.mocked(projectsApi.conversations).mockClear()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
    expect(recentB).toHaveBeenCalledTimes(1)
    expect(projectsApi.conversations).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(recent) })
    expect(within(directory).getByRole('button', { name: /Launch/, expanded: true })).toBeVisible()
    expect(within(directory).getByText('Conversation session-old')).toBeVisible()
  })

  it('keeps the newest copy of a Session per Space with deterministic ties', () => {
    const row = { session_id: 'one', space_id: 'a', project_id: null, room_id: null, agent_id: 'agent',
      title: 'old', activity: '2026-10-01T12:00:00Z' }
    const newer = { ...row, activity: '2026-11-01T12:00:00Z', title: 'new' }
    const other = { ...newer, space_id: 'b' }
    expect(recentFirst([other, row, newer, row])).toEqual([newer, other])
  })

  it.each([{ user_id: 'another' }, { space_id: 'elsewhere' }])('rejects a mismatched page %j', async scope => {
    const result = { ...recentPage(['wrong']), ...scope }
    recentB.mockResolvedValueOnce(result)
    await expect(readRecent('space-b', reader.userId, new AbortController().signal, 20, null)).rejects.toMatchObject({ status: 409 })
  })

  it('discards the old prefix if the Space version changes while loading more', async () => {
    const signal = new AbortController().signal
    const first = recentPage(Array.from({ length: 20 }, (_, i) => 'old-' + i))
    recentB.mockResolvedValueOnce({ ...first, total: 21 })
      .mockResolvedValueOnce({ ...recentPage(['tail']), list_version: 'changed', total: 21 })
      .mockResolvedValueOnce({ ...recentPage(['new']), list_version: 'changed' })
    const initial = await readRecent('space-b', reader.userId, signal, 20, null)
    const result = await readRecent('space-b', reader.userId, signal, 40, initial)
    expect(result?.items.map(row => row.id)).toEqual(['new'])
    expect(recentB.mock.calls.map(([q]) => q.offset)).toEqual([0, 20, 0])
  })

  it('rechecks the expanded prefix when returning from a phone detail', async () => {
    const rows = recentPage(Array.from({ length: 21 }, (_, i) => 'row-' + i))
    recentB.mockImplementation(async ({ offset, limit }) => ({ ...rows, items: rows.items.slice(offset, offset + limit) }))
    const renderRecent = (active: boolean) => <MemoryRouter><AgentAttentionProvider userId="user">
      <RecentConversations active={active} refreshToken={0} onOpenWork={vi.fn()} onOpenConversation={vi.fn()} />
    </AgentAttentionProvider></MemoryRouter>
    const view = render(renderRecent(true))
    fireEvent.click(await screen.findByRole('button', { name: /Load more/ }))
    await screen.findByText('Conversation row-20')
    view.rerender(renderRecent(false))
    view.rerender(renderRecent(true))
    await waitFor(() => expect(recentB.mock.calls.map(([q]) => q.offset)).toEqual([0, 20, 0, 20]))
    expect(screen.getByText('Conversation row-20')).toBeVisible()
  })

  it('loads bounded pages, skips exhausted Spaces and restores one exact direct conversation', async () => {
    const rows = [
      direct('latest', '2026-12-02T00:00:00Z'), ...recentPage(['session-old']).items,
      ...Array.from({ length: 21 }, (_, i) => direct('older-' + i, '2026-01-01T00:00:00Z')),
    ]
    recentB.mockImplementation(async ({ offset, limit, session_id }) => ({
      ...recentPage([]), total: session_id ? 1 : rows.length,
      items: session_id ? rows.filter(row => row.id === session_id) : rows.slice(offset, offset + limit),
    }))
    const view = renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Recent conversations' }))
    const list = within(await screen.findByRole('region', { name: 'Recent conversations' }))
    const latest = await list.findByRole('button', { name: /latest/ })
    expect(list.getAllByRole('button')[0]).toBe(latest)
    expect(list.getAllByRole('button')[1]).toHaveTextContent('Launch')
    expect(list.queryByText('older-20')).toBeNull()
    expect(sessionsApi.recent).toHaveBeenCalledTimes(2)
    fireEvent.click(list.getByRole('button', { name: /Load more/ }))
    expect(await list.findByText('older-20')).toBeVisible()
    expect(sessionsApi.recent).toHaveBeenCalledTimes(3)
    expect(recentB.mock.calls.map(([q]) => [q.offset, q.limit])).toEqual([[0, 20], [20, 20]])
    expect(projectsApi.conversations).not.toHaveBeenCalled()
    expect(projectsApi.list).not.toHaveBeenCalled()
    expect(sessionsApi.list).not.toHaveBeenCalled()
    fireEvent.click(latest)
    expect(await screen.findByTestId('direct-chat')).toHaveAttribute('data-session', 'latest')
    view.unmount()
    renderPage()
    expect(await screen.findByTestId('direct-chat')).toHaveAttribute('data-session', 'latest')
    expect(recentB.mock.calls.at(-1)?.[0]).toEqual({ session_id: 'latest', offset: 0, limit: 1 })
  })

  it('restores only a currently listed Room and never persists its title or transcript', async () => {
    const view = renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Recent conversations' }))
    fireEvent.click(await screen.findByRole('button', { name: /Conversation session-old/ }))
    expect(await screen.findByTestId('surface')).toHaveAttribute('data-space', 'space-b')
    const key = 'rainver:agent-work:last-conversation:user'
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      spaceId: 'space-b', projectId: 'project-b', roomId: 'room-b', sessionId: 'session-old',
    })
    view.unmount()
    recentB.mockResolvedValue(recentPage([]))
    vi.mocked(roomsApi.get).mockClear()
    renderPage()
    await waitFor(() => expect(localStorage.getItem(key)).toBeNull())
    expect(roomsApi.get).not.toHaveBeenCalled()
    expect(screen.queryByTestId('surface')).toBeNull()
  })

  it('keeps a later personal choice when an earlier Room restoration finishes', async () => {
    const key = 'rainver:agent-work:last-conversation:user'
    localStorage.setItem(key, JSON.stringify({ spaceId: 'space-b', projectId: 'project-b', roomId: 'room-b', sessionId: 'session-old' }))
    const delayed = deferred<Awaited<ReturnType<typeof recentB>>>()
    recentB.mockReturnValue(delayed.promise)
    renderPage()
    await waitFor(() => expect(recentB).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Personal assistant' }))
    await act(async () => delayed.resolve(recentPage(['session-old'])))
    expect(screen.getByRole('heading', { name: 'Personal assistant' })).toBeVisible()
    expect(roomsApi.get).not.toHaveBeenCalled()
  })
})

describe('Sidecar handoff', () => {
  function renderTransfer() {
    const draft = { nonce: 'test', spaceId: 'space-b', projectId: 'project-b', roomId: 'room-b', sessionId: 'session-old',
      focusRefs: [{ type: 'task' as const, id: 'task-b' }], file: { displayName: 'report.md' } as Transfer['file'], recipient: 'agent-b' }
    let pending: ReturnType<typeof useSidecarTransfer>
    let navigate!: ReturnType<typeof useNavigate>
    function Source() {
      navigate = useNavigate()
      pending = useSidecarTransfer()
      useLayoutEffect(() => { pending!.current = draft }, [])
      return <AgentWorkPage />
    }
    const app = () => <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }} initialEntries={[{ pathname: '/agent-work', state: { sidecar: draft.nonce } }]}>
      <AgentAttentionProvider userId="user"><SidecarTransfer><Source /></SidecarTransfer></AgentAttentionProvider>
    </MemoryRouter>
    const view = render(app())
    return Object.assign(() => pending?.current, {
      rerender: () => view.rerender(app()),
      navigate: (path: string, nonce?: string) => act(async () => {
        if (nonce) pending!.current = { ...draft, nonce, recipient: 'agent-new' }
        navigate(path, { state: nonce ? { sidecar: nonce } : undefined })
      }),
    })
  }

  it('keeps the editor, references and directory on same-path navigation, then accepts a new handoff', async () => {
    const pending = renderTransfer()
    const surface = await screen.findByTestId('surface')
    await openDirectory()
    toggle(/Team/)
    const project = await screen.findByRole('button', { name: /Launch/ })
    await pending.navigate('/agent-work')
    expect(screen.getByTestId('surface')).toBe(surface)
    expect(surface).toHaveAttribute('data-task', 'task-b')
    expect(surface).toHaveAttribute('data-file', 'report.md')
    expect(surface).toHaveAttribute('data-recipient', 'agent-b')
    expect(project).toBeVisible()
    await pending.navigate('/agent-work', 'next')
    await waitFor(() => expect(screen.getByTestId('surface')).toHaveAttribute('data-recipient', 'agent-new'))
    expect(pending()).toBeNull()
    expect(project).toBeVisible()
  })

  it.each(['account', 'membership'])('drops transferred references on a change of %s after same-path navigation', async change => {
    const initial = { ...reader }
    const pending = renderTransfer()
    try {
      await screen.findByTestId('surface')
      await pending.navigate('/agent-work')
      if (change === 'account') reader.userId = 'other'
      else reader.spaces = reader.spaces.slice(0, 1)
      pending.rerender()
      expect(screen.queryByTestId('surface')).toBeNull()
      reader.spaces = initial.spaces
      pending.rerender()
      fireEvent.click(screen.getByRole('button', { name: 'Recent conversations' }))
      fireEvent.click(await screen.findByRole('button', { name: /Conversation session-old/ }))
      const surface = await screen.findByTestId('surface')
      expect(surface).not.toHaveAttribute('data-task')
      expect(surface).not.toHaveAttribute('data-file')
      expect(surface).not.toHaveAttribute('data-recipient')
    } finally {
      Object.assign(reader, initial)
    }
  })

  it('keeps Retry through navigation and filter changes and abandons it on leaving', async () => {
    recentB.mockRejectedValueOnce(new Error('temporary'))
    const pending = renderTransfer()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await pending.navigate('/agent-work')
    fireEvent.click(screen.getByRole('button', { name: /Filters/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    fireEvent.click(screen.getByRole('option', { name: 'All visible' }))
    expect(retry).toBeVisible()
    expect(pending()?.recipient).toBe('agent-b')
    fireEvent.click(retry)
    expect(await screen.findByTestId('surface')).toHaveAttribute('data-file', 'report.md')
    recentB.mockRejectedValueOnce(new Error('temporary'))
    await pending.navigate('/agent-work', 'another')
    await screen.findByRole('button', { name: 'Retry' })
    await pending.navigate('/elsewhere')
    expect(pending()).toBeNull()
  })

  it.each([true, false])('withholds a handoff after failed membership and checks the retry result (member %s)', async member => {
    const spaces = reader.spaces
    personal = page()
    reader.spaces = []
    reader.spacesError = 'failed'
    try {
      const pending = renderTransfer()
      expect(screen.queryByText('Build the report')).toBeNull()
      expect(recentB).not.toHaveBeenCalled()
      expect(pending()?.recipient).toBe('agent-b')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
      expect(reader.reloadSpaces).toHaveBeenCalledOnce()
      reader.spacesError = null
      reader.spaces = member ? spaces : []
      pending.rerender()
      if (member) expect(await screen.findByTestId('surface')).toHaveAttribute('data-task', 'task-b')
      else {
        expect(await screen.findByRole('alert')).toHaveTextContent('No longer accessible')
        expect(recentB).not.toHaveBeenCalled()
      }
      expect(pending()).toBeNull()
    } finally {
      reader.spaces = spaces
      reader.spacesError = null
    }
  })

  it('retries an archived Project across views and consumes all references only on exact authorized resolution', async () => {
    recentB.mockRejectedValueOnce(new ApiRequestError('temporary', 503))
    const pending = renderTransfer()
    const alert = await screen.findByRole('alert')
    expect(pending()?.recipient).toBe('agent-b')
    await openDirectory()
    expect(alert).toBeVisible()
    expect(projectsApi.list).not.toHaveBeenCalled()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    const surface = await screen.findByTestId('surface')
    expect(recentB).toHaveBeenCalledTimes(2)
    expect(projectsApi.get).not.toHaveBeenCalled()
    expect(recentB).toHaveBeenLastCalledWith({ session_id: 'session-old', limit: 1, offset: 0 }, expect.objectContaining({ spaceId: 'space-b' }))
    expect(surface).toHaveAttribute('data-task', 'task-b')
    expect(surface).toHaveAttribute('data-file', 'report.md')
    expect(surface).toHaveAttribute('data-recipient', 'agent-b')
    expect(pending()).toBeNull()
    expect(alert).not.toBeInTheDocument()
  })

  it.each(['Personal assistant', 'Build the report'])('clears a failed transfer when opening %s', async name => {
    personal = page()
    recentB.mockRejectedValueOnce(new Error('temporary'))
    const pending = renderTransfer()
    const alert = await screen.findByRole('alert')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(name) })) })
    expect(alert).not.toBeInTheDocument()
    expect(pending()).toBeNull()
  })

  it('does not let a late retry replace a new assistant choice', async () => {
    const late = deferred<Awaited<ReturnType<typeof recentB>>>()
    recentB.mockRejectedValueOnce(new Error('temporary')).mockReturnValueOnce(late.promise)
    const pending = renderTransfer()
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(recentB).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: 'Personal assistant' }))
    await act(async () => late.resolve(recentPage(['session-old'])))
    expect(pending()).toBeNull()
    expect(screen.getByRole('heading', { name: 'Personal assistant' })).toBeVisible()
    expect(roomsApi.get).not.toHaveBeenCalled()
  })

  it('forgets denied references and shows the refusal even in Recent', async () => {
    recentB.mockRejectedValueOnce(new ApiRequestError('gone', 404))
    const pending = renderTransfer()
    const alert = await screen.findByRole('alert')
    expect(pending()).toBeNull()
    expect(recentB).toHaveBeenCalledOnce()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Recent conversations' })) })
    expect(alert).toBeVisible()
    expect(within(alert).queryByRole('button')).toBeNull()
    expect(screen.queryByTestId('surface')).toBeNull()
  })
})
