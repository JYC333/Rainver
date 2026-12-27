import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FEED_START_MS, TabFeed } from '../lib/tabFeed'
import { FakeBroadcastChannel } from '../test/broadcastChannel'
import type { RunTurn } from '../types/api'
import { followTurn, streamTurnParts, TURN_READ_MS } from './conversation'
import { TurnConnections, type TurnSeat } from './turnConnections'

let visibility: DocumentVisibilityState, protocol: string
const show = (state: DocumentVisibilityState) => { visibility = state; document.dispatchEvent(new Event('visibilitychange')) }
const settle = (ms = FEED_START_MS * 2) => vi.advanceTimersByTimeAsync(ms)
const access = (...seats: TurnSeat[]) => seats.map(seat => seat.access)
/** Another tab that streams a turn. */
const otherTab = () => { const feed = new TabFeed('turns', { hold: () => () => {}, heard: () => {} }); others.push(feed); return feed }
let others: TabFeed<unknown>[]

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  visibility = 'visible'; protocol = 'http/1.1'; others = []
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  vi.spyOn(performance, 'getEntriesByType').mockImplementation(() => [
    { name: `${location.origin}/api/v1/me`, nextHopProtocol: protocol }, { name: `${location.origin}/api/v1/runs`, nextHopProtocol: '' },
    { name: 'https://elsewhere.example/api/v1/me', nextHopProtocol: 'h2' },
  ] as unknown as PerformanceEntryList)
})
afterEach(() => { for (const feed of others) feed.close(); FakeBroadcastChannel.reset(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each(['h2', 'h3'])('streams every turn of a visible tab over %s, and none of a hidden one', reported => {
  protocol = reported
  const turns = new TurnConnections(), first = turns.follow(), second = turns.follow()
  expect(access(first, second)).toEqual(['stream', 'stream'])
  const { changed } = first
  show('hidden')
  expect(changed.aborted).toBe(true); expect(access(first, second)).toEqual(['wait', 'wait'])
  show('visible')
  expect(access(first, second)).toEqual(['stream', 'stream']); expect(first.changed.aborted).toBe(false)
  first.leave(); second.leave()
})

it.each(['http/1.1', ''])('streams only the newest turn while the browser reports %j', async reported => {
  protocol = reported
  const turns = new TurnConnections(), first = turns.follow()
  expect(access(first)).toEqual(['stream'])
  const second = turns.follow()
  expect(access(first, second)).toEqual(['read', 'stream'])
  second.leave()
  expect(access(first)).toEqual(['stream'])
  first.leave()
})

it('leaves the one stream to the tab the person works in', async () => {
  const other = otherTab(); other.join(); await settle()
  vi.mocked(document.hasFocus).mockReturnValue(false)
  const turns = new TurnConnections(), seat = turns.follow()
  // Not until it is known whether another tab has it.
  expect(access(seat)).toEqual(['wait'])
  await settle()
  expect(access(seat)).toEqual(['read']); expect(other.holding).toBe(true)
  window.dispatchEvent(new Event('focus')); await settle(5)
  expect(access(seat)).toEqual(['stream']); expect(other.holding).toBe(false)
  other.take(); await settle(5)
  expect(access(seat)).toEqual(['read'])
  // What the person opens here is streamed here.
  vi.mocked(document.hasFocus).mockReturnValue(true)
  const next = turns.follow(); await settle(5)
  expect(access(seat, next)).toEqual(['read', 'stream']); expect(other.holding).toBe(false)
  show('hidden'); await settle(500)
  expect(access(seat, next)).toEqual(['wait', 'wait']); expect(other.holding).toBe(true)
  seat.leave(); next.leave()
})

it('reads a turn that has no stream until it settles, and goes on over the stream from a fresh snapshot', async () => {
  const turn = (state: RunTurn['state'], cursor: number) => ({ schema_version: 'run_turn.v1', run_id: 'run-1', state, source: 'run_events', parts: [] as unknown[], blocked_on: null, cursor, updated_at: null })
  let server = turn('working', 1)
  const requests: string[] = [], json = { headers: { 'Content-Type': 'application/json' } }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push(url.replace('/api/v1/runs/run-1/', '').replace(/\?held=.*/, ''))
    if (!url.endsWith('/stream')) return new Response(JSON.stringify({ ...server, held: '', parts_from: 0 }), json)
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: server })}\n\n`))
      init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')))
    } }), { headers: { 'Content-Type': 'text/event-stream' } })
  }))
  const other = otherTab(); other.join(); await settle()
  vi.mocked(document.hasFocus).mockReturnValue(false)
  const seen: number[] = [], ended = vi.fn()
  void streamTurnParts('run-1', { onTurn: next => seen.push(next.cursor) }).then(() => ended('settled'), ended)
  await settle(); await settle(TURN_READ_MS)
  expect(requests).toEqual(['turn', 'turn']); expect(seen).toEqual([1])
  server = turn('working', 2); await settle(TURN_READ_MS)
  expect(seen).toEqual([1, 2])
  // The person comes to this tab, leaves it, and returns: one stream each time, and nothing in between.
  window.dispatchEvent(new Event('focus')); await settle()
  expect(requests).toEqual(['turn', 'turn', 'turn', 'turn/stream'])
  show('hidden'); server = turn('working', 3); await settle(60_000)
  expect(requests).toHaveLength(4)
  show('visible'); await settle(); await settle(TURN_READ_MS)
  expect(requests.slice(4)).toEqual(['turn', 'turn']); expect(ended).not.toHaveBeenCalled()
  server = turn('done', 4); await settle(TURN_READ_MS)
  expect(seen).toEqual([1, 2, 2, 3, 4]); expect(ended).toHaveBeenCalledWith('settled')
})

it('ends at a refusal of what it reads again, and starts from nothing after a read that failed', async () => {
  const answer = (state: RunTurn['state'], held: string, parts_from: number, text: string) => ({ body: {
    schema_version: 'run_turn.v1', run_id: 'run-1', state, source: 'run_events', parts: [{ type: 'text', index: parts_from, text }], blocked_on: null, cursor: 1, updated_at: null, held, parts_from }, status: 200 })
  const answers = [answer('working', '1.a', 0, 'one'), answer('working', '2.b', 1, 'two'), { status: 503, body: { detail: 'unavailable' } },
    answer('working', '1.a', 0, 'one again'), { status: 404, body: { detail: 'Run not found' } }]
  const asked: (string | null)[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    asked.push(new URL(url, location.origin).searchParams.get('held'))
    const { status, body } = answers.shift()!
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }))
  const other = otherTab(); other.join(); await settle()
  vi.mocked(document.hasFocus).mockReturnValue(false)
  const seen: string[] = [], ended = vi.fn()
  void followTurn('run-1', { onTurn: next => seen.push(next.parts.map(part => part.type === 'text' && part.text).join(' ')) }).then(ended, ended)
  await settle(); await settle(4 * TURN_READ_MS)
  expect(asked).toEqual(['', '1.a', '2.b', '', '1.a']); expect(seen).toEqual(['one', 'one two', 'one again'])
  expect(ended).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 404 }))
  // It is not read again: whoever shows it has been told.
  await settle(60_000)
  expect(asked).toHaveLength(5)
})

it('puts a turn it reads again together from what it has and what is new', async () => {
  const text = (index: number, value: string) => ({ type: 'text', index, text: value })
  const answer = (state: RunTurn['state'], held: string, parts_from: number, ...parts: unknown[]) =>
    ({ schema_version: 'run_turn.v1', run_id: 'run-1', state, source: 'run_events', parts, blocked_on: null, cursor: 1, updated_at: null, held, parts_from })
  const answers = [answer('working', '1.a', 0, text(0, 'one'), text(1, 'tw')), answer('working', '1.a', 1, text(1, 'tw')),
    answer('working', '2.b', 1, text(1, 'two'), text(2, 'three')), answer('done', '0.', 0, text(0, 'other'))]
  const asked: (string | null)[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    asked.push(new URL(url, location.origin).searchParams.get('held'))
    return new Response(JSON.stringify(answers.shift()), { headers: { 'Content-Type': 'application/json' } })
  }))
  const other = otherTab(); other.join(); await settle()
  vi.mocked(document.hasFocus).mockReturnValue(false)
  const seen: string[] = []
  const ended = streamTurnParts('run-1', { onTurn: next => seen.push(next.parts.map(part => part.type === 'text' && part.text).join(' ')) })
  await settle(); await settle(3 * TURN_READ_MS); await ended
  expect(asked).toEqual(['', '1.a', '1.a', '2.b'])
  expect(seen).toEqual(['one tw', 'one two three', 'other'])
})
