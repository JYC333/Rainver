import { act, cleanup, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { namedConversations, type AgentAttentionQueryInput, type AgentAttentionReadState, type AgentAttentionStreamFrame } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError } from '../../api/client'
import { AgentAttentionProvider, useAttention, useAttentionMembership, useAttentionState } from './AgentAttentionProvider'
import { AttentionServer } from './attentionServer.test-support'
import { PERSONAL_QUERY, queryKey, type AttentionStore } from './attentionStore'
import { useDirectoryAttention } from './conversationDirectory'
import { nextOrder, type LocalActivityHandle } from './localActivity'
import { stopWatching, watchPictures } from './pictures.test-support'
import { useOptionalAgentWorkList, useShownPage } from './useAgentWorkList'
import { useConversationFacts } from './useConversationStatus'

/**
 * What one account's store makes of answers that disagree about the moment they
 * speak of (`.agent/modules/agent-attention.md`, "The personal count", "Leaving
 * a Space" and "A status ahead of the works"). One server that never contradicts itself answers, late
 * where a test says so, and every picture on the way is looked at.
 */
vi.mock('../../api/client', async original => ({ ...await original<typeof import('../../api/client')>(),
  agentAttentionApi: { list: vi.fn(), stream: vi.fn(), snapshot: vi.fn(), conversationStatuses: vi.fn(), recordViews: vi.fn() } }))

const HERE = 'space-b', THERE = 'space-c'
let server: AttentionServer
let store: AttentionStore
let emit: (frame: AgentAttentionStreamFrame) => void
type Shown = { spaces: string[]; lists: boolean; rows: [space: string, session: string][]; filter: AgentAttentionQueryInput }
let show: (next: Partial<Shown>) => Promise<void>
let more: () => Promise<void>

function Row({ space, session }: { space: string; session: string }) {
  const facts = useConversationFacts(space, session)
  return <li>{session}: {facts ? [facts.activity, facts.unread && 'unread', facts.needsYou && 'asks'].filter(Boolean).join(' + ') || 'nothing' : 'not known'}</li>
}
/** The person's own works by Space, and how many are said to be finished and unread. */
function ForMe({ filter }: { filter: AgentAttentionQueryInput }) {
  const { page, error, refresh } = useOptionalAgentWorkList(filter), shown = useShownPage(page, filter)
  more = async () => { await act(async () => refresh(page!.next_cursor!)) }
  const of = (space: string) => shown?.items.filter(item => item.space_id === space).length ?? '-'
  return <output aria-label="For me">{error ?? `${of(HERE)} here ${of(THERE)} there, ${shown?.counts.recently_finished ?? '-'} finished`}</output>
}
function Directory() {
  const { bySpace } = useDirectoryAttention(true)
  return <output aria-label="Directory">{bySpace(HERE).counts().unread} here {bySpace(THERE).counts().unread} there</output>
}
function Numbers({ spaces }: { spaces: string[] }) {
  store = useAttention().store
  useAttentionMembership(spaces.map(id => ({ id })), true)
  return <output aria-label="Number">{useAttentionState().unread}</output>
}
function Product({ first }: { first: Partial<Shown> }) {
  const [shown, set] = useState<Shown>({ spaces: [HERE, THERE], lists: true, rows: [], filter: {}, ...first })
  show = async next => { await act(async () => set(current => ({ ...current, ...next }))) }
  return <AgentAttentionProvider userId="user"><Numbers spaces={shown.spaces} />
    {shown.lists && <><ForMe filter={shown.filter} /><Directory /></>}
    <ul>{shown.rows.map(([space, session]) => <Row key={session} space={space} session={session} />)}</ul>
  </AgentAttentionProvider>
}

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
/** The stream looks at the server every two seconds, changed or not. */
const next = async (times = 1) => { for (let i = 0; i < times; i++) { await pass(2000); await act(async () => emit(server.frame())) } }
const said = (name: string) => screen.queryByLabelText(name)?.textContent
const picture = () => [said('Number'), said('For me'), said('Directory'), ...[...document.querySelectorAll('li')].map(row => row.textContent)].filter(part => part !== undefined).join(' | ')
const watch = () => watchPictures(picture)
/** What was asked for since, by route; a list by what it asks for. */
const asked = () => ({
  lists: vi.mocked(agentAttentionApi.list).mock.calls.map(([query]) => query?.space_id ?? query?.scope), snapshots: vi.mocked(agentAttentionApi.snapshot).mock.calls.length,
  statuses: vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.flatMap(([keys]) => keys).sort(), streams: vi.mocked(agentAttentionApi.stream).mock.calls.length,
})
const forget = () => { for (const route of ['list', 'snapshot', 'conversationStatuses', 'stream'] as const) vi.mocked(agentAttentionApi[route]).mockClear() }

async function open(first: Partial<Shown> = {}) {
  render(<MemoryRouter><Product first={first} /></MemoryRouter>)
  // The windows' own first reads are over: from here on only the stream and what a test does move anything.
  await pass(0); await next(4)
  forget()
}
/** Unread conversations of the person's own, turn by turn in each Space, so that every page holds some of both. */
function batch(count: number) {
  for (let i = 0; i < count; i++) for (const [name, space] of [['here', HERE], ['there', THERE]] as const) {
    server.add('session', `${name}-${i}`, { space }); server.replies(`${name}-${i}`, `reply ${name}-${i}`)
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-10-20T12:00:00Z') })
  localStorage.clear()
  vi.mocked(agentAttentionApi.stream).mockReset().mockImplementation(async (sink, options) => {
    emit = sink
    sink(server.frame(true))
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.snapshot).mockReset().mockImplementation(() => server.answer('snapshot', () => server.snapshot()))
  vi.mocked(agentAttentionApi.list).mockReset().mockImplementation(async (query = {}) => {
    if (server.refuses(query)) throw new ApiRequestError('not a member', 403)
    return server.answer('list', () => server.page(query))
  })
  vi.mocked(agentAttentionApi.conversationStatuses).mockReset().mockImplementation(keys => server.answer('statuses', () => server.statuses(keys)))
  vi.mocked(agentAttentionApi.recordViews).mockReset().mockImplementation(({ message_ids }) => server.answer('views', () => server.reads(message_ids)))
})
afterEach(() => { stopWatching(); cleanup(); vi.useRealTimers() })

describe.each([['the present server', true], ['a server whose pages leave conversations to their works', false]] as const)('with %s', (_name, names) => {
  beforeEach(() => { server = new AttentionServer(names) })
  /** A page that says only part of a conversation leaves it to be read once more after it. */
  const rounds = names ? 1 : 2

  describe('a Space the person has left', () => {
    it.each([['open', true], ['closed', false]] as const)('takes its works, rows and numbers with it at once, those on no loaded page too, with the lists %s', async (_, lists) => {
      batch(30)
      await open({ lists, rows: [[HERE, 'here-29'], [THERE, 'there-29']] })
      const rows = ' | here-29: unread | there-29: '
      expect(picture()).toBe(`60${lists ? ' | 25 here 25 there, 60 finished | 30 here 30 there' : ''}${rows}unread`)
      const seen = watch()
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      const whole = `30${lists ? ' | 30 here 0 there, 30 finished | 30 here 0 there' : ''}${rows}`
      expect(picture()).toBe(`${whole}nothing`)
      // Until the server has counted again, only what the loaded works prove: never one of the Space that was left.
      expect(seen.slice(1).filter(moment => Number(moment.split(' | ')[0]) > 30 || /[1-9]\d* there,|[1-9]\d* there \||there-29: unread|[3-9][1-9] finished/.test(moment))).toEqual([])
      // Everything shown is authorized again, once, and nothing is asked for in that Space.
      const { statuses, ...rest } = asked()
      expect(rest).toEqual({ lists: lists ? ['mine', 'all_visible'] : [], snapshots: 1, streams: 0 })
      expect(statuses).toContain(`${HERE}:here-29`)
      expect(statuses.filter(key => key.startsWith(THERE))).toEqual([])
      for (const key of new Set(statuses)) expect(statuses.filter(other => other === key).length).toBeLessThanOrEqual(rounds)
      const before = seen.length
      await next(6)
      expect(seen.slice(before)).toEqual([])
      expect(asked().snapshots).toBe(1)
    })

    it('is asked about by nobody while the person is out, whatever the stream says and whatever still names it', async () => {
      server.add('session', 'here', { space: HERE }); server.add('session', 'there', { space: THERE })
      await open({ rows: [[THERE, 'there']], filter: { space_id: THERE } })
      expect(said('For me')).toBe('0 here 1 there, 0 finished')
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      expect(said('For me')).toBe('denied')
      server.replies('here', 'reply')
      await next(4)
      await act(async () => { store.recalibrate(); store.returned() })
      await pass(60_000)
      // Mounted meanwhile, too.
      await show({ rows: [[THERE, 'there'], [THERE, 'another']] })
      expect(picture()).toBe('1 | denied | 1 here 0 there | there: nothing | another: nothing')
      expect(asked().lists).not.toContain(THERE)
      expect(asked().statuses.filter(key => key.startsWith(THERE))).toEqual([])
    })

    it('leaves nothing for an answer or frame from before that to bring back', async () => {
      server.add('session', 'here', { space: HERE }); server.replies('here', 'reply here')
      server.add('session', 'there', { space: THERE }); server.replies('there', 'reply there')
      await open({ rows: [[HERE, 'here'], [THERE, 'there']] })
      const late = (['statuses', 'list', 'snapshot'] as const).map(route => server.hold(route))
      await act(async () => store.recalibrate())
      // Read by the server before the person left, and news of the other Space.
      server.replies('here', 'another')
      const frame = server.frame()
      const seen = watch()
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      await act(async () => emit(frame))
      await act(async () => { for (const arrive of late) arrive() })
      await next(3)
      expect(seen).toEqual(['2 | 1 here 1 there, 2 finished | 1 here 1 there | here: unread | there: unread', '1 | 1 here 0 there, 1 finished | 1 here 0 there | here: unread | there: nothing'])
    })

    it('has what is on no loaded page counted again once, and by no older frame or list meanwhile', async () => {
      for (const [name, space, count] of [['there', THERE, 20], ['here', HERE, 60]] as const) {
        for (let i = 0; i < count; i++) { server.add('session', `${name}-${i}`, { space }); server.asks(`${name}-${i}`) }
      }
      await open()
      expect(store.state.needsYou).toBe(80)
      // The list was being read when its page was closed, and there was news of the other Space.
      const list = server.hold('list')
      await act(async () => store.recalibrate())
      await show({ lists: false })
      server.replies('here-59', 'reply')
      const frame = server.frame(), snapshot = server.hold('snapshot'), needs: number[] = []
      forget()
      store.subscribe(() => { if (needs.at(-1) !== store.state.needsYou) needs.push(store.state.needsYou) })
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      await act(async () => emit(frame))
      expect(asked().snapshots).toBe(1)
      await act(async () => list())
      expect(needs).toEqual([50])
      await act(async () => snapshot())
      await next(4)
      expect(needs).toEqual([50, 60])
    })
  })

  describe('coming back to it', () => {
    /** Unread and at work when the person leaves; ended and read by somebody else’s hand when they return. */
    async function away() {
      server.add('session', 'here', { space: HERE }); server.replies('here', 'reply here')
      server.add('session', 'there', { space: THERE }); server.replies('there', 'reply there')
      server.add('session', 'busy', { space: THERE, activity: 'executing' })
      await open({ rows: [[HERE, 'here'], [THERE, 'there'], [THERE, 'busy']] })
      expect(picture()).toBe('2 | 1 here 2 there, 2 finished | 1 here 1 there | here: unread | there: unread | busy: executing')
    }
    const OUT = '1 | 1 here 0 there, 1 finished | 1 here 0 there | here: unread | there: nothing | busy: nothing'
    const BACK = OUT.replace('0 there,', '2 there,')

    it('shows only what is there now, whatever was held or asked for before', async () => {
      await away()
      const early = (['statuses', 'list', 'snapshot'] as const).map(route => server.hold(route))
      await act(async () => store.recalibrate())
      const seen = watch()
      server.leaves(THERE)
      const meanwhile = (['statuses', 'list', 'snapshot'] as const).map(route => server.hold(route))
      await show({ spaces: [HERE] })
      server.runs('busy', null); server.reads(['reply there'])
      server.joins(THERE)
      const later = (['statuses', 'list', 'snapshot'] as const).map(route => server.hold(route))
      await show({ spaces: [HERE, THERE] })
      for (const answers of [early, meanwhile]) await act(async () => { for (const arrive of answers) arrive() })
      // Nothing of the Space is known until it was asked for again.
      const waiting = OUT.replace(/nothing/g, 'not known')
      expect(picture()).toBe(waiting)
      await act(async () => { for (const arrive of later) arrive() })
      await next(6)
      // Straight to what is there now, both ended and read; nothing older came back in between, and nothing takes it away again.
      expect(seen.slice(1)).toEqual([OUT, waiting, BACK])
    })

    it('reads everything shown again once, and not in rounds', async () => {
      await away()
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      await next(4)
      forget()
      server.joins(THERE)
      await show({ spaces: [HERE, THERE] })
      expect(picture()).toBe('2 | 1 here 2 there, 2 finished | 1 here 1 there | here: unread | there: unread | busy: executing')
      expect(asked()).toEqual({ lists: ['mine', 'all_visible'], snapshots: 1, statuses: [`${HERE}:here`, `${THERE}:busy`, `${THERE}:there`].flatMap(key => Array.from({ length: rounds }, () => key)), streams: 0 })
      await next(4)
      forget()
      await next(10)
      expect(asked()).toEqual({ lists: [], snapshots: 0, statuses: [], streams: 0 })
    })

    it('counts what is on no loaded page as the server does now, never as it did before', async () => {
      batch(30)
      await open({ lists: false })
      // News of the other Space, read by the server before the person left, and still on its way when they are back.
      server.replies('here-0', 'another')
      const early = server.frame(), snapshot = server.hold('snapshot'), seen = watch()
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      server.reads(Array.from({ length: 20 }, (_, i) => `reply there-${i}`))
      server.joins(THERE)
      await show({ spaces: [HERE, THERE] })
      await act(async () => emit(early))
      // Until then only what the loaded works prove.
      expect(seen.slice(1).map(Number).filter(number => number > 30)).toEqual([])
      // The stream's next look at the server counts everything, without waiting for the answer asked for.
      await next()
      expect(picture()).toBe('40')
      await act(async () => snapshot())
      await next(4)
      expect(seen.filter(number => number === '60')).toEqual(['60'])
      expect(seen.at(-1)).toBe('40')
    })

    it('keeps no reading, and no send, of before in front of what the server says now', async () => {
      server.add('session', 'here', { space: HERE })
      server.add('session', 'there', { space: THERE }); server.replies('there', 'reply')
      await open({ rows: [[THERE, 'there']] })
      const read = { ...server.reads(['reply']).read_states[0]!, state_version: 7 } satisfies AgentAttentionReadState
      act(() => store.confirmViews(THERE, [read], 'there'))
      act(() => store.activity.begin({ kind: 'sending', spaceId: THERE, sessionId: 'there' }).confirm({ runIds: ['run-new'] }))
      expect(picture()).toContain('there: executing')
      let unfinished!: LocalActivityHandle
      act(() => { unfinished = store.activity.begin({ kind: 'sending', spaceId: THERE, sessionId: 'there' }) })
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      // Accepted just before the person left, told just after.
      act(() => { unfinished.confirm({ runIds: ['run-late'] }); store.confirmViews(THERE, [read], 'there') })
      server.reads(['reply'], true)
      server.joins(THERE)
      await show({ spaces: [HERE, THERE] })
      expect(picture()).toBe('1 | 1 here 1 there, 1 finished | 0 here 1 there | there: unread')
    })

    it('asks again by the stream while the count that was due cannot be had', async () => {
      batch(30)
      await open({ lists: false })
      vi.mocked(agentAttentionApi.snapshot).mockRejectedValue(new ApiRequestError('down', 503))
      server.leaves(THERE)
      await show({ spaces: [HERE] })
      expect(Number(picture())).toBeLessThanOrEqual(30)
      vi.mocked(agentAttentionApi.snapshot).mockImplementation(async () => server.snapshot())
      await next(3)
      expect(picture()).toBe('30')
    })
  })

  describe('a conversation whose first status is ahead of the lists', () => {
    /** Another person's Task, which only the directory lists, replies in a conversation nobody here has looked at yet. */
    const theirs = () => { server.add('session', 'mine', { space: HERE }); server.add('task', 'their Task', { space: HERE, mine: false, sessions: ['chat'] }) }
    const directories = () => asked().lists.filter(list => list === 'all_visible').length

    it.each([
      ['a reply', () => server.replies('their Task', 'reply'), 'unread', '1', 1],
      ['a question to the viewer', () => server.asks('their Task'), 'asks', '0', 2],
    ] as const)('has %s shown by the directory at once, and by the viewer’s own list only if it is theirs to answer', async (_, news, row, unread, mine) => {
      theirs()
      await open()
      // The directory was read just now: anything the stream announces waits for its pause.
      server.runs('mine', 'executing'); await next(); await pass(0)
      forget()
      news()
      await show({ rows: [[HERE, 'chat']] })
      expect(picture()).toBe(`0 | ${mine} here 0 there, 0 finished | ${unread} here 0 there | chat: ${row}`)
      const directory = [...store.entries.values()].find(entry => entry.query.scope === 'all_visible')!
      expect(directory.state.page?.items.map(item => item.group)).toEqual(row === 'asks' ? ['needs_you', 'working'] : ['recently_finished', 'working'])
      expect(asked()).toEqual({ lists: ['all_visible'], snapshots: 1, statuses: [`${HERE}:chat`], streams: 0 })
      const seen = watch()
      await next(6)
      expect(seen).toHaveLength(1)
    })

    it('has a reply counted at once that follows a reading confirmed here in the same conversation', async () => {
      server.add('session', 'mine', { space: HERE }); server.replies('mine', 'first')
      await open({ rows: [[HERE, 'mine']] })
      const seen = watch()
      const { read_states } = server.reads(['first'])
      await act(async () => store.confirmViews(HERE, read_states, 'mine'))
      server.replies('mine', 'second')
      forget()
      await act(async () => store.statuses.refresh()); await pass(0)
      expect(seen.map(moment => moment.split(' | ')[0]).filter((number, i, all) => number !== all[i - 1])).toEqual(['1', '0', '1'])
      expect(picture()).toBe('1 | 1 here 0 there, 1 finished | 1 here 0 there | mine: unread')
      expect(asked().snapshots).toBe(1)
    })

    it('has a directory page that was on its way when it was read asked for once more, at once, and only if that page is older', async () => {
      theirs()
      await open()
      await pass(5000)
      for (const [reply, late] of [['first', true], ['second', false]] as const) {
        const arrive = server.hold('list')
        server.runs('mine', late ? 'executing' : null)
        if (!late) server.replies('their Task', reply)
        await next()
        expect(directories()).toBe(1)
        if (late) server.replies('their Task', reply)
        await show({ rows: [[HERE, 'chat']] })
        await act(async () => arrive())
        expect(said('Directory')).toBe('1 here 0 there')
        expect(directories()).toBe(late ? 2 : 1)
        await show({ rows: [] })
        server.reads([reply]); await next(4)
        forget()
      }
    })

    it('moves the personal number at once where the work is the viewer’s own', async () => {
      server.add('session', 'mine', { space: HERE })
      await open({ lists: false })
      server.add('session', 'new', { space: HERE }); server.replies('new', 'reply')
      const seen = watch()
      await show({ rows: [[HERE, 'new']] })
      expect(picture()).toBe('1 | new: unread')
      expect(asked()).toEqual({ lists: [], snapshots: 1, statuses: [`${HERE}:new`], streams: 0 })
      await next(6)
      expect(seen).toEqual(['0', '0 | new: not known', '0 | new: unread', '1 | new: unread'])
    })

    it('is no reason to read anything where it is old news: not on opening, nor for rows that mount later', async () => {
      batch(30)
      for (let i = 0; i < 30; i++) { server.add('task', `their Task ${i}`, { space: HERE, mine: false, sessions: [`chat-${i}`] }); server.replies(`their Task ${i}`, `reply ${i}`) }
      render(<MemoryRouter><Product first={{}} /></MemoryRouter>)
      await pass(0); await next(4)
      // The directory as it mounts, and once more after the stream's first word.
      expect({ ...asked(), statuses: [] }).toEqual({ lists: ['all_visible', 'all_visible'], snapshots: 0, statuses: [], streams: 1 })
      forget()
      // Later by the server's clock than every list, and nothing else.
      server.wait(60_000)
      await show({ rows: Array.from({ length: 30 }, (_, i) => [HERE, `chat-${i}`]) })
      await show({ rows: [...Array.from({ length: 30 }, (_, i): [string, string] => [HERE, `chat-${i}`]), ...Array.from({ length: 30 }, (_, i): [string, string] => [THERE, `there-${i}`])] })
      await next(10)
      // Only a server whose pages say just part of a conversation is asked for the rest.
      expect(asked()).toEqual({ lists: [], snapshots: 0, statuses: names ? [] : expect.any(Array), streams: 0 })
      expect(picture()).toContain('chat-29: unread | there-0: unread')
      expect(said('Number')).toBe('60')
    })

    it('is known to be old news without any list that says so', async () => {
      theirs(); server.replies('their Task', 'reply')
      await open({ lists: false })
      server.wait(60_000)
      await show({ rows: [[HERE, 'chat']] })
      await next(6)
      // A server that does not say which state a status is of is asked once whether the numbers include it.
      expect(asked()).toEqual({ lists: [], snapshots: names ? 0 : 1, statuses: [`${HERE}:chat`], streams: 0 })
      expect(picture()).toBe('0 | chat: unread')
    })
  })

  describe('a list whose Task replied in a conversation that is no row of it', () => {
    /** Another person's conversation, in which the viewer's own Task left an unread reply. */
    const talk = () => { server.add('session', 'talk', { space: HERE, mine: false }); server.add('task', 'my Task', { space: HERE, sessions: ['talk'] }); server.replies('my Task', 'reply') }
    const finished = () => /(\d+) finished/.exec(said('For me')!)?.[1]
    /** Something goes on in that conversation, or ends. No frame has a page for it: nothing on the first page moved. */
    const moves = async (activity: 'executing' | null) => { server.runs('talk', activity); const frame = server.frame(); expect(frame.page).toBeNull(); await act(async () => emit(frame)); await pass(0) }

    it('follows it on a page loaded later, while only the statuses can say so', async () => {
      talk(); batch(30)
      await open()
      expect(said('For me')).toBe('25 here 25 there, 61 finished')
      await more()
      expect(said('For me')).toBe('31 here 30 there, 61 finished')
      await next(4)
      forget()
      const seen = watch()
      const lists = server.hold('list')
      await moves('executing')
      expect(finished()).toBe('60')
      await moves(null)
      expect(finished()).toBe('61')
      expect(asked().statuses).toEqual(expect.arrayContaining([`${HERE}:talk`]))
      await act(async () => lists())
      await next(4)
      // Row and heading once for each change: neither before its status is known, nor again with the list's own read.
      expect(seen.map(moment => /(\d+) finished/.exec(moment)![1]).filter((count, index, all) => count !== all[index - 1])).toEqual(['61', '60', '61'])
    })

    it('counts a change once where the first page moved with it and the rest of the list is still to be read', async () => {
      talk(); batch(30)
      await open()
      await more()
      await next(4)
      const lists = server.hold('list')
      // Another reply moves the first page, and its new counts already leave the Task out.
      server.replies('here-29', 'another'); server.runs('talk', 'executing')
      await next()
      expect(said('For me')).toBe('31 here 30 there, 60 finished')
      // Read here since those were counted, on the second page, whose rows are not of that state: one less with the server's next count.
      const [state] = server.reads(['reply there-0']).read_states
      await act(async () => store.confirmViews(THERE, [state!], 'there-0'))
      expect(said('For me')).toBe('31 here 30 there, 59 finished')
      await act(async () => lists())
      await next(4)
      expect(said('For me')).toBe('31 here 30 there, 59 finished')
    })

    it('lets it leave a filtered list, and come back to it', async () => {
      talk(); batch(30)
      await open({ filter: { group: 'recently_finished', limit: 100 } })
      expect(said('For me')).toBe('31 here 30 there, 61 finished')
      const lists = server.hold('list')
      await moves('executing')
      expect(said('For me')).toBe('30 here 30 there, 60 finished')
      await moves(null)
      expect(said('For me')).toBe('31 here 30 there, 61 finished')
      await act(async () => lists())
    })

    it('goes on following what it follows already when a page is added, and asks for none of that again', async () => {
      talk(); batch(30)
      server.add('session', 'aside', { space: HERE, mine: false }); server.add('task', 'latest Task', { space: HERE, sessions: ['aside'] }); server.replies('latest Task', 'late reply')
      await open()
      // Nobody announces changes now, so a conversation that comes to the screen is asked about.
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      const followed = namedConversations(store.entry(PERSONAL_QUERY).state.page!.items).map(({ space_id, session_id }) => `${space_id}:${session_id}`)
      expect(followed).toEqual(expect.arrayContaining([`${HERE}:aside`]))
      forget()
      await more()
      expect(asked().lists).toHaveLength(1)
      expect(asked().statuses.filter(key => followed.includes(key))).toEqual([])
    })

    it('asks for no status that a page has brought, and for none once the list has closed', async () => {
      talk(); batch(30)
      await open()
      forget()
      await more()
      await next(4)
      expect(asked().statuses).toEqual(names ? [] : expect.arrayContaining([`${HERE}:talk`]))
      await show({ lists: false })
      forget()
      await moves('executing')
      await next(4)
      expect(asked()).toEqual({ lists: [], snapshots: 0, statuses: [], streams: 0 })
    })
  })

  /** Fifty works to a page. What moves between two pages, or is read past the first, changes no page's own numbers. */
  describe('the number of unread works on every page', () => {
    /** Conversations that all wait for the viewer, `c0` listed first, some with an unread reply: whatever moves or is read, no group count tells. */
    async function owing(count: number, unread: readonly number[], pages = 2) {
      for (let i = count - 1; i >= 0; i--) { server.add('session', `c${i}`, { space: HERE }); server.asks(`c${i}`); if (unread.includes(i)) server.replies(`c${i}`, `r${i}`) }
      await open()
      if (pages > 1) await more()
      await next(3)
      forget()
    }
    /** Every number shown from now on, this one first. */
    const numbers = () => { const seen = [store.state.unread]; store.subscribe(() => { if (store.state.unread !== seen.at(-1)) seen.push(store.state.unread) }); return seen }
    const isOnFirstPage = (key: string) => server.page().items.some(item => item.work_key === key)
    const returns = async () => { await act(async () => store.returned()); await pass(0) }
    const hears = async (frame = server.frame()) => { await act(async () => emit(frame)); await pass(0) }
    const arrives = async (answer: () => void) => { await act(async () => answer()); await pass(0) }
    /** Read here: the server has it now, this tab when the answer is let in. */
    const reads = (index: number) => { const began = nextOrder(), { read_states } = server.reads([`r${index}`]); return () => arrives(() => store.confirmViews(HERE, read_states, `c${index}`, began)) }

    describe.each([['onto', 55, 'c55'], ['off', 49, 'c57']] as const)('while a counted one moves %s the first page', (way, index, moving) => {
      const move = () => { server.runs(moving, null); expect(isOnFirstPage(`c${index}`)).toBe(way === 'onto') }
      // `counts`: how often the present server is asked for its count alone, and one whose lists do not say it.
      it.each<[order: string, tell: () => Promise<void>, counts: [present: number, before: number], pages?: number]>([
        ['its list tells first, then the stream', async () => { move(); await returns(); await hears() }, [0, 1]],
        ['only its list tells', async () => { move(); await returns(); await pass(10_000) }, [0, 1]],
        ['a frame of before comes after its list', async () => { server.runs('c58', 'queued'); const frame = server.frame(); expect(frame.page).not.toBeNull(); move(); await returns(); await hears(frame) }, [0, 1]],
        ['a list of before comes after the stream', async () => { const list = server.hold('list'); await returns(); move(); await hears(); await arrives(list) }, [0, 0]],
        ['the list is closed before its answer', async () => { move(); const list = server.hold('list'); await returns(); await show({ lists: false }); await arrives(list) }, [0, 1]],
        ['a refresh has its list before its count', async () => { move(); const count = server.hold('snapshot'); await arrives(() => store.recalibrate()); await arrives(count) }, [1, 1]],
        ['a refresh of the first page alone has it before its count', async () => { move(); const count = server.hold('snapshot'); await arrives(() => store.recalibrate()); await arrives(count) }, [1, 1], 1],
      ])('holds still when %s', async (_order, tell, counts, pages) => {
        await owing(60, [3, index], pages)
        const seen = numbers()
        await tell()
        const { snapshots } = asked()
        await next(6)
        expect(seen).toEqual([2])
        // At most once, and never again because of it.
        expect([snapshots, asked().snapshots]).toEqual(Array(2).fill(counts[names ? 0 : 1]))
      })

      it('counts one less, once, when it is read where it is now', async () => {
        await owing(60, [3, index])
        const seen = numbers()
        move(); await returns()
        await reads(index)()
        await next(6)
        expect(seen).toEqual([2, 1])
        // Counted again after the list, and once more only where it was read past the first page.
        expect(asked().snapshots).toBe(names ? 0 : way === 'onto' ? 1 : 2)
      })
    })

    it('goes straight to what one page has grown into, and stays when two shrink into one', async () => {
      await owing(49, [3, 48], 1)
      const seen = numbers(), count = server.hold('snapshot')
      for (const id of ['x', 'y']) { server.add('session', id, { space: HERE }); server.asks(id); server.replies(id, `r-${id}`) }
      await arrives(() => store.recalibrate())
      // The list has two pages now, and one that does not say its total shows only the first.
      expect(seen).toEqual(names ? [2, 4] : [2])
      await arrives(count)
      await next(6)
      expect(seen).toEqual([2, 4])
      await more(); forget()
      server.remove('c10'); server.remove('c11')
      await returns()
      // All there is, so the list is its own count.
      expect(store.entry(PERSONAL_QUERY).state.page?.next_cursor).toBeNull()
      await next(6)
      expect(seen).toEqual([2, 4])
      expect(asked().snapshots).toBe(0)
    })

    it('has a reading past the first page once, when a frame that includes it comes before its answer', async () => {
      await owing(60, [3, 55, 56])
      const seen = numbers(), list = server.hold('list')
      const confirmed = reads(55), frame = server.frame()
      expect(frame.page).toBeNull()
      await hears(frame)
      await confirmed()
      expect(seen).toEqual([3, 2])
      await arrives(list)
      await next(6)
      expect(seen).toEqual([3, 2])
      expect(asked().snapshots).toBe(1)
    })

    it.each([['open', true], ['closed since', false]] as const)('does not light the dot again with a frame of before the last reading, its list %s', async (_, lists) => {
      await owing(60, [55])
      const seen = numbers()
      server.runs('c58', 'queued')
      const frame = server.frame()
      expect(frame.page).not.toBeNull()
      // The list was read in that very state, so the reading is known to be missing from the count at once.
      await returns()
      await reads(55)()
      expect(seen).toEqual([1, 0])
      await show({ lists })
      await hears(frame)
      await next(6)
      expect(seen).toEqual([1, 0])
    })

    it('takes what was read elsewhere from a frame without a page, whatever the list has told since', async () => {
      await owing(60, [3, 55, 56])
      const seen = numbers()
      server.reads(['r56'])
      const frame = server.frame()
      expect(frame.page).toBeNull()
      server.runs('c55', null)
      await returns()
      await hears(frame)
      await next(6)
      expect(seen).toEqual([3, 2])
    })

    it('says of a Space the person left only what is listed, until an answer says its total', async () => {
      for (let i = 59; i >= 0; i--) for (const [name, space] of [['here', HERE], ['there', THERE]] as const) { server.add('session', `${name}-${i}`, { space }); server.asks(`${name}-${i}`); if (i % 2) server.replies(`${name}-${i}`, `r ${name}-${i}`) }
      await open(); await more(); await next(3)
      forget()
      const seen = numbers(), count = server.hold('snapshot')
      server.leaves(THERE); await show({ spaces: [HERE] }); await pass(0)
      // Twelve of the first page. The list of the rest, read again, has more pages than this tab, and is no count by itself.
      expect(seen).toEqual(names ? [60, 12, 30] : [60, 12])
      await arrives(count)
      await next(6)
      expect(seen).toEqual([60, 12, 30])
      expect(asked().snapshots).toBe(1)
    })
  })

  describe('a heading over several pages', () => {
    /** The number of finished works, each time it changed. */
    const finished = (seen: readonly string[]) => seen.map(moment => /(\d+) finished/.exec(moment)?.[1]).filter((count, index, all) => count !== all[index - 1])
    const reads = (index: number) => { const began = nextOrder(), { read_states } = server.reads([`r${index}`]); return () => act(async () => store.confirmViews(HERE, read_states, `c${index}`, began)) }
    async function replied(first: Partial<Shown> = {}, pages = 2) {
      for (let i = 59; i >= 0; i--) { server.add('session', `c${i}`, { space: HERE }); server.replies(`c${i}`, `r${i}`) }
      await open(first)
      if (pages > 1) await more()
      await next(3)
      forget()
    }
    /** Something else moves the first page, so that the next frame has one. */
    const moved = () => { server.runs('c1', null); const frame = server.frame(); expect(frame.page).not.toBeNull(); return frame }

    it.each<[order: string, tell: () => Promise<void>]>([
      ['a frame that includes it follows', async () => { await reads(55)(); await act(async () => emit(moved())) }],
      ['such a frame comes before its answer, and the statuses last', async () => { const statuses = server.hold('statuses'), confirmed = reads(55); await act(async () => emit(moved())); await confirmed(); await act(async () => statuses()) }],
      ['a frame of before comes after its answer', async () => { const frame = moved(); await reads(55)(); await act(async () => emit(frame)) }],
      ['its row is of an earlier state, and its status comes before the next count', async () => { await act(async () => emit(moved())); const count = server.hold('snapshot'); await reads(55)(); await act(async () => store.statuses.refresh()); await pass(0); await act(async () => count()) }],
    ])('has a reading past the first page once when %s', async (_order, tell) => {
      await replied({ rows: [[HERE, 'c55']] })
      const seen = watch(), list = server.hold('list')
      await tell(); await pass(0)
      await act(async () => list())
      await next(6)
      expect(finished(seen)).toEqual(['60', '59'])
    })

    it('has a reading of the first page once when more is loaded after it', async () => {
      await replied({}, 1)
      const seen = watch()
      await reads(5)(); await more(); await next(6)
      expect(finished(seen)).toEqual(['60', '59'])
    })

    it('has what another window tells of a later row in its counts already', async () => {
      await replied()
      const seen = watch(), list = server.hold('list')
      server.reads(['r55'])
      await act(async () => emit(moved()))
      const everything = store.entry(queryKey({ scope: 'all_visible', limit: 100 }))
      list(); await act(async () => store.refresh(everything))
      expect(store.work(store.entry(PERSONAL_QUERY).state.page!.items.find(item => item.work_key === 'c55')!).unread).toBe(false)
      await next(6)
      expect(finished(seen)).toEqual(['60', '59'])
    })
  })

  /**
   * A status speaks for every work in its conversation. Until a page of works says whose the news is, the row alone shows
   * it, and what goes on there counts at once.
   */
  describe('news that a status of the viewer’s own conversation tells before any page of works', () => {
    type Listed = { needs?: string[]; finished?: string[]; working?: string[] }
    /** What stands under each heading of the viewer's own list, with the heading's count, and both personal numbers. They always agree. */
    const shows = ({ needs = [], finished = [], working = [] }: Listed) => ({ needs, finished, working, counts: [needs.length, finished.length, working.length], numbers: [needs.length, finished.length] })
    const listed = (): ReturnType<typeof shows> => {
      const { items, counts } = store.shown(store.entry(PERSONAL_QUERY).state.page!, {}), under = (group: string) => items.filter(item => item.group === group).map(item => item.work_key).sort()
      return { needs: under('needs_you'), finished: under('recently_finished'), working: under('working'), counts: [counts.needs_you, counts.recently_finished, counts.working], numbers: [store.state.needsYou, store.state.unread] }
    }
    const replies = (key: string) => server.replies(key, `reply of ${key}`, 'mine')
    const asks = (key: string) => server.asks(key, { kind: 'awaiting_answer', message_id: `question of ${key}`, session_id: 'mine', agent_id: 'agent-b' })
    const row = () => document.querySelector('li')!.textContent
    /** Everything the list and the numbers have shown since, this first. */
    let course: ReturnType<typeof shows>[], stop: () => void
    async function begin() {
      await open({ rows: [[HERE, 'mine']] })
      course = [listed()]
      stop = store.observe(() => { const now = listed(); if (JSON.stringify(now) !== JSON.stringify(course.at(-1))) course.push(now) })
    }
    const tells = async () => { await act(async () => store.statuses.refresh()); await pass(0) }
    const fails = () => vi.mocked(agentAttentionApi.snapshot).mockRejectedValue(new ApiRequestError('down', 503))
    beforeEach(() => { server.add('session', 'mine', { space: HERE }); server.add('session', 'other', { space: HERE }); server.add('task', 'their Task', { space: HERE, mine: false, sessions: ['mine'] }) })
    afterEach(() => stop())

    describe.each([
      { look: 'a refresh', count: 'late' }, { look: 'a refresh', count: 'not at all' },
      { look: 'a return', count: 'at once' }, { look: 'a return', count: 'late' }, { look: 'a return', count: 'not at all' },
    ] as const)('on $look, the count coming $count', ({ look, count }) => {
      const nothing = () => {}, works = () => server.runs('mine', 'executing')
      // `status`: what the status alone brings about, `works`: what the works then say, if that is another thing.
      it.each<{ news: string; before: () => void; happens: () => void; says: string; status: Listed[]; works?: Listed }>([
        { news: 'another person’s Task replies', before: nothing, happens: () => replies('their Task'), says: 'unread', status: [{}] },
        { news: 'another person’s Task asks the viewer', before: nothing, happens: () => asks('their Task'), says: 'asks', status: [{}], works: { needs: ['their Task'] } },
        { news: 'the viewer’s own Task replies', before: () => { server.add('task', 'my Task', { space: HERE, sessions: ['mine'] }) }, happens: () => replies('my Task'), says: 'unread', status: [{}], works: { finished: ['my Task'] } },
        { news: 'its own work replies', before: nothing, happens: () => replies('mine'), says: 'unread', status: [{}], works: { finished: ['mine'] } },
        { news: 'its own work asks', before: nothing, happens: () => asks('mine'), says: 'asks', status: [{}], works: { needs: ['mine'] } },
        { news: 'both reply', before: nothing, happens: () => { replies('mine'); replies('their Task') }, says: 'unread', status: [{}], works: { finished: ['mine'] } },
        { news: 'its own work goes on and their Task asks', before: nothing, happens: () => { works(); asks('their Task') }, says: 'executing + asks', status: [{}, { working: ['mine'] }], works: { needs: ['their Task'], working: ['mine'] } },
        { news: 'its own work ends and their Task has replied', before: works, happens: () => { replies('their Task'); server.runs('mine', null) }, says: 'unread', status: [{ working: ['mine'] }, {}] },
        { news: 'its own work ends and has replied', before: works, happens: () => { replies('mine'); server.runs('mine', null) }, says: 'unread', status: [{ working: ['mine'] }, {}], works: { finished: ['mine'] } },
      ])('says that $news', async ({ before, happens, says, status, works }) => {
        before()
        await begin()
        happens()
        const lists = server.hold('list'), counted = count === 'late' ? server.hold('snapshot') : nothing
        if (count === 'not at all') fails()
        await act(async () => { if (look === 'a refresh') store.recalibrate(); else store.returned() }); await pass(0)
        expect(row()).toBe(`mine: ${says}`)
        const first = status.map(shows), whole = works ? [...first, shows(works)] : first
        if (count !== 'at once') expect(course).toEqual(first)
        // The one count tells whose it is; if it cannot be had, the stream's next look does.
        await act(async () => counted())
        if (count === 'not at all') await next()
        expect(course).toEqual(whole)
        await act(async () => lists()); await next(6)
        expect(course).toEqual(whole)
        expect(row()).toBe(`mine: ${says}`)
        // A refresh asks for one itself. Where that has failed by the time the status comes, the news asks for its own.
        expect(asked().snapshots).toBe(look === 'a refresh' && count === 'not at all' ? 2 : 1)
      })
    })

    it.each([
      { name: 'reply', own: () => replies('mine'), over: () => { server.reads(['reply of mine']) }, news: () => replies('their Task'), says: 'unread', before: { finished: ['mine'] }, after: undefined },
      { name: 'question', own: () => asks('mine'), over: () => server.decided('mine'), news: () => asks('their Task'), says: 'asks', before: { needs: ['mine'] }, after: { needs: ['their Task'] } },
    ])('has a $name of its own over once a status went without one, whatever the next one says', async ({ own, over, news, says, before, after }) => {
      own()
      await begin()
      const lists = server.hold('list'), count = server.hold('snapshot')
      over(); await tells()
      expect(row()).toBe('mine: nothing')
      news(); await tells()
      expect(row()).toBe(`mine: ${says}`)
      expect(course).toEqual([shows(before), shows({})])
      await act(async () => count()); await act(async () => lists()); await next(6)
      expect(course).toEqual([shows(before), shows({}), ...after ? [shows(after)] : []])
      expect(asked().snapshots).toBe(1)
    })

    it.each(['stream', 'list'] as const)('does not list its own work again for a question of theirs, when the %s tells late that its own is answered', async route => {
      asks('mine'); asks('their Task')
      await begin()
      server.decided('mine')
      const frame = server.frame(), list = route === 'list' && server.hold('list')
      if (list) await act(async () => { void store.refresh(store.entry(PERSONAL_QUERY)) })
      server.wait(); await tells()
      if (list) await act(async () => list())
      await act(async () => emit(frame)); await next(6)
      expect(course).toEqual([shows({ needs: ['mine', 'their Task'] }), shows({ needs: ['their Task'] })])
      // Only a list that does not say its total has it counted.
      expect(asked().snapshots).toBe(names || route === 'stream' ? 0 : 1)
    })

    it('has its own reply read here at once, while theirs stays unread', async () => {
      replies('mine')
      await begin()
      server.hold('list'); server.hold('snapshot')
      replies('their Task'); await tells()
      const { read_states } = server.reads(['reply of mine'])
      await act(async () => store.confirmViews(HERE, read_states, 'mine'))
      expect(course).toEqual([shows({ finished: ['mine'] }), shows({})])
      await tells(); await next(6)
      expect(row()).toBe('mine: unread')
      expect(course).toHaveLength(2)
    })

    it.each([
      { name: 'reply', has: replies, over: () => { server.reads(['reply of my Task']) }, says: 'unread', still: { finished: ['mine'] } },
      { name: 'question', has: asks, over: () => server.decided('my Task'), says: 'asks', still: { needs: ['mine'] } },
    ])('keeps its own $name where only a window that does not list it went without one', async ({ has, over, says, still }) => {
      server.add('task', 'my Task', { space: HERE, project: 'project-x', sessions: ['mine'] }); has('my Task'); has('mine')
      await begin()
      const project = store.entry(queryKey({ project_id: 'project-x' }))
      project.listeners.add(() => {}); await act(async () => { void store.refresh(project) })
      await tells()
      over()
      // Nothing but that window and then the status speaks of it for now.
      const count = server.hold('snapshot')
      await act(async () => { void store.refresh(project) }); await pass(0)
      const lists = server.hold('list')
      await tells()
      expect(row()).toBe(`mine: ${says}`)
      expect(listed()).toEqual(shows(still))
      await act(async () => { count(); lists() }); await next(6)
      expect(listed()).toEqual(shows(still))
    })

    it('takes the directory’s word that it asks itself, and keeps it when the directory has gone', async () => {
      await begin()
      fails()
      asks('mine')
      await act(async () => store.returned()); await pass(0)
      expect(course).toEqual([shows({}), shows({ needs: ['mine'] })])
      await show({ lists: false }); await pass(0)
      server.wait(); await tells()
      expect(course).toHaveLength(2)
      server.decided('mine'); await tells()
      expect(course).toEqual([shows({}), shows({ needs: ['mine'] }), shows({})])
    })
  })

  it('shows nothing old of a Space whose own window was refused, and asks once more for what is on screen', async () => {
    server.add('session', 'here', { space: HERE }); server.add('session', 'there', { space: THERE, activity: 'executing' })
    await open({ rows: [[HERE, 'here'], [THERE, 'there']], filter: { space_id: THERE } })
    const statuses = server.hold('statuses')
    await act(async () => store.recalibrate())
    server.leaves(THERE)
    const seen = watch()
    server.hold('statuses')
    await act(async () => store.recalibrate())
    expect(said('For me')).toBe('denied')
    await act(async () => statuses())
    expect(seen.filter(moment => moment.includes('denied') && moment.includes('there: executing'))).toEqual([])
  })
})
