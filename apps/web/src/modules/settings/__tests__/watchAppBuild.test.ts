import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FEED_START_MS } from '../../../lib/tabFeed'
import { FakeBroadcastChannel } from '../../../test/broadcastChannel'
import { watchAppBuild } from '../watchAppBuild'

const manifest = (id: string) => new Response(JSON.stringify({ id, builtAt: '' }))
const stream = () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { writer = controller },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
  return { response, writer }
}
const fetchMock = vi.fn<typeof fetch>()
const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/version.json'))
let stop: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  // One tab alone, unless a test says otherwise.
  vi.stubGlobal('BroadcastChannel', undefined)
})

afterEach(() => {
  stop?.()
  stop = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function foregroundEvents() {
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('online'))
}

it('opens only while visible, checks once per foreground entry, and ignores heartbeats', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const first = stream()
  const second = stream()
  fetchMock.mockResolvedValueOnce(first.response).mockResolvedValueOnce(manifest('a'))
    .mockResolvedValueOnce(second.response).mockResolvedValueOnce(manifest('b'))
  const received = vi.fn()
  stop = watchAppBuild(received)
  foregroundEvents()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchMock).not.toHaveBeenCalled()

  visibility.mockReturnValue('visible')
  foregroundEvents()
  await vi.advanceTimersByTimeAsync(0)
  foregroundEvents()
  first.writer.enqueue(new TextEncoder().encode(': web release\n\n'))
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(received.mock.calls.map(([build]) => build.id)).toEqual(['a'])

  visibility.mockReturnValue('hidden')
  foregroundEvents()
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
  first.writer.close()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchMock).toHaveBeenCalledTimes(2)

  visibility.mockReturnValue('visible')
  foregroundEvents()
  await vi.advanceTimersByTimeAsync(0)
  foregroundEvents()
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(received.mock.calls.map(([build]) => build.id)).toEqual(['a', 'b'])
  second.writer.close()
})

it('falls back once per active session on a static host and retains the last good read through a failure', async () => {
  fetchMock.mockResolvedValueOnce(new Response('SPA shell', { headers: { 'Content-Type': 'text/html' } }))
    .mockResolvedValueOnce(manifest('a'))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockRejectedValueOnce(new Error('version check offline'))
  const received = vi.fn()
  const online = vi.spyOn(navigator, 'onLine', 'get')
  stop = watchAppBuild(received)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchMock).toHaveBeenCalledTimes(2)

  online.mockReturnValue(false)
  window.dispatchEvent(new Event('offline'))
  online.mockReturnValue(true)
  foregroundEvents()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(received.mock.calls.map(([build]) => build.id)).toEqual(['a'])
})

it('checks after a bounded handshake timeout and cancels pending work on pagehide', async () => {
  const pending = (_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', reject, { once: true })
  })
  fetchMock.mockImplementationOnce(pending).mockImplementationOnce(pending)
    .mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(manifest('b'))
  const received = vi.fn()
  stop = watchAppBuild(received)
  await vi.advanceTimersByTimeAsync(3000)
  expect(reads()).toHaveLength(1)
  window.dispatchEvent(new Event('pagehide'))
  expect(reads()[0][1]?.signal?.aborted).toBe(true)
  foregroundEvents()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('pageshow'))
  foregroundEvents()
  await vi.advanceTimersByTimeAsync(0)
  expect(received.mock.calls.map(([build]) => build.id)).toEqual(['b'])
})

it('backs off successful handshakes that close immediately and resets only after a stable stream', async () => {
  const connected = stream()
  const times: number[] = []
  const start = Date.now()
  fetchMock.mockImplementation(async url => {
    if (String(url).startsWith('/version.json')) {
      times.push(Date.now() - start)
      return manifest('a')
    }
    if (times.length === 7) return connected.response
    const closed = stream()
    closed.writer.close()
    return closed.response
  })
  stop = watchAppBuild(vi.fn())
  await vi.advanceTimersByTimeAsync(93_000)
  expect(times).toEqual([0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000])
  await vi.advanceTimersByTimeAsync(25_000)
  fetchMock.mockResolvedValueOnce(stream().response).mockResolvedValueOnce(manifest('b'))
  connected.writer.close()
  await vi.advanceTimersByTimeAsync(999)
  expect(reads()).toHaveLength(8)
  await vi.advanceTimersByTimeAsync(1)
  expect(reads()).toHaveLength(9)
})

it('backs off capacity refusals and upstream failures without manifest polling', async () => {
  const connected = stream()
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(manifest('a'))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(connected.response)
    .mockResolvedValueOnce(manifest('b'))
  const received = vi.fn()
  stop = watchAppBuild(received)
  await vi.advanceTimersByTimeAsync(3000)
  expect(fetchMock.mock.calls.map(([url]) => String(url).split('?')[0])).toEqual([
    '/web-release/stream', '/version.json', '/web-release/stream', '/web-release/stream', '/version.json',
  ])
  expect(received.mock.calls.map(([build]) => build.id)).toEqual(['a', 'b'])
  connected.writer.close()
})

it('shares one stream between visible tabs, and lets every tab read the manifest when a frontend accepts it', async () => {
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  const streams: ReturnType<typeof stream>[] = []
  let served = 'a'
  fetchMock.mockImplementation(async url => {
    if (String(url).startsWith('/version.json')) return manifest(served)
    streams.push(stream())
    return streams.at(-1)!.response
  })
  const settle = () => vi.advanceTimersByTimeAsync(2 * FEED_START_MS)
  const first = vi.fn(), second = vi.fn(), seen = () => [first, second].map(received => received.mock.calls.map(([build]) => build.id))
  const stopFirst = watchAppBuild(first); await settle()
  stop = watchAppBuild(second); await settle()
  expect(streams).toHaveLength(1)
  expect(seen()).toEqual([['a'], ['a']])

  // The container is replaced: the holder reconnects, and both tabs learn of it.
  served = 'b'; streams[0]!.writer.close(); await vi.advanceTimersByTimeAsync(1000); await settle()
  expect(streams).toHaveLength(2)
  expect(seen()).toEqual([['a', 'b'], ['a', 'b']])

  // The other tab goes on when the holder is closed.
  stopFirst(); await settle()
  expect(streams).toHaveLength(3)
  expect(seen()).toEqual([['a', 'b'], ['a', 'b', 'b']])
  stop(); FakeBroadcastChannel.reset()
})
