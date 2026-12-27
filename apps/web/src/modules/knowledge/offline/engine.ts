import { NOTE_BODY_SCHEMA_VERSION } from "@rainver/reader-document"
import * as Y from 'yjs'
import {
  OFFLINE_ATTACHMENT_MAX_BYTES,
  OFFLINE_NOTE_DENIED,
  OFFLINE_SCOPE_CHANGED,
  type OfflineBody,
  type OfflineChange,
  type OfflineNote,
  type OfflineNoteRequest,
  type OfflineMergeSuggestion,
  type OfflineResponse,
} from '@rainver/protocol'
import { ApiRequestError, get, isAccountSwitch, post } from '../../../api/transport'
import { sessionEpoch } from '../../../lib/sessionResidue'
export { refreshBlockedWorker } from './store'
import { NotesStore, type DraftVersion, type Entry, type IsolatedCounts } from './store'
import { noteDraftKey, readNoteDraft, writeNoteDraft } from '../noteDraft'
import { folderBlocked, folderFailure, folderId, folderParent, projectFolders, sendFolderJob, type FolderIntent, type FolderJob } from './folderQueue'

type WithoutBase<T> = T extends { base: unknown } ? Omit<T, 'base'> : T
export type Intent =
  | WithoutBase<Exclude<OfflineChange, { kind: 'edit' }>>
  | { kind: 'edit'; body: OfflineBody; schemaVersion?: 1 | typeof NOTE_BODY_SCHEMA_VERSION; resolve?: boolean }
type TemporaryFailure = { kind: 'http'; status: number } | { kind: 'timeout' | 'transport' }
type ReadFailure = TemporaryFailure | { kind: 'denied' | 'body'; status: number }
type Backoff = { failure: TemporaryFailure | { kind: 'folderMissing' }; attempts: number; retryAt: number }
type Pending = { operation: string; intent: Intent; sent?: OfflineChange; reviewed?: boolean; backoff?: Backoff; folderName?: string }
export type EditorRecovery =
  | { note: string; original?: OfflineBody; body: OfflineBody; schemaVersion?: 1 | typeof NOTE_BODY_SCHEMA_VERSION; title?: undefined }
  | { note: string; originalTitle?: string; title: string; body?: undefined }
export interface LocalNote {
  server?: OfflineNote
  queue: Pending[]
  conflict?: OfflineNote | 'unavailable'
  rejection?: number
  attachmentUnavailable?: boolean
  downloads?: Record<string, string>
  editedAt?: string
  bodyReceipt?: string
  quarantineCleared?: boolean
  accessEpoch?: string
}
export type Scope = { account: string; space: string; instance: string }
type Query<T> = T extends OfflineNoteRequest ? Omit<T, 'space' | 'account'> : never
export interface OfflineSyncResult {
  ready: boolean
  pending: string[]
  incompleteBodies: string[]
  readFailures: { id: string; failure: ReadFailure }[]
  pendingFolders: number
}
export type OfflineSyncProgress = { checked: number; total: number; revoked?: boolean }

const POLL_MS = 30_000
const REQUEST_TIMEOUT_MS = 45_000
const FOLDER_TIMEOUT_MS = 10_000

function attachmentTimeout(encodedBytes: number) {
  // Allow another second per 64 KiB of base64 in flight.
  return REQUEST_TIMEOUT_MS + Math.ceil(encodedBytes / (64 * 1024)) * 1000
}

function hasBody(note?: OfflineNote) {
  const body = note?.detail?.content_json as OfflineBody | undefined
  return body?.type === 'doc' && Array.isArray(body.content)
}

// PostgreSQL jsonb may reorder keys. An order-only change is not an edit.
export function stable(value: unknown) {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  )
}

export function editSlots(state: string, body: OfflineBody) {
  const doc = new Y.Doc()
  Y.applyUpdate(
    doc,
    Uint8Array.from(atob(state), (c) => c.charCodeAt(0)),
  )
  const blocks = doc.getMap<OfflineBody['content'][number]>('blocks')
  const slots: Record<string, OfflineBody['content'][number]> = {}
  body.content.forEach((block, i) => {
    if (stable(block) !== stable(blocks.get(String(i)))) {
      blocks.set(String(i), block)
      slots[i] = blocks.get(String(i))!
    }
  })
  return { slots, length: body.content.length }
}

function prepare(intent: Intent, server?: OfflineNote): OfflineChange {
  if (intent.kind === 'create') return { ...intent, schemaVersion: intent.schemaVersion ?? 1 }
  if (!server) throw new Error('Missing baseline')
  if (intent.kind === 'edit')
    return {
      kind: 'edit',
      schemaVersion: intent.schemaVersion ?? 1,
      base: server.base,
      resolve: intent.resolve,
      ...editSlots(server.state, intent.body),
    }
  return { ...intent, base: server.base }
}

function staleRevision(error: unknown) {
  return error instanceof Error && error.message.endsWith('Stale local revision')
}

function noteDenied(error: unknown): error is ApiRequestError {
  return error instanceof ApiRequestError && error.code === OFFLINE_NOTE_DENIED &&
    (error.status === 403 || error.status === 404)
}

function refusal(error: unknown) {
  if (noteDenied(error)) return error.status
  if (error instanceof ApiRequestError && !isAccountSwitch(error) && error.code !== OFFLINE_SCOPE_CHANGED &&
    [409, 413, 422].includes(error.status)) return error.status
}

// The writer stamps only missing top-level IDs. Prove this is the sole
// difference before carrying those IDs into a queued continuation.
export function carryBlockIds(sent: OfflineBody, saved: OfflineBody, queue: Pending[]) {
  if (stable(sent) === stable(saved)) return true
  const stamped = structuredClone(sent)
  const assigned = new Map<number, string>()
  for (const [i, block] of stamped.content.entries()) {
    const attrs = block.attrs as Record<string, unknown> | undefined
    const id = (saved.content[i]?.attrs as Record<string, unknown> | undefined)?.blockId
    if (!attrs?.blockId && typeof id === 'string') {
      block.attrs = { ...attrs, blockId: id }
      assigned.set(i, id)
    }
  }
  if (stable(stamped) !== stable(saved)) return false
  for (const job of queue) {
    if (job.intent.kind !== 'edit') continue
    const blocks = job.intent.body.content
    if (blocks.length !== sent.content.length || blocks.some((b,i) => b.type !== sent.content[i]?.type)) return false
    for (const [i, id] of assigned) {
      const block = blocks[i]!
      const attrs = block.attrs as Record<string, unknown> | undefined
      if (attrs?.blockId && attrs.blockId !== id) return false
    }
  }
  for (const job of queue) {
    if (job.intent.kind !== 'edit') continue
    for (const [i, id] of assigned) {
      const block = job.intent.body.content[i]!
      block.attrs = { ...(block.attrs as object), blockId: id }
    }
  }
  return true
}

export class OfflineNotes {
  private store: NotesStore
  private lock: string
  private timer?: number
  private controller = new AbortController()
  private onError?: (error: unknown) => void
  private onSync?: (result: OfflineSyncResult) => void
  private onProgress?: (progress: OfflineSyncProgress) => void
  constructor(private scope: Scope) {
    this.scope = Object.freeze({ ...scope })
    this.lock = JSON.stringify([location.origin, scope.instance, scope.account, scope.space])
    this.store = new NotesStore(this.lock)
  }
  private epoch = sessionEpoch()
  /** After the session moves on, this engine refuses every command. */
  get current() {
    return !this.controller.signal.aborted && sessionEpoch() === this.epoch
  }
  private checkSession() {
    this.controller.signal.throwIfAborted()
    if (sessionEpoch() !== this.epoch) throw new Error('Session changed')
  }
  private async send(query: Query<OfflineNoteRequest>, timeout = REQUEST_TIMEOUT_MS) {
    const { account, space } = this.scope
    this.checkSession()
    if (query.action === 'push' && query.change.kind === 'upload')
      timeout = attachmentTimeout(query.change.data.length)
    const result = await post<OfflineResponse>(
      '/knowledge/notes/offline',
      { account, space, ...query },
      { spaceId: space, signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeout)]) },
    )
    this.checkSession()
    return result
  }
  async get(id: string) {
    const entry = await this.store.get<LocalNote>(id)
    this.checkSession()
    if (entry?.value.conflict === 'unavailable') {
      writeNoteDraft(noteDraftKey(this.scope.account, this.scope.space, id), null)
      entry.value = { conflict: 'unavailable', queue: [], rejection: entry.value.rejection }
    }
    return entry
  }
  async collections() {
    const entry = await this.store.get<Record<string, unknown>[]>('@collections')
    this.checkSession()
    return entry
  }
  private async folders() {
    const entry = await this.store.get<FolderJob[]>('@folderQueue')
    this.checkSession()
    return entry
  }
  async visibleCollections() {
    const folders = await this.collections()
    const queue = await this.folders()
    return projectFolders(folders?.value ?? [], queue?.value ?? [], this.scope.space)
  }
  async folderReview() {
    const queue = await this.folders()
    const folders = (await this.collections())?.value ?? []
    return { queue, folders }
  }
  async enqueueFolder(intent: FolderIntent, expected?: string) {
    const queue = await this.folders()
    const id = folderId(intent)
    const prior = queue?.value.filter(job => folderId(job) === id).at(-1)
    const placementsBeforeDelete = intent.kind === 'delete' ? await this.unsentPlacements(id) : undefined
    this.checkSession()
    await this.store.save('@folderQueue', queue?.revision ?? null, [
      ...queue?.value ?? [], { ...intent, expected, after: prior?.operation, operation: crypto.randomUUID(), placementsBeforeDelete },
    ])
    this.schedule(300)
  }
  private async unsentPlacements(folder: string) {
    const placements: Record<string, string[]> = {}
    for (const id of await this.ids()) {
      const row = (await this.get(id))?.value
      const operations = row?.queue.filter(job => !job.sent && !job.reviewed &&
        (job.intent.kind === 'place' || job.intent.kind === 'remove') && job.intent.folder === folder)
      if (operations?.length) placements[id] = operations.map(job => job.operation)
    }
    return placements
  }
  reviewFolder(revision: string, selected: FolderJob, correction: FolderIntent | null, updatedAt?: unknown) {
    return this.withSyncLock(async () => {
      const queue = await this.folders()
      const index = queue?.value.findIndex(job => job.operation === selected.operation) ?? -1
      const job = queue?.value[index]
      if (!queue || queue.revision !== revision || !job || (!job.failure && !job.backoff))
        throw new Error('Folder queue changed')
      if (!correction) queue.value.splice(index, 1)
      else if (job.backoff) job.backoff.retryAt = 0
      else {
        const current = (await this.collections())?.value.find(row => row.id === folderId(job))
        if (updatedAt !== current?.updated_at || (job.kind !== 'create' && typeof updatedAt !== 'string') ||
            job.kind !== correction.kind || folderId(job) !== folderId(correction)) throw new Error('Folder changed')
        const operation = crypto.randomUUID()
        queue.value[index] = { ...correction, operation, expected: typeof updatedAt === 'string' ? updatedAt : undefined,
          placementsBeforeDelete: job.placementsBeforeDelete }
        for (const dependent of queue.value) if (dependent.after === job.operation) {
          dependent.after = operation
          dependent.failure = 409
        }
      }
      await this.store.save('@folderQueue', revision, queue.value)
      this.schedule(0)
    })
  }
  private async checkpointFolder(job: FolderJob, failure?: number | 'temporary', receipt?: {
    updated_at?: string
    reparented?: { id: string; before: string; after: string }[]
    deleted: boolean
  }, absent = false) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const queue = await this.folders()
      const index = queue?.value.findIndex(item => item.operation === job.operation) ?? -1
      const current = queue?.value[index]
      if (!queue || !current) return
      if (failure === 'temporary') {
        const attempts = (current.backoff?.attempts ?? 0) + 1
        current.backoff = { attempts, retryAt: Date.now() + POLL_MS * 2 ** Math.min(attempts - 1, 4) }
      } else if (failure) {
        delete current.backoff
        current.failure = failure
      } else {
        queue.value.splice(index, 1)
        for (const dependent of queue.value) if (dependent.after === job.operation) {
          dependent.expected = receipt?.updated_at
          delete dependent.after
        }
        for (const child of receipt?.reparented ?? []) {
          const next = queue.value.find(dependent => folderId(dependent) === child.id)
          if (next && !next.attempted && !next.backoff && !next.failure && next.expected === child.before)
            next.expected = child.after
        }
      }
      try {
        if (job.kind === 'delete' && receipt?.deleted && absent && job.placementsBeforeDelete)
          await this.store.finishFolderDelete(queue.revision, queue.value, job.id, job.placementsBeforeDelete)
        else await this.store.save('@folderQueue', queue.revision, queue.value)
        return
      } catch (error) { if (!staleRevision(error)) throw error }
    }
    throw new Error('Stale local revision')
  }
  private async flushFolders(collections: Record<string, unknown>[]) {
    const initial = await this.folders()
    let changed = false
    for (const operation of initial?.value.map(job => job.operation) ?? []) {
      const entry = await this.folders()
      if (!entry) continue
      const queue = entry.value
      const index = queue.findIndex(job => job.operation === operation)
      const job = queue[index]
      if (!job || job.failure || (job.backoff && job.backoff.retryAt > Date.now())) continue
      const prior = queue.slice(0, index)
      const id = folderId(job)
      const parent = folderParent(job)
      if (folderBlocked(id, prior, collections) || (parent && folderBlocked(parent, prior, collections))) continue
      if (job.after || (job.kind !== 'create' && !job.expected)) {
        await this.checkpointFolder(job, 409)
        continue
      }
      if (!job.attempted) {
        job.attempted = true
        try { await this.store.save('@folderQueue', entry.revision, queue) }
        catch (error) { if (staleRevision(error)) continue; throw error }
      }
      let result
      try {
        result = await sendFolderJob(job, {
          spaceId: this.scope.space,
          signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(FOLDER_TIMEOUT_MS)]),
        })
        if (job.kind === 'delete' && (!result.deleted || result.id !== job.id || result.space_id !== this.scope.space))
          throw new SyntaxError('Invalid folder deletion receipt')
      } catch (error) {
        this.checkSession()
        await this.checkpointFolder(job, folderFailure(error))
        continue
      }
      if (job.kind === 'delete') {
        // A receipt can be replayed after the response was lost. Recheck
        // absence before pruning anything, including after such a replay.
        collections = (await this.inventory()).collections
        await this.checkpointFolder(job, undefined, result, !collections.some(row => row.id === job.id))
      } else {
        await this.checkpointFolder(job, undefined, result)
        collections = projectFolders(collections, [job], this.scope.space)
      }
      changed = true
    }
    return changed
  }
  async ids() {
    const keys = await this.store.keys()
    this.checkSession()
    return keys.filter((key) => !key.startsWith('@'))
  }
  async recoveries(id?: string) {
    const keys = await this.store.keys()
    const drafts = await Promise.all(keys.filter(key => key.startsWith(id ? `@draft:${id}:` : '@draft:')).map(async key => {
      const entry = await this.store.get<EditorRecovery>(key)
      return entry && { key, ...entry }
    }))
    this.checkSession()
    // Keys are random; a body is reviewed before a title, in the same order every time.
    return drafts.filter(draft => draft !== null).sort((a, b) => Number(!a.value.body) - Number(!b.value.body))
  }
  async retainDraft(id: string, editor: string, value: EditorRecovery, accessEpoch?: string) {
    this.checkSession()
    const key = `@draft:${id}:${editor}`
    return { key, revision: await this.store.retain(key, value, accessEpoch) }
  }
  async removeDraft(key: string, revision: string) {
    this.checkSession()
    await this.store.remove(key, revision)
  }
  async isolation() {
    const entry = await this.store.get<IsolatedCounts>('@isolated')
    this.checkSession()
    return entry
  }
  async discardIsolation(revision: string, confirmed: true) {
    this.checkSession()
    if (confirmed !== true) throw new Error('Confirm discarding isolated records')
    await this.store.remove('@isolated', revision)
  }
  private async quarantine(id: string) {
    const { account, space } = this.scope
    const key = noteDraftKey(account, space, id)
    const draft = readNoteDraft(key)
    const row = await this.get(id)
    if (draft && row && row.value.conflict !== 'unavailable') {
      // Include the online editor's account-scoped journal if this tab held it.
      await this.retainDraft(id, draft.editId, { note: id, body: draft.document as OfflineBody, schemaVersion: draft.schemaVersion ?? 1 }, row.value.accessEpoch)
        .catch(() => {})
    }
    const result = await this.store.quarantine(id)
    if (result !== 'create') writeNoteDraft(key, null)
    if (result === 'removed') this.onProgress?.({ checked: 0, total: 0, revoked: true })
    return result
  }
  async hasPending() {
    const keys = await this.store.keys()
    for (const key of keys) {
      if (key.startsWith('@draft:')) return true
      if (key === '@folderQueue' && (await this.store.get<FolderJob[]>(key))?.value.length) return true
      if (!key.startsWith('@') && (await this.store.get<LocalNote>(key))?.value.queue.length) return true
    }
    this.checkSession()
    return false
  }
  async revoke() {
    await this.store.revoke()
  }
  async mergeProviders(signal: AbortSignal) {
    this.checkSession()
    const items = await get<{ id: string; name: string; default_model?: string; owner_user_id?: string; enabled: boolean; grant_enabled?: boolean }[]>(
      '/providers', { spaceId: this.scope.space, signal },
    )
    this.checkSession()
    return items.filter(provider => provider.owner_user_id === this.scope.account && provider.enabled && provider.grant_enabled !== false)
  }
  async suggestMerge(input: Omit<OfflineMergeSuggestion, 'account' | 'space'>, signal: AbortSignal) {
    const { account, space } = this.scope
    this.checkSession()
    const result = await post<{ text: string }>('/knowledge/notes/offline/merge-suggestion', {
      account, space, ...input,
    }, { spaceId: space, signal: AbortSignal.any([signal, this.controller.signal]) })
    this.checkSession()
    return result.text
  }
  async enqueue(id: string, revision: string | null, intent: Intent, folderName?: string) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid note id')
    const previous = await this.get(id)
    if ((previous?.revision ?? null) !== revision) throw new Error('Stale local revision')
    return (await this.writeIntent(id, previous, intent, folderName)).revision
  }
  async enqueueEditorEdit(id: string, body: OfflineBody, matches: (entry: Entry<LocalNote>) => boolean) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const entry = await this.get(id)
      if (!entry || !matches(entry)) throw new Error('Changed body')
      try { return await this.writeIntent(id, entry, { kind: 'edit', body, schemaVersion: NOTE_BODY_SCHEMA_VERSION }) }
      catch (error) { if (!staleRevision(error)) throw error }
    }
    throw new Error('Stale local revision')
  }
  private async writeIntent(id: string, previous: Entry<LocalNote> | null, intent: Intent, folderName?: string) {
    const record = this.queueIntent(previous, intent, folderName)
    const revision = await this.store.save(id, previous?.revision ?? null, record)
    this.schedule(300)
    return { revision, value: record }
  }
  private queueIntent(previous: Entry<LocalNote> | null, intent: Intent, folderName?: string) {
    if ((intent.kind === 'edit' || intent.kind === 'create') && intent.schemaVersion === undefined) intent = { ...intent, schemaVersion: NOTE_BODY_SCHEMA_VERSION }
    const record: LocalNote = previous?.value ?? { queue: [], accessEpoch: crypto.randomUUID() }
    if ((intent.kind === 'create') === Boolean(previous) || record.conflict === 'unavailable' ||
        ((record.conflict || record.rejection) && intent.kind !== 'edit'))
      throw new Error('Check local note')
    const last = record.queue.at(-1)
    if (
      intent.kind === 'edit' &&
      last &&
      !last.sent && !last.reviewed &&
      (record.queue.length > 1 || (!record.conflict && !record.rejection)) &&
      (last.intent.kind === 'edit' || last.intent.kind === 'create')
    ) {
      last.intent.body = intent.body
    } else record.queue.push({ operation: crypto.randomUUID(), intent, folderName: folderName || undefined })
    if (intent.kind === 'create' || intent.kind === 'edit' || intent.kind === 'rename')
      record.editedAt = new Date().toISOString()
    return record
  }
  async applyRecovery(id: string, revision: string, draft: DraftVersion, replacement: Extract<Intent, { kind: 'edit' | 'rename' }>) {
    const previous = await this.get(id)
    const recovery = await this.store.get<EditorRecovery>(draft.key)
    if (!previous || previous.revision !== revision || previous.value.conflict || previous.value.rejection ||
        previous.value.queue[0]?.backoff || !recovery || recovery.revision !== draft.revision ||
        recovery.value.note !== id || (replacement.kind === 'edit' ? !recovery.value.body : !recovery.value.title))
      throw new Error('Recovery changed')
    await this.store.reviewDrafts(id, revision, [draft], this.queueIntent(previous, replacement))
    this.schedule(300)
  }
  // A reviewed replacement always targets the exact server snapshot displayed.
  async resolve(id: string, revision: string, replacement: Intent | null) {
    const entry = await this.get(id)
    if (
      !entry ||
      entry.revision !== revision ||
      !entry.value.conflict ||
      entry.value.conflict === 'unavailable'
    )
      throw new Error('Conflict changed')
    const row = entry.value
    const server = entry.value.conflict
    row.server = server
    delete row.conflict
    return this.replaceHead(id, revision, row, replacement)
  }
  // Drop only the refused operation. Abandoning an unsynced creation
  // together with all dependent drafts requires explicit discard().
  async retry(id: string, revision: string, replacement: Intent | null) {
    const entry = await this.get(id)
    if (!entry || entry.revision !== revision || !entry.value.rejection || entry.value.conflict)
      throw new Error('Rejection changed')
    const row = entry.value
    if ((row.queue[0]?.intent.kind === 'create') !== (replacement?.kind === 'create'))
      throw new Error('Check creation')
    delete row.rejection
    delete row.attachmentUnavailable
    return this.replaceHead(id, revision, row, replacement)
  }
  // Only locally authored creations can be copied without a live read.
  // Never infer permission to copy a quarantined server Note. Keep the
  // original queue until the caller explicitly discards it.
  async saveAs(id: string, revision: string, title: string) {
    const entry = await this.get(id)
    const first = entry?.value.queue[0]?.intent
    if (!entry || entry.revision !== revision || !entry.value.rejection || first?.kind !== 'create')
      throw new Error('Unavailable creation')
    const latest = entry.value.queue.slice().reverse().find(job => job.intent.kind === 'edit')?.intent
    const copy = crypto.randomUUID()
    await this.enqueue(copy, null, { kind: 'create', title, body: latest?.kind === 'edit' ? latest.body : first.body })
    return copy
  }
  discard(id: string, revision: string, drafts: DraftVersion[]) {
    return this.withSyncLock(async () => {
      const entry = await this.get(id)
      if (!entry || entry.revision !== revision || !(entry.value.conflict || entry.value.rejection))
        throw new Error('Local note changed')
      await this.discardRow(id, revision, drafts)
    })
  }
  private withSyncLock<T>(run: () => Promise<T>) {
    return navigator.locks.request('sync:' + this.lock, { signal: this.controller.signal }, async () => {
      this.checkSession()
      return run()
    })
  }
  // Re-send the original operation and wire payload immediately.
  retryTransient(id: string, revision: string) {
    return this.withSyncLock(async () => {
      const { value, backoff } = await this.failedHead(id, revision)
      backoff.retryAt = 0
      const next = await this.store.save(id, revision, value)
      this.schedule(0)
      return next
    })
  }
  // The caller must first explain that the server might already have applied
  // the head and that all queued drafts for this Note will be removed locally.
  discardUnconfirmed(id: string, revision: string, drafts: DraftVersion[], confirmedPossibleDelivery: true) {
    return this.withSyncLock(async () => {
      if (confirmedPossibleDelivery !== true) throw new Error('Confirm possible delivery before discarding')
      await this.failedHead(id, revision)
      await this.discardRow(id, revision, drafts)
    })
  }
  private async discardRow(id: string, revision: string, drafts: DraftVersion[]) {
    await this.store.reviewDrafts(id, revision, drafts)
    writeNoteDraft(noteDraftKey(this.scope.account, this.scope.space, id), null)
    this.schedule(0)
  }
  private async failedHead(id: string, revision: string) {
    const entry = await this.get(id)
    const backoff = entry?.value.queue[0]?.backoff
    if (!entry || entry.revision !== revision || entry.value.conflict || entry.value.rejection || !backoff)
      throw new Error('Temporary failure changed')
    return { value: entry.value, backoff }
  }
  private async replaceHead(id: string, revision: string, row: LocalNote, replacement: Intent | null) {
    if (replacement?.kind === 'create' && row.server) throw new Error('Cannot replace with creation')
    const previous = row.queue.shift()
    if (!replacement && row.queue.length) row.conflict = row.server
    if (replacement)
      row.queue.unshift({
        operation: crypto.randomUUID(),
        reviewed: true,
        intent: replacement.kind === 'create' ? { ...replacement, schemaVersion: NOTE_BODY_SCHEMA_VERSION }
          : replacement.kind === 'edit' ? { ...replacement, resolve: true, schemaVersion: NOTE_BODY_SCHEMA_VERSION }
          : { ...replacement, resolve: true },
        folderName: previous?.folderName,
      })
    const next = await this.store.save(id, revision, row)
    this.schedule(0)
    return next
  }
  async download(id: string, file: string) {
    const entry = await this.get(id)
    if (!entry?.value.server || entry.value.conflict === 'unavailable') throw new Error('Unavailable')
    const size = entry.value.server.files.find(candidate => candidate.id === file)?.size ?? OFFLINE_ATTACHMENT_MAX_BYTES
    let data: OfflineResponse
    try {
      data = await this.send({ action: 'download', note: id, file }, attachmentTimeout(4 * Math.ceil(size / 3)))
    } catch (error) {
      this.checkSession()
      if (noteDenied(error)) {
        try {
          await this.read(id)
        } catch (readError) {
          this.checkSession()
          if (!noteDenied(readError)) throw readError
          await this.quarantine(id)
        }
      }
      throw error
    }
    if (data.result !== 'download') throw new Error('Invalid download')
    const downloads = (entry.value.downloads ??= {})
    downloads[file] = data.data
    await this.store.save(id, entry.revision, entry.value)
    return data.data
  }
  private async read(id: string) {
    const fresh = await this.send({ action: 'read', note: id })
    if (fresh?.result !== 'read' || fresh.note?.id !== id || !hasBody(fresh.note))
      throw new SyntaxError('Invalid note')
    return fresh.note
  }
  refreshNote(id: string) {
    return this.withSyncLock(async () => {
      const entry = await this.get(id)
      if (!entry || entry.value.queue.length || entry.value.conflict || entry.value.rejection) {
        throw new Error('The note has a pending local change')
      }
      const server = await this.read(id)
      await this.store.save(id, entry.revision, { ...entry.value, server })
    })
  }
  private async inventory() {
    const list = await this.send({ action: 'list' })
    if (list.result !== 'list') throw new Error('Missing note inventory')
    return list
  }
  private async temporaryFailure(error: unknown): Promise<TemporaryFailure> {
    this.checkSession()
    let failure: TemporaryFailure
    if (error instanceof ApiRequestError) {
      if (isAccountSwitch(error) || error.code === OFFLINE_SCOPE_CHANGED ||
        error.code === 'identity_unavailable' || error.code === 'introspect_contract_violation' ||
        (error.status < 500 && error.status !== 408 && error.status !== 429)) throw error
      failure = { kind: 'http', status: error.status }
    } else if (error instanceof DOMException && error.name === 'TimeoutError') {
      failure = { kind: 'timeout' }
    } else if (error instanceof TypeError || error instanceof SyntaxError) {
      failure = { kind: 'transport' }
    } else throw error
    // A healthy inventory distinguishes a single failed request from a lost
    // connection or identity. An unsuccessful probe aborts the pass.
    await this.inventory()
    return failure
  }
  private async readForSync(id: string, failures: Map<string, ReadFailure>) {
    try {
      return await this.read(id)
    } catch (error) {
      this.checkSession()
      if (noteDenied(error)) {
        failures.set(id, { kind: 'denied', status: error.status })
        await this.quarantine(id)
      } else if (error instanceof ApiRequestError && error.status === 422) {
        failures.set(id, { kind: 'body', status: error.status })
      } else failures.set(id, await this.temporaryFailure(error))
    }
  }
  private async flush(id: string, count: number, failures: Map<string, ReadFailure>) {
    let fresh = false
    // A busy editor must yield to other Notes even under continuous input.
    for (let i = 0; i < count; i++) {
      const entry = await this.get(id)
      const job = entry?.value.queue[0]
      if (!entry || !job || entry.value.conflict || entry.value.rejection ||
        (job.backoff && job.backoff.retryAt > Date.now())) return fresh
      const folder = 'folder' in job.intent ? job.intent.folder : undefined
      if (folder) {
        const collections = (await this.collections())?.value ?? []
        if (folderBlocked(folder, (await this.folders())?.value ?? [], collections)) return fresh
        const requestedReplay = job.backoff?.failure.kind === 'folderMissing' && job.backoff.retryAt === 0
        if (!requestedReplay && !collections.some(row => row.id === folder)) {
          if (!job.sent) entry.value.rejection = 404
          else job.backoff = { failure: { kind: 'folderMissing' }, attempts: 0, retryAt: Number.MAX_SAFE_INTEGER }
          await this.store.save(id, entry.revision, entry.value)
          return fresh
        }
      }
      if (!job.sent) {
        job.sent = prepare(job.intent, entry.value.server)
        await this.store.save(id, entry.revision, entry.value)
      }
      let result: OfflineResponse
      try {
        result = await this.send({ action: 'push', note: id, change: job.sent, operation: job.operation })
        if (
          (result?.result !== 'conflict' && result?.result !== 'replay' && result?.result !== 'applied') ||
          result.note?.id !== id || !hasBody(result.note)
        ) throw new SyntaxError('Invalid sync response')
      } catch (error) {
        this.checkSession()
        const status = refusal(error)
        const failure = status === undefined ? await this.temporaryFailure(error) : undefined
        const latest = await this.get(id)
        const head = latest?.value.queue[0]
        if (!latest || head?.operation !== job.operation) return fresh
        if (failure) {
          const attempts = (head.backoff?.attempts ?? 0) + 1
          head.backoff = {
            failure,
            attempts,
            retryAt: Date.now() + POLL_MS * 2 ** Math.min(attempts - 1, 4),
          }
        } else {
          delete head.backoff
          latest.value.rejection = status
          latest.value.attachmentUnavailable = error instanceof ApiRequestError && error.code === 'note_attachment_unavailable' || undefined
        }
        if (noteDenied(error) && job.intent.kind !== 'create') {
          // A missing folder also returns 404. Hide all content until a
          // separate authorized detail read proves access to this Note.
          await this.store.quarantine(id, job.operation, status)
          return this.restore(id, failures)
        } else await this.store.save(id, latest.revision, latest.value)
        return fresh
      }
      const latest = await this.get(id)
      if (!latest || latest.value.queue[0]?.operation !== job.operation) return fresh
      const row = latest.value
      if (result.result === 'conflict') row.conflict = result.note
      else if (result.result === 'replay' && job.intent.kind === 'create' && result.note.detail.status === 'deleted') {
        // A lost create response is not authority to restore a trashed Note.
        // Keep only the local creation for explicit private copy or discard.
        row.rejection = 409
      } else {
        row.queue.shift()
        // The reviewed head may replace or abandon the draft that later
        // snapshots were based on. Review each dependent intent, including
        // intervening non-body changes, before allowing another push.
        const previous = row.server
        row.server = result.note
        if (previous?.base.stateHash !== result.note.base.stateHash) delete row.bodyReceipt
        if ((job.intent.kind === 'create' || job.intent.kind === 'edit') &&
          (result.result === 'applied' || result.replayAtHead) &&
          stable(job.intent.body) === stable(result.note.detail.content_json)) row.bodyReceipt = job.operation
        if (!row.queue.length) delete row.editedAt
        if (job.intent.kind === 'upload' && result.note.files.some(file => file.id === job.operation)) {
          (row.downloads ??= {})[job.operation] = job.intent.data
        }
        if (row.queue.length && (
          job.reviewed || (job.intent.kind !== 'create' && job.intent.resolve) ||
          (result.result === 'replay' && !result.replayAtHead) ||
          (job.intent.kind === 'edit' && previous?.base.metadata !== result.note.base.metadata) ||
          (job.intent.kind === 'edit' || job.intent.kind === 'create'
            ? !carryBlockIds(job.intent.body, result.note.detail.content_json as OfflineBody, row.queue)
            : stable(previous?.detail.content_json) !== stable(result.note.detail.content_json))
        )) row.conflict = result.note
      }
      await this.store.save(id, latest.revision, row)
      fresh = true
    }
    return fresh
  }
  private async restore(id: string, failures: Map<string, ReadFailure>) {
    const local = await this.store.get<LocalNote>(id)
    if (!local || local.value.conflict !== 'unavailable') return false
    const note = await this.readForSync(id, failures)
    if (!note) return false
    const row = local.value
    if (row.rejection || row.quarantineCleared) {
      row.server = note
      delete row.quarantineCleared
      delete row.conflict
    } else row.conflict = note
    await this.store.save(id, local.revision, row)
    return true
  }
  sync() {
    return this.withSyncLock(async (): Promise<OfflineSyncResult> => {
      let list = await this.inventory()
      let catalog = new Map(list.items.map(item => [item.id, item.base]))
      const work = new Set(catalog.keys())
      const applyRevocations = async () => {
        for (const id of await this.ids()) {
          if (catalog.has(id)) continue
          this.checkSession()
          if (await this.quarantine(id) === 'create') work.add(id)
          else work.delete(id)
        }
      }
      // Apply revocations before any per-folder or per-Note request can fail.
      await applyRevocations()
      if (await this.flushFolders(list.collections)) {
        list = await this.inventory()
        catalog = new Map(list.items.map(item => [item.id, item.base]))
        for (const id of catalog.keys()) work.add(id)
        await applyRevocations()
      }
      const folders = await this.collections()
      await this.store.save('@collections', folders?.revision ?? null, list.collections)
      const failures = new Map<string, ReadFailure>()
      const refreshed = new Set<string>()
      let checked = 0
      this.onProgress?.({ checked, total: work.size })
      for (const id of work) {
        try {
          const local = await this.store.get<LocalNote>(id)
          this.checkSession()
          const row = local?.value
          if (row?.conflict === 'unavailable') {
            if (await this.restore(id, failures)) refreshed.add(id)
          } else if (row?.queue.length) {
            if (await this.flush(id, row.queue.length, failures)) refreshed.add(id)
          } else if (catalog.has(id) && (!hasBody(row?.server) || (row?.server?.detail.status === 'deleted' && !row.server.detail.restore_status) ||
              stable(catalog.get(id)) !== stable(row?.server?.base))) {
            const note = await this.readForSync(id, failures)
            if (note) {
              await this.store.save(id, local?.revision ?? null, {
                ...row, server: note, queue: [], accessEpoch: row?.accessEpoch ?? (row ? undefined : crypto.randomUUID()),
              })
              refreshed.add(id)
            }
          }
        } catch (error) {
          if (!staleRevision(error)) throw error
        } finally {
          this.onProgress?.({ checked: ++checked, total: work.size })
        }
      }
      const pending: string[] = []
      const incomplete = new Set(catalog.keys())
      for (const id of await this.ids()) {
        const row = (await this.store.get<LocalNote>(id))?.value
        this.checkSession()
        if (!row) continue
        if (row.queue.length || (row.conflict && !row.quarantineCleared) || row.rejection) pending.push(id)
        if (row.conflict === 'unavailable' || failures.has(id)) continue
        const note = row.conflict || row.server
        if (hasBody(note) && (refreshed.has(id) || stable(catalog.get(id)) === stable(note?.base)))
          incomplete.delete(id)
      }
      const pendingFolders = (await this.folders())?.value.length ?? 0
      return {
        ready: !pendingFolders && pending.length === 0 && incomplete.size === 0 && failures.size === 0,
        pending,
        incompleteBodies: [...incomplete],
        readFailures: [...failures].map(([id, failure]) => ({ id, failure })),
        pendingFolders,
      }
    })
  }
  private schedule = (delay: number) => {
    if (!this.onError || this.controller.signal.aborted) return
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(async () => {
      this.timer = undefined
      try {
        if (navigator.onLine) {
          const result = await this.sync()
          this.onSync?.(result)
        }
      } catch (error) {
        this.onError?.(error)
      } finally {
        if (this.timer === undefined) this.schedule(POLL_MS)
      }
    }, delay)
  }
  start(onError: (error: unknown) => void, onSync?: (result: OfflineSyncResult) => void,
    onProgress?: (progress: OfflineSyncProgress) => void) {
    if (this.onError) throw new Error('Sync already started')
    this.onError = onError
    this.onSync = onSync
    this.onProgress = onProgress
    window.addEventListener('online', () => this.schedule(0), { signal: this.controller.signal })
    this.schedule(0)
  }
  /**
   * Proves this device can save again, then syncs if the session started it.
   * Offline or signed out no sync follows, and reading alone would succeed on
   * a device that is still full.
   */
  async resume() {
    const check = await this.store.get('@check')
    await this.store.save('@check', check?.revision ?? null, true)
      .catch((error: unknown) => { if (!staleRevision(error)) throw error })
    this.checkSession()
    this.schedule(0)
  }
  close() {
    this.controller.abort()
    window.clearTimeout(this.timer)
    this.store.finish()
  }
}
