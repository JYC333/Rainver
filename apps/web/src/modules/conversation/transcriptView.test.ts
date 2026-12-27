// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { RoomDiscussion, RoomMessage, Run, RunTurn, TurnPart } from '../../types/api'
import { run, turn } from '../agent_work/fixtures.test-support'
import { cloneNumbers } from './roomTimeline'
import { readTranscript, sameRow, type TranscriptFacts, type TranscriptRow, type TranscriptView } from './transcriptView'

const message = (id: string, minute: number, more: Partial<RoomMessage> = {}): RoomMessage => ({
  id, space_id: 'space', session_id: 'c1', user_id: 'me', role: 'user', content: `Text of ${id}`, metadata_json: {},
  created_at: new Date(Date.UTC(2026, 10, 25, 9, minute)).toISOString(), ...more,
})
const reply = (id: string, minute: number, runId: string, more: Partial<RoomMessage> = {}) =>
  message(id, minute, { role: 'assistant', user_id: null, sender_agent_id: 'writer', run_id: runId, metadata_json: { status: 'succeeded' }, ...more })
const said = (text: string): TurnPart => ({ type: 'text', index: 0, text })
const streaming = (text: string): RunTurn => turn({ run_id: 'live', state: 'working', parts: [said(text)] })

/** Two finished requests and one whose reply is being written. */
function facts(): TranscriptFacts {
  return {
    messages: [
      message('ask-1', 0, { run_id: 'done-1' }), reply('answer-1', 1, 'done-1'),
      message('ask-2', 2, { run_id: 'done-2' }), reply('answer-2', 3, 'done-2', { sender_agent_id: 'checker' }),
      message('ask-3', 4, { run_id: 'live' }),
    ],
    runs: Object.fromEntries([
      run({ id: 'done-1', agent_id: 'writer' }), run({ id: 'done-2', agent_id: 'checker' }), run({ id: 'live', agent_id: 'writer', status: 'running' }),
    ].map(item => [item.id, item])),
    turns: { 'done-1': turn({ run_id: 'done-1' }), 'done-2': turn({ run_id: 'done-2' }), live: streaming('The first') },
    discussions: {}, discussionDetails: {}, discussionWaves: {}, refusedRuns: new Set(), withheldTurns: new Set(),
    clones: new Map(), agents: [{ id: 'writer', name: 'Writer' }, { id: 'checker', name: 'Checker' }], managerAgentId: 'writer', viewerUserId: 'me', t: key => key,
  }
}
const all = (view: TranscriptView): TranscriptRow[] => {
  const nested = (rows: readonly TranscriptRow[]): TranscriptRow[] => rows.flatMap(row => 'rows' in row
    ? [row, ...nested(row.rows), ...'closing' in row ? row.closing : []] : [row])
  return nested([...view.opening, ...view.rows, ...view.unanchored, ...view.current])
}
/** The rows that would be drawn again: those no row of the first reading stands for. */
const changed = (first: TranscriptFacts, second: TranscriptFacts) => {
  const drawn = new Map(all(readTranscript(first)).map(row => [row.key, row]))
  return all(readTranscript(second)).filter(row => !drawn.has(row.key) || !sameRow(drawn.get(row.key)!, row)).map(row => row.key)
}

describe('which rows of a transcript a change reaches', () => {
  it('leaves every row as it is when everything is read again without a change', () => {
    const start = facts()
    expect(all(readTranscript(start))).toHaveLength(6)
    expect(changed(start, { ...start, messages: [...start.messages], runs: { ...start.runs }, turns: { ...start.turns }, agents: structuredClone(start.agents) })).toEqual([])
  })

  it('leaves both halves of a text that a message cut in two', () => {
    const start = facts()
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 25, 9, minute)).toISOString()
    const text: TurnPart = { type: 'text', index: 0, text: 'Before it.\nAfter it.', started_at: at(5), marks: [{ offset: 11, at: at(7) }] }
    const cut = { ...start, messages: [...start.messages, message('meanwhile', 6)], turns: { ...start.turns, live: turn({ run_id: 'live', state: 'working', parts: [text] }) } }
    const texts = all(readTranscript(cut)).flatMap(row => row.kind === 'work' || row.kind === 'card' ? [row.segment?.parts.map(part => part.type === 'text' && part.text)] : [])
    expect(texts).toEqual([['Before it.\n'], ['After it.']])
    expect(changed(cut, cut)).toEqual([])
  })

  it('reaches only the reply being written while it streams, and shows each of its frames', () => {
    const start = facts()
    const next = { ...start, turns: { ...start.turns, live: streaming('The first words') } }
    expect(readTranscript(next).current.map(row => [row.key, row.turn?.parts])).toEqual([['live', [said('The first words')]]])
    expect(changed(start, next)).toEqual(['live'])
  })

  it('reaches exactly the rows whose message, Run, Agent or place really changed', () => {
    const start = facts()
    const edited = start.messages.map(item => item.id === 'ask-1' ? { ...item, content: 'Edited' } : item)
    expect(changed(start, { ...start, messages: edited })).toEqual(['ask-1'])
    expect(changed(start, { ...start, agents: [{ id: 'writer', name: 'Writer' }, { id: 'checker', name: 'Reviewer' }] })).toEqual([])
    expect(changed(start, { ...start, agents: [{ id: 'writer', name: 'Author' }, { id: 'checker', name: 'Checker' }] })).toEqual(['live'])
    const failed: Run = { ...start.runs['done-2']!, status: 'failed' }
    expect(changed(start, { ...start, runs: { ...start.runs, 'done-2': failed } })).toEqual(['answer-2'])
    expect(changed(start, { ...start, withheldTurns: new Set(['live']) })).toEqual(['live'])
    // The saved reply takes the card's place; what was there stays.
    const done = { ...start, messages: [...start.messages, reply('answer-3', 5, 'live')], runs: { ...start.runs, live: run({ id: 'live', agent_id: 'writer' }) } }
    expect(changed(start, done)).toEqual(['answer-3'])
    // An older page in front moves every row without changing one.
    expect(changed(start, { ...start, messages: [message('older', -5), ...start.messages] })).toEqual(['older'])
  })

  it('reaches a failed recipient when what a retry would repeat changes', () => {
    const start = facts()
    const batch: TranscriptFacts = {
      ...start,
      messages: [message('ask', 0, { metadata_json: { run_ids: ['a', 'b'] } }), reply('from-a', 1, 'a', { metadata_json: { status: 'failed' } }), reply('from-b', 2, 'b')],
      runs: { a: run({ id: 'a', agent_id: 'writer', status: 'failed' }), b: run({ id: 'b', agent_id: 'checker', status: 'failed' }) },
      turns: {},
    }
    const blocked = (view: TranscriptFacts) => all(readTranscript(view)).flatMap(row => row.kind === 'message' && row.runIds.length ? [row.retryBlocked] : [])
    expect(blocked(batch)).toEqual([{ a: undefined }, { b: undefined }])
    const answered = { ...batch, runs: { ...batch.runs, b: run({ id: 'b', agent_id: 'checker', status: 'succeeded' }) } }
    expect(blocked(answered)).toEqual([{ a: 'completed' }, { b: undefined }])
    expect(changed(batch, answered)).toEqual(['from-a', 'from-b'])
  })

  it('numbers clones by every loaded Run, so one read late reaches the rows of those started after it and no other', () => {
    const start = facts()
    const child = (id: string, minute: number, more: Partial<Run> = {}) => run({ id, agent_id: 'writer', instructed_by_agent_id: 'writer', delegation_id: `d-${id}`,
      parent_run_id: 'turn', ended_at: null, created_at: new Date(Date.UTC(2026, 10, 25, 9, minute)).toISOString(), ...more })
    const messages = [message('ask', 0, { metadata_json: { run_ids: ['turn'], delegated_run_ids: ['second', 'third', 'checker'] } }), reply('from-second', 5, 'second'), reply('from-checker', 6, 'checker', { sender_agent_id: 'checker' })]
    const t: TranscriptFacts['t'] = (key, options) => options ? `${options.agent} ${options.number}` : key
    const read = (runs: Run[]): TranscriptFacts => {
      const byId = Object.fromEntries(runs.map(item => [item.id, item]))
      return { ...start, messages, turns: {}, runs: byId, clones: cloneNumbers(byId), t }
    }
    const loaded = [run({ id: 'turn', agent_id: 'writer', status: 'running' }), child('second', 2), child('third', 3, { status: 'running' }), child('checker', 4, { agent_id: 'checker' })]
    /** Every speaker by the Run it stands for: the turn's own card, and each Agent in the card of what was handed over. */
    const named = (view: TranscriptFacts) => Object.fromEntries(all(readTranscript(view)).flatMap((row): [string, string | undefined][] => row.kind === 'card' ? [[row.key, row.agentName]]
      : row.kind === 'delegation' ? row.handed.map((entry): [string, string] => [entry.run.id, entry.name]) : []))
    const before = read(loaded), after = read([...loaded, child('first', 1)])
    expect(named(before)).toEqual({ turn: 'Writer', second: 'Writer 1', third: 'Writer 2', checker: 'Checker' })
    expect(named(after)).toEqual({ turn: 'Writer', first: 'Writer 1', second: 'Writer 2', third: 'Writer 3', checker: 'Checker' })
    // Only the card they stand in is reached; it is known by the first Run handed over.
    expect(changed(before, after)).toEqual(['delegation:first'])

    // The summary of a finished request names each Run's clone too.
    const settled = read(loaded.map(item => ({ ...item, status: 'succeeded' })))
    const summaries = all(readTranscript(settled)).flatMap(row => 'summary' in row && row.summary ? [[row.key, row.summary.clones]] : [])
    expect(summaries).toEqual([[expect.any(String), { second: 1, third: 2 }]])
    expect(changed(settled, { ...settled })).toEqual([])
    expect(changed(settled, { ...settled, clones: new Map([['second', 1], ['third', 3]]) }).sort()).toEqual(['delegation:second', summaries[0]![0]].sort())
  })

  it('reaches only the card of an Agent at work, and only while a frame says something new', () => {
    const start = facts()
    const child = (id: string, more: Partial<Run> = {}) => run({ id, agent_id: 'checker', instructed_by_agent_id: 'writer', delegation_id: `d-${id}`,
      parent_run_id: 'live', created_at: new Date(Date.UTC(2026, 10, 25, 9, 5)).toISOString(), ...more })
    const work = (text: string) => turn({ run_id: 'helper', state: 'working', parts: [said(text)] })
    const handed: TranscriptFacts = { ...start, runs: { ...start.runs, helper: child('helper', { status: 'running' }) }, turns: { ...start.turns, helper: work('Reading') } }
    expect(all(readTranscript(handed)).map(row => row.key)).toEqual(['ask-1', 'answer-1', 'ask-2', 'answer-2', 'ask-3', 'delegation:helper', 'live'])
    expect(changed(handed, { ...handed, messages: [...handed.messages], runs: { ...handed.runs }, turns: { ...handed.turns } })).toEqual([])
    expect(changed(handed, { ...handed, turns: { ...handed.turns, helper: work('Reading on') } })).toEqual(['delegation:helper'])
    // Its saved reply is read in the card, not as a message; what waits for the person is both.
    const ended = { ...handed, messages: [...handed.messages, reply('helped', 6, 'helper', { sender_agent_id: 'checker' })], runs: { ...handed.runs, helper: child('helper') } }
    expect(changed(handed, ended)).toEqual(['delegation:helper'])
    expect([...readTranscript(ended).unreadCardTurns]).toEqual(['helper'])
    const asked = { ...ended, messages: ended.messages.map(item => item.id === 'helped' ? { ...item, metadata_json: { ...item.metadata_json, awaiting_answer: true } } : item) }
    expect(all(readTranscript(asked)).map(row => row.key)).toContain('helped')
    // Opened, the card marks it and its process is read whole beside the conversation.
    const opened = { ...ended, openRunId: 'helper' }
    expect(changed(ended, opened)).toEqual(['delegation:helper'])
    expect(readTranscript(opened).opened).toMatchObject({ name: 'Checker', delegatedBy: 'Writer', rows: [{ kind: 'message', key: 'opened:helped', whole: true, segment: undefined }] })
    expect(readTranscript(opened).unreadCardTurns.size).toBe(0)
  })

  it('gives delegated work its card from what the page says of it, until the Run is read or refused', () => {
    const start = facts()
    const at = start.messages[4]!.created_at
    const link = { id: 'helper', delegation_id: 'd', parent_run_id: 'live', agent_id: 'checker', instructed_by_agent_id: 'writer', status: 'succeeded', created_at: at, ended_at: at }
    const named = { ...start, messages: [...start.messages, reply('helped', 5, 'helper')], delegatedRuns: { helper: link } }
    const order = (of: TranscriptFacts) => all(readTranscript(of)).map(row => row.key)
    expect(order(named)).toEqual(['ask-1', 'answer-1', 'ask-2', 'answer-2', 'ask-3', 'delegation:helper', 'live'])
    const read = { ...named, runs: { ...named.runs, helper: run({ id: 'helper', agent_id: 'checker', delegation_id: 'd', parent_run_id: 'live', instructed_by_agent_id: 'writer', created_at: at }) } }
    expect(order(read)).toEqual(order(named))
    expect(order({ ...named, refusedRuns: new Set(['helper']) })).not.toContain('delegation:helper')
  })

  it('says a reply\'s turn is still to be read only while this viewer may read it', () => {
    const start = { ...facts(), turns: {} }
    const unread = (of: TranscriptFacts) => all(readTranscript(of)).flatMap(row => row.kind === 'message' && row.turnUnread ? [row.key] : [])
    expect(unread(start)).toEqual(['answer-1', 'answer-2'])
    expect(unread({ ...start, withheldTurns: new Set(['done-1']), runs: { ...start.runs, 'done-2': run({ id: 'done-2', effective_access_level: 'summary' }) } })).toEqual([])
    expect(unread(facts())).toEqual([])
  })

  it('says whether the latest own message arrived, and leaves it while a Run read again says the same', () => {
    const base = facts()
    const start: TranscriptFacts = { ...base, deliveries: [], messages: base.messages.map(item => item.id === 'ask-3' ? { ...item, metadata_json: { run_ids: ['live'] } } : item) }
    const arrivals = (view: TranscriptFacts) => all(readTranscript(view)).flatMap(row => row.kind === 'message' && row.delivery ? [[row.key, row.delivery]] : [])
    expect(arrivals(start)).toEqual([['ask-3', { arrival: 'delivered' }]])
    expect(changed(start, { ...start, runs: { ...start.runs, live: { ...start.runs.live! } } })).toEqual(['live'])
    const refused: Run = { ...start.runs.live!, status: 'failed', started_at: null, error_json: { error_code: 'host_unavailable' } }
    expect(arrivals({ ...start, turns: {}, runs: { ...start.runs, live: refused } })).toMatchObject([['ask-3', { arrival: 'failed', code: 'host_unavailable' }]])
    expect(arrivals({ ...start, deliveries: [{ message_id: 'ask-1', state: 'deferred' }] as unknown as TranscriptFacts['deliveries'] })).toEqual([['ask-1', { arrival: 'with_results' }], ['ask-3', { arrival: 'delivered' }]])
    expect(arrivals({ ...start, deliveries: undefined })).toEqual([])
  })

  it('reaches a discussion and the one row in it that changed, not the rest of its rail', () => {
    const start = facts()
    const discussion = { id: 'd1', session_id: 'c1', origin_message_id: 'none', status: 'active', updated_at: '1' } as unknown as RoomDiscussion
    const talk: TranscriptFacts = {
      ...start, runs: {}, turns: {}, discussions: { d1: discussion },
      messages: [message('before', 0), message('topic', 1, { discussion_id: 'd1' }), message('point', 2, { discussion_id: 'd1' })],
    }
    const edited = talk.messages.map(item => item.id === 'point' ? { ...item, content: 'Another point' } : item)
    expect(changed(talk, { ...talk, messages: edited })).toEqual(['discussion:d1:topic', 'point'])
    expect(changed(talk, { ...talk, discussions: { d1: { ...discussion, status: 'converged' } } })).toEqual(['discussion:d1:topic'])
  })

  it('keeps nothing of a conversation that was taken from the viewer', () => {
    const start = facts()
    readTranscript(start)
    const empty = readTranscript({ ...start, messages: [], runs: {}, turns: {} })
    expect([all(empty), empty.activity, empty.hasUnanchored]).toEqual([[], [], false])
  })

  it('takes a fact that was read again for a changed one, without looking through it', () => {
    const start = facts()
    const read = vi.fn(() => ({ version: 1 }))
    const contract = (from: Run): Run => Object.defineProperty({ ...from }, 'contract_snapshot_json', { enumerable: true, get: () => ({ get workflow_input_json() { return read() } }) })
    const held = { ...start, runs: { ...start.runs, live: contract(start.runs.live!) } }
    expect(changed(held, { ...held, runs: { ...held.runs, live: contract(start.runs.live!) } })).toEqual(['live'])
    expect(read).not.toHaveBeenCalled()
  })

  it('tells rows apart by any field, in a list, a set, a text cut in two or a row inside another', () => {
    const row = (more: Record<string, unknown>) => ({ kind: 'delegated', key: 'd', count: 2, rows: [], ...more }) as unknown as TranscriptRow
    const inner = row({ key: 'in', delegatedRunIds: new Set(['a', 'b']), segment: { id: 's', parts: [said('One'), said('Two')] } })
    const outer = row({ rows: [inner] })
    expect(sameRow(outer, row({ rows: [structuredClone(inner)] }))).toBe(true)
    for (const [what, next] of Object.entries({
      'a set': row({ ...inner, delegatedRunIds: new Set(['a', 'c']) }), 'a longer list': row({ ...inner, segment: { id: 's', parts: [said('One'), said('Two'), said('Three')] } }),
      'a text': row({ ...inner, segment: { id: 's', parts: [said('One'), said('Too')] } }), 'a field more': row({ ...inner, notice: null }),
      'a field in place of another': row({ ...inner, delegatedRunIds: undefined, handledRunIds: new Set(['a', 'b']) }), 'no row': null,
    })) expect(next ? sameRow(outer, row({ rows: [next] })) : sameRow(outer, row({})), what).toBe(false)
  })
})
