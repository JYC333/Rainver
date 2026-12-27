import { RUN_DETAILS_BATCH } from '@rainver/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type RunReads = typeof import('./runReads')
let readRun: RunReads['readRun']
let ApiRequestError: typeof import('./transport').ApiRequestError

/** One request the page made, open until the test answers it. */
interface Sent { url: string; ids: string[]; space: string; account: string | undefined; aborted: boolean; answer(body: unknown, status?: number): void; fail(error: unknown): void }
let sent: Sent[]
let open: number, mostOpen: number

const run = (id: string) => ({ id, status: 'succeeded', space_id: 'space-1' })
const page = (...ids: string[]) => ({ items: ids.map(id => ({ run_id: id, run: run(id) })) })
const urls = () => sent.map(request => request.url.replace('/api/v1', ''))
const batchUrl = (...ids: string[]) => `/runs/details?${ids.map(id => `run_id=${id}`).join('&')}`
/** Everything already asked for has been sent, and every answer given has been read. */
const settled = () => new Promise(resolve => setTimeout(resolve))
const outcome = (read: Promise<unknown>) => read.then(value => ({ value }), (error: unknown) => ({ error }))

beforeEach(async () => {
  sent = []; open = 0; mostOpen = 0
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    mostOpen = Math.max(mostOpen, ++open)
    const done = <T,>(settle: (value: T) => void) => (value: T) => { open--; settle(value) }
    const request: Sent = {
      url, space: (init.headers as Record<string, string>)['X-Rainver-Space-Id'], account: (init.headers as Record<string, string>)['X-Rainver-Account'], aborted: false,
      ids: url.includes('/runs/details?') ? new URL(url, 'http://rainver.test').searchParams.getAll('run_id') : [url.split('/').at(-1)!],
      answer: (body, status = 200) => done(resolve)(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })),
      fail: done(reject),
    }
    init.signal?.addEventListener('abort', () => { request.aborted = true; done(reject)(init.signal!.reason) }, { once: true })
    sent.push(request)
  })))
  // What a server is known to answer lasts as long as the page: every test is a page of its own.
  vi.resetModules()
  ;({ readRun } = await import('./runReads'))
  ;({ ApiRequestError } = await import('./transport'))
})
afterEach(() => vi.unstubAllGlobals())

it('reads the Runs asked for together in one request, each once, and answers everyone who asked', async () => {
  const reads = ['b', 'a', 'b', 'c'].map(id => readRun(id, { spaceId: 'space-1' }))
  await settled()
  expect(urls()).toEqual([batchUrl('b', 'a', 'c')])
  sent[0]!.answer({ items: [...page('c', 'a', 'b').items] })
  await expect(Promise.all(reads)).resolves.toEqual([run('b'), run('a'), run('b'), run('c')])
})

it('asks for a single Run as it always did', async () => {
  const reads = [readRun('a'), readRun('a')]
  await settled()
  expect(urls()).toEqual(['/runs/a'])
  sent[0]!.answer(run('a'))
  await expect(Promise.all(reads)).resolves.toEqual([run('a'), run('a')])
})

it('sends each Space its own Runs, as the Space stood when they were asked for', async () => {
  const { setSpaceContext } = await import('./transport')
  setSpaceContext('space-1')
  void outcome(readRun('a')); void outcome(readRun('b'))
  setSpaceContext('space-2')
  void outcome(readRun('c')); void outcome(readRun('a')); void outcome(readRun('b', { spaceId: 'space-1' }))
  await settled()
  expect(sent.map(request => [request.space, request.ids])).toEqual([['space-1', ['a', 'b']], ['space-2', ['c', 'a']]])
})

it('splits a longer list and has at most two requests out at once', async () => {
  const ids = Array.from({ length: RUN_DETAILS_BATCH * 4 + 1 }, (_, index) => `run-${index}`)
  const reads = Promise.all(ids.map(id => readRun(id)))
  await settled()
  for (let answered = 0; answered < sent.length; answered++) {
    sent[answered]!.answer(page(...sent[answered]!.ids))
    await settled()
  }
  await expect(reads).resolves.toEqual(ids.map(run))
  expect(sent.map(request => request.ids.length)).toEqual([50, 50, 50, 50, 1])
  expect(mostOpen).toBe(2)
})

it('gives each Run its own answer: read, refused, failed, or not answered at all', async () => {
  const outcomes = Promise.all(['a', 'hidden', 'broken', 'missing'].map(id => outcome(readRun(id))))
  await settled()
  sent[0]!.answer({ items: [
    ...page('a').items,
    { run_id: 'hidden', error: { status: 404, detail: 'Run not found in this space' } },
    { run_id: 'broken', error: { status: 500, detail: 'This Run could not be read' } },
  ] })
  const [a, hidden, broken, missing] = await outcomes
  expect(a).toEqual({ value: run('a') })
  expect(hidden).toEqual({ error: new ApiRequestError('Run not found in this space', 404) })
  expect(hidden).toMatchObject({ error: { status: 404 } })
  expect(broken).toMatchObject({ error: { status: 500 } })
  // Not a refusal: nobody said this Run may not be read.
  expect(missing).toMatchObject({ error: { status: 502 } })
})

it.each([
  ['signed out', (request: Sent) => request.answer({ detail: 'Not signed in' }, 401), { status: 401 }],
  ['failing', (request: Sent) => request.answer({ detail: 'Unavailable' }, 503), { status: 503 }],
  ['out of reach', (request: Sent) => request.fail(new TypeError('Failed to fetch')), { message: 'Failed to fetch' }],
])('gives every Run the failure of a request that is %s, and asks again the same way', async (_case, fail, error) => {
  const failed = Promise.all([outcome(readRun('a')), outcome(readRun('b'))])
  await settled()
  fail(sent[0]!)
  for (const each of await failed) expect(each).toMatchObject({ error })
  const again = Promise.all([readRun('a'), readRun('b')])
  await settled()
  sent[1]!.answer(page('a', 'b'))
  await expect(again).resolves.toEqual([run('a'), run('b')])
  expect(urls()).toEqual([batchUrl('a', 'b'), batchUrl('a', 'b')])
})

it('never joins a request already sent, so a Run read after a write is read after it', async () => {
  const before = readRun('a')
  await settled()
  const after = readRun('a')
  await settled()
  expect(urls()).toEqual(['/runs/a', '/runs/a'])
  sent[1]!.answer({ ...run('a'), status: 'cancelled' })
  await expect(after).resolves.toMatchObject({ status: 'cancelled' })
  sent[0]!.answer({ ...run('a'), status: 'running' })
  await expect(before).resolves.toMatchObject({ status: 'running' })
})

it('lets a caller leave at once, and ends the request only when nobody waits for it any more', async () => {
  const first = new AbortController(), second = new AbortController(), reason = new Error('conversation left')
  const a = outcome(readRun('a', { signal: first.signal })), sharedA = outcome(readRun('a', { signal: second.signal })), b = outcome(readRun('b', { signal: second.signal }))
  await settled()
  first.abort(reason)
  await expect(a).resolves.toEqual({ error: reason })
  expect(sent[0]!.aborted).toBe(false)
  second.abort(reason)
  await expect(Promise.all([sharedA, b])).resolves.toEqual([{ error: reason }, { error: reason }])
  expect(sent[0]!.aborted).toBe(true)
  expect(sent).toHaveLength(1)
})

it('asks nothing for callers that have left before anything was sent', async () => {
  const left = new AbortController(), reason = new Error('conversation left')
  const early = outcome(readRun('a', { signal: AbortSignal.abort(reason) }))
  const together = Promise.all(['b', 'c'].map(id => outcome(readRun(id, { signal: left.signal }))))
  left.abort(reason)
  await expect(early).resolves.toEqual({ error: reason })
  await expect(together).resolves.toEqual([{ error: reason }, { error: reason }])
  await settled()
  expect(sent).toEqual([])
})

it('keeps no listener on a signal that outlives its reads', async () => {
  const { signal } = new AbortController()
  const added = vi.spyOn(signal, 'addEventListener'), removed = vi.spyOn(signal, 'removeEventListener')
  const reads = Promise.all(['a', 'b'].map(id => outcome(readRun(id, { signal }))))
  await settled()
  sent[0]!.answer({ items: page('a').items })
  await reads
  expect(added).toHaveBeenCalledTimes(2)
  expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(added.mock.calls.map(([, listener]) => listener))
})

/** An older server has no batched read: `details` is a Run's id to it, and no Run has that id. */
it.each([
  ['refuses the request as a Run it does not have', { detail: 'Run not found in this space' }, 404],
  ['answers with something else', run('details'), 200],
])('reads the Runs singly, a few at a time, from a server that %s, and does not ask it again', async (_case, body, status) => {
  const ids = Array.from({ length: 20 }, (_, index) => `run-${index}`)
  const reads = Promise.all(ids.map(id => outcome(readRun(id))))
  await settled()
  sent[0]!.answer(body, status)
  await settled()
  for (let answered = 1; answered < sent.length; answered++) {
    const [id] = sent[answered]!.ids
    if (id === 'run-3') sent[answered]!.answer({ detail: 'Run not found in this space' }, 404)
    else sent[answered]!.answer(run(id!))
    await settled()
  }
  const outcomes = await reads
  expect(outcomes[3]).toMatchObject({ error: { status: 404 } })
  expect(outcomes.filter((_, index) => index !== 3)).toEqual(ids.filter(id => id !== 'run-3').map(id => ({ value: run(id) })))
  expect(urls()).toEqual([batchUrl(...ids), ...ids.map(id => `/runs/${id}`)])
  expect(mostOpen).toBe(6)

  const next = Promise.all([readRun('a'), readRun('b')])
  await settled()
  expect(urls().slice(-2)).toEqual(['/runs/a', '/runs/b'])
  sent.at(-2)!.answer(run('a')); sent.at(-1)!.answer(run('b'))
  await expect(next).resolves.toEqual([run('a'), run('b')])
})

describe('when the reads outnumber what may be out at once', () => {
  const ids = Array.from({ length: 70 }, (_, index) => `run-${index}`)
  const noBatches = { detail: 'Run not found in this space' }
  /** Answers every request still open, and what they make room for, until nothing is left. */
  const answerAll = async (from = 0) => {
    for (let next = from; next < sent.length; next++) {
      if (!sent[next]!.aborted) sent[next]!.answer(run(sent[next]!.ids[0]!))
      await settled()
    }
  }

  it('reads what several refused batches named singly, six at a time for all of them and for what is asked meanwhile', async () => {
    const reads = Promise.all(ids.map(id => readRun(id)))
    await settled()
    expect(sent.map(request => request.ids.length)).toEqual([50, 20])
    sent[1]!.answer(noBatches, 404); sent[0]!.answer(noBatches, 404)
    await settled()
    expect(open).toBe(6)
    const others = Promise.all(['other-1', 'other-2'].map(id => readRun(id, { spaceId: 'space-2' })))
    const alone = readRun('alone')
    await settled()
    expect(open).toBe(6)
    await answerAll(2)
    await expect(reads).resolves.toEqual(ids.map(run))
    await expect(others).resolves.toEqual([run('other-1'), run('other-2')])
    await expect(alone).resolves.toEqual(run('alone'))
    expect(mostOpen).toBe(6)
    expect(sent).toHaveLength(2 + 73)
  })

  it('sends a Run read alone while batches are out, and nothing for a queued read its caller has left', async () => {
    const kept = new AbortController(), left = new AbortController()
    const many = (name: string) => Array.from({ length: RUN_DETAILS_BATCH }, (_, index) => `${name}-${index}`)
    void [...many('a'), ...many('b')].map(id => outcome(readRun(id, { signal: kept.signal })))
    const queued = many('c').map(id => outcome(readRun(id, { signal: left.signal })))
    await settled()
    left.abort(new Error('conversation left'))
    await Promise.all(queued)
    const alone = readRun('alone')
    await settled()
    sent.at(-1)!.answer(run('alone'))
    await expect(alone).resolves.toEqual(run('alone'))
    kept.abort()
    await settled()
    expect(sent.map(request => request.ids.length)).toEqual([50, 50, 1])
  })

  it.each(['a server that reads batches', 'a server from before batches'])('asks %s, once a queued batch is sent, only for the Runs somebody still waits for', async server => {
    const many = (name: string) => Array.from({ length: RUN_DETAILS_BATCH }, (_, index) => `${name}-${index}`)
    const out = Promise.all([...many('a'), ...many('b')].map(id => outcome(readRun(id))))
    const left = new AbortController()
    const gone = Promise.all(many('c').slice(3).map(id => outcome(readRun(id, { signal: left.signal }))))
    // One of those that leave was not the only one to ask for its Run.
    const kept = Promise.all(['c-0', 'c-1', 'c-2', 'c-9'].map(id => readRun(id)))
    await settled()
    expect(sent).toHaveLength(2)
    left.abort(new Error('left'))
    for (const each of await gone) expect(each).toMatchObject({ error: { message: 'left' } })
    if (server === 'a server that reads batches') {
      sent[0]!.answer(page(...sent[0]!.ids))
      await settled()
      expect(sent).toHaveLength(3)
      expect([...sent[2]!.ids].sort()).toEqual(['c-0', 'c-1', 'c-2', 'c-9'])
      sent[1]!.answer(page(...sent[1]!.ids)); sent[2]!.answer(page(...sent[2]!.ids))
    } else {
      sent[0]!.answer(noBatches, 404); sent[1]!.answer(noBatches, 404)
      await settled()
      await answerAll(2)
      expect(sent.slice(2).map(request => request.ids[0]).filter(id => id!.startsWith('c-')).sort()).toEqual(['c-0', 'c-1', 'c-2', 'c-9'])
      expect(mostOpen).toBe(6)
    }
    await expect(kept).resolves.toEqual(['c-0', 'c-1', 'c-2', 'c-9'].map(run))
    await out
  })

  it('ends every read of a session with it, sent or waiting, and carries none into the next', async () => {
    const { setAccountHandle } = await import('./transport')
    const { clearTabResidue } = await import('../lib/sessionResidue')
    setAccountHandle('first')
    const signal = new AbortController().signal
    const reads = Promise.all(ids.map((id, index) => outcome(readRun(id, index % 2 ? { signal } : {}))))
    await settled()
    sent[0]!.answer(noBatches, 404); sent[1]!.answer(noBatches, 404)
    await settled()
    expect(sent).toHaveLength(8)
    const unsent = outcome(readRun('unsent'))

    clearTabResidue()
    setAccountHandle('second')
    const next = readRun('run-0')
    // An answer that was already on its way.
    sent[2]!.answer(run('run-0'))
    for (const each of [...await reads, await unsent]) expect(each).toMatchObject({ error: { name: 'AbortError' } })
    await settled()
    expect(sent.slice(2, 8).every(request => request.aborted)).toBe(true)
    expect(sent.slice(8).map(request => [request.account, request.ids])).toEqual([['second', ['run-0']]])
    sent[8]!.answer({ ...run('run-0'), status: 'running' })
    await expect(next).resolves.toMatchObject({ status: 'running' })
  })

  it('ends batches in flight and those behind them with the session, and learns nothing from their late answers', async () => {
    const { clearTabResidue } = await import('../lib/sessionResidue')
    const reads = Promise.all(Array.from({ length: RUN_DETAILS_BATCH * 3 }, (_, index) => outcome(readRun(`run-${index}`))))
    await settled()
    clearTabResidue()
    sent[0]!.answer(noBatches, 404); sent[1]!.answer(page(...sent[1]!.ids))
    for (const each of await reads) expect(each).toMatchObject({ error: { name: 'AbortError' } })
    void outcome(readRun('a')); void outcome(readRun('b'))
    await settled()
    expect(urls().slice(2)).toEqual([batchUrl('a', 'b')])
  })

  it('keeps what a session is waiting for when only its account handle is replaced', async () => {
    const { setAccountHandle } = await import('./transport')
    setAccountHandle('before')
    const reads = Promise.all(ids.map(id => readRun(id)))
    await settled()
    sent[0]!.answer(noBatches, 404); sent[1]!.answer(noBatches, 404)
    await settled()
    setAccountHandle('after')
    await answerAll(2)
    await expect(reads).resolves.toEqual(ids.map(run))
    expect(sent.slice(2, 8).map(request => request.account)).toEqual(Array(6).fill('before'))
    expect(new Set(sent.slice(8).map(request => request.account))).toEqual(new Set(['after']))
    expect(mostOpen).toBe(6)
  })
})
