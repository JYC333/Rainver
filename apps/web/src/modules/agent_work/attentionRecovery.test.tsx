import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionStreamFrame } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError } from '../../api/client'
import { AgentAttentionProvider, useAttention, useAttentionViewing } from './AgentAttentionProvider'
import { AttentionBadge } from './AttentionIndicators'
import { AttentionServer } from './attentionServer.test-support'
import { useAgentWorkList, useShownPage } from './useAgentWorkList'
import { WorkList } from './WorkList'

/**
 * What this tab makes up for by itself, and what it leaves to a real event:
 * reports of what a conversation showed, and the stream every number comes
 * from (`.agent/modules/agent-attention.md`, "Reading a conversation" and
 * "Global aggregation and delivery").
 */
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ spaces: [{ id: 'space-b', name: 'Team' }], activeSpaceId: null }) }))
vi.mock('../../api/client', async original => ({ ...await original<typeof import('../../api/client')>(),
  agentAttentionApi: { list: vi.fn(), stream: vi.fn(), snapshot: vi.fn(), conversationStatuses: vi.fn(), recordViews: vi.fn() } }))

const PLAN = 'Plan the launch'
let server: AttentionServer
let emit: (frame: AgentAttentionStreamFrame) => void
let drop: (cause?: Error) => void
let recalibrate: () => void
let show: (messages: string[] | null) => Promise<void>
let openList: () => Promise<void>

function Conversation({ messages }: { messages: string[] }) {
  useAttentionViewing('space-b', 'session-b', { messages: messages.map(id => ({ id, content: id })), ready: true })
  return null
}
function ForMe() {
  recalibrate = useAttention().recalibrate
  const { page, error } = useAgentWorkList({}), shown = useShownPage(page, {})
  return <><output aria-label="List">{error ?? 'read'}</output>{shown && <WorkList page={shown} onOpen={() => {}} />}</>
}
/** Another list, opened later. */
function Space() { useAgentWorkList({ space_id: 'space-b' }); return null }
function Product() {
  const [messages, set] = useState<string[] | null>(null), [listed, list] = useState(false)
  show = async next => { await act(async () => set(next)) }
  openList = async () => { await act(async () => list(true)) }
  return <AgentAttentionProvider userId="user"><div data-testid="count"><AttentionBadge /></div><ForMe />{listed && <Space />}{messages && <Conversation messages={messages} />}</AgentAttentionProvider>
}

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const next = async () => { await pass(2000); await act(async () => emit(server.frame())) }
/** The number at the top, and how the one conversation is marked in the list. */
const picture = () => `${screen.getByTestId('count').textContent} ${screen.queryByText(PLAN) ? screen.queryByLabelText('Unread conversation') ? 'unread' : 'read' : 'no row'}`
const UNREAD = '0 / 1 unread', READ = '0 / 0 read', NOTHING = '0 / 0 no row'
const look = (focused: boolean) => { vi.mocked(document.hasFocus).mockReturnValue(focused); fireEvent(window, new Event(focused ? 'focus' : 'blur')) }
const reports = () => vi.mocked(agentAttentionApi.recordViews).mock.calls.map(([body, options]) => ({ messages: body.message_ids, key: options?.idempotencyKey }))
const streams = () => vi.mocked(agentAttentionApi.stream).mock.calls.length

/** Whatever this tab asks for now answers with this, until `allowed`. */
type Route = 'stream' | 'list' | 'snapshot' | 'conversationStatuses' | 'recordViews'
const serving: Partial<Record<Route, (...input: never[]) => Promise<unknown>>> = {}
const fail = (cause: Error, ...routes: Route[]) => { for (const route of routes) vi.mocked(agentAttentionApi[route]).mockImplementation(async () => { throw cause }) }
const allow = (...routes: Route[]) => { for (const route of routes) vi.mocked(agentAttentionApi[route]).mockImplementation(serving[route] as never) }
const READS = ['stream', 'list', 'snapshot', 'conversationStatuses'] as const

async function open() {
  render(<MemoryRouter><Product /></MemoryRouter>)
  await pass(0)
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-10-20T12:00:00Z') })
  localStorage.clear()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(Math, 'random').mockReturnValue(1)
  Object.assign(serving, {
    stream: async (sink: typeof emit, options?: { signal?: AbortSignal }) => {
      emit = sink
      sink(server.frame(true))
      await new Promise<void>((resolve, reject) => {
        drop = (cause = new TypeError('connection lost')) => reject(cause)
        options?.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    list: async (query: never) => server.page(query),
    snapshot: async () => server.snapshot(),
    conversationStatuses: async (keys: string[]) => server.statuses(keys),
    recordViews: async ({ message_ids }: { message_ids: string[] }) => server.reads(message_ids),
  })
  for (const route of [...READS, 'recordViews'] as const) vi.mocked(agentAttentionApi[route]).mockReset()
  allow(...READS, 'recordViews')
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

describe.each([['the present server', true], ['a server that names no reason for a conflict', false]] as const)('with %s', (_name, names) => {
  /** What the reader of a work meets when something joined or left it between the server's look and its lock. */
  const changed = () => new ApiRequestError('Attention scope changed', 409, 'operation_conflict', { error: { code: 'operation_conflict', metadata: names ? { code: 'attention_scope_changed' } : {} } })
  beforeEach(() => {
    server = new AttentionServer(names)
    server.add('session', 'session-b', { title: PLAN })
    server.replies('session-b', 'reply')
  })

  describe('a report of what a conversation showed', () => {
    it('is checked again by itself, as a new request, when the work changed meanwhile', async () => {
      await open()
      fail(changed(), 'recordViews')
      await show(['reply'])
      await pass(300)
      expect([reports().length, picture()]).toEqual([1, UNREAD])
      allow('recordViews')
      await pass(1000)
      expect(reports().map(({ messages }) => messages)).toEqual([['reply'], ['reply']])
      // The server remembers a refused request under its key.
      expect(new Set(reports().map(({ key }) => key)).size).toBe(2)
      expect(picture()).toBe(READ)
    })

    it('is then of what is on the screen by that time, and nothing that was', async () => {
      await open()
      server.replies('session-b', 'beside')
      await next()
      fail(changed(), 'recordViews')
      await show(['reply', 'beside'])
      await pass(300)
      allow('recordViews')
      await show(['reply'])
      await pass(1000)
      expect(reports().map(({ messages }) => messages)).toEqual([['reply', 'beside'], ['reply']])
      expect(picture()).toBe(UNREAD)
    })

    it.each([
      ['an outage', () => new ApiRequestError('down', 503), 1],
      ['a conflict that does not end', changed, 4],
    ] as const)('is tried a few times through %s, then only once for each change the stream announces', async (_what, cause, keys) => {
      await open()
      fail(cause(), 'recordViews')
      await show(['reply'])
      await pass(300)
      await pass(7000)
      expect(reports()).toHaveLength(4)
      // An answer that was lost is asked for under the same key.
      expect(new Set(reports().map(({ key }) => key)).size).toBe(keys)
      for (let beat = 0; beat < 30; beat++) await next()
      expect(reports()).toHaveLength(4)
      for (const times of [5, 6]) { server.add('session', `elsewhere-${times}`, { title: 'Elsewhere' }); await next(); await pass(1000); expect(reports()).toHaveLength(times) }
      expect(picture()).toBe(UNREAD)
      allow('recordViews')
      server.add('session', 'elsewhere', { title: 'Elsewhere' }); await next(); await pass(300)
      expect(picture()).toBe(READ)
    })

    it.each([
      ['the stream opens again', async () => { await act(async () => drop()); await pass(5000) }],
      ['the network is back', async () => { fireEvent(window, new Event('offline')); fireEvent(window, new Event('online')) }],
      ['the person asks for everything again', async () => { await act(async () => recalibrate()) }],
      ['the person comes back', async () => { look(false); look(true) }],
    ] as const)('is made up for when %s, after nobody could take it for long', async (_event, happen) => {
      await open()
      fail(new ApiRequestError('down', 503), 'recordViews')
      await show(['reply'])
      for (let beat = 0; beat < 30; beat++) await next()
      const before = reports().length
      expect(picture()).toBe(UNREAD)
      allow('recordViews')
      await happen()
      await pass(300)
      expect(reports()).toHaveLength(before + 1)
      expect(reports().at(-1)!.key).toBe(reports()[0]!.key)
      expect(picture()).toBe(READ)
    })

    it('never speaks for a conversation that has left the screen, or a person who looks elsewhere', async () => {
      await open()
      fail(changed(), 'recordViews')
      await show(['reply'])
      await pass(300)
      look(false)
      await pass(10_000)
      expect(reports()).toHaveLength(1)
      await show(null)
      allow('recordViews')
      look(true)
      await act(async () => drop()); await pass(10_000)
      expect(reports()).toHaveLength(1)
      expect(picture()).toBe(UNREAD)
    })

    it('is not repeated where it was refused, until something may have changed that', async () => {
      await open()
      fail(new ApiRequestError('no', 404), 'recordViews')
      await show(['reply'])
      await pass(300)
      for (let change = 0; change < 5; change++) { server.add('session', `elsewhere-${change}`); await next(); await pass(1000) }
      expect(reports()).toHaveLength(1)
      await act(async () => recalibrate()); await pass(10_000)
      expect(reports()).toHaveLength(2)
    })
  })

  describe('a stream that was refused', () => {
    const refusal = new ApiRequestError('refused', 403)
    const ways = {
      'by a frame': async () => { fail(refusal, ...READS); await act(async () => emit({ type: 'attention.denied', seq: 2, page: null, version: '', unread_count: 0, notices: [] })) },
      'when it was opened again': async () => { fail(refusal, ...READS); await act(async () => drop(new ApiRequestError('gone', 502))) },
      'as its account ended': async () => { fail(refusal, ...READS); await act(async () => drop(refusal)) },
    }
    const events = {
      'the window is focused again': async () => { look(false); look(true) },
      'the tab is shown again': async () => { fireEvent(document, new Event('visibilitychange')) },
      'the network is back': async () => { fireEvent(window, new Event('online')) },
      'the person asks for everything again': async () => { await act(async () => recalibrate()) },
      'a list that is opened is answered': async () => { await openList() },
    }

    it.each(Object.keys(ways).flatMap(way => Object.keys(events).map(event => [way, event] as const)))('%s, comes back when %s and access has', async (way, event) => {
      await open()
      expect(picture()).toBe(UNREAD)
      await ways[way as keyof typeof ways]()
      expect(picture()).toBe(NOTHING)
      await pass(60_000)
      expect(picture()).toBe(NOTHING)
      allow(...READS)
      await events[event as keyof typeof events]()
      await pass(0)
      expect(picture()).toBe(UNREAD)
      server.replies('session-b', 'another'); server.runs('session-b', 'executing')
      await next()
      expect(picture()).toBe(READ)
    })

    it('is not asked for again by itself, and once for each return however many events tell of it', async () => {
      await open()
      await ways['as its account ended']()
      const refused = streams()
      await pass(3_600_000)
      expect(streams()).toBe(refused)
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      for (let times = 1; times <= 3; times++) {
        visibility.mockReturnValue('hidden'); fireEvent(document, new Event('visibilitychange')); look(false)
        visibility.mockReturnValue('visible'); fireEvent(document, new Event('visibilitychange')); look(true)
        await pass(60_000)
        expect(streams()).toBe(refused + times)
        expect(picture()).toBe(NOTHING)
      }
      // A list that is refused as well says nothing new.
      await openList(); await pass(60_000)
      expect(streams()).toBe(refused + 3)
    })
  })
})
