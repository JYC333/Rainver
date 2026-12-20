// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { isQuotaError } from './storageFailure'
import { sqliteWorkerBlocked } from './workerPolicy'

const worker = '/assets/sqlite.worker-DfW7_j-r.js'
const sent = (policy?: string) => new Response('', policy === undefined ? undefined : { headers: { 'content-security-policy': policy } })

it('reads whether a response policy stops the SQLite worker', () => {
  for (const policy of ["default-src 'self'; script-src 'self'", "default-src 'self'", 'script-src',
    "script-src 'self' 'wasm-unsafe-eval', script-src 'self'", "script-src 'self'; script-src 'wasm-unsafe-eval'"])
    expect(sqliteWorkerBlocked('https://host' + worker, sent(policy)), policy).toBe(true)
  for (const policy of [undefined, "img-src 'self'", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'",
    "Script-Src 'self' 'WASM-unsafe-eval'", "script-src 'unsafe-eval'", "default-src 'wasm-unsafe-eval'"])
    expect(sqliteWorkerBlocked(worker, sent(policy)), policy).toBe(false)
  // No other script compiles WebAssembly, and a missing copy is not a blocked one.
  expect(sqliteWorkerBlocked('/assets/index-DfW7fjwr.js', sent("script-src 'self'"))).toBe(false)
  expect(sqliteWorkerBlocked(worker, undefined)).toBe(false)
})

// The service worker script as vite.config.ts writes it, for outcomes Chromium
// cannot produce. The browser suites run the built one.
async function warm(options: { policy?: string; cached?: Response; put?: () => void; answer?: Response }) {
  const source = readFileSync(join(import.meta.dirname, '../../../../notesStaticWorker.js'), 'utf8')
    .replace('__NOTES_MANIFEST__', JSON.stringify({ build: 'b', assets: [{ path: worker, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }] }))
    .replace('__SQLITE_WORKER_BLOCKED__', sqliteWorkerBlocked.toString())
    .replace('__IS_QUOTA_ERROR__', isQuotaError.toString())
  const stored = new Map<string, Response>(options.cached && [[worker, options.cached]])
  const cache = {
    match: async (path: string) => stored.get(path)?.clone(),
    put: async (path: string, response: Response) => { options.put?.(); stored.set(path, response) },
  }
  const listeners: Record<string, (event: object) => void> = {}
  const fetched = vi.fn(async () => options.answer ?? sent(options.policy))
  new Function('self', 'caches', 'fetch', source)({
    addEventListener: (type: string, listener: (event: object) => void) => { listeners[type] = listener },
  }, { open: async () => cache }, fetched)
  let done: Promise<void> | undefined
  const reply = vi.fn()
  listeners.message!({ data: { type: 'WARM_NOTES' }, ports: [{ postMessage: reply }], waitUntil: (work: Promise<void>) => { done = work } })
  await done
  return { reply: reply.mock.calls, stored, fetched }
}

it.each(['QuotaExceededError', 'NS_ERROR_DOM_QUOTA_REACHED'])('reports a full cache to the page by %s', async name => {
  expect((await warm({ put: () => { throw Object.assign(new Error('full'), { name }) } })).reply).toEqual([['quota']])
})

it('replaces a blocked worker script and never stores another blocked one', async () => {
  const refused = await warm({ policy: "script-src 'self'", cached: sent("script-src 'self'") })
  expect(refused.reply).toEqual([['startup']])
  expect(refused.stored.has('/notes-offline-assets.json?build=b')).toBe(false)
  const allowed = "script-src 'self' 'wasm-unsafe-eval'"
  const replaced = await warm({ policy: allowed, cached: sent("script-src 'self'") })
  expect(replaced.reply).toEqual([[true]])
  expect(replaced.fetched).toHaveBeenCalledWith(worker, expect.objectContaining({ cache: 'no-store' }))
  expect(replaced.stored.get(worker)!.headers.get('content-security-policy')).toBe(allowed)
})

it('asks a sign-in proxy with its cookie and stores no other answer', async () => {
  const { reply, stored, fetched } = await warm({})
  expect(reply).toEqual([[true]])
  expect(fetched).toHaveBeenCalledWith(worker, expect.objectContaining({ cache: 'no-store', credentials: 'same-origin', redirect: 'error' }))
  expect([...stored.keys()]).toEqual([worker, '/notes-offline-assets.json?build=b'])
  for (const answer of [new Response('', { status: 403 }), new Response('<title>Sign in</title>')]) {
    const refused = await warm({ answer })
    expect(refused.reply).toEqual([[false]])
    expect(refused.stored.size).toBe(0)
  }
})
