import type { PDFDataRangeTransport } from 'pdfjs-dist'
import type { FileSource } from '../../api/fileContent'
import type { PdfEngine } from './pdfEngine'

/** Why a document is not, or no longer, shown. */
export type PdfFailure = 'no_access' | 'missing' | 'damaged' | 'changed' | 'failed'

export function failureOf(error: unknown): PdfFailure {
  const { status, name } = (error ?? {}) as { status?: number; name?: string }
  if (status === 401 || status === 403 || status === 404) return 'no_access'
  if (status === 410) return 'missing'
  if (status === 412) return 'changed'
  return status === 416 || status === 422 || name === 'InvalidPDFException' ? 'damaged' : 'failed'
}

/** Waits before the second and the third attempt. After that a person decides. */
const RETRY_MS = [500, 2_000]
/** A server or a connection that may answer the next time. Any other refusal is final. */
const passing = (error: unknown) => {
  const { status, name } = (error ?? {}) as { status?: number; name?: string }
  return name !== 'AbortError' && (!status || status >= 500 || status === 408 || status === 429)
}
const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
})

async function persist<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await read() } catch (error) {
      if (signal.aborted || !passing(error) || attempt === RETRY_MS.length) throw error
      await pause(RETRY_MS[attempt]!, signal)
      if (signal.aborted) throw error
    }
  }
}

export interface PdfFeed {
  transport: PDFDataRangeTransport
  /** Asks again for the parts that could not be read. pdf.js still waits for them, so its pages go on where they stopped. */
  loadAgain(): void
}

/**
 * Hands pdf.js the parts of a file it asks for. pdf.js has no way to be told that a part failed, so what that means for the
 * document is decided here: `ended` for good, or `stalled` until `loadAgain`.
 */
export async function openFeed(pdfjs: PdfEngine['pdfjs'], source: () => FileSource, signal: AbortSignal, on: {
  stalled: (error: unknown) => void
  ended: (error: unknown) => void
}): Promise<PdfFeed> {
  const length = await persist(() => source().byteLength(signal), signal)
  let waiting: [number, number][] = []
  const read = async (begin: number, end: number) => {
    try {
      const bytes = await persist(async () => {
        const part = await source().readRange(begin, end, signal)
        if (part.length !== end - begin) throw new Error('Part of the file did not arrive')
        return part
      }, signal)
      if (!signal.aborted) transport.onDataRange(begin, bytes)
    } catch (error) {
      if (signal.aborted) return
      if (!passing(error)) return on.ended(error)
      waiting.push([begin, end]); on.stalled(error)
    }
  }
  const transport = new pdfjs.PDFDataRangeTransport(length, null)
  transport.requestDataRange = (begin: number, end: number) => void read(begin, end)
  return {
    transport,
    loadAgain() {
      const again = waiting
      waiting = []
      for (const [begin, end] of again) void read(begin, end)
    },
  }
}
