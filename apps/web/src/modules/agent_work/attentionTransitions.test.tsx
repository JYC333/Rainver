import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionQueryInput, AgentAttentionReadState, AgentAttentionStreamFrame } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError, projectsApi, sessionsApi } from '../../api/client'
import { RoomsIndex } from '../agent_groups/RoomsIndex'
import { MobileConversationNavigation } from '../conversation/mobile/MobileConversationNavigation'
import ProjectConversationsPage from '../projects/ProjectConversationsPage'
import { SidecarNavigator } from '../projects/sidecar/SidecarNavigator'
import { AgentAttentionProvider, useAttention, useAttentionViewing } from './AgentAttentionProvider'
import { AttentionBadge } from './AttentionIndicators'
import { AttentionServer } from './attentionServer.test-support'
import { ConversationTree, RecentConversations } from './ConversationTree'
import { stopWatching, watchPictures } from './pictures.test-support'
import { useAgentWorkList, useShownPage } from './useAgentWorkList'
import { useWorkSummary } from './useWorkSummary'
import { WorkList } from './WorkList'
import { WorkSummaryList } from './WorkSummaryList'

/**
 * Every list, group, number and dot at once, over one server that never
 * contradicts itself, watched through whole changes and not only at their end
 * (`.agent/modules/agent-attention.md`, "Conversation status"). Whatever is on
 * the screen between two answers is recorded, so a value that comes back for a
 * moment, or a list that follows later than another, is one picture too many.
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

const PLAN = 'Plan the launch', NOTES = 'Write the notes', TASK = 'Check the numbers'
const conversation = (id: string, title: string) => ({ id, room_id: 'room-b', room_title: 'Room', room_is_mainline: true, room_other_member_names: [], room_agent_count: 2, title,
  created_at: '2026-10-20T10:00:00Z', last_message_at: '2026-10-20T11:00:00Z', last_message_role: 'assistant', last_message_preview: null, message_count: 2, is_running: false })
const CONVERSATIONS = [conversation('session-b', PLAN), conversation('session-c', NOTES)]
/** Every place of the product that lists a conversation. */
const ENTRIES = ['for me', 'home', 'today', 'all', 'recent', 'project', 'rooms', 'sidecar', 'mobile'] as const

let server: AttentionServer
let emit: (frame: AgentAttentionStreamFrame) => void
/** The open stream breaks. */
let drop: () => void
type Shown = { lists: boolean; filter: AgentAttentionQueryInput; conversation: { session: string; messages: string[] } | null; user: string }
let show: (next: Partial<Shown>) => Promise<void>
let update: ReturnType<typeof useAgentWorkList>['update']
let recalibrate: () => void
const nothing = () => {}

function ForMe({ filter }: { filter: AgentAttentionQueryInput }) {
  const list = useAgentWorkList(filter)
  const page = useShownPage(list.page, filter)
  return page ? <WorkList page={page} group={filter.group} onOpen={nothing} /> : null
}
function Summary({ space }: { space?: string }) {
  const { items } = useWorkSummary(space)
  return items ? <WorkSummaryList items={items} empty="" onOpen={nothing} /> : null
}
/** What every conversation surface does with the replies on its screen. */
function Conversation({ session, messages }: NonNullable<Shown['conversation']>) {
  useAttentionViewing('space-b', session, { messages: messages.map(id => ({ id, content: id })), ready: true })
  return <textarea aria-label="Message" />
}
function Commands() {
  update = useAgentWorkList({}).update
  recalibrate = useAttention().recalibrate
  return null
}
function Lists({ filter }: { filter: AgentAttentionQueryInput }) {
  const rows = CONVERSATIONS as never[]
  return <>
    <div data-testid="for me"><ForMe filter={filter} /></div>
    <div data-testid="home"><Summary /></div>
    <div data-testid="today"><Summary space="space-b" /></div>
    <div data-testid="all"><ConversationTree active refreshToken={0} onOpenConversation={nothing} onOpenWork={nothing} /></div>
    <div data-testid="recent"><RecentConversations active refreshToken={0} onOpenConversation={nothing} onOpenWork={nothing} /></div>
    <div data-testid="project"><ProjectConversationsPage /></div>
    <div data-testid="rooms"><RoomsIndex projectId="project-b" projectName="Launch" onRoomOpened={nothing} /></div>
    <div data-testid="sidecar"><SidecarNavigator spaceId="space-b" projectName="Launch" currentRoomId="room-b" conversations={rows} selectedConversationId="" rooms={[]} roomsFailure={null}
      tab="conversations" onTabChange={nothing} onSelectConversation={nothing} onSelectRoom={nothing} /></div>
    <MobileConversationNavigation spaceId="space-b" title="Now" room="Room" audience="Everyone" conversations={rows} selected={null} onSelect={nothing} onNew={nothing} back={null} />
  </>
}
function Product() {
  const [shown, set] = useState<Shown>({ lists: false, filter: {}, conversation: null, user: 'user' })
  show = async next => { await act(async () => set(current => ({ ...current, ...next }))); if (next.lists) await unfold(); await pass(0) }
  return <AgentAttentionProvider userId={shown.user}><Commands />
    <div data-testid="count"><AttentionBadge /></div><div data-testid="dot"><AttentionBadge dot /></div>
    {shown.conversation && <Conversation key={shown.conversation.session} {...shown.conversation} />}
    {shown.lists && <Lists filter={shown.filter} />}
  </AgentAttentionProvider>
}
/** The levels and the drawer that start closed. */
async function unfold() {
  await pass(0)
  // The last drawer may still be closing, with the page behind it out of the accessibility tree.
  fireEvent.click(within(screen.getByTestId('all')).getByText('Launch'))
  // The drawer is part of the address, so it is open already for whoever comes back to it.
  if (!screen.queryByRole('dialog')) fireEvent.click(screen.getByRole('button', { name: 'Conversations and Room details' }))
  await pass(0)
  screen.getByRole('dialog').setAttribute('data-testid', 'mobile')
}

/** Time passes in this tab, and nothing arrives from the stream. */
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
/** The stream looks at the server every two seconds, changed or not. */
const next = async (times = 1) => { for (let i = 0; i < times; i++) { await pass(2000); await act(async () => emit(server.frame())) } }
/** The person looks away and comes back: what is on screen is checked. */
const comeBack = async () => {
  const focus = vi.mocked(document.hasFocus)
  focus.mockReturnValue(false); fireEvent(window, new Event('blur'))
  focus.mockReturnValue(true); fireEvent(window, new Event('focus'))
  await pass(0)
}

const rowsOf = (entry: string, title: string) => { const place = screen.queryByTestId(entry); return place ? within(place).queryAllByText(title).map(node => node.closest('button, a, li, [data-tree-row]') as HTMLElement) : [] }
/** What a row says: its activity, its unread mark, whether it asks for the person. */
const says = (row: HTMLElement) => [...[...row.querySelectorAll<HTMLElement>('[data-activity]')].map(mark => mark.dataset.activity),
  // Not by role: the open drawer hides the page behind it from the accessibility tree.
  within(row).queryByLabelText('Unread conversation') && 'unread', within(row).queryByText('Unread item') && 'unread item', within(row).queryByText('Needs action') && 'needs action'].filter(Boolean).join(' + ') || 'nothing'
/**
 * Everything there is to see, in one line: the number and dot at the top; For
 * me's groups with their numbers and rows; the directory's Space, Project and
 * direct chats with theirs; and what the rows of each conversation or Task say,
 * named by list only where they differ.
 */
function picture(): string {
  const parts = [`${screen.getByTestId('count').textContent}${screen.getByTestId('dot').querySelector('[role="status"]') ? ' •' : ''}`]
  const list = screen.queryByTestId('for me')
  if (list) parts.push([...list.querySelectorAll('section')].map(group => `${group.querySelector('h2')!.textContent!.trim()} (${[...group.querySelectorAll('[data-row-heading] > span:first-child')].map(title => title.textContent).join(', ')})`).join(' '))
  const tree = screen.queryByTestId('all')
  if (tree) parts.push([...tree.querySelectorAll('button[aria-expanded]')].map(node => `${node.querySelector('[title]')?.textContent} ${/(\d+) need action · (\d+) unread/.exec(node.textContent!)?.slice(1).join('/') ?? '-'}`).join(' '))
  for (const title of [PLAN, NOTES, TASK]) {
    const said = new Map<string, string[]>()
    for (const entry of ENTRIES) for (const row of rowsOf(entry, title).slice(-1)) said.set(says(row), [...said.get(says(row)) ?? [], entry])
    if (said.size === 1) parts.push(`${title}: ${[...said.keys()][0]}`)
    else if (said.size) parts.push(`${title}: ${[...said].map(([word, entries]) => `${word} (${entries.join(', ')})`).join(' BUT ')}`)
  }
  return parts.join(' | ')
}
const watch = () => watchPictures(picture)

/** One conversation and nothing else, everywhere; `group`: For me's, `nodes`: decisions/unread of the Space and of the Project. */
const one = (nav: string, group: string, nodes: string, row: string) => `${nav} | ${group} 1 (${PLAN}) | Team ${nodes} Launch ${nodes} Direct chats - | ${PLAN}: ${row} | ${NOTES}: nothing`
const READ = one('0 / 0', 'Idle', '-', 'nothing'), UNREAD = one('0 / 1 •', 'Recently finished', '0/1', 'unread')
const WORKING = one('0 / 0', 'Working', '-', 'executing'), ASKS = one('1 / 0 •', 'Needs you', '1/0', 'needs action')

async function open(shown: Partial<Shown> = {}) {
  render(<MemoryRouter initialEntries={['/spaces/space-b/projects/project-b/conversations']}><Routes><Route path="/spaces/:spaceId/projects/:projectId/conversations" element={<Product />} /></Routes></MemoryRouter>)
  await pass(0)
  await show({ lists: true, ...shown })
  // The windows' own first reads are over: from here on only the stream and what a test does move anything.
  await next(5)
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-10-20T12:00:00Z') })
  localStorage.clear()
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as never
  vi.mocked(agentAttentionApi.stream).mockReset().mockImplementation(async (sink, options) => {
    emit = sink
    sink(server.frame(true))
    await new Promise<void>((resolve, reject) => {
      drop = () => reject(new TypeError('connection lost'))
      options?.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
  })
  vi.mocked(agentAttentionApi.snapshot).mockReset().mockImplementation(() => server.answer('snapshot', () => server.snapshot()))
  vi.mocked(agentAttentionApi.list).mockReset().mockImplementation(query => server.answer('list', () => server.page(query)))
  vi.mocked(agentAttentionApi.conversationStatuses).mockReset().mockImplementation(keys => server.answer('statuses', () => server.statuses(keys)))
  vi.mocked(agentAttentionApi.recordViews).mockReset().mockImplementation(({ message_ids }) => server.answer('views', () => server.reads(message_ids)))
  vi.mocked(projectsApi.list).mockResolvedValue({ items: [{ id: 'project-b', space_id: 'space-b', name: 'Launch' }], total: 1, limit: 50, offset: 0 } as never)
  vi.mocked(projectsApi.rooms).mockResolvedValue({ items: [], total: 0, viewer_can_write: false } as never)
  vi.mocked(projectsApi.conversations).mockResolvedValue({ items: CONVERSATIONS, empty_rooms: [], total: 2, limit: 50, offset: 0, list_version: 'v', viewer_can_write: false } as never)
  vi.mocked(sessionsApi.recent).mockResolvedValue({ space_id: 'space-b', user_id: 'user', list_version: 'v', total: 2, items: CONVERSATIONS.map(({ id, title }) => ({ id, title, room_id: 'room-b',
    project_id: 'project-b', project_name: 'Launch', agent_id: null, activity: '2026-10-20T11:00:00Z' })) } as never)
})
afterEach(() => { stopWatching(); cleanup(); vi.useRealTimers() })

// Every scenario against the present server, and against one released before a page spoke for its works' conversations.
describe.each([['the present server', true], ['a server whose pages leave conversations to their works', false]] as const)('with %s', (_name, names) => {
  beforeEach(() => { server = new AttentionServer(names) })

  describe('leaving and returning', () => {
    it.each(['no draft', 'a draft'] as const)('is no news: with %s, what was read stays read when the last list that showed it closes', async draft => {
      server.add('session', 'session-b', { title: PLAN })
      server.replies('session-b', 'reply')
      await open({ conversation: { session: 'session-c', messages: [] } })
      if (draft === 'a draft') fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Not sent yet' } })
      const seen = watch()
      // Read on another device: this tab learns it from the conversation's own status, before the stream says so.
      server.reads(['reply'])
      await comeBack()
      await show({ lists: false, ...draft === 'no draft' && { conversation: null } })
      await next()
      await show({ lists: true })
      await next(4)
      expect(seen.filter(moment => !moment.includes('|'))).toEqual(['0 / 0'])
      expect(new Set(seen.map(moment => moment.split(' | ')[0]))).toEqual(new Set(['0 / 1 •', '0 / 0']))
      expect(seen[0]).toBe(UNREAD)
      expect(seen[1]).toBe(READ)
      expect(seen.slice(1).filter(moment => /unread|•/.test(moment))).toEqual([])
      expect(seen.at(-1)).toBe(READ)
    })

    it('still lights up a reply that is really new, shown or not', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.replies('session-b', 'reply')
      await open()
      server.reads(['reply'])
      await comeBack()
      await show({ lists: false })
      const seen = watch()
      await next(3)
      server.replies('session-b', 'another')
      await next(3)
      expect(seen).toEqual(['0 / 0', '0 / 1 •'])
      await show({ lists: true })
      await next()
      expect(picture()).toBe(UNREAD)
      expect(seen.filter(moment => !moment.startsWith('0 / 1 •'))).toEqual(['0 / 0'])
      expect(seen.filter(moment => moment.includes(`${PLAN}:`) && !moment.includes(`${PLAN}: unread`))).toEqual([])
    })
  })

  describe('a reading confirmed to this tab', () => {
    it('is shown everywhere in one step, while the statuses are slow, and by no late answer undone', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.replies('session-b', 'reply')
      await open()
      const seen = watch()
      const statuses = server.hold('statuses'), lists = server.hold('list')
      // Asked for while the reply is still unread; both answers arrive last.
      await comeBack()
      await act(async () => recalibrate())
      await show({ conversation: { session: 'session-b', messages: ['reply'] } })
      await pass(300)
      expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
      expect(seen).toEqual([UNREAD, READ])
      await act(async () => statuses())
      await act(async () => lists())
      await next(4)
      expect(seen).toEqual([UNREAD, READ])
    })

    it('ends exactly what it names: not another reply beside it, one that came later, or another conversation', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.add('session', 'session-c', { title: NOTES })
      server.replies('session-b', 'reply')
      server.replies('session-b', 'beside')
      server.replies('session-c', 'elsewhere')
      await open()
      const both = `0 / 2 • | Recently finished 2 (${NOTES}, ${PLAN}) | Team 0/2 Launch 0/2 Direct chats - | ${PLAN}: unread | ${NOTES}: unread`
      const seen = watch()
      server.hold('statuses')
      await show({ conversation: { session: 'session-b', messages: ['reply'] } })
      await pass(300)
      expect(seen).toEqual([both])
      // A new reply is announced while the conversation is still being read to its end.
      server.replies('session-b', 'later')
      await next()
      await show({ conversation: { session: 'session-b', messages: ['reply', 'beside'] } })
      await pass(300)
      const later = both.replace(`(${NOTES}, ${PLAN})`, `(${PLAN}, ${NOTES})`)
      expect(seen).toEqual([both, later])
      await show({ conversation: { session: 'session-b', messages: ['reply', 'beside', 'later'] } })
      await pass(300)
      expect(seen).toEqual([both, later, `0 / 1 • | Recently finished 1 (${NOTES}) Idle 1 (${PLAN}) | Team 0/1 Launch 0/1 Direct chats - | ${PLAN}: nothing | ${NOTES}: unread`])
    })

    it('is undone at once by marking it unread, and not by an answer from before that', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.replies('session-b', 'reply')
      await open({ conversation: { session: 'session-b', messages: ['reply'] } })
      expect(picture()).toBe(READ)
      const seen = watch()
      const statuses = server.hold('statuses')
      await comeBack()
      await show({ conversation: null })
      const marked: AgentAttentionReadState = server.reads(['reply'], true).read_states[0]!
      await act(async () => update('session-b', marked, 'space-b'))
      expect(seen).toEqual([READ, UNREAD])
      await act(async () => statuses())
      await next(4)
      expect(seen).toEqual([READ, UNREAD])
    })
  })

  describe('news from the stream', () => {
    const answered = () => { server.add('session', 'session-b', { title: PLAN, activity: 'executing' }); server.replies('session-b', 'reply') }
    it.each([
      ['work that begins', () => { server.add('session', 'session-b', { title: PLAN }) }, READ, () => server.runs('session-b', 'executing'), WORKING],
      ['an unread reply whose Agents have all ended', answered, WORKING, () => server.runs('session-b', null), UNREAD],
      ['a decision that is now the person’s', () => { server.add('session', 'session-b', { title: PLAN }) }, READ, () => server.asks('session-b'), ASKS],
      ['a decision that is made', () => { server.add('session', 'session-b', { title: PLAN }); server.asks('session-b') }, ASKS, () => server.decided('session-b'), READ],
      ['a reply read on another device', () => { server.add('session', 'session-b', { title: PLAN }); server.replies('session-b', 'reply') }, UNREAD, () => { server.reads(['reply']) }, READ],
    ] as const)('shows %s everywhere in one step, however slow and old every other answer is', async (_what, before, first, change, second) => {
      before()
      await open()
      const seen = watch()
      const statuses = server.hold('statuses'), lists = server.hold('list'), snapshot = server.hold('snapshot')
      // All of these are read before the change, and arrive after it.
      await comeBack()
      await act(async () => recalibrate())
      change()
      await next()
      expect(seen).toEqual([first, second])
      await act(async () => statuses())
      await act(async () => lists())
      await act(async () => snapshot())
      await next(4)
      expect(seen).toEqual([first, second])
    })

    it('is not repeated or taken back when the connection breaks and opens again', async () => {
      server.add('session', 'session-b', { title: PLAN, activity: 'executing' })
      await open()
      const seen = watch()
      server.replies('session-b', 'reply'); server.runs('session-b', null)
      const statuses = server.hold('statuses'), snapshot = server.hold('snapshot')
      await act(async () => drop())
      server.runs('session-b', 'executing')
      await act(async () => snapshot())
      await pass(5000)
      expect(agentAttentionApi.stream).toHaveBeenCalledTimes(2)
      server.runs('session-b', null)
      await next()
      await act(async () => statuses())
      await next(4)
      // The snapshot between the two connections was read when the Agent had ended; the new connection found it at work again.
      expect(seen).toEqual([WORKING, UNREAD, WORKING, UNREAD])
    })
  })

  describe('several works and several conversations', () => {
    it('marks one unread only when everything in its conversation has ended', async () => {
      server.add('session', 'session-b', { title: PLAN, activity: 'executing' })
      server.add('task', 'task-b', { title: TASK, activity: 'executing', sessions: ['session-b'] })
      server.replies('session-b', 'own'); server.replies('task-b', 'of the Task')
      await open()
      const seen = watch()
      server.runs('session-b', null)
      await next(2)
      // Another person's Agent, of which this viewer may only know that something is going on.
      server.runs('task-b', 'active')
      await next(2)
      expect(seen.map(moment => moment.split(' | ')[0])).toEqual(Array(seen.length).fill('0 / 0'))
      expect(seen.filter(moment => moment.includes('unread'))).toEqual([])
      const statuses = server.hold('statuses')
      server.runs('task-b', null)
      await next()
      const ended = `0 / 2 • | Recently finished 2 (${TASK}, ${PLAN}) | Team 0/2 Launch 0/2 Direct chats - | ${PLAN}: unread | ${NOTES}: nothing | ${TASK}: unread`
      expect(seen.at(-1)).toBe(ended)
      const before = seen.length
      await act(async () => statuses())
      await next(4)
      expect(seen.slice(before)).toEqual([])
    })

    it('keeps a Task unread until its replies in every conversation are read', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.add('session', 'session-c', { title: NOTES })
      server.add('task', 'task-b', { title: TASK, sessions: ['session-b', 'session-c'] })
      server.replies('task-b', 'in the first', 'session-b'); server.replies('task-b', 'in the second', 'session-c')
      await open()
      const seen = watch()
      server.hold('statuses')
      await show({ conversation: { session: 'session-b', messages: ['in the first'] } })
      await pass(300)
      await next(2)
      await show({ conversation: { session: 'session-c', messages: ['in the second'] } })
      await pass(300)
      await next(2)
      const marks = seen.map(moment => [PLAN, NOTES, TASK].map(title => new RegExp(`${title}: ([^|]*)`).exec(moment)![1]!.trim()))
      expect(marks).toEqual([['unread', 'unread', 'unread'], ['nothing', 'unread', 'unread'], ['nothing', 'nothing', 'nothing']])
      expect(seen.map(moment => moment.split(' | ')[0])).toEqual(['0 / 1 •', '0 / 1 •', '0 / 0'])
    })
  })

  describe('a window that does not hold everything', () => {
    const nav = () => picture().split(' | ')[0]
    const forMe = (moment: string) => moment.split(' | ')[1]

    it('lets a conversation leave and enter a filtered list in the step that changes its group', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.replies('session-b', 'reply')
      await open({ filter: { group: 'recently_finished' } })
      const seen = watch()
      server.hold('statuses'); server.hold('list')
      await show({ conversation: { session: 'session-b', messages: ['reply'] } })
      await pass(300)
      await show({ conversation: null })
      server.replies('session-b', 'another')
      await next(2)
      expect(seen.map(moment => [moment.split(' | ')[0], forMe(moment)])).toEqual([['0 / 1 •', `Recently finished 1 (${PLAN})`], ['0 / 0', ''], ['0 / 1 •', `Recently finished 1 (${PLAN})`]])
    })

    it('counts the reading of a conversation on no loaded page at once, and one it does hold without asking', async () => {
      for (let i = 0; i < 52; i++) { server.add('session', `session-${i}`, { title: `Other ${i}` }); server.replies(`session-${i}`, `reply-${i}`) }
      await open()
      expect(nav()).toBe('0 / 52 •')
      expect(forMe(picture())).not.toContain('Other 0,')
      await show({ conversation: { session: 'session-0', messages: ['reply-0'] } })
      await pass(300)
      expect(nav()).toBe('0 / 51 •')
      expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1)
      await show({ conversation: { session: 'session-51', messages: ['reply-51'] } })
      await pass(300)
      expect(nav()).toBe('0 / 50 •')
      expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1)
      const seen = watch()
      await next(4)
      expect(new Set(seen.map(moment => moment.split(' | ')[0]))).toEqual(new Set(['0 / 50 •']))
    })

    it('shows a reply of somebody else’s work in its conversation and the directory, never in the personal number', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.add('task', 'task-b', { title: TASK, mine: false, sessions: ['session-b'] })
      await open()
      expect(picture()).toBe(READ)
      const seen = watch()
      server.replies('task-b', 'of another person’s Task')
      await next(2)
      expect(new Set(seen.map(moment => moment.split(' | ')[0]))).toEqual(new Set(['0 / 0']))
      expect(seen.at(-1)).toContain(`Team 0/1 Launch 0/1 Direct chats - | ${PLAN}: unread | ${NOTES}: nothing`)
      // No list of conversations says it later than another.
      expect(seen.filter(moment => moment.includes(' BUT '))).toEqual([])
      // Whoever read it here has read it everywhere.
      await show({ conversation: { session: 'session-b', messages: ['of another person’s Task'] } })
      await pass(300)
      expect(picture()).toBe(READ)
    })
  })

  describe('a refusal or another account', () => {
    it('ends everything read under it, stays so whatever was asked before arrives, and comes back whole with the next answer', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.replies('session-b', 'reply'); server.asks('session-b')
      await open()
      const whole = picture()
      expect(whole).toBe(one('1 / 1 •', 'Needs you', '1/1', 'unread + needs action'))
      // These were allowed when they were asked for.
      const lists = server.hold('list'), snapshot = server.hold('snapshot')
      await act(async () => recalibrate())
      const seen = watch()
      const refused = new ApiRequestError('refused', 403), routes = [agentAttentionApi.conversationStatuses, agentAttentionApi.list, agentAttentionApi.snapshot] as const
      const allowed = routes.map(route => vi.mocked(route).getMockImplementation()!)
      for (const route of routes) vi.mocked(route).mockRejectedValue(refused)
      await comeBack()
      await act(async () => { lists(); snapshot() })
      await next(4)
      expect(seen.slice(1).filter(moment => !moment.startsWith('0 / 0 | ') || /unread|needs action|\d\/\d/.test(moment.slice(5)))).toEqual([])
      // A refusal is an answer: an unchanged stream says nothing new, so nobody asks again.
      const asked = () => routes.reduce((calls, route) => calls + vi.mocked(route).mock.calls.length, 0), before = asked()
      await next(10)
      expect(asked()).toBe(before)
      routes.forEach((route, index) => vi.mocked(route).mockImplementation(allowed[index] as never))
      await comeBack()
      await next(4)
      expect(picture()).toBe(whole)
    })

    it('shows the next account nothing of the last one, however late its answers are', async () => {
      server.add('session', 'session-b', { title: PLAN })
      server.replies('session-b', 'reply')
      await open()
      const statuses = server.hold('statuses'), lists = server.hold('list'), snapshot = server.hold('snapshot')
      await comeBack()
      await act(async () => recalibrate())
      server = new AttentionServer(names)
      server.add('session', 'session-b', { title: PLAN })
      const seen = watch()
      await show({ user: 'another' })
      await act(async () => { statuses(); lists(); snapshot() })
      await next(4)
      expect(seen.slice(1).filter(moment => /•|unread/.test(moment))).toEqual([])
      expect(picture()).toMatch(/^0 \/ 0 \|/)
    })
  })
})
