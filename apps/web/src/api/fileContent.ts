import { sessionEpoch } from '../lib/sessionResidue'
import { _spaceId, accountFetch, accountHeaders, ApiRequestError, BASE, streamRefusal, type RequestOptions } from './transport'

/** The bytes of one file, read in parts. A refused part rejects with its `status`; an aborted one is no error. */
export interface FileSource {
  /** Begins a reading, so that every later part is of the file as it is now. */
  byteLength(signal: AbortSignal): Promise<number>
  /** From `start` up to `end`, which is not included. */
  readRange(start: number, end: number, signal: AbortSignal): Promise<Uint8Array>
  /** The stored version that is being read, once a part of it has come; null before that. Absent for bytes that are none. */
  version?(): string | null
}

/** What a reader asks for first, which also tells how long the file is. */
const FIRST_BYTES = 65_536
const totalOf = (response: Response) => Number(/\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')?.[1] ?? Number.NaN)

interface Part { bytes: Uint8Array; size: number; etag: string | null }

/** One part of a file from the server. Never kept in a cache, and dropped when the session, account or Space that asked is no longer the current one. */
async function readPart(path: string, start: number, end: number, signal: AbortSignal, options: RequestOptions): Promise<Part> {
  const startedIn = sessionEpoch()
  const assertCurrent = () => {
    if (startedIn !== sessionEpoch() || signal.aborted) throw new DOMException('Reading cancelled', 'AbortError')
  }
  const response = await accountFetch(BASE + path, {
    headers: { ...accountHeaders(), 'X-Rainver-Space-Id': options.spaceId ?? _spaceId, Range: `bytes=${start}-${end - 1}` }, signal,
  })
  assertCurrent()
  // An empty file has no part to send.
  if (response.status === 416 && /\/0$/.test(response.headers.get('Content-Range') ?? '')) return { bytes: new Uint8Array(), size: 0, etag: response.headers.get('ETag') }
  if (!response.ok) {
    const body = await response.clone().json().catch(() => null) as { code?: unknown } | null
    const refusal = await streamRefusal(response, 'File unavailable', startedIn, signal)
    throw new ApiRequestError(refusal.message, refusal.status, refusal.code ?? (typeof body?.code === 'string' ? body.code : undefined))
  }
  const size = totalOf(response)
  if (response.status !== 206 || !Number.isFinite(size)) {
    // The whole file instead of a part of it is never taken in.
    await response.body?.cancel().catch(() => {})
    throw new ApiRequestError('The server does not send parts of this file', 501)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  assertCurrent()
  return { bytes, size, etag: response.headers.get('ETag') }
}

/** A stored file behind a content route. A file that becomes another one while it is read is refused (412) instead of mixed. */
export function contentSource(path: string, options: RequestOptions = {}): FileSource {
  let begun: Part | undefined
  return {
    async byteLength(signal) {
      begun = await readPart(path, 0, FIRST_BYTES, signal, options)
      return begun.size
    },
    async readRange(start, end, signal) {
      if (begun && end <= begun.bytes.length) return begun.bytes.slice(start, end)
      const part = await readPart(path, start, end, signal, options)
      // A source that takes over an open document begins with its first part.
      begun ??= { ...part, bytes: new Uint8Array() }
      if (part.etag !== begun.etag) throw new ApiRequestError('The file changed while it was open', 412)
      return part.bytes
    },
    version: () => begun?.etag?.replace(/^W\/|"/g, '') ?? null,
  }
}

/** A file of this device. */
export function localSource(file: Blob): FileSource {
  return {
    byteLength: async () => file.size,
    readRange: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
  }
}

export interface ServedContent {
  /** What the server found the bytes to be, not what the file's name says. */
  mediaType: string
  /** Whether it can be shown in place. Anything else is only a download. */
  inline: boolean
}

/** How the server would show a file, without reading it. Of an upload it asks only about the first byte, because the rest may be missing. */
export async function contentType(path: string, options: RequestOptions & { arriving?: boolean } = {}): Promise<ServedContent> {
  const startedIn = sessionEpoch()
  const response = await accountFetch(BASE + path, {
    method: 'HEAD', signal: options.signal,
    headers: { ...accountHeaders(), 'X-Rainver-Space-Id': options.spaceId ?? _spaceId, ...(options.arriving ? { Range: 'bytes=0-0' } : {}) },
  })
  if (startedIn !== sessionEpoch() || options.signal?.aborted) throw new DOMException('Reading cancelled', 'AbortError')
  if (!response.ok) throw await streamRefusal(response, 'File unavailable', startedIn, options.signal)
  return {
    mediaType: (response.headers.get('Content-Type') ?? '').split(';')[0]!.trim(),
    inline: /^inline\b/.test(response.headers.get('Content-Disposition') ?? ''),
  }
}

/** Whether this person may still read the file. Only the server's refusal says no; not being answered does not. */
export async function mayRead(path: string, options: RequestOptions = {}): Promise<boolean> {
  try {
    await contentType(path, options)
    return true
  } catch (error) { return ![401, 403, 404].includes((error as { status?: number }).status ?? 0) }
}

/**
 * An address for `<img>`, `<audio>`, `<video>` and a download. The browser fetches it itself, with its session cookie and the
 * Space named here, but without the account header that ties our own requests to the account this tab shows. So ask with
 * `contentType` first: after another account signed in elsewhere in this browser, that request is refused and nothing starts.
 * What the browser asks later is decided by the server for whoever is signed in at that moment.
 */
export function mediaAddress(path: string, spaceId?: string): string {
  const space = spaceId ?? _spaceId
  return BASE + path + (space ? `${path.includes('?') ? '&' : '?'}space_id=${encodeURIComponent(space)}` : '')
}

/**
 * Hands a download to the browser, which writes it to disk as it arrives. The server is asked first, as this session and
 * account, so that a refusal is an error here and not a saved file.
 */
export async function downloadFile(path: string, options: RequestOptions = {}): Promise<void> {
  await contentType(path, options)
  const link = document.createElement('a')
  link.href = mediaAddress(path, options.spaceId)
  link.download = ''
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

/** The content route behind the address of a place that shows one version of a file (`open_path`), or null for another address. */
export function contentOfPlace(openPath: string): string | null {
  const { pathname, searchParams } = new URL(openPath, window.location.origin)
  const document = /^\/artifacts\/([^/]+)$/.exec(pathname)?.[1], item = /^\/library\/items\/([^/]+)$/.exec(pathname)?.[1]
  const version = searchParams.get('version'), snapshot = searchParams.get('pdf')
  if (document && version) return `/artifacts/${document}/content?version_id=${encodeURIComponent(version)}`
  return item && snapshot ? `/reader/source-items/${item}/original/${encodeURIComponent(snapshot)}/content` : null
}
