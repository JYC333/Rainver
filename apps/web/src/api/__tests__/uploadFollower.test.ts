import type { FileUploadState } from '@rainver/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UploadFollower } from '../uploadFollower'

const never = new AbortController().signal
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const base: FileUploadState = { upload_id: 'u1', state: 'receiving', file_name: 'a.pdf', byte_size: 100, received_bytes: 40, media_type: null, failure_code: null, expires_at: '2026-12-27T00:00:00Z', receipt: null }
const receipt = { file_id: 'f1', version_id: 'v1', ordinal: 1, use: { kind: 'project_document' as const, id: 'a1' }, open_path: '/artifacts/a1?version=v1' }

/** What the server says about the upload, or the status it refuses with, and the parts that were asked for. */
let now: FileUploadState | number
let parts: string[]
let heads: string[]
let stop: () => void
beforeEach(() => {
  vi.useFakeTimers()
  now = base; parts = []; heads = []
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (String(url).endsWith('/files/uploads/u1')) return typeof now === 'number' ? json({ detail: 'refused' }, now) : json(now)
    if (init!.method === 'HEAD') {
      const path = String(url).replace('/api/v1', '')
      heads.push(path)
      return new Response(null, { status: path.startsWith('/files/uploads/') && (typeof now === 'number' || now.state === 'committed') ? 404 : 200, headers: { 'Content-Type': 'video/mp4' } })
    }
    const [, start, last] = /bytes=(\d+)-(\d+)/.exec((init!.headers as Record<string, string>).Range!)!
    parts.push(`${String(url).replace('/api/v1', '')} ${start}-${last}`)
    const committed = String(url).includes('/artifacts/')
    if (!committed && (typeof now === 'number' || !['receiving', 'verifying', 'received'].includes(now.state))) return json({ detail: 'Not found' }, 404)
    if (!committed && Number(last) >= (now as FileUploadState).received_bytes) return json({ detail: 'not yet', code: 'file_bytes_not_received' }, 409)
    return new Response(new Uint8Array(Number(last) - Number(start) + 1), { status: 206, headers: { 'Content-Range': `bytes ${start}-${last}/100`, ETag: committed ? '"v1"' : '"u1"' } })
  }))
})
afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals() })

function follow() {
  const follower = new UploadFollower('u1', { spaceId: 'space' })
  stop = follower.start()
  return follower
}
const turn = () => vi.advanceTimersByTimeAsync(2_000)

it('reads what has arrived, and waits for the rest without asking for it in vain', async () => {
  const { source } = follow()
  expect(await source.byteLength(never)).toBe(100)
  expect(await source.readRange(0, 40, never)).toHaveLength(40)
  const read = vi.fn()
  void source.readRange(40, 80, never).then(read)
  await turn(); await turn()
  expect(parts).toEqual(['/files/uploads/u1/content 0-39'])
  now = { ...base, received_bytes: 80 }
  await turn()
  expect(read).toHaveBeenCalledOnce()
  expect(parts).toEqual(['/files/uploads/u1/content 0-39', '/files/uploads/u1/content 40-79'])
})

it('goes on at the committed address with the part it was waiting for', async () => {
  const { source } = follow()
  await source.byteLength(never)
  await source.readRange(0, 10, never)
  const waiting = source.readRange(60, 100, never)
  now = { ...base, state: 'committed', received_bytes: 100, receipt }
  await turn()
  expect(await waiting).toHaveLength(40)
  expect(parts.at(-1)).toBe('/artifacts/a1/content?version_id=v1 60-99')
})

it('asks what became of the upload when a part is refused because it was just committed', async () => {
  const follower = follow()
  await follower.source.byteLength(never)
  now = { ...base, state: 'committed', received_bytes: 100, receipt }
  const reading = follower.source.readRange(0, 10, never)
  await turn()
  expect(await reading).toHaveLength(10)
  expect(parts).toEqual(['/files/uploads/u1/content 0-9', '/artifacts/a1/content?version_id=v1 0-9'])
})

it('tells a player where the file is now, also when it was saved since the server was last asked', async () => {
  const follower = follow(), arriving = '/files/uploads/u1/content?disposition=inline', saved = '/artifacts/a1/content?version_id=v1&disposition=inline'
  await follower.source.byteLength(never)
  expect(await follower.whereReadable()).toBe(arriving)
  now = { ...base, state: 'committed', received_bytes: 100, receipt }
  expect(await follower.whereReadable()).toBe(saved)
  expect(follower.contentPath).toBe(saved)
  expect(heads).toEqual([arriving, arriving, saved])
})

it('refuses a player whose upload has ended, without asking for ever', async () => {
  const follower = follow()
  await follower.source.byteLength(never)
  now = 404
  await expect(follower.whereReadable()).rejects.toMatchObject({ status: 404 })
  expect(heads).toHaveLength(1)
})

it('says that the server could not be asked, not that the file is gone', async () => {
  const follower = follow(), saved = '/artifacts/a1/content?version_id=v1&disposition=inline'
  await follower.source.byteLength(never)
  now = 503
  await expect(follower.whereReadable()).rejects.toMatchObject({ status: 503 })
  expect(follower.ended).toBe(false)
  now = { ...base, state: 'committed', received_bytes: 100, receipt }
  expect(await follower.whereReadable()).toBe(saved)
})

it.each(['cancelled', 'expired', 'failed'] as const)('refuses the parts of an upload that is %s, once', async state => {
  const { source } = follow()
  await source.byteLength(never)
  const waiting = expect(source.readRange(60, 100, never)).rejects.toMatchObject({ status: 404 })
  now = { ...base, state }
  await turn(); await waiting
  const asked = vi.mocked(fetch).mock.calls.length
  await turn(); await turn()
  expect(fetch).toHaveBeenCalledTimes(asked)
})

it('ends when the server no longer knows it, and not when it cannot be reached', async () => {
  const follower = follow()
  await follower.source.byteLength(never)
  now = 503
  await turn()
  expect(follower.ended).toBe(false)
  now = 404
  await turn()
  expect(follower.ended).toBe(true)
  await expect(follower.source.readRange(0, 10, never)).rejects.toMatchObject({ status: 404 })
})
