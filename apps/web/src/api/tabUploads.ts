import type { FileReceipt, FileTarget, FileUploadState } from '@rainver/protocol'
import { mergeAbortSignals } from '../lib/mergeAbortSignals'
import { registerInMemoryResidue } from '../lib/sessionResidue'
import { sendFile, uploadFile, type UploadOptions } from './fileUploads'

/*
 * The files that this tab sends. An entry holds the file itself, which may be large, so it stays only as long as somebody
 * needs it:
 *  - while it is under way, whichever page is open;
 *  - after it arrived, until whoever sent it says where it goes (`receiveFromTab`, `saved`);
 *  - after it failed, with its reason, so that a list can show it and `sendFromTab` can send the same file again. Whoever
 *    shows it no more says so (`forget`), or it stays until the session ends;
 *  - after it was saved, only while a page has it open (`hold`). The file is on the server then, and its address in the receipt.
 */

/** A file this tab sends. The tab holds the file itself, so it can be read before it has arrived. */
export interface TabUpload {
  key: string
  file: File
  target: FileTarget
  spaceId: string
  /** The upload at the server, once it has begun there. */
  uploadId: string | null
  /** What the server holds. Null until it was asked. */
  state: FileUploadState | null
  /** How much of the file has left this browser. */
  sent: number
  /** Why it stopped, or null while it goes on. */
  error: unknown
  /** How whoever decides its place sends it again; without one, `sendFromTab` does. */
  again?: () => void
}

let uploads: readonly TabUpload[] = []
const running = new Map<string, { sent: Promise<unknown>; stop: AbortController }>()
const listeners = new Set<() => void>()
/** How many pages have an upload open, and those that nothing but such a page needs any more. */
const held = new Map<string, number>()
const over = new Set<string>()
let session = new AbortController()

function put(next: readonly TabUpload[]): void {
  uploads = next
  for (const listener of listeners) listener()
}
const change = (key: string, fields: Partial<TabUpload>) => put(uploads.map(upload => upload.key === key ? { ...upload, ...fields } : upload))

// The files and what is under way belong to the session that chose them.
registerInMemoryResidue(() => { session.abort(); session = new AbortController(); running.clear(); held.clear(); over.clear(); put([]) })

/** Drops an entry that is over and that no page has open. */
function settle(key: string): void {
  if (!over.has(key) || held.get(key)) return
  over.delete(key)
  if (uploads.some(upload => upload.key === key)) put(uploads.filter(upload => upload.key !== key))
}

export const tabUploads = {
  current: () => uploads,
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  /** Keeps an upload that a page has open, with its file, also after it was saved. Returns how to let go. */
  hold(key: string): () => void {
    let holding = true
    held.set(key, (held.get(key) ?? 0) + 1)
    return () => {
      if (!holding) return
      holding = false
      const others = (held.get(key) ?? 1) - 1
      if (others) held.set(key, others); else held.delete(key)
      settle(key)
    }
  },
  /** Stops an upload that is under way, or clears one that is not. What the server holds stays there until it is cancelled. */
  stop(key: string): void {
    running.get(key)?.stop.abort()
    running.delete(key)
    tabUploads.forget(key)
  },
  /** An upload that waited for its place has it now. */
  saved(key: string, receipt: FileReceipt): void {
    const state = uploads.find(upload => upload.key === key)?.state
    if (state) change(key, { state: { ...state, state: 'committed', receipt } })
    tabUploads.forget(key)
  },
  /** Clears an upload that failed, as soon as no page has it open. One that is under way goes on. */
  forget(key: string): void {
    if (running.has(key)) return
    over.add(key)
    settle(key)
  },
}

type Sent = Pick<TabUpload, 'key' | 'file' | 'target' | 'spaceId' | 'again'>

/** Sends a file for as long as this tab lives, whichever page is open. The same `key` joins what is still under way. */
function track<T>(upload: Sent, send: (options: UploadOptions) => Promise<T>, finished: (result: T) => void): Promise<T> {
  const { key, file, target, spaceId, again } = upload
  const same = running.get(key)
  if (same) return same.sent as Promise<T>
  const stop = new AbortController(), ended = session.signal, signal = mergeAbortSignals(ended, stop.signal)!
  over.delete(key)
  put([...uploads.filter(other => other.key !== key), { key, file, target, spaceId, again, uploadId: null, state: null, sent: 0, error: null }])
  const sent = send({
    spaceId, signal,
    onBegun: uploadId => { if (!signal.aborted) change(key, { uploadId }) },
    onState: state => { if (!signal.aborted) change(key, { uploadId: state.upload_id, state, sent: Math.max(state.received_bytes, uploads.find(other => other.key === key)?.sent ?? 0) }) },
    onSent: bytes => { if (!signal.aborted) change(key, { sent: bytes }) },
  }).then(result => {
    if (running.get(key)?.sent === sent) running.delete(key)
    if (!signal.aborted) finished(result)
    return result
  }, (error: unknown) => {
    if (running.get(key)?.sent === sent) running.delete(key)
    if (!signal.aborted) change(key, { error })
    throw error
  })
  running.set(key, { sent, stop })
  return sent
}

/** Sends a file and saves it as a new one. The same `key` goes on where it stopped. */
export const sendFromTab = (upload: Sent): Promise<FileReceipt> =>
  track(upload, options => uploadFile(upload.file, upload.target, upload.key, options), receipt => tabUploads.saved(upload.key, receipt))

/**
 * Sends a file and leaves its place to the caller, who then says `tabUploads.saved`. `begin` is the key that begins the
 * upload, and `resume` the id of one that this file was being sent to before.
 */
export const receiveFromTab = ({ begin, resume, ...upload }: Sent & { begin: string; resume?: string }): Promise<FileUploadState> =>
  track(upload, options => sendFile(upload.file, upload.target, begin, { ...options, resume }), () => {})
