import workerUrl from './sqlite.worker.ts?worker&url'
import { NotesStorageError, type StorageFailure } from './storageFailure'
import { sqliteWorkerBlocked } from './workerPolicy'

export interface Command {
  id: number
  scope: string
  method: 'get' | 'cas' | 'retain' | 'keys' | 'revoke' | 'quarantine' | 'reviewDrafts' | 'finishFolderDelete'
  key: string
  expected?: string | null
  value?: unknown
}
export type Reply = { id: number; value?: unknown; error?: { failure: StorageFailure; message: string } }
export type IsolatedCounts = { notes: number; drafts: number; attachments: number; operations: number }

export interface Entry<T> {
  revision: string
  value: T
}

export type DraftVersion = { key: string; revision: string }

/**
 * Replaces a worker script the HTTP cache kept with a policy that stops it.
 * The browser would otherwise reuse that copy until it expires. The worker
 * itself reports whatever is still wrong afterwards.
 */
export async function refreshBlockedWorker(signal: AbortSignal) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const load = async (cache: RequestCache) => {
    const response = await fetch(workerUrl, { cache, signal })
    // An unread body can leave the cache without an entry.
    await response.arrayBuffer()
    return response
  }
  try {
    if (sqliteWorkerBlocked(workerUrl, await load('force-cache'))) await load('reload')
  } catch { /* Offline without a copy, or the session ended. */ }
}

export class NotesStore {
  private worker?: Worker
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private sequence = 0
  private closed = false
  private closingTimer?: number
  constructor(private scope: string) {}
  private open() {
    let worker: Worker
    try {
      worker = new Worker(workerUrl, { type: 'module' })
    } catch (error) {
      console.warn('Offline Notes storage:', error)
      throw new NotesStorageError('startup')
    }
    // A replaced worker can still have events queued here. They must not
    // reach the commands or the worker that came after it.
    const current = <E>(handle: (event: E) => void) => (event: E) => { if (this.worker === worker) handle(event) }
    worker.onmessage = current(({ data }: MessageEvent<Reply>) => {
      const job = this.pending.get(data.id)
      this.pending.delete(data.id)
      if (data.error) job?.reject(new NotesStorageError(data.error.failure, data.error.message))
      else job?.resolve(data.value)
      // SQLite loads once per worker, so one that did not start never will.
      if (data.error?.failure === 'startup') this.drop(new NotesStorageError('startup'))
      if (this.closed && !this.pending.size) this.close()
    })
    // The script did not load or stopped running. Commands get a fresh worker
    // on the next attempt, so a retry keeps this store and its open editors.
    worker.onerror = current(() => this.drop(new NotesStorageError('startup')))
    worker.onmessageerror = current(() => this.drop(new NotesStorageError('failed')))
    return worker
  }
  private drop(reason: Error) {
    this.worker?.terminate()
    this.worker = undefined
    for (const job of this.pending.values()) job.reject(reason)
    this.pending.clear()
  }
  close() {
    this.closed = true
    window.clearTimeout(this.closingTimer)
    this.drop(new Error('Notes store closed'))
  }
  finish() {
    this.closed = true
    if (!this.pending.size) this.close()
    else this.closingTimer = window.setTimeout(() => this.close(), 4000)
  }
  private send<T>(method: Command['method'], key = '', expected?: string | null, value?: unknown) {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) throw new Error('Notes store closed')
      const worker = this.worker ??= this.open()
      const id = ++this.sequence
      worker.postMessage({ id, scope: this.scope, method, key, expected, value } satisfies Command)
      this.pending.set(id, { resolve: (result) => resolve(result as T), reject })
    })
  }
  keys() {
    return this.send<string[]>('keys')
  }
  revoke() {
    return this.send<void>('revoke')
  }
  get<T>(key: string) {
    return this.send<Entry<T> | null>('get', key)
  }
  save(key: string, expected: string | null, value: unknown) {
    return this.send<string>('cas', key, expected, value)
  }
  retain(key: string, value: unknown, accessEpoch?: string) {
    return this.send<string>('retain', key, accessEpoch, value)
  }
  quarantine(key: string, operation?: string, rejection?: number) {
    return this.send<'create' | 'removed' | undefined>('quarantine', key, operation, rejection)
  }
  remove(key: string, expected: string) {
    return this.send<void>('cas', key, expected)
  }
  reviewDrafts(key: string, expected: string, drafts: DraftVersion[], replacement?: unknown) {
    return this.send<void>('reviewDrafts', key, expected, { drafts, replacement })
  }
  finishFolderDelete(expected: string, queue: unknown, folder: string, placements: Record<string, string[]>) {
    return this.send<void>('finishFolderDelete', '@folderQueue', expected, { queue, folder, placements })
  }
}
