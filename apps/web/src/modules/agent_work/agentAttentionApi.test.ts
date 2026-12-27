import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ATTENTION_ACTIVITY_HEADER, ATTENTION_CONVERSATIONS_HEADER, ATTENTION_OUTLINE_HEADER, ATTENTION_READING_RECEIPTS_HEADER, ATTENTION_UNREAD_PROMPT_HEADER } from '@rainver/protocol'
import { agentAttentionApi, setSpaceContext } from '../../api/client'
import { page, work } from './fixtures.test-support'

beforeEach(() => {
  setSpaceContext('active-a')
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } })))
})
afterEach(() => vi.unstubAllGlobals())
describe('Agent Attention transport', () => {
  it('uses user-level typed queries and forwards cancellation without active Space', async () => {
    const signal = new AbortController().signal
    await agentAttentionApi.list({ scope: 'all_visible', space_id: 'space-b', view: 'history', since: '2026-01-01T00:00:00Z', cursor: 'opaque+/=' }, { signal })
    await agentAttentionApi.item({ ...work().identity, space_id: 'space-b', runs_cursor: 'child+/=' }, { signal })
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({status:'succeeded',data:{state:work().read_states[0]}}),{headers:{'Content-Type':'application/json'}}))
    const source = work()
    await agentAttentionApi.setReadState({ identity: source.identity, space_id: source.space_id, subject: source.read_states[0]!.subject,
      state_version: 0, action: 'read' }, { signal })
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(new Headers(init?.headers).has('X-Rainver-Space-Id')).toBe(false)
      expect(init?.signal).toBe(signal)
    }
    const listUrl = new URL(String(vi.mocked(fetch).mock.calls[0]![0]), 'http://local')
    expect(listUrl.searchParams.get('cursor')).toBe('opaque+/=')
    expect(listUrl.searchParams.get('space_id')).toBe('space-b')
    const itemUrl = new URL(String(vi.mocked(fetch).mock.calls[1]![0]), 'http://local')
    expect(itemUrl.searchParams.get('runs_cursor')).toBe('child+/=')
    expect(itemUrl.searchParams.get('kind')).toBe('run')
  })
  it('reuses the shared SSE parser for split multiline frames and omits active Space', async () => {
    const frame = { type: 'attention.snapshot', seq: 1, version: 'v', page: page(), unread_count: 4, notices: [] }
    const encoder = new TextEncoder()
    vi.mocked(fetch).mockResolvedValue(new Response(new ReadableStream({ start(controller) {
      const body = `event: attention.snapshot\r\ndata: ${JSON.stringify(frame).replace(',', ',\r\ndata: ')}\r\n\r\n`
      const boundary = body.indexOf('\r') + 1
      controller.enqueue(encoder.encode(body.slice(0, boundary))); controller.enqueue(encoder.encode(body.slice(boundary))); controller.close()
    } }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const received: unknown[] = []; const caller = new AbortController()
    await expect(agentAttentionApi.stream(frame => received.push(frame), { signal: caller.signal })).rejects.toThrow('disconnected')
    expect(received).toEqual([frame])
    const [url, options] = vi.mocked(fetch).mock.calls[0]!
    // The caller's cancellation reaches the request, joined with the tab's account lifetime.
    expect(url).toBe('/api/v1/me/agent-attention/stream'); expect(options?.signal?.aborted).toBe(false)
    caller.abort(); expect(options?.signal?.aborted).toBe(true)
    expect(new Headers(options?.headers).has('X-Rainver-Space-Id')).toBe(false)
  })
  it('asks for what older clients could not read by name, never in a list’s query, which old servers refuse to extend', async () => {
    const asked = (index: number) => { const [url, init] = vi.mocked(fetch).mock.calls[index]!; return { url: new URL(String(url), 'http://local'), headers: new Headers(init?.headers) } }
    await agentAttentionApi.stream(vi.fn()).catch(() => {})
    await agentAttentionApi.snapshot()
    await agentAttentionApi.list({ scope: 'all_visible' }, { outline: true })
    await agentAttentionApi.list({ scope: 'all_visible' })
    await agentAttentionApi.conversationStatuses(['space-b:a'])
    for (const header of [ATTENTION_READING_RECEIPTS_HEADER, ATTENTION_ACTIVITY_HEADER, ATTENTION_UNREAD_PROMPT_HEADER, ATTENTION_CONVERSATIONS_HEADER]) expect(asked(0).headers.get(header)).toBe('1')
    expect(Object.fromEntries(asked(1).url.searchParams)).toEqual({ reading_receipts: '1', activity: '1', unread_prompt: '1', conversations: '1' })
    expect([asked(2), asked(3)].map(({ headers }) => headers.get(ATTENTION_OUTLINE_HEADER))).toEqual(['1', null])
    expect([asked(2), asked(3), asked(4)].map(({ headers }) => headers.get(ATTENTION_CONVERSATIONS_HEADER))).toEqual(['1', '1', '1'])
    expect(asked(2).url.search).toBe(asked(3).url.search)
    expect(asked(4).url.search).toBe('?conversation=space-b%3Aa')
  })
  describe('a stream that says only what changed', () => {
    const windows = async (...frames: object[]) => {
      vi.mocked(fetch).mockResolvedValue(new Response(frames.map((frame, index) => `data: ${JSON.stringify({ type: index ? 'attention.invalidation' : 'attention.snapshot', seq: index + 1, version: `v${index}`, page: null, unread_count: 0, notices: [], ...frame })}\n\n`).join('')))
      const received: Array<{ page: ReturnType<typeof page> | null }> = []
      const ended = await agentAttentionApi.stream(frame => received.push(frame)).catch((error: unknown) => error)
      return { ended, received, titles: received.map(frame => frame.page?.items.map(item => item.title)) }
    }
    const item = (key: string, title = key) => work({ work_key: key, title })

    it('gives every reader the whole window, and keeps the works that did not change', async () => {
      const { ended, received, titles } = await windows({ page: page([item('a'), item('b'), item('c')]) },
        { page: page([item('b', 'b2')]), order: null }, {}, { page: page([item('d')], { next_cursor: 'more' }), order: ['c', 'd', 'b'] }, { page: page([]), order: ['b', 'c'] },
        { page: page([item('z')]) })
      expect(titles).toEqual([['a', 'b', 'c'], ['a', 'b2', 'c'], undefined, ['c', 'd', 'b2'], ['b2', 'c'], ['z']])
      expect(received[3]!.page!.next_cursor).toBe('more')
      expect(received[4]!.page!.items[1]).toBe(received[0]!.page!.items[2])
      expect(ended).toMatchObject({ status: 502 })
      const [, options] = vi.mocked(fetch).mock.calls[0]!
      expect(new Headers(options?.headers).get('x-rainver-attention-changes')).toBe('1')
    })
    it('keeps what the window said of its conversations until a change says it anew, also one that moves no work', async () => {
      const status = (activity: 'executing' | null) => [{ space_id: 'space-b', session_id: 'session-b', activity, needs_you: false, unread: false }]
      const { received, titles } = await windows({ page: page([item('a')], { conversations: status('executing') }) },
        { page: page([item('a', 'a2')]), order: null }, { page: page([], { conversations: status(null) }), order: null }, { page: page([], { conversations: [] }), order: null })
      expect(titles).toEqual([['a'], ['a2'], ['a2'], ['a2']])
      expect(received.map(frame => (frame.page as { conversations?: unknown }).conversations)).toEqual([status('executing'), status('executing'), status(null), []])
    })
    it.each([['names a work it was never sent', [{ page: page([item('a')]) }, { page: page([]), order: ['a', 'b'] }]],
      ['comes before any window', [{ page: page([item('a')]), order: null }]]])('fails, to be opened again, when a change %s', async (_case, frames) => {
      const { ended, received } = await windows(...frames)
      expect(ended).toMatchObject({ status: 502, message: 'Attention changes do not fit the window' })
      expect(received).toHaveLength(frames.length - 1)
    })
  })
  it('names the version it shows only when it has one', async () => {
    await agentAttentionApi.snapshot(); await agentAttentionApi.snapshot({ knownVersion: 'v 1' })
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url), 'http://local').searchParams)
    expect(asked.map(params => params.get('known_version'))).toEqual([null, 'v 1'])
    // The window it gets when another version stands names its conversations like any other.
    expect(asked.map(params => params.get('conversations'))).toEqual(['1', '1'])
  })
  it('sends the exact displayed revision and exposes the authoritative conflict state', async () => {
    const state = work().read_states[0]!
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ current: { ...state, state_version: 4 } }), { status: 409 }))
    const signal = new AbortController().signal
    const request = { identity: work().identity, space_id: 'space-b', subject: state.subject, state_version: 0, action: 'read' as const }
    await expect(agentAttentionApi.setReadState(request, { signal })).rejects.toMatchObject({ status: 409, payload: { current: { state_version: 4 } } })
    const [url, init] = vi.mocked(fetch).mock.calls[0]!
    expect(url).toBe('/api/v1/me/agent-attention/read-state')
    expect(JSON.parse(String(init?.body))).toEqual(request)
    expect(new Headers(init?.headers).has('X-Rainver-Space-Id')).toBe(false)
    expect(init?.signal).toBe(signal)

  })
  it.each([403,500])('preserves HTTP %s from a failed stream response', async status => {
    vi.mocked(fetch).mockResolvedValue(new Response('{}',{status,headers:{'Content-Type':'application/json'}}))
    await expect(agentAttentionApi.stream(vi.fn())).rejects.toMatchObject({status})
  })

})
