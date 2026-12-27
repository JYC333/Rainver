import { describe, expect, it } from 'vitest'
import type { AgentAttentionReadState, ConversationStatus } from '@rainver/protocol'
import { work } from './fixtures.test-support'
import { nextOrder } from './localActivity'
import { ReadingReceipts } from './readingReceipts'

const reply = (id: string, change: Partial<AgentAttentionReadState> = {}, revision = 'v1'): AgentAttentionReadState => ({ subject: { kind: 'message', schema_version: 1, message_id: id, revision },
  unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: 'a', ...change })
const read = (id: string, version = 1, revision = 'v1') => reply(id, { unread: false, state_version: version, read_at: '2026-10-21T12:00:00Z' }, revision)
const chat = (...reads: AgentAttentionReadState[]) => work({ space_id: 'space', identity: { kind: 'session', source_id: 'a' }, read_states: reads, unread: true, unread_session_ids: ['a'] })
const status = (...reads: AgentAttentionReadState[]): ConversationStatus => ({ space_id: 'space', session_id: 'a', activity: null, needs_you: false, unread: true, unread_states: reads })

it('settles one exact version wherever it appears, and nothing else', () => {
  const receipts = new ReadingReceipts()
  expect(receipts.hold('space', [read('m1')])).toEqual(['space:a'])
  const both = receipts.settle(chat(reply('m1'), reply('m2')))
  expect(both.read_states.map(state => state.unread)).toEqual([false, true])
  expect([both.unread, both.unread_session_ids]).toEqual([true, ['a']])
  const all = receipts.settle(chat(reply('m1')))
  expect([all.unread, all.unread_session_ids]).toEqual([false, []])
  // The same reply rewritten, and the same reply in another Space, were not read.
  for (const item of [chat(reply('m1', {}, 'v2')), { ...chat(reply('m1')), space_id: 'other' }]) expect(receipts.settle(item)).toBe(item)
  expect([status(reply('m1')), status(reply('m1'), reply('m2')), status(reply('m1', {}, 'v2'))].map(now => receipts.isUnread('space:a', now, 0))).toEqual([false, true, true])
})

it('keeps the server’s order of two decisions about one version, whichever arrives last', () => {
  const receipts = new ReadingReceipts()
  receipts.hold('space', [reply('m1', { state_version: 3, manual_unread: true })])
  receipts.hold('space', [read('m1', 2)])
  expect(receipts.settle(chat(reply('m1'))).unread).toBe(true)
  // A page the server wrote after either says so itself.
  const later = chat(read('m1', 4))
  expect(receipts.settle(later)).toBe(later)
})

it('knows a version marked unread after its conversation was last read', () => {
  const receipts = new ReadingReceipts(), before = nextOrder()
  receipts.hold('space', [reply('m1', { state_version: 2, manual_unread: true })])
  expect(receipts.isUnread('space:a', null, before)).toBe(true)
  // An answer asked for since has either included it or was overtaken by another decision.
  expect(receipts.isUnread('space:a', null, nextOrder())).toBe(false)
  receipts.hold('space', [read('m1', 3)])
  expect(receipts.isUnread('space:a', null, before)).toBe(false)
})

describe('what cannot be proved stays unread', () => {
  it('a conversation whose unread versions nobody named', () => {
    const receipts = new ReadingReceipts()
    receipts.hold('space', [read('m1')])
    expect(receipts.isUnread('space:a', { ...status(), unread_states: undefined }, 0)).toBe(true)
    expect(receipts.isUnread('space:a', status(), 0)).toBe(true)
  })
  it('a work with more Runs than its page lists', () => {
    const receipts = new ReadingReceipts()
    receipts.hold('space', [read('m1')])
    expect(receipts.settle({ ...chat(reply('m1')), runs_next_cursor: 'older' })).toMatchObject({ unread: true, unread_session_ids: ['a'] })
  })
})

it('places a version in the conversation that displayed it when the server names none, and lets go of the oldest', () => {
  const receipts = new ReadingReceipts()
  expect(receipts.hold('space', [{ ...read('m1'), conversation_session_id: undefined }], 'b')).toEqual(['space:b'])
  receipts.hold('space', Array.from({ length: 1000 }, (_, index) => read(`n${index}`)))
  const first = chat(reply('m1'))
  expect(receipts.settle(first)).toBe(first)
  expect(receipts.settle(chat(reply('n0'))).unread).toBe(false)
  receipts.clear()
  expect(receipts.settle(chat(reply('n0'))).unread).toBe(true)
})
