import { describe, expect, it } from 'vitest'
import type { RoomMessage, Run } from '../../types/api'
import { cardedRunIds, delegatedLine, delegatedState, delegations, plainLine, withDelegations } from './delegations'

const at = (second: number) => new Date(Date.UTC(2026, 11, 24, 10, 0, second)).toISOString()
const run = (id: string, created: number, extra: Partial<Run> = {}) => ({ id, status: 'running', created_at: at(created), ended_at: null,
  parent_run_id: 'main', delegation_id: `d-${id}`, error_json: null, ...extra }) as Run
const message = (id: string, second: number, extra: Partial<RoomMessage> = {}) => ({ id, role: 'user', content: id, created_at: at(second), metadata_json: {}, run_id: null, ...extra }) as RoomMessage
const byId = (...runs: Run[]) => Object.fromEntries(runs.map(item => [item.id, item]))
const cards = (runs: Record<string, Run>, said: RoomMessage[]) => delegations(cardedRunIds(said, runs, new Set()), runs, said)

describe('delegated work in the conversation', () => {
  it('is one card for what was handed over together, placed after what had been said by then', () => {
    const messages = [message('ask', 0), message('later', 9)]
    const found = cards(byId(run('main', 0, { parent_run_id: null, delegation_id: null }), run('b', 4), run('a', 3)), messages)
    expect(found.map(card => card.runIds)).toEqual([['a', 'b']])
    expect(withDelegations(messages, found).map(item => item.id)).toEqual(['ask', 'delegation:a', 'later'])
  })

  it('starts another card after a message, or once all before had ended', () => {
    const spoken = cards(byId(run('a', 3), run('b', 12)), [message('ask', 0), message('more', 9)])
    expect(spoken.map(card => card.runIds)).toEqual([['a'], ['b']])
    const ended = cards(byId(run('a', 3, { status: 'succeeded', ended_at: at(6) }), run('b', 12)), [message('ask', 0)])
    expect(ended.map(card => card.runIds)).toEqual([['a'], ['b']])
    const overlapping = cards(byId(run('a', 3, { status: 'succeeded', ended_at: at(15) }), run('b', 12)), [message('ask', 0)])
    expect(overlapping.map(card => card.runIds)).toEqual([['a', 'b']])
  })

  it('leaves serial Runs, unread Runs and a discussion to the conversation', () => {
    const runs = byId(run('serial', 1, { delegation_id: null }), run('wave', 2), run('spoken', 3))
    const messages = [message('ask', 0, { metadata_json: { delegated_run_ids: ['unread'] } as RoomMessage['metadata_json'] }),
      message('said', 5, { role: 'assistant', run_id: 'spoken', discussion_id: 'talk' } as Partial<RoomMessage>)]
    expect([...cardedRunIds(messages, runs, new Set(['wave']))]).toEqual([])
  })

  it('says the conclusion, or why there is none', () => {
    const t = (key: string) => key
    expect(plainLine('---\n\n## **Done**: see [the page](x)\nrest')).toBe('Done: see the page')
    expect(delegatedLine(t, run('a', 1, { status: 'succeeded' }), undefined, '- All *good*')).toBe('All good')
    expect(delegatedLine(t, run('a', 1, { status: 'failed', error_json: { error_code: 'run_timeout' } }), undefined, undefined)).toContain('conversation_ui.turn.failure.')
    expect(delegatedState(run('a', 1, { status: 'cancelled' }), undefined)).toBe('stopped')
    expect(delegatedState(run('a', 1, { status: 'waiting_for_review' }), undefined)).toBe('attention')
  })
})
