import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DRAFT_SETUP_REPLAY_WINDOW_MS, confirmDraftSetupCreated, draftSetupKey, forgetDraftSetupKey } from './draftSetupKey'

const PREFIX = 'rainver:room-draft-setup:'
const request = { space_id: 'space-1', room_id: 'room-1', reuse_open_draft: false }
const T0 = Date.UTC(2026, 11, 1)
const keyOf = (attempt: ReturnType<typeof draftSetupKey>) => 'key' in attempt ? attempt.key : null
// The store's memory outlives a test, so each test names its own drafts.
let draft = 0
const nextDraft = () => `user-1:room-1:draft-${++draft}`

beforeEach(() => sessionStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe('draft setup key', () => {
  it('replays the same request from the same draft under its key for the whole replay window, and never past it', () => {
    const id = nextDraft()
    const first = keyOf(draftSetupKey(id, request, T0))
    expect(first).toEqual(expect.any(String))
    // A retry (the receipt was lost, or the command failed for the moment) asks under the same key until the server may have dropped its record.
    expect(keyOf(draftSetupKey(id, request, T0 + 1))).toBe(first)
    expect(keyOf(draftSetupKey(id, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS - 1))).toBe(first)
    // Retries never move the window: it runs from the first request.
    expect(draftSetupKey(id, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS)).toEqual({ expired: true })
    // Still expired, and no new key is handed out for that request on its own.
    expect(draftSetupKey(id, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS + 60_000)).toEqual({ expired: true })
    // The window is within the server's seven-day retention of finished operation records.
    expect(DRAFT_SETUP_REPLAY_WINDOW_MS).toBeLessThan(7 * 24 * 60 * 60 * 1000)
  })

  it('marks every later ask under a key as a replay, whose outcome the earlier request left unknown, and a new key as none', () => {
    const id = nextDraft()
    const first = draftSetupKey(id, request, T0)
    expect(first).not.toHaveProperty('replay')
    expect(draftSetupKey(id, request, T0 + 1)).toEqual({ key: keyOf(first), replay: true })
    forgetDraftSetupKey(id)
    expect(draftSetupKey(id, request, T0 + 2)).not.toHaveProperty('replay')
  })

  it('treats a key whose first request time is unknown, or ahead of the clock, as possibly expired', () => {
    const legacy = nextDraft()
    sessionStorage.setItem(PREFIX + legacy, JSON.stringify({ fingerprint: JSON.stringify(request), key: 'legacy-key' }))
    expect(draftSetupKey(legacy, request, T0)).toEqual({ expired: true })

    const moved = nextDraft()
    draftSetupKey(moved, request, T0)
    expect(draftSetupKey(moved, request, T0 - 1)).toEqual({ expired: true })
  })

  it('asks anew only once the draft is forgotten, and keeps other drafts and other requests on keys of their own', () => {
    const id = nextDraft()
    const first = keyOf(draftSetupKey(id, request, T0))
    const other = nextDraft()
    const otherKey = keyOf(draftSetupKey(other, request, T0))
    expect(otherKey).not.toBe(first)
    // The same draft in another Space is another request.
    const elsewhere = keyOf(draftSetupKey(id, { ...request, space_id: 'space-2' }, T0 + 1))
    expect(elsewhere).not.toBe(first)

    expect(draftSetupKey(other, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS)).toEqual({ expired: true })
    forgetDraftSetupKey(other)
    const anew = keyOf(draftSetupKey(other, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS))
    expect(anew).toEqual(expect.any(String))
    expect(anew).not.toBe(otherKey)
    expect(keyOf(draftSetupKey(other, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS + 1))).toBe(anew)
  })

  it('answers a confirmed setup with its conversation for good, until the draft is forgotten, and never with an older key’s', () => {
    const id = nextDraft()
    const created = { space_id: 'space-1', room_id: 'room-1', session_id: 'conv-1' }
    const first = keyOf(draftSetupKey(id, request, T0))!
    confirmDraftSetupCreated(id, first, created)
    // Only a read follows, so the replay window no longer applies.
    expect(draftSetupKey(id, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS * 2)).toEqual({ key: first, created })
    // Another request from the draft is its own.
    expect(draftSetupKey(id, { ...request, space_id: 'space-2' }, T0)).not.toHaveProperty('created')

    // Set up anew: an answer to the earlier key arriving late is not this setup's.
    forgetDraftSetupKey(id)
    const anew = keyOf(draftSetupKey(id, request, T0))!
    confirmDraftSetupCreated(id, first, created)
    expect(draftSetupKey(id, request, T0)).toEqual({ key: anew, replay: true })
  })

  it('keeps reusing the key held in memory when storage refuses the write but still reads, never an older stored one', () => {
    const id = nextDraft()
    // An earlier, different request from this draft is in storage.
    const earlier = keyOf(draftSetupKey(id, { ...request, space_id: 'space-0' }, T0))
    // Storage is full: writes and removals fail, reads still answer with that earlier record.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    expect(JSON.parse(sessionStorage.getItem(PREFIX + id)!).key).toBe(earlier)

    const key = keyOf(draftSetupKey(id, request, T0 + 1))
    expect(key).not.toBe(earlier)
    expect(keyOf(draftSetupKey(id, request, T0 + 2))).toBe(key)
    expect(keyOf(draftSetupKey(id, request, T0 + DRAFT_SETUP_REPLAY_WINDOW_MS))).toBe(key)
    expect(draftSetupKey(id, request, T0 + 1 + DRAFT_SETUP_REPLAY_WINDOW_MS)).toEqual({ expired: true })
    // The earlier request is not answered by its stored key either: memory holds the draft's newest record.
    expect(keyOf(draftSetupKey(id, { ...request, space_id: 'space-0' }, T0 + 3))).not.toBe(earlier)

    // Forgotten while storage still refuses: the stored record does not come back.
    forgetDraftSetupKey(id)
    const anew = keyOf(draftSetupKey(id, { ...request, space_id: 'space-0' }, T0 + 4))
    expect(anew).not.toBe(earlier)

    // Once storage takes writes again, it holds the draft's record and memory no longer answers for it.
    vi.restoreAllMocks()
    const stored = keyOf(draftSetupKey(id, request, T0 + 5))
    expect(JSON.parse(sessionStorage.getItem(PREFIX + id)!)).toEqual({ fingerprint: JSON.stringify(request), key: stored, at: T0 + 5 })
    expect(keyOf(draftSetupKey(id, request, T0 + 6))).toBe(stored)
  })

  it('keeps the key in memory when storage is unavailable altogether', () => {
    const id = nextDraft()
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    const key = keyOf(draftSetupKey(id, request, T0))
    expect(keyOf(draftSetupKey(id, request, T0 + 1))).toBe(key)
  })
})
