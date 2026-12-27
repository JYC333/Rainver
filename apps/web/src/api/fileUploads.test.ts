// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ACCOUNT_SWITCHED_HEADER, __resetAccountStreamsForTests, endAccountStreams, setAccountHandle } from './transport'
import { sendFile, uploadFile } from './fileUploads'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const target = { kind: 'project_document' as const, project_id: 'project' }
const receipt = { file_id: 'file', version_id: 'version', ordinal: 1, use: { kind: 'project_document' as const, id: 'document' }, open_path: '/artifacts/document' }
const file = new File(['0123456789'], 'paper.pdf')

interface Upload { state: string; received: number; failure?: string; committed?: boolean }

/** The server's side of an upload, holding what it received so far. */
function server(uploads: Record<string, Upload>, keys: Record<string, string>, onPart: (upload: Upload, part: string) => Response | Promise<Response> = store) {
  const calls: string[] = []
  const answer: typeof globalThis.fetch = async (url, init) => {
    const path = String(url).split('/').slice(-2).join('/')
    const headers = new Headers(init?.headers)
    if (path === 'actions/file.upload.begin') {
      calls.push(`begin ${headers.get('Idempotency-Key')}`)
      const id = keys[headers.get('Idempotency-Key')!] ?? keys['*']!
      return json({ status: 'succeeded', data: { upload_id: id, chunk_bytes: 4, expires_at: '2099-01-01T00:00:00Z' } })
    }
    if (path === 'actions/file.upload.commit') {
      calls.push(`commit ${headers.get('Idempotency-Key')}`)
      expect(JSON.parse(String(init?.body))).toMatchObject({ target, resolution: { kind: 'new_file' } })
      return json({ status: 'succeeded', data: receipt })
    }
    const id = path.split('/')[1]!
    const upload = uploads[id]!
    if (init?.method === 'HEAD') return upload.state === 'receiving'
      ? new Response(null, { headers: { 'Upload-Offset': String(upload.received), 'Upload-Length': String(file.size) } }) : json({ code: 'file_upload_not_found' }, 404)
    if (init?.method === 'PATCH') {
      const part = await (init.body as Blob).text()
      calls.push(`part ${headers.get('Upload-Offset')} ${part}`)
      expect(headers.get('Tus-Resumable')).toBe('1.0.0')
      expect(headers.get('X-Rainver-Space-Id')).toBe('space')
      return onPart(upload, part)
    }
    if (upload.state === 'verifying') upload.state = 'received'
    return json({ upload_id: id, state: upload.state, file_name: file.name, byte_size: file.size, received_bytes: upload.received,
      media_type: null, failure_code: upload.failure ?? null, expires_at: '2099-01-01T00:00:00Z', receipt: upload.committed ? receipt : null })
  }
  vi.stubGlobal('fetch', vi.fn(answer))
  vi.stubGlobal('XMLHttpRequest', requestsTo(answer))
  return calls
}
/** What tus-js-client sends with, answered by the same server. */
function requestsTo(answer: typeof globalThis.fetch) {
  return class {
    upload = {}
    status = 0
    responseText = ''
    onload = () => {}
    onerror: (error: unknown) => void = () => {}
    private method = ''
    private url = ''
    private readonly headers = new Headers()
    private response = new Headers()
    open(method: string, url: string) { this.method = method; this.url = url }
    setRequestHeader(name: string, value: string) { this.headers.set(name, value) }
    getResponseHeader(name: string) { return this.response.get(name) }
    abort() { this.onload = () => {}; this.onerror = () => {} }
    send(body: Blob | null) {
      void answer(this.url, { method: this.method, headers: this.headers, body }).then(async response => {
        this.status = response.status
        this.response = response.headers
        this.responseText = await response.text()
        this.onload()
      }).catch(() => this.onerror(new Event('error')))
    }
  }
}
function store(upload: Upload, part: string) {
  upload.received += part.length
  if (upload.received === file.size) upload.state = 'verifying'
  return new Response(null, { status: 204, headers: { 'Upload-Offset': String(upload.received) } })
}
async function run(signal?: AbortSignal) {
  const result = uploadFile(file, target, 'key', { spaceId: 'space', signal }).then(value => ({ value }), (error: unknown) => ({ error }))
  await vi.runAllTimersAsync()
  return result
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { setAccountHandle(null); __resetAccountStreamsForTests(); vi.useRealTimers(); vi.unstubAllGlobals() })

it('sends the file in parts, waits for the check and gives it its place', async () => {
  const calls = server({ up: { state: 'receiving', received: 0 } }, { key: 'up' })
  expect(await run()).toEqual({ value: receipt })
  expect(calls).toEqual(['begin key', 'part 0 0123', 'part 4 4567', 'part 8 89', 'commit up'])
})

it('goes on from what the server holds, also when an answer was lost or another request holds the upload', async () => {
  let attempt = 0
  const calls = server({ up: { state: 'receiving', received: 4 } }, { key: 'up' }, async (upload, part) => {
    attempt++
    if (attempt === 1) { upload.received += 2; throw new TypeError('connection lost') }
    return attempt === 2 ? json({ error: { code: 'file_upload_busy' } }, 423) : store(upload, part)
  })
  expect(await run()).toEqual({ value: receipt })
  expect(calls).toEqual(['begin key', 'part 4 4567', 'part 6 6789', 'part 6 6789', 'commit up'])
})

it('answers with the receipt of an upload that had finished, and starts a new one when it had ended', async () => {
  const done = server({ up: { state: 'committed', received: 10, committed: true } }, { key: 'up' })
  expect(await run()).toEqual({ value: receipt })
  expect(done).toEqual(['begin key'])
  const again = server({ up: { state: 'expired', received: 4 }, next: { state: 'receiving', received: 0 } }, { key: 'up', '*': 'next' })
  expect(await run()).toEqual({ value: receipt })
  expect(again.slice(1)).toEqual([expect.stringMatching(/^begin (?!key$)/), 'part 0 0123', 'part 4 4567', 'part 8 89', 'commit next'])
})

it('stops at a refusal and at a file the server does not take', async () => {
  const refused = server({ up: { state: 'receiving', received: 0 } }, { key: 'up' }, () => json({ detail: 'Full', code: 'instance_storage_full' }, 507))
  expect(await run()).toMatchObject({ error: { status: 507, code: 'instance_storage_full' } })
  expect(refused).toEqual(['begin key', 'part 0 0123'])
  server({ up: { state: 'receiving', received: 8 } }, { key: 'up' }, upload => { upload.state = 'failed'; upload.failure = 'file_unsafe'; return new Response(null, { status: 204, headers: { 'Upload-Offset': '10' } }) })
  expect(await run()).toMatchObject({ error: { status: 409, code: 'file_unsafe' } })
})

it('waits for a connection that is away for more than the part itself', async () => {
  const calls = server({ up: { state: 'receiving', received: 0 } }, { key: 'up' })
  const reach = globalThis.fetch
  let away: number | null = null
  const passing: typeof globalThis.fetch = async (url, init) => {
    if (init?.method === 'PATCH') away ??= 3
    if (away) { away--; throw new TypeError('offline') }
    return reach(url, init)
  }
  vi.stubGlobal('fetch', passing)
  vi.stubGlobal('XMLHttpRequest', requestsTo(passing))
  expect(await run()).toEqual({ value: receipt })
  expect(calls).toEqual(['begin key', 'part 0 0123', 'part 4 4567', 'part 8 89', 'commit up'])
})

it('names why an upload ended while it was being sent', async () => {
  server({ up: { state: 'receiving', received: 4 } }, { key: 'up' }, upload => { upload.state = 'expired'; return json({ code: 'file_upload_not_found' }, 404) })
  expect(await run()).toMatchObject({ error: { status: 409, message: 'The upload ended: expired' } })
})

it('asks at once why an upload is gone, also after its last retry', async () => {
  let attempts = 0
  const asked = vi.fn()
  server({ up: { state: 'receiving', received: 4 } }, { key: 'up' }, upload => {
    if (++attempts < 8) throw new TypeError('offline')
    upload.state = 'expired'
    asked(Date.now())
    return json({ code: 'file_upload_not_found' }, 404)
  })
  expect(await run()).toMatchObject({ error: { status: 409, message: 'The upload ended: expired' } })
  expect(attempts).toBe(8)
  // Nothing was waited for after the refusal.
  expect(Date.now()).toBe(asked.mock.calls[0]![0])
})

it('gives up when the connection stays away, and at once when the page is left', async () => {
  const calls = server({ up: { state: 'receiving', received: 0 } }, { key: 'up' }, () => { throw new TypeError('offline') })
  expect(await run()).toMatchObject({ error: { message: expect.stringContaining('failed to upload chunk') } })
  expect(calls.filter(call => call.startsWith('part'))).toHaveLength(8)
  const leaving = new AbortController()
  const left = server({ up: { state: 'receiving', received: 0 } }, { key: 'up' }, () => { leaving.abort(); throw new TypeError('offline') })
  expect(await run(leaving.signal)).toHaveProperty('error')
  expect(left.filter(call => call.startsWith('part'))).toHaveLength(1)
})

it('stops at once when the file cannot be read any more, or is shorter than it was', async () => {
  vi.useFakeTimers()
  const gone = Object.assign(new File(['0123456789'], 'paper.pdf'), { slice: () => ({ arrayBuffer: () => Promise.reject(new DOMException('gone', 'NotReadableError')) }) })
  const cut = Object.assign(new File(['0123456789'], 'paper.pdf'), { slice: (start: number, end: number) => new Blob(['01234567'.slice(start, end)]) })
  for (const changed of [gone, cut]) {
    server({ first: { state: 'receiving', received: 0 } }, { '*': 'first' })
    const begun = vi.fn(), started = Date.now(), failed = sendFile(changed as File, target, 'key', { spaceId: 'space', onBegun: begun }).then(() => null, (error: unknown) => error)
    await vi.advanceTimersByTimeAsync(500)
    expect(await failed).toMatchObject({ code: 'file_changed' })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(begun).toHaveBeenCalledWith('first')
  }
})

it('stops when the browser is someone else, and tells the tab', async () => {
  const calls = server({ up: { state: 'receiving', received: 0 } }, { key: 'up' }, () => new Response('{}', { status: 409, headers: { [ACCOUNT_SWITCHED_HEADER]: '1' } }))
  const switched = vi.fn()
  vi.stubGlobal('window', { dispatchEvent: switched })
  expect(await run()).toMatchObject({ error: { status: 409, code: 'account_switched' } })
  expect(calls.filter(call => call.startsWith('part'))).toHaveLength(1)
  expect(switched).toHaveBeenCalledOnce()
  server({ up: { state: 'receiving', received: 0 } }, { key: 'up' }, () => { endAccountStreams(); throw new TypeError('offline') })
  expect(await run()).toHaveProperty('error')
})

it('leaves the place to the caller, and goes on with an upload of an earlier page', async () => {
  const send = async (resume?: string) => {
    const sent = vi.fn(), result = sendFile(file, target, 'key', { spaceId: 'space', resume, onSent: sent })
    await vi.runAllTimersAsync()
    return { state: await result, sent }
  }
  const calls = server({ up: { state: 'receiving', received: 0 }, old: { state: 'receiving', received: 8 }, gone: { state: 'expired', received: 3 } }, { key: 'up' })
  expect(await send()).toMatchObject({ state: { upload_id: 'up', state: 'received' } })
  const resumed = await send('old')
  expect(resumed.state).toMatchObject({ upload_id: 'old', state: 'received' })
  expect(resumed.sent).toHaveBeenLastCalledWith(10)
  expect(calls).toEqual(['begin key', 'part 0 0123', 'part 4 4567', 'part 8 89', 'part 8 89'])
})
