import { describe, expect, it } from 'vitest'
import type { AgentAttentionReadState, AgentAttentionReason, AgentWorkItem, ConversationStatus } from '@rainver/protocol'
import { page, work, workRun } from './fixtures.test-support'
import { asksIn, pageConversations } from './pageConversations'

const reply = (id: string, session: string, unread = true): AgentAttentionReadState => ({ subject: { kind: 'message', schema_version: 1, message_id: id, revision: `${id}-v1` },
  unread, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: session })
/** A work whose replies the server attributes to conversations. */
const holding = (kind: 'session' | 'task', id: string, reads: AgentAttentionReadState[], overrides: Partial<AgentWorkItem> = {}) => work({ identity: { kind, source_id: id }, work_key: `${kind}:${id}`,
  runs: [], group: 'idle', read_states: reads, unread: reads.some(read => read.unread), unread_session_ids: [...new Set(reads.flatMap(read => read.unread ? [read.conversation_session_id!] : []))], ...overrides })
const status = (session: string, change: Partial<ConversationStatus> = {}): ConversationStatus => ({ space_id: 'space-b', session_id: session, activity: null, needs_you: false, unread: false, ...change })
const nothing = () => undefined
const said = (...args: Parameters<typeof pageConversations>) => { const { statuses } = pageConversations(...args); return Object.fromEntries(statuses.map(({ session_id, activity, needs_you, unread, unread_states }) =>
  [session_id, [activity, needs_you && 'needs you', unread && `unread ${(unread_states ?? []).map(read => read.subject.kind === 'message' ? read.subject.message_id : read.subject.kind).join('+') || '?'}`].filter(Boolean).join(', ')])) }
const question = (session: string, person = 'user'): AgentAttentionReason => ({ kind: 'awaiting_answer', responsible: { kind: 'user', id: person, display_name: null }, message_id: `q-${session}`, session_id: session, agent_id: 'agent-b' })

it('takes the statuses a page brings with it, for every conversation its works name', () => {
  const answered = status('b', { unread: true, unread_states: [reply('m', 'b')] })
  const told = pageConversations(page([holding('session', 'a', []), holding('task', 't', [reply('m', 'b')])], { conversations: [answered] }), [], nothing)
  // `a` is named and has nothing to show, which is an answer as well.
  expect(told).toEqual({ keys: ['space-b:a', 'space-b:b'], statuses: [answered], complete: true })
})

describe('a page from a server that says nothing of conversations', () => {
  it('lets the conversation’s own work speak for its activity, and every work for its own replies', () => {
    const own = holding('session', 'a', [reply('mine', 'a')], { runs: [workRun({ status: 'running' })], group: 'working' })
    const task = holding('task', 't', [reply('task', 'a'), reply('other', 'b')])
    expect(said(page([own, task]), [], nothing)).toEqual({ a: 'executing, unread mine+task', b: 'unread other' })
    expect(pageConversations(page([own]), [], nothing).complete).toBe(false)
  })

  it('ends what its own works said before and no longer say, and leaves what somebody else’s work said', () => {
    const before = [holding('task', 't', [reply('task', 'a')])], after = page([holding('task', 't', [reply('task', 'a', false)])])
    const known = (...ids: string[]) => () => status('a', { unread: true, unread_states: ids.map(id => reply(id, 'a')) })
    expect(said(after, before, known('task'))).toEqual({})
    expect(said(after, before, known('task', 'other'))).toEqual({ a: 'unread other' })
    // Activity is the conversation's own to say.
    expect(said(after, before, () => status('a', { activity: 'waiting', unread: true, unread_states: [reply('task', 'a')] }))).toEqual({ a: 'waiting' })
  })

  it('says nothing for a work that may only have moved to a later page', () => {
    const before = [holding('task', 't', [reply('task', 'a')])], known = () => status('a', { unread: true, unread_states: [reply('task', 'a')] })
    expect(pageConversations(page([], { next_cursor: 'more' }), before, known)).toEqual({ keys: [], statuses: [], complete: false })
    expect(pageConversations(page([]), before, known)).toEqual({ keys: ['space-b:a'], statuses: [], complete: false })
  })

  it('names no version where one may be missing', () => {
    expect(said(page([holding('session', 'a', [reply('m', 'a')], { runs_next_cursor: 'older' })]), [], nothing)).toEqual({ a: 'unread ?' })
    // Known to be unread without a version, and nothing here held it: it is still unread.
    expect(said(page([holding('session', 'a', [])]), [], () => status('a', { unread: true, unread_states: [] }))).toEqual({ a: 'unread ?' })
  })
})

it('counts only what this viewer owes an answer to, in the conversation that asks', () => {
  const task = holding('task', 't', [], { group: 'needs_you', reasons: [question('a'), question('b', 'someone')] })
  expect([asksIn(task, 'a', 'user'), asksIn(task, 'b', 'user')]).toEqual([true, false])
  expect(said(page([task]), [], nothing, 'user')).toEqual({ a: 'needs you' })
  // A decision that names no conversation is the work's own.
  const own = holding('session', 'c', [], { group: 'needs_you' })
  expect([asksIn(own, 'c', 'user'), asksIn(own, 'a', 'user'), asksIn({ ...own, group: 'working' }, 'c', 'user')]).toEqual([true, false, false])
})
