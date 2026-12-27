import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FileSource } from '../../../api/fileContent'
import type { PdfEngine } from '../pdfEngine'
import { failureOf, openFeed } from '../pdfFeed'

// The part of pdf.js that is used here: it asks for ranges and is handed their bytes.
const delivered = vi.fn()
class Transport { onDataRange = delivered; requestDataRange(_begin: number, _end: number) {} constructor(readonly length: number) {} }
const pdfjs = { PDFDataRangeTransport: Transport } as unknown as PdfEngine['pdfjs']
const refusal = (status: number) => Object.assign(new Error(`refused ${status}`), { status })

beforeEach(() => { vi.useFakeTimers(); delivered.mockReset() })
afterEach(() => vi.useRealTimers())

async function opened(readRange: FileSource['readRange']) {
  const controller = new AbortController(), on = { stalled: vi.fn(), ended: vi.fn() }
  const read = vi.fn(readRange)
  const feed = await openFeed(pdfjs, () => ({ byteLength: async () => 1_000, readRange: read }), controller.signal, on)
  return { feed, read, on, controller }
}
const settle = () => vi.advanceTimersByTimeAsync(60_000)

it.each([
  [401, 'no_access'], [403, 'no_access'], [404, 'no_access'], [410, 'missing'], [416, 'damaged'], [422, 'damaged'], [412, 'changed'],
] as const)('ends the document at once on %s (%s), and does not ask again', async (status, failure) => {
  const { feed, read, on } = await opened(async () => { throw refusal(status) })
  feed.transport.requestDataRange(0, 10)
  await settle()
  expect(read).toHaveBeenCalledOnce()
  expect(on.ended).toHaveBeenCalledOnce()
  expect(failureOf(on.ended.mock.calls[0]![0])).toBe(failure)
  expect(on.stalled).not.toHaveBeenCalled()
})

it.each([['a server error', refusal(503)], ['a lost connection', new TypeError('Failed to fetch')]])('asks twice more after %s, then waits for a person', async (_name, error) => {
  let works = false
  const { feed, read, on } = await opened(async (start, end) => { if (!works) throw error; return new Uint8Array(end - start) })
  feed.transport.requestDataRange(0, 10); feed.transport.requestDataRange(20, 25)
  await settle()
  expect(read).toHaveBeenCalledTimes(6)
  expect(on.ended).not.toHaveBeenCalled()
  expect(on.stalled).toHaveBeenCalled()
  // The same parts reach pdf.js, which still waits for them.
  works = true
  feed.loadAgain()
  await settle()
  expect(delivered.mock.calls).toEqual([[0, new Uint8Array(10)], [20, new Uint8Array(5)]])
  feed.loadAgain()
  await settle()
  expect(read).toHaveBeenCalledTimes(8)
})

it('takes a part that comes late or short as not arrived, and goes on by itself when the next one is whole', async () => {
  const answers = [new Uint8Array(3), new Uint8Array(10)]
  const { feed, on } = await opened(async () => answers.shift()!)
  feed.transport.requestDataRange(0, 10)
  await settle()
  expect(delivered).toHaveBeenCalledExactlyOnceWith(0, new Uint8Array(10))
  expect(on.stalled).not.toHaveBeenCalled()
})

it('takes closing the viewer for no error, whatever still arrives', async () => {
  const { feed, on, controller } = await opened((_start, _end, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
  feed.transport.requestDataRange(0, 10)
  controller.abort()
  await settle()
  for (const said of [delivered, on.stalled, on.ended]) expect(said).not.toHaveBeenCalled()
})
