import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COMMENT_DRAFT_MAX_AGE_MS, COMMENT_DRAFT_MAX_DOCUMENTS, __clearCommentDraftsForTests, __commentDraftCountForTests,
  beginCommentSend, commentDraftsVersion, commentSending, finishCommentSend, readCommentDrafts, retainCommentDrafts, subscribeCommentDrafts, writeCommentDraft,
} from '../commentDrafts'
import { clearSessionResidue } from '../../../lib/sessionResidue'

const scope = (documentId = 'doc-1') => ({ userId: 'user-1', spaceId: 'space-1', documentType: 'source_item', documentId })

it('drops revoked sends even without a stored draft and leaves another user’s claims intact', () => {
  const first = scope()
  const second = { ...first, userId: 'user-2' }
  const revoked = beginCommentSend(first, 'revoked', 'First account draft')!
  const stillReadable = beginCommentSend(first, 'kept', 'Still readable')!
  const other = beginCommentSend(second, 'revoked', 'Second account draft')!
  retainCommentDrafts(first, ['kept'])
  expect(commentSending(first, 'revoked')).toBe(false)
  expect(finishCommentSend(revoked, true)).toBe(false)
  expect(finishCommentSend(stillReadable, true)).toBe(true)
  expect(finishCommentSend(other, true)).toBe(true)
  expect(beginCommentSend(first, 'revoked', 'Authorized again')).not.toBeNull()
})

it('isolates both draft text and an in-flight send between users reading the same annotation', () => {
  const first = scope()
  const second = { ...first, userId: 'user-2' }
  writeCommentDraft(first, 'ann-1', 'First account draft')
  const send = beginCommentSend(first, 'ann-1', 'First account draft')!
  expect(readCommentDrafts(second)).toEqual({})
  expect(commentSending(second, 'ann-1')).toBe(false)
  writeCommentDraft(second, 'ann-1', 'Second account draft')
  expect(beginCommentSend(second, 'ann-1', 'Second account draft')).not.toBeNull()
  expect(finishCommentSend(send, true)).toBe(true)
  expect(readCommentDrafts(first)).toEqual({})
  expect(readCommentDrafts(second)).toEqual({ 'ann-1': 'Second account draft' })
  expect(commentSending(second, 'ann-1')).toBe(true)
})

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-10-29T00:00:00Z') })
  __clearCommentDraftsForTests()
})
afterEach(() => { vi.useRealTimers() })

describe('comment draft expiry', () => {
  it('keeps a draft through 24 hours and removes it right after, telling subscribers', () => {
    const listener = vi.fn()
    const stop = subscribeCommentDrafts(listener)
    writeCommentDraft(scope(), 'ann-1', 'Expiring text')
    listener.mockClear()
    vi.advanceTimersByTime(COMMENT_DRAFT_MAX_AGE_MS)
    expect(readCommentDrafts(scope())).toEqual({ 'ann-1': 'Expiring text' })
    vi.advanceTimersByTime(2)
    expect(listener).toHaveBeenCalled()
    expect(readCommentDrafts(scope())).toEqual({})
    expect(__commentDraftCountForTests()).toBe(0)
    stop()
  })

  it('reads an expired draft as gone without modifying the store, and a returning tab sweeps it', () => {
    writeCommentDraft(scope(), 'ann-1', 'Idle text')
    const before = commentDraftsVersion()
    // A sleeping tab: the clock moves on but the timer has not run.
    vi.setSystemTime(Date.now() + COMMENT_DRAFT_MAX_AGE_MS + 1000)
    expect(readCommentDrafts(scope())).toEqual({})
    expect(__commentDraftCountForTests()).toBe(1)
    expect(commentDraftsVersion()).toBe(before)
    window.dispatchEvent(new Event('focus'))
    expect(__commentDraftCountForTests()).toBe(0)
    expect(commentDraftsVersion()).toBeGreaterThan(before)
  })

  it('only notifies on a blank write if it clears a draft or prunes expired work', () => {
    writeCommentDraft(scope(), 'old', 'Old draft')
    const before = commentDraftsVersion()
    writeCommentDraft(scope(), 'missing', '  ')
    expect(commentDraftsVersion()).toBe(before)

    vi.setSystemTime(Date.now() + COMMENT_DRAFT_MAX_AGE_MS + 1)
    writeCommentDraft(scope(), 'missing', '  ')
    expect(commentDraftsVersion()).toBe(before + 1)
    expect(__commentDraftCountForTests()).toBe(0)

    writeCommentDraft(scope(), 'live', 'Live draft')
    const beforeClearing = commentDraftsVersion()
    writeCommentDraft(scope(), 'live', '  ')
    expect(commentDraftsVersion()).toBe(beforeClearing + 1)
    expect(readCommentDrafts(scope())).toEqual({})
  })

  it('asks before unload only while a live draft exists', () => {
    const unload = () => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented }
    expect(unload()).toBe(false)
    writeCommentDraft(scope(), 'ann-1', 'Unsent')
    expect(unload()).toBe(true)
    vi.setSystemTime(Date.now() + COMMENT_DRAFT_MAX_AGE_MS + 1000)
    expect(unload()).toBe(false)
  })

  it(`keeps at most ${COMMENT_DRAFT_MAX_DOCUMENTS} documents, dropping the least recently written and notifying`, () => {
    for (let index = 0; index < COMMENT_DRAFT_MAX_DOCUMENTS; index += 1) {
      writeCommentDraft(scope(`doc-${index}`), 'ann', `Draft ${index}`)
      vi.advanceTimersByTime(1000)
    }
    writeCommentDraft(scope('doc-0'), 'ann-new', 'New annotation draft')
    vi.advanceTimersByTime(1000)
    writeCommentDraft(scope('doc-1'), 'ann', 'Edited draft')
    vi.advanceTimersByTime(1000)
    const listener = vi.fn()
    const stop = subscribeCommentDrafts(listener)
    writeCommentDraft(scope('doc-new'), 'ann', 'One too many')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(readCommentDrafts(scope('doc-2'))).toEqual({})
    expect(readCommentDrafts(scope('doc-1'))).toEqual({ ann: 'Edited draft' })
    expect(readCommentDrafts(scope('doc-0'))).toEqual({ ann: 'Draft 0', 'ann-new': 'New annotation draft' })
    expect(readCommentDrafts(scope('doc-new'))).toEqual({ ann: 'One too many' })
    // One surviving document contains two drafts.
    expect(__commentDraftCountForTests()).toBe(COMMENT_DRAFT_MAX_DOCUMENTS + 1)
    stop()
  })
})

describe('comment send ownership', () => {
  it('allows one send per annotation at a time and clears only the text that was sent', () => {
    writeCommentDraft(scope(), 'ann-1', 'First version')
    const claim = beginCommentSend(scope(), 'ann-1', 'First version')!
    expect(beginCommentSend(scope(), 'ann-1', 'First version')).toBeNull()
    expect(commentSending(scope(), 'ann-1')).toBe(true)
    writeCommentDraft(scope(), 'ann-1', 'First version, edited while sending')
    expect(finishCommentSend(claim, true)).toBe(true)
    expect(commentSending(scope(), 'ann-1')).toBe(false)
    expect(readCommentDrafts(scope())).toEqual({ 'ann-1': 'First version, edited while sending' })
  })

  it('clears only the matching annotation after a successful send', () => {
    writeCommentDraft(scope(), 'ann-1', ' Sent text ')
    writeCommentDraft(scope(), 'ann-2', 'Other draft')
    const claim = beginCommentSend(scope(), 'ann-1', 'Sent text')!
    expect(finishCommentSend(claim, true)).toBe(true)
    expect(readCommentDrafts(scope())).toEqual({ 'ann-2': 'Other draft' })
  })

  it('keeps the draft for a retry when the send fails', () => {
    writeCommentDraft(scope(), 'ann-1', 'Retry me')
    const claim = beginCommentSend(scope(), 'ann-1', 'Retry me')!
    finishCommentSend(claim, false)
    expect(readCommentDrafts(scope())).toEqual({ 'ann-1': 'Retry me' })
    expect(beginCommentSend(scope(), 'ann-1', 'Retry me')).not.toBeNull()
  })

  it('ignores a reply from an earlier session: it cannot clear or block the next person’s draft', () => {
    writeCommentDraft(scope(), 'ann-1', 'Same words')
    const claim = beginCommentSend(scope(), 'ann-1', 'Same words')!
    clearSessionResidue()
    expect(commentSending(scope(), 'ann-1')).toBe(false)
    writeCommentDraft(scope(), 'ann-1', 'Same words')
    expect(finishCommentSend(claim, true)).toBe(false)
    expect(readCommentDrafts(scope())).toEqual({ 'ann-1': 'Same words' })
  })
})
