import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OFFLINE_ATTACHMENT_MAX_BYTES, type OfflineNote, type OfflineNoteRequest } from '@rainver/protocol'
import * as Y from 'yjs'
import { carryBlockIds, editSlots, OfflineNotes } from './engine'
import { notesCollectionsApi } from '../../../api/knowledge'
import { ApiRequestError } from '../../../api/transport'
import type { Entry } from './store'

// The engine tests exercise the scheduler and transport. CAS and durability
// run with the real SQLite worker in the Chromium/PG suite.
vi.mock('./store', () => ({
  NotesStore: class {
    private rows = new Map<string, Entry<unknown>>()
    async get(id: string) { return structuredClone(this.rows.get(id) ?? null) }
    async keys() { return [...this.rows.keys()] }
    async quarantine(id: string) {
      const row = this.rows.get(id) as Entry<{ queue: { intent: { kind: string } }[] }> | undefined
      if (row?.value.queue[0]?.intent.kind === 'create') return 'create'
      throw new Error('Unexpected quarantine in engine test')
    }
    async save(id: string, revision: string | null, value: unknown) {
      if ((this.rows.get(id)?.revision ?? null) !== revision) throw new Error('Stale local revision')
      const next = crypto.randomUUID()
      this.rows.set(id, { revision: next, value: structuredClone(value) })
      return next
    }
    finish() {}
  },
}))

it('derives sparse replacements from the server state including nested block identity', () => {
  const doc = new Y.Doc()
  const block = { type: 'blockquote', attrs: { blockId: 'top' }, content: [{ type: 'paragraph' }] }
  doc.getMap('blocks').set('0', block)
  doc.getMap('blocks').set('1', { type: 'horizontalRule' })
  const state = btoa(String.fromCharCode(...Y.encodeStateAsUpdate(doc)))
  const next = { type: 'paragraph', attrs: { blockId: 'next' } }
  expect(editSlots(state, { type: 'doc', content: [block, next] })).toEqual({ length: 2, slots: { 1: next } })
  expect(editSlots(state, { type: 'doc', content: [block] })).toEqual({ length: 1, slots: {} })
})

it('carries writer-assigned ids across a rename without accepting changed cloud text', () => {
  const sent = { type: 'doc' as const, content: [{ type: 'paragraph' }] }
  const saved = { ...sent, content: [{ type: 'paragraph', attrs: { blockId: 'assigned' } }] }
  const draft = structuredClone(sent)
  const queue = [
    { operation: 'rename', intent: { kind: 'rename' as const, title: 'new' } },
    { operation: 'edit', intent: { kind: 'edit' as const, body: draft } },
  ]
  expect(carryBlockIds(sent, { ...saved, content: [{ ...saved.content[0]!, content: [{ type: 'text', text: 'remote' }] }] }, queue)).toBe(false)
  expect(draft).toEqual(sent)
  expect(carryBlockIds(sent, saved, queue)).toBe(true)
  expect(draft).toEqual(saved)
})

describe('offline sync scheduling and transport', () => {
  const body = { type: 'doc' as const, content: [{ type: 'paragraph' }] }
  const inventory = { result: 'list', items: [], collections: [] }
  const response = (result: object) => new Response(JSON.stringify(result))
  const snapshot = (id: string): OfflineNote => ({
    id, base: { version: 1, generation: crypto.randomUUID(), metadata: 'a'.repeat(64), stateHash: 'b'.repeat(64) },
    detail: { content_json: body }, state: '', favorite: false, folders: {}, files: [],
  })
  let engine: OfflineNotes

  beforeEach(() => {
    vi.stubGlobal('navigator', { onLine: true, locks: {
      request: (_name: string, _options: unknown, run: () => unknown) => run(),
    } })
    engine = new OfflineNotes({ instance: 'test', account: crypto.randomUUID(), space: crypto.randomUUID() })
  })
  afterEach(() => {
    engine.close()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('offers a recovered body before a recovered title, whatever order the keys are in', async () => {
    const store = (engine as unknown as { store: { save: (key: string, revision: null, value: unknown) => Promise<string> } }).store
    await store.save('@draft:note:a', null, { note: 'note', title: 'Kept title' })
    await store.save('@draft:note:b', null, { note: 'note', body })
    expect((await engine.recoveries('note')).map(draft => draft.key)).toEqual(['@draft:note:b', '@draft:note:a'])
  })

  it('proves the store can save on resume, syncing only when the session and network allow it', async () => {
    vi.useFakeTimers()
    const fetched = vi.fn(async () => response(inventory))
    vi.stubGlobal('fetch', fetched)
    const save = vi.spyOn((engine as unknown as { store: { save: (key: string) => Promise<string> } }).store, 'save')
    // Signed out: no sync was started, so the store is all there is to check.
    await engine.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(save).toHaveBeenCalledTimes(1)
    expect(await engine.ids()).toEqual([])
    expect(await engine.hasPending()).toBe(false)
    expect(fetched).not.toHaveBeenCalled()
    save.mockRejectedValueOnce(new Error('device full'))
    await expect(engine.resume()).rejects.toThrow('device full')
    // Another tab checking at the same moment proves the same thing.
    save.mockRejectedValueOnce(new Error('Stale local revision'))
    await engine.resume()

    engine.start(error => { throw error })
    await vi.advanceTimersByTimeAsync(0)
    const synced = fetched.mock.calls.length
    expect(synced).toBeGreaterThan(0)
    await engine.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetched.mock.calls.length).toBeGreaterThan(synced)
  })

  it.each([['note_body_invalid', undefined], ['note_attachment_unavailable', true]])(
    'replaces an offline edit rejected as %s with corrected content on the same base', async (code, unavailable) => {
    const note = snapshot(crypto.randomUUID())
    const state = new Y.Doc()
    state.getMap('blocks').set('0', body.content[0])
    note.state = btoa(String.fromCharCode(...Y.encodeStateAsUpdate(state)))
    const invalidBody = { ...body, content: [{ type: 'blockMath', attrs: { latex: 'x'.repeat(4001) } }] }
    const fixedBody = { ...body, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Fixed' }] }] }
    const pushes: Extract<OfflineNoteRequest, { action: 'push' }>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const input: OfflineNoteRequest = JSON.parse(String(init.body))
      if (input.action === 'list') return response({ ...inventory, items: [{ id: note.id, base: note.base }] })
      if (input.action === 'read') return response({ result: 'read', note })
      if (input.action !== 'push') throw new Error('Unexpected request')
      pushes.push(input)
      if (pushes.length === 1) return new Response(JSON.stringify({ code, detail: 'Cannot save this document' }), { status: 422 })
      return response({ result: 'applied', note: { ...note, base: { ...note.base, version: 2 },
        detail: { content_json: fixedBody } } })
    }))
    await engine.sync()
    await engine.enqueue(note.id, (await engine.get(note.id))!.revision, { kind: 'edit', body: invalidBody })
    await engine.sync()
    const rejected = (await engine.get(note.id))!
    expect(rejected.value.rejection).toBe(422)
    expect(rejected.value.attachmentUnavailable).toBe(unavailable)
    await engine.sync()
    expect(pushes).toHaveLength(1)
    await engine.retry(note.id, rejected.revision, { kind: 'edit', body: fixedBody })
    await engine.sync()
    expect(pushes).toHaveLength(2)
    expect(pushes[1]?.operation).not.toBe(pushes[0]?.operation)
    expect(pushes[1]?.change).toMatchObject({ base: note.base, slots: { '0': fixedBody.content[0] } })
    expect((await engine.get(note.id))?.value.attachmentUnavailable).toBeUndefined()
  })

  it('holds an attempted placement when the folder disappears and only retries the frozen request on demand', async () => {
    vi.useFakeTimers()
    const note = snapshot(crypto.randomUUID())
    const folder = crypto.randomUUID()
    const pushes: OfflineNoteRequest[] = []
    let present = true
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const input: OfflineNoteRequest = JSON.parse(String(init.body))
      if (input.action === 'list') return response({ ...inventory, items: [{ id: note.id, base: note.base }],
        collections: present ? [{ id: folder }] : [] })
      if (input.action === 'read') return response({ result: 'read', note })
      if (input.action !== 'push') throw new Error('Unexpected request')
      pushes.push(input)
      if (pushes.length === 1) throw new TypeError('Response lost')
      return response({ result: 'replay', replayAtHead: true, note })
    }))
    await engine.sync()
    await engine.enqueue(note.id, (await engine.get(note.id))!.revision, { kind: 'place', folder })
    await engine.sync()
    present = false
    vi.setSystemTime(Date.now() + 60_000)
    await engine.sync()
    await engine.sync()
    expect(pushes).toHaveLength(1)
    const held = (await engine.get(note.id))!
    expect(held.value.queue[0]?.backoff?.failure.kind).toBe('folderMissing')
    await engine.retryTransient(note.id, held.revision)
    expect((await engine.sync()).ready).toBe(true)
    expect(pushes).toEqual([pushes[0], pushes[0]])
  })

  it('keeps the 300 ms timer installed by a draft during the active poll', async () => {
    vi.useFakeTimers()
    const note = snapshot(crypto.randomUUID())
    const draft = snapshot(crypto.randomUUID())
    let finishRead!: (value: Response) => void
    const read = new Promise<Response>(resolve => { finishRead = resolve })
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ ...inventory, items: [{ id: note.id, base: null }] }))
      .mockReturnValueOnce(read)
      .mockResolvedValueOnce(response({ ...inventory, items: [{ id: note.id, base: note.base }] }))
      .mockResolvedValueOnce(response({ result: 'applied', note: draft }))
    vi.stubGlobal('fetch', fetch)
    const progress = vi.fn()
    engine.start(vi.fn(), progress)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(2)
    await engine.enqueue(draft.id, null, { kind: 'create', body, title: 'while polling' })
    finishRead(response({ result: 'read', note }))
    await vi.advanceTimersByTimeAsync(299)
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ ready: false }))
    expect(fetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('gives a maximum-size upload more time and lets later Notes send after its timeout', async () => {
    const blocked = crypto.randomUUID(), healthy = crypto.randomUUID()
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const note = snapshot(blocked)
    const order: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const input: OfflineNoteRequest = JSON.parse(String(init.body))
      if (input.action === 'list') return response({ ...inventory, items: [{ id: blocked, base: note.base }] })
      if (input.action === 'read') return response({ result: 'read', note })
      if (input.action !== 'push') throw new Error('Unexpected request')
      order.push(input.note)
      if (input.note === blocked) throw new DOMException('Timed out', 'TimeoutError')
      return response({ result: 'applied', note: { ...note, id: healthy } })
    }))
    expect((await engine.sync()).ready).toBe(true)
    const revision = (await engine.get(blocked))!.revision
    const data = 'A'.repeat(OFFLINE_ATTACHMENT_MAX_BYTES * 4 / 3)
    await engine.enqueue(blocked, revision, { kind: 'upload', filename: 'max.bin', data })
    await engine.enqueue(healthy, null, { kind: 'create', title: 'healthy', body })
    timeout.mockClear()
    const result = await engine.sync()
    expect(order).toEqual([blocked, healthy])
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([45_000, 173_000, 45_000, 45_000])
    expect(result.pending).toEqual([blocked])
    const held = (await engine.get(blocked))!.value
    expect(held.queue[0]?.backoff?.failure.kind).toBe('timeout')
    expect(held.queue[0]?.sent).toMatchObject({ kind: 'upload', filename: 'max.bin' })
  })

  it.each([404, 409, 503, 'timeout'] as const)('isolates a folder failure (%s) from other folders and notes', async status => {
    const bad = crypto.randomUUID(), child = crypto.randomUUID(), good = crypto.randomUUID(), note = crypto.randomUUID()
    const send = vi.spyOn(notesCollectionsApi.operations, 'create').mockImplementation(async body => {
      if (body.id === bad) throw status === 'timeout' ? new DOMException('Timed out', 'TimeoutError') :
        new ApiRequestError('Folder refused', status)
      return { id: body.id!, space_id: 'space', project_ids: [], deleted: false }
    })
    const accepted = snapshot(note)
    let applied = false
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const input: OfflineNoteRequest = JSON.parse(String(init.body))
      if (input.action === 'list') return response({ ...inventory, items: applied ? [{ id: note, base: accepted.base }] : [] })
      applied = true
      return response({ result: 'applied', note: accepted })
    }))
    await engine.enqueueFolder({ kind: 'create', folder: { id: bad, name: 'blocked' } })
    await engine.enqueueFolder({ kind: 'create', folder: { id: child, name: 'child', parent_id: bad } })
    await engine.enqueueFolder({ kind: 'create', folder: { id: good, name: 'independent' } })
    await engine.enqueue(note, null, { kind: 'create', title: 'independent note', body })
    const first = await engine.sync()
    expect(first.pendingFolders).toBe(2)
    expect(first.pending).toEqual([])
    await engine.sync()
    await engine.sync()
    expect(send.mock.calls.map(([data]) => data.id)).toEqual([bad, good])
    const { queue } = await engine.folderReview()
    expect(queue?.value[0]).toMatchObject(status === 404 || status === 409 ? { failure: status } :
      { backoff: { attempts: 1 } })
  })

  it('stops a pass if the inventory also fails after a push transport error', async () => {
    const first = crypto.randomUUID(), next = crypto.randomUUID()
    await engine.enqueue(first, null, { kind: 'create', title: 'first', body })
    await engine.enqueue(next, null, { kind: 'create', title: 'next', body })
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(inventory))
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
    vi.stubGlobal('fetch', fetch)
    await expect(engine.sync()).rejects.toThrow('Network unavailable')
    expect(fetch).toHaveBeenCalledTimes(3)
    const held = (await engine.get(first))!.value.queue[0]
    expect(held?.sent).toMatchObject({ kind: 'create', title: 'first' })
    expect(held?.backoff).toBeUndefined()
    expect((await engine.get(next))!.value.queue[0]?.sent).toBeUndefined()
  })
})
