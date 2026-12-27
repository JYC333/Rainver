import { afterEach, expect, it, vi } from 'vitest'
import { clearSessionResidue } from '../../lib/sessionResidue'
import { contentOfPlace, contentSource, localSource, mayRead, mediaAddress } from '../fileContent'

const never = new AbortController().signal
const file = Uint8Array.from({ length: 100_000 }, (_, index) => index % 251)
/** A server that sends parts of `bytes`. */
function serving(bytes: Uint8Array<ArrayBuffer>, etag: () => string = () => '"v1"') {
  return vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const [, start, last] = /bytes=(\d+)-(\d+)/.exec((init!.headers as Record<string, string>).Range!)!
    if (Number(start) >= bytes.length) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` } })
    const end = Math.min(Number(last) + 1, bytes.length)
    return new Response(bytes.slice(Number(start), end), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}`, ETag: etag() } })
  })
}
afterEach(() => vi.unstubAllGlobals())

it('learns the length with the first part, keeps that part, and asks for each other part once', async () => {
  const fetch = serving(file)
  vi.stubGlobal('fetch', fetch)
  const source = contentSource('/files/x', { spaceId: 'space' })
  expect(await source.byteLength(never)).toBe(100_000)
  expect(await source.readRange(0, 65_536, never)).toEqual(file.slice(0, 65_536))
  expect(fetch).toHaveBeenCalledOnce()
  expect(await source.readRange(65_536, 100_000, never)).toEqual(file.slice(65_536))
  expect(fetch.mock.calls.map(([, init]) => (init!.headers as Record<string, string>).Range)).toEqual(['bytes=0-65535', 'bytes=65536-99999'])
  expect(fetch.mock.lastCall![1]!.headers).toMatchObject({ 'X-Rainver-Space-Id': 'space' })
})

it('never puts two versions of a file together, and begins again with the new one', async () => {
  let version = 'v1'
  vi.stubGlobal('fetch', serving(file, () => `"${version}"`))
  const source = contentSource('/files/x')
  await source.byteLength(never)
  version = 'v2'
  await expect(source.readRange(65_536, 70_000, never)).rejects.toMatchObject({ status: 412 })
  await source.byteLength(never)
  expect(await source.readRange(65_536, 70_000, never)).toEqual(file.slice(65_536, 70_000))
})

it('tells which stored version is read, once it has a part of it', async () => {
  vi.stubGlobal('fetch', serving(file))
  const source = contentSource('/files/x')
  expect(source.version!()).toBeNull()
  await source.byteLength(never)
  expect(source.version!()).toBe('v1')
  // A proxy that packs its answers marks the tag as a weak one.
  vi.stubGlobal('fetch', serving(file, () => 'W/"v1"'))
  const packed = contentSource('/files/x')
  await packed.byteLength(never)
  expect(packed.version!()).toBe('v1')
})

it.each([[200, true], [401, false], [403, false], [404, false], [503, true]])('takes only a refusal for the loss of a file (%i)', async (status, reads) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(status === 200 ? 'x' : '{}', { status, headers: { 'Content-Type': 'application/pdf' } })))
  expect(await mayRead('/files/x')).toBe(reads)
})

it('takes in no whole file in place of a part', async () => {
  const cancel = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 200 })))
  await expect(contentSource('/files/x').byteLength(never)).rejects.toMatchObject({ status: 501 })
  expect(cancel).toHaveBeenCalledOnce()
})

it('reads an empty file as empty', async () => {
  vi.stubGlobal('fetch', serving(new Uint8Array()))
  expect(await contentSource('/files/x').byteLength(never)).toBe(0)
})

it.each(['bytes */*', undefined])('does not take a refused part of a file of unknown length (%s) for an empty file', async range => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 416, headers: range ? { 'Content-Range': range } : {} })))
  await expect(contentSource('/files/x').byteLength(never)).rejects.toMatchObject({ status: 416 })
})

it('drops a part that arrives after the session ended', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve }), answer = serving(file)
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async (...call) => { await pending; return answer(...call) }))
  const reading = contentSource('/files/x').byteLength(never)
  clearSessionResidue()
  release()
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
})

it('reads a file of this device in parts too', async () => {
  // The test DOM's Blob cannot be read; the browser check reads a real File.
  const source = localSource({ size: file.length, slice: (start: number, end: number) => ({ arrayBuffer: async () => file.slice(start, end).buffer }) } as unknown as Blob)
  expect(await source.byteLength(never)).toBe(100_000)
  expect(await source.readRange(10, 20, never)).toEqual(file.slice(10, 20))
})

it('names the content of the place that a finished upload opens', () => {
  expect(contentOfPlace('/artifacts/a1?version=v1')).toBe('/artifacts/a1/content?version_id=v1')
  expect(contentOfPlace('/library/items/i1?pdf=s1')).toBe('/reader/source-items/i1/original/s1/content')
  for (const other of ['/artifacts/a1', '/library/items/i1', '/projects/p1?version=v1']) expect(contentOfPlace(other)).toBeNull()
  expect(mediaAddress('/a/content?disposition=inline', 's 1')).toBe('/api/v1/a/content?disposition=inline&space_id=s%201')
})
