import type { FileUploadState } from '@rainver/protocol'
import { contentOfPlace, contentSource, contentType, type FileSource } from './fileContent'
import { uploadState } from './fileUploads'
import { ApiRequestError, type RequestOptions } from './transport'

const POLL_MS = 2_000
const finished = (state: FileUploadState) => !['receiving', 'verifying', 'received'].includes(state.state)

/**
 * Follows an upload that another tab or device of the same person sends, and reads what has arrived. A reader that began
 * during the upload goes on at the committed address without noticing.
 */
export class UploadFollower {
  /** What the server last said. */
  state: FileUploadState | null = null
  /** The server does not know the upload any more: cancelled, expired or signed out. */
  ended = false
  private readonly arrived: FileSource
  private committed: FileSource | null = null
  private place: string | null = null
  private readonly listeners = new Set<() => void>()
  private waiting: (() => void)[] = []

  constructor(private readonly uploadId: string, private readonly options: RequestOptions) {
    this.arrived = contentSource(this.uploadPath, options)
  }

  private get uploadPath() { return `/files/uploads/${encodeURIComponent(this.uploadId)}/content` }
  /** The route that shows the file in place: the upload's own, and once it is saved that of its place. */
  get contentPath() { return this.place ?? `${this.uploadPath}?disposition=inline` }

  /** Whether the file can be read now, and at which route. An upload that was saved since the server was last asked is found at its place. */
  async whereReadable(): Promise<string> {
    for (;;) {
      const path = this.contentPath
      try {
        await contentType(path, { ...this.options, arriving: !this.place })
        return path
      } catch (error) {
        if ((error as { status?: number }).status !== 404 || this.place) throw error
        const unclear = await this.refresh()
        // Only the server's word makes it gone: without one, the failure to ask is what is known.
        if (this.contentPath === path) throw unclear ?? error
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Asks again until the upload is over. Returns how to stop. */
  start(): () => void {
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined
    const turn = async () => {
      await this.refresh()
      if (!stopped && !this.over) timer = setTimeout(() => void turn(), POLL_MS)
    }
    void turn()
    return () => { stopped = true; clearTimeout(timer) }
  }

  private get over() { return this.ended || !!this.state && finished(this.state) }

  /** Asks the server once. Returns what went wrong when it gave no clear answer. */
  private async refresh(): Promise<unknown> {
    try {
      const state = await uploadState(this.uploadId, this.options)
      if (this.over) return
      this.state = state
      const content = state.receipt && contentOfPlace(state.receipt.open_path)
      if (content) {
        this.place = `${content}${content.includes('?') ? '&' : '?'}disposition=inline`
        this.committed = contentSource(content, this.options)
      }
    } catch (error) {
      // Anything but a clear answer is asked again.
      if (![401, 403, 404].includes((error as { status?: number }).status ?? 0)) return error
      this.ended = true
    } finally {
      const woken = this.waiting
      this.waiting = []
      for (const wake of woken) wake()
      for (const listener of this.listeners) listener()
    }
  }

  /** Until the server has been asked once more. */
  private asked(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason)
      if (signal.aborted) return stop()
      signal.addEventListener('abort', stop, { once: true })
      this.waiting.push(() => { signal.removeEventListener('abort', stop); resolve() })
    })
  }

  readonly source: FileSource = {
    byteLength: async signal => {
      while (this.state?.byte_size == null && !this.over) await this.asked(signal)
      if (this.state?.byte_size == null) throw new ApiRequestError('The upload has ended', 404)
      return this.state.byte_size
    },
    readRange: async (start, end, signal) => {
      for (;;) {
        if (this.committed) return this.committed.readRange(start, end, signal)
        if (this.over) throw new ApiRequestError('The upload has ended', 404)
        if (this.state && this.state.received_bytes >= end) {
          try {
            return await this.arrived.readRange(start, end, signal)
          } catch (error) {
            // Not there after all, or already at its committed address: what the server says next decides.
            const { status, code } = error as { status?: number; code?: string }
            if (signal.aborted || !(status === 404 || status === 409 && code === 'file_bytes_not_received')) throw error
          }
        }
        await this.asked(signal)
      }
    },
  }
}
