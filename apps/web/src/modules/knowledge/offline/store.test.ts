import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NotesStore, refreshBlockedWorker, type Command, type Reply } from './store'
import { deviceFailure, isQuotaError, NotesStorageError, storageFailure } from './storageFailure'

const address = '/assets/sqlite.worker-DfW7fjwr.js'
vi.mock('./sqlite.worker.ts?worker&url', () => ({ default: '/assets/sqlite.worker-DfW7fjwr.js' }))

// Real SQLite runs in the Chromium suites. This covers a worker that never
// answers, which they cannot arrange for a script that already loaded.
const workers: FakeWorker[] = []
class FakeWorker {
  onmessage?: (event: { data: Reply }) => void
  onerror?: (event: unknown) => void
  onmessageerror?: (event: unknown) => void
  sent: Command[] = []
  terminated = false
  constructor() { workers.push(this) }
  postMessage(command: Command) { this.sent.push(command) }
  terminate() { this.terminated = true }
  reply(reply: Omit<Reply, 'id'>, index = -1) { this.onmessage!({ data: { id: this.sent.at(index)!.id, ...reply } }) }
}
const startup = { failure: 'startup' as const, message: 'Offline Notes storage failed' }
beforeEach(() => { workers.length = 0; vi.stubGlobal('Worker', FakeWorker) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('reports a worker that cannot load as a startup failure and retries in the same store', async () => {
  const store = new NotesStore('scope')
  const first = store.keys()
  workers[0]!.onerror!({ message: 'https://host/assets/sqlite.worker.js refused' })
  const error = await first.catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(NotesStorageError)
  expect(storageFailure(error)).toBe('startup')
  expect(String(error)).not.toContain('host')
  expect(workers[0]!.terminated).toBe(true)

  const retried = store.keys()
  workers[1]!.onmessage!({ data: { id: workers[1]!.sent[0]!.id, value: ['note'] } })
  await expect(retried).resolves.toEqual(['note'])
  store.finish()
  await expect(store.keys()).rejects.toThrow('Notes store closed')
})

it('replaces a worker whose SQLite did not start, for every command waiting on it', async () => {
  const store = new NotesStore('scope')
  const commands = [store.keys(), store.get('note')].map(command => command.catch(storageFailure))
  workers[0]!.reply({ error: startup }, 0)
  await expect(Promise.all(commands)).resolves.toEqual(['startup', 'startup'])
  expect(workers[0]!.terminated).toBe(true)
  const retried = store.keys()
  workers[1]!.reply({ value: [] })
  await expect(retried).resolves.toEqual([])
  expect(workers).toHaveLength(2)
  store.close()
})

it('reports a worker the browser refuses to construct and retries', async () => {
  const logged = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new NotesStore('scope')
  vi.stubGlobal('Worker', class { constructor() { throw new DOMException('https://host/assets refused', 'SecurityError') } })
  const error = await store.keys().catch((cause: unknown) => cause)
  expect(storageFailure(error)).toBe('startup')
  expect(String(error)).not.toContain('host')
  expect(logged).toHaveBeenCalledOnce()
  vi.stubGlobal('Worker', FakeWorker)
  const retried = store.keys()
  workers[0]!.reply({ value: ['note'] })
  await expect(retried).resolves.toEqual(['note'])
  store.close()
})

it('fails waiting commands when a reply cannot be read, then continues on another worker', async () => {
  const store = new NotesStore('scope')
  const lost = store.keys().catch(storageFailure)
  workers[0]!.onmessageerror!({})
  await expect(lost).resolves.toBe('failed')
  expect(workers[0]!.terminated).toBe(true)
  const retried = store.keys()
  workers[1]!.reply({ value: [] })
  await expect(retried).resolves.toEqual([])
  store.close()
})

it('ignores late events from a replaced worker', async () => {
  const store = new NotesStore('scope')
  const first = store.keys().catch(storageFailure)
  workers[0]!.onerror!({})
  await expect(first).resolves.toBe('startup')
  const second = store.get('note')
  workers[0]!.onerror!({})
  workers[0]!.onmessageerror!({})
  workers[0]!.reply({ error: startup })
  expect(workers[1]!.terminated).toBe(false)
  workers[1]!.reply({ value: { revision: 'r', value: 1 } })
  await expect(second).resolves.toEqual({ revision: 'r', value: 1 })
  expect(workers).toHaveLength(2)
  store.close()
})

it('does not keep a command it could not send', async () => {
  const store = new NotesStore('scope')
  vi.spyOn(FakeWorker.prototype, 'postMessage').mockImplementationOnce(() => { throw new DOMException('', 'DataCloneError') })
  await expect(store.save('note', null, () => {}).catch(storageFailure)).resolves.toBe('failed')
  // With nothing waiting, finishing closes the worker at once.
  store.finish()
  expect(workers[0]!.terminated).toBe(true)
})

it('refetches a cached worker script only when its policy stops SQLite', async () => {
  const sent = (policy: string) => new Response('', { headers: { 'content-security-policy': policy } })
  const modes = async (...policies: string[]) => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => sent(policies.shift()!))
    vi.stubGlobal('fetch', fetched)
    await refreshBlockedWorker(new AbortController().signal)
    expect(fetched.mock.calls.every(([url]) => url === address)).toBe(true)
    return fetched.mock.calls.map(([, init]) => init.cache)
  }
  expect(await modes("script-src 'self' 'wasm-unsafe-eval'")).toEqual(['force-cache'])
  // An older server can still answer: the worker then reports it.
  expect(await modes("script-src 'self'", "script-src 'self'")).toEqual(['force-cache', 'reload'])
  vi.stubGlobal('fetch', async () => { throw new TypeError('offline') })
  await expect(refreshBlockedWorker(new AbortController().signal)).resolves.toBeUndefined()
})

it('separates exhausted space from other failures by what the browser reported', async () => {
  const store = new NotesStore('scope')
  for (const failure of ['quota', 'startup', 'failed'] as const) {
    const command = store.get('note')
    workers.at(-1)!.reply({ error: { failure, message: 'Offline Notes storage failed' } })
    await expect(command.catch(storageFailure)).resolves.toBe(failure)
  }
  expect(storageFailure(new DOMException('', 'QuotaExceededError'))).toBe('quota')
  expect(storageFailure(new Error('quota exceeded for this account'))).toBe('failed')
  // Firefox's name for a full localStorage.
  expect(isQuotaError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true)
  expect([new NotesStorageError('quota'), new NotesStorageError('startup'), new NotesStorageError('failed', 'Stale local revision'),
    new Error('Changed body')].map(deviceFailure)).toEqual(['quota', 'startup', undefined, undefined])
  store.close()
})
