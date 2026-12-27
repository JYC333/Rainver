import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import { workPromptsUnread, type AgentAttentionReadState, type AgentAttentionStreamFrame, type AgentWorkItem, type ConversationStatus, type ConversationStatusPage } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError, projectsApi, sessionsApi } from '../../api/client'
import { RoomsIndex } from '../agent_groups/RoomsIndex'
import { MobileConversationNavigation } from '../conversation/mobile/MobileConversationNavigation'
import ProjectConversationsPage from '../projects/ProjectConversationsPage'
import { SidecarNavigator } from '../projects/sidecar/SidecarNavigator'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import { AttentionBadge } from './AttentionIndicators'
import { ConversationTree, RecentConversations } from './ConversationTree'
import { deferred, page, work, workRun } from './fixtures.test-support'
import { useLocalActivityReporter } from './useLocalActivity'
import { WorkList } from './WorkList'
import { WorkSummaryList } from './WorkSummaryList'

/**
 * One conversation, shown at once by every kind of list, through one scenario:
 * they must say the same thing at every step, and so must the personal count
 * and the navigation dot, which the server counts over every page
 * (`.agent/modules/agent-attention.md`, "Conversation status").
 */
const reader = vi.hoisted(() => ({ spaceId: 'space-b', activeSpaceId: 'space-b', preferredSpaceId: 'space-b', userId: 'user', spacesError: null, reloadSpaces: () => {},
  spaces: [{ id: 'space-b', name: 'Team', role: 'owner' }] }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => reader }))
vi.mock('../personal_assistant/PrivateDirectory', () => ({ ProjectPrivateChats: () => null }))
vi.mock('../projects/ProjectHistoryImport', () => ({ ProjectHistoryImport: () => null }))
vi.mock('../agent_groups/LimitedRoomDialog', () => ({ LimitedRoomDialog: () => null }))
vi.mock('../../api/client', async original => {
  const actual = await original<typeof import('../../api/client')>()
  return { ...actual, agentAttentionApi: { list: vi.fn(), stream: vi.fn(), snapshot: vi.fn(), conversationStatuses: vi.fn(), recordViews: vi.fn() },
    ambientSessionsApi: { listForProject: vi.fn(async () => ({ sessions: [] })), pendingExtraction: vi.fn(async () => ({ records: 0, sessions: 0 })) },
    sessionsApi: { recent: vi.fn(), list: vi.fn(async () => ({ items: [], total: 0, limit: 50, offset: 0 })) },
    projectsApi: { list: vi.fn(), rooms: vi.fn(), conversations: vi.fn(), readers: vi.fn(async () => ({ items: [] })), mainlineRoom: vi.fn(async () => ({ room: { id: 'room-b' } })), streamUpdates: vi.fn(() => new Promise<void>(() => {})) } }
})

const conversation = { id: 'session-b', room_id: 'room-b', room_title: 'Room', room_is_mainline: true, room_other_member_names: [], room_agent_count: 2, title: 'Plan the launch',
  created_at: '2026-10-20T10:00:00Z', last_message_at: '2026-10-20T11:00:00Z', last_message_role: 'assistant', last_message_preview: null, message_count: 2, is_running: false }
/** As its work stood when the lists were read: every later change reaches them as a status or a frame. */
const queued: AgentWorkItem = work({ identity: { kind: 'session', source_id: 'session-b' }, title: 'Plan the launch', activity: 'queued', unread: false, read_states: [], group: 'working', runs: [workRun({ status: 'queued', ended_at: null })] })
const held = (overrides: Partial<AgentWorkItem>) => work({ ...queued, group: 'needs_you',
  reasons: [{ kind: 'authorization', run_id: 'run-b', authorization_request_id: 'auth-1', responsible: { kind: 'user', id: 'user', display_name: 'Reader' } }], ...overrides })
let source: AgentWorkItem
/** Server time of every page the lists show. */
let readAt: string
let report: ReturnType<typeof useLocalActivityReporter>
function Commands() { report = useLocalActivityReporter(); return null }
let emit: (frame: AgentAttentionStreamFrame) => void
let seq: number
let cursor: string | null
let current: ConversationStatusPage

const ENTRIES = ['personal', 'summary', 'all', 'recent', 'project', 'rooms', 'sidecar', 'mobile'] as const
const rowOf = (entry: string) => within(screen.getByTestId(entry)).getAllByText('Plan the launch').map(node => node.closest('button, a, li, [data-tree-row]') as HTMLElement).at(-1)!
/** What a row says: its activity, its unread mark and whether it asks for the person. */
const says = (entry: string) => {
  const node = rowOf(entry), row = within(node)
  // Not by role: the open drawer hides the page behind it from the accessibility tree.
  return { activity: [...node.querySelectorAll<HTMLElement>('[data-activity]')].map(mark => mark.dataset.activity).join(), unread: Boolean(row.queryByLabelText('Unread conversation')), needs: Boolean(row.queryByText('Needs action')) }
}
const at = (second: number, status: Partial<ConversationStatus> | null): ConversationStatusPage => ({ as_of: new Date(Date.UTC(2026, 9, 20, 12, 0, second)).toISOString(),
  items: status ? [{ space_id: 'space-b', session_id: 'session-b', activity: null, needs_you: false, unread: false, ...status }] : [] })
const reply = (id: string, session = 'session-b'): AgentAttentionReadState => ({ subject: { kind: 'message', schema_version: 1, message_id: id, revision: 'r' }, unread: true, manual_unread: false,
  read_at: null, state_version: 0, conversation_session_id: session })
/** The conversation's own work as the server projects it at the moment of `current`. */
const projected = (): AgentWorkItem => {
  const { activity = null, unread = false, needs_you = false } = current.items[0] ?? {}
  const others = source.read_states.filter(read => read.unread && read.subject.kind === 'proposal')
  const elsewhere = source.unread_session_ids?.filter(id => id !== 'session-b') ?? []
  return { ...source, activity, unread: unread || others.length + elsewhere.length > 0, group: needs_you ? 'needs_you' : activity ? 'working' : unread ? 'recently_finished' : 'idle',
    unread_session_ids: [...elsewhere, ...(unread ? ['session-b'] : [])], active_session_ids: activity ? ['session-b'] : [], read_states: [...others, ...elsewhere.map(id => reply(`message-${id}`, id)), ...(unread ? [reply('message-b')] : [])] }
}
/** Unread works of the viewer beyond the window a frame carries. */
let offPage: number
const frame = (type: AgentAttentionStreamFrame['type'], version = `v${seq}`): AgentAttentionStreamFrame => {
  const item = projected()
  return { type, seq, version, unread_count: offPage + Number(workPromptsUnread(item)), notices: [],
    page: page([item], { as_of: current.as_of, next_cursor: cursor, counts: { needs_you: Number(item.group === 'needs_you'), recently_finished: 0, working: 0, waiting: 0, idle: 0 } }) }
}
/** The server announces another version: its count and window, never a list. */
const push = () => { seq++; return act(async () => emit(frame('attention.invalidation'))) }
/** The number at the top and the navigation dot. */
const totals = () => {
  const dot = screen.getByTestId('dot').querySelector('[role="status"]')
  return { count: screen.getByTestId('count').textContent, dot: Boolean(dot) }
}

beforeEach(() => {
  localStorage.clear(); offPage = 0; seq = 1; cursor = null; source = queued; readAt = at(0, null).as_of; current = at(1, { activity: 'queued' })
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as never
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (sink, options) => {
    emit = sink
    sink(frame('attention.snapshot'))
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.list).mockImplementation(async query => page([source], { as_of: readAt, next_cursor: query?.cursor ? null : cursor }))
  vi.mocked(agentAttentionApi.conversationStatuses).mockImplementation(async () => current)
  vi.mocked(agentAttentionApi.snapshot).mockReset().mockRejectedValue(new Error('snapshot unavailable'))
  vi.mocked(projectsApi.list).mockResolvedValue({ items: [{ id: 'project-b', space_id: 'space-b', name: 'Launch' }], total: 1, limit: 50, offset: 0 } as never)
  vi.mocked(projectsApi.rooms).mockResolvedValue({ items: [], total: 0, viewer_can_write: false } as never)
  vi.mocked(projectsApi.conversations).mockResolvedValue({ items: [conversation], empty_rooms: [], total: 1, limit: 50, offset: 0, list_version: 'v', viewer_can_write: false } as never)
  vi.mocked(sessionsApi.recent).mockResolvedValue({ space_id: 'space-b', user_id: 'user', list_version: 'v', total: 1, items: [{ id: 'session-b', title: 'Plan the launch', room_id: 'room-b',
    project_id: 'project-b', project_name: 'Launch', agent_id: null, activity: '2026-10-20T11:00:00Z' }] } as never)
})

async function open() {
  const nothing = () => {}
  render(<MemoryRouter initialEntries={['/spaces/space-b/projects/project-b/conversations']}><AgentAttentionProvider userId="user"><Routes>
    <Route path="/spaces/:spaceId/projects/:projectId/conversations" element={<>
      <div data-testid="count"><AttentionBadge /></div><div data-testid="dot"><AttentionBadge dot /></div>
      <div data-testid="personal"><Commands /><WorkList page={page([source], { as_of: readAt })} onOpen={nothing} /></div>
      <div data-testid="summary"><WorkSummaryList items={[source]} empty="" onOpen={nothing} /></div>
      <div data-testid="all"><ConversationTree active refreshToken={0} onOpenConversation={nothing} onOpenWork={nothing} /></div>
      <div data-testid="recent"><RecentConversations active refreshToken={0} onOpenConversation={nothing} onOpenWork={nothing} /></div>
      <div data-testid="project"><ProjectConversationsPage /></div>
      <div data-testid="rooms"><RoomsIndex projectId="project-b" projectName="Launch" onRoomOpened={nothing} /></div>
      <div data-testid="sidecar"><SidecarNavigator spaceId="space-b" projectName="Launch" currentRoomId="room-b" conversations={[conversation as never]} selectedConversationId="" rooms={[]} roomsFailure={null}
        tab="conversations" onTabChange={nothing} onSelectConversation={nothing} onSelectRoom={nothing} /></div>
      <MobileConversationNavigation spaceId="space-b" title="Now" room="Room" audience="Everyone" conversations={[conversation as never]} selected={null} onSelect={nothing} onNew={nothing} back={null} />
    </>} />
  </Routes></AgentAttentionProvider></MemoryRouter>)
  const all = screen.getByTestId('all')
  fireEvent.click(await within(all).findByRole('button', { name: /Launch/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Conversations and Room details' }))
  ;(await screen.findByRole('dialog')).setAttribute('data-testid', 'mobile')
  for (const entry of ENTRIES) await waitFor(() => expect(rowOf(entry)).toBeTruthy())
}

/** The directory's Space and Project levels, with their counts. */
const nodes = () => [...screen.getByTestId('all').querySelectorAll('button[aria-expanded]')].slice(0, 2).map(node => node.textContent)
/** One moment: every list is compared at once, so one that lags behind another fails. */
const all = () => Object.fromEntries(ENTRIES.map(entry => [entry, says(entry)]))
/** `unread`: how many works are unread when it is not just what the rows' own mark says. */
const everywhere = (expected: ReturnType<typeof says>, unread = offPage + Number(expected.unread)) => waitFor(() => expect({ ...all(), ...totals() }).toEqual({
  ...Object.fromEntries(ENTRIES.map(entry => [entry, expected])), count: `${Number(expected.needs)} / ${unread}`, dot: expected.needs || unread > 0 }))
/** A pushed status, while every list page stays as it was. */
const becomes = async (second: number, status: Partial<ConversationStatus> | null, expected: Partial<ReturnType<typeof says>>) => {
  current = at(second, status)
  await push()
  await everywhere({ activity: '', unread: false, needs: false, ...expected })
}

it('says the same in every list from the first Agent to a read conversation, without rereading one list', async () => {
  await open()
  await everywhere({ activity: 'queued', unread: false, needs: false })
  const lists = () => vi.mocked(projectsApi.conversations).mock.calls.length + vi.mocked(sessionsApi.recent).mock.calls.length
  const before = lists()
  let second = 1
  const step = async (status: Partial<ConversationStatus> | null, expected: Partial<ReturnType<typeof says>>) => {
    current = at(++second, status)
    const reads = vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length
    await push()
    await everywhere({ activity: '', unread: false, needs: false, ...expected })
    // One read for all eight lists.
    expect(vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length).toBe(reads + 1)
    expect(vi.mocked(agentAttentionApi.conversationStatuses).mock.lastCall![0]).toEqual(['space-b:session-b'])
  }
  await step({ activity: 'executing' }, { activity: 'executing' })
  await step({ activity: 'waiting', unread: true }, { activity: 'waiting' })
  await step({ activity: 'executing', unread: true }, { activity: 'executing' })
  await step({ activity: 'cancelling', unread: true }, { activity: 'cancelling' })
  await step({ activity: 'merging', unread: true, workspace_integration_status: 'verifying' }, { activity: 'merging' })
  // An older answer arrives last: nothing moves.
  current = at(1, { unread: true }); await push()
  await everywhere({ activity: 'merging', unread: false, needs: false })
  expect(lists()).toBe(before)
})

it('reads a new reply as unread and then as read in every list, before any list page moves', async () => {
  await open()
  await becomes(5, { unread: true }, { unread: true })
  await becomes(6, null, {})
  await becomes(7, { unread: true, activity: 'queued' }, { activity: 'queued' })
  await becomes(8, { unread: true }, { unread: true })
})

it('asks for the person in every list while another Agent goes on, and withdraws it everywhere', async () => {
  await open()
  await becomes(5, { activity: 'executing', needs_you: true, unread: true }, { activity: 'executing', needs: true })
  await becomes(6, { needs_you: true, unread: true }, { needs: true, unread: true })
  await becomes(7, { unread: true }, { unread: true })
  await becomes(8, null, {})
})

it('never lets a page read before the status speak for the conversation', async () => {
  // The pages still say: running, needs a decision, unread.
  source = held({ activity: 'executing', unread: true, unread_session_ids: ['session-b'],
    runs: [workRun({ run_id: 'run-b', status: 'running', agent_name: 'Builder', session_id: 'session-b', ended_at: null })] })
  readAt = at(1, null).as_of
  current = at(5, { activity: 'executing', needs_you: true, unread: true })
  await open()
  await everywhere({ activity: 'executing', unread: false, needs: true })
  const row = () => within(rowOf('personal'))
  expect(row().getByText('Running: Builder')).toBeInTheDocument()
  expect(row().getByText('Authorization required')).toBeInTheDocument()
  // Builder handed over and waits: the page's "Running" line, and later its decision, no longer describe the row.
  await becomes(6, { activity: 'waiting', needs_you: true }, { activity: 'waiting', needs: true })
  expect(row().queryByText(/Running:|Waiting:/)).toBeNull()
  await becomes(7, { unread: true }, { unread: true })
  for (const entry of ['personal', 'summary']) expect(within(rowOf(entry)).queryByText('Authorization required')).toBeNull()
  // The same answer again, only later: still the status, not the page.
  await becomes(8, { unread: true }, { unread: true })
  await becomes(9, null, {})
  expect(row().queryByText(/Running:|Waiting:/)).toBeNull()
})

it('lets a page read after the status speak for the conversation in every list, until a later answer', async () => {
  source = held({ activity: 'executing', runs: [workRun({ run_id: 'run-b', status: 'running', session_id: 'session-b', ended_at: null })] })
  readAt = at(20, null).as_of
  // The stream's own page and the status are of second 5; the directory's list, read at 20, already knows more.
  current = at(5, { activity: 'queued' })
  await open()
  await everywhere({ activity: 'executing', unread: false, needs: true })
  // What was read before it arrives after it, by status and by frame.
  await becomes(6, { unread: true }, { activity: 'executing', needs: true })
  await becomes(21, { unread: true }, { unread: true })
  await becomes(22, null, {})
})

it('shows a decision somebody else owes, and never as unread: opening the conversation could not read it', async () => {
  const proposal = { kind: 'proposal' as const, proposal_id: 'proposal-1', responsible: { kind: 'user' as const, id: 'other', display_name: 'Ada' } }
  source = held({ group: 'waiting', activity: null, reasons: [proposal], unread: true, unread_session_ids: [],
    read_states: [{ subject: { kind: 'proposal', schema_version: 1, proposal_id: 'proposal-1', revision: 'pending' }, unread: true, manual_unread: false, read_at: null, state_version: 0 }] })
  current = at(5, null)
  await open()
  await everywhere({ activity: '', unread: false, needs: false })
  for (const entry of ['personal', 'summary']) {
    expect(within(rowOf(entry)).queryByText('Unread item')).toBeNull()
    expect(within(rowOf(entry)).getByText(/Ada/)).toBeInTheDocument()
  }
})

const proposal: AgentWorkItem['reasons'][number] = { kind: 'proposal', proposal_id: 'proposal-1', responsible: { kind: 'user', id: 'user', display_name: 'Reader' } }
it.each([
  // What the page lists beside the answered decision, and whether it says there is more.
  ['the only reason it lists', {}, null],
  ['one of several reasons', { reasons: [...held({}).reasons, proposal] }, null],
  ['a reason with others on a later child page', { runs_next_cursor: 'more' }, null],
  ['a reason with other works on a later page', {}, 'more'],
] as const)('leaves Needs action to the server in every list after answering %s', async (_name, overrides, next) => {
  source = held({ activity: 'awaiting_person', runs: [workRun({ run_id: 'run-b', status: 'waiting_for_review', session_id: 'session-b', ended_at: null })], ...overrides } as Partial<AgentWorkItem>)
  cursor = next
  // Newer than the page: a Task's proposal in this conversation, which the page never listed, may be owed too.
  current = at(5, { activity: 'awaiting_person', needs_you: true })
  await open()
  await everywhere({ activity: 'awaiting_person', unread: false, needs: true })
  const reads = vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length
  const later = deferred<ConversationStatusPage>()
  vi.mocked(agentAttentionApi.conversationStatuses).mockReturnValueOnce(later.promise)
  act(() => report({ kind: 'approving', spaceId: 'space-b', runId: 'run-b', requestId: 'auth-1' }).confirm({ runStatus: 'running' }))
  // One read for all lists at once; until it answers none of them guesses.
  await waitFor(() => expect(vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length).toBe(reads + 1))
  expect(all()).toEqual(Object.fromEntries(ENTRIES.map(entry => [entry, { activity: 'awaiting_person', unread: false, needs: true }])))
  expect(within(rowOf('personal')).queryByText('Authorization required')).toBeNull()
  await act(async () => later.resolve(at(6, { activity: 'executing', needs_you: true })))
  await everywhere({ activity: 'executing', unread: false, needs: true })
  await becomes(7, { activity: 'executing' }, { activity: 'executing' })
  expect(vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length).toBe(reads + 2)
})

it('shows an accepted send in every list at once, until a read that began later', async () => {
  current = at(7, null)
  await open()
  await everywhere({ activity: '', unread: false, needs: false })
  const sent = deferred<ConversationStatusPage>()
  vi.mocked(agentAttentionApi.conversationStatuses).mockReturnValueOnce(sent.promise)
  act(() => report({ kind: 'sending', spaceId: 'space-b', sessionId: 'session-b' }).confirm({ runIds: ['run-new'] }))
  await everywhere({ activity: 'executing', unread: false, needs: false })
  // The Run already ended; no list has to list it first.
  current = at(8, { unread: true })
  vi.mocked(agentAttentionApi.snapshot).mockImplementation(async () => frame('attention.snapshot', 'ahead'))
  vi.mocked(agentAttentionApi.list).mockImplementation(async () => page([projected()], { as_of: current.as_of }))
  await act(async () => sent.resolve(current))
  // No frame has brought the reply yet: the numbers are read again, once, and with them the directory's.
  await everywhere({ activity: '', unread: true, needs: false })
  await waitFor(() => expect(nodes()).toEqual(['Team0 need action · 1 unread1', 'Launch0 need action · 1 unread1']))
  expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1)
  // The stream then brings the same, and nothing more is read.
  await push()
  await everywhere({ activity: '', unread: true, needs: false })
  expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1)
})

it('shows nothing of an older page once the status was refused', async () => {
  source = held({ group: 'waiting', activity: 'executing', unread: true, unread_session_ids: ['session-b', 'another'], active_session_ids: ['session-b'],
    reasons: [{ kind: 'proposal', proposal_id: 'proposal-1', responsible: { kind: 'user', id: 'other', display_name: 'Ada' } }] })
  current = at(5, { activity: 'executing', needs_you: true })
  await open()
  await everywhere({ activity: 'executing', unread: false, needs: true }, 1)
  vi.mocked(agentAttentionApi.conversationStatuses).mockRejectedValueOnce(new ApiRequestError('refused', 403))
  // The reply in the other conversation, where nothing goes on, is what counts.
  for (const entry of ['personal', 'summary']) expect(within(rowOf(entry)).getByText('Unread item')).toBeInTheDocument()
  await push()
  await waitFor(() => expect(all()).toEqual(Object.fromEntries(ENTRIES.map(entry => [entry, { activity: '', unread: false, needs: false }]))))
  expect(totals().count).toMatch(/\/ 0$/)
  for (const entry of ['personal', 'summary']) expect(within(rowOf(entry)).queryByText(/Unread item|Ada/)).toBeNull()
  await becomes(6, { unread: true }, { unread: true })
})

it('counts nothing unread while anything goes on, and everything together once it ends, beside works on later pages', async () => {
  offPage = 3; cursor = 'more'
  current = at(4, { activity: 'executing', unread: true })
  await open()
  await everywhere({ activity: 'executing', unread: false, needs: false })
  // The child ends, its parent has still to go on.
  await becomes(5, { activity: 'waiting', unread: true }, { activity: 'waiting' })
  await becomes(6, { unread: true }, { unread: true })
  offPage = 0
  await becomes(7, { activity: 'awaiting_person', unread: true, needs_you: true }, { activity: 'awaiting_person', needs: true })
  await becomes(8, { activity: 'executing', unread: true }, { activity: 'executing' })
  await becomes(9, null, {})
})

it.each(['status first', 'frame first'] as const)('never lets the count and the rows disagree while one of them is behind: %s', async order => {
  current = at(5, { activity: 'executing', unread: true })
  await open()
  await everywhere({ activity: 'executing', unread: false, needs: false })
  const ended = at(6, { unread: true }), late = deferred<ConversationStatusPage>()
  vi.mocked(agentAttentionApi.conversationStatuses).mockReturnValueOnce(late.promise)
  if (order === 'frame first') current = ended
  await push()
  // A frame's page is an answer about its conversations as well, and nobody waits for a second one.
  await everywhere(order === 'frame first' ? { activity: '', unread: true, needs: false } : { activity: 'executing', unread: false, needs: false })
  await act(async () => late.resolve(ended))
  await everywhere({ activity: '', unread: true, needs: false })
  await becomes(7, { unread: true }, { unread: true })
})

it('takes an unread conversation out of the count with the rows when a message to it is accepted', async () => {
  current = at(5, { unread: true })
  await open()
  await everywhere({ activity: '', unread: true, needs: false })
  const sent = deferred<ConversationStatusPage>()
  vi.mocked(agentAttentionApi.conversationStatuses).mockReturnValueOnce(sent.promise)
  act(() => report({ kind: 'sending', spaceId: 'space-b', sessionId: 'session-b' }).confirm({ runIds: ['run-new'] }))
  await everywhere({ activity: 'executing', unread: false, needs: false })
  current = at(6, { activity: 'executing' })
  await act(async () => sent.resolve(current))
  await everywhere({ activity: 'executing', unread: false, needs: false })
  await becomes(7, { unread: true }, { unread: true })
})
