// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { latestWorkSlot, messageTimeline, placeTurns, slotBefore, type MessageTimeline, type TurnHome } from '../turnTimeline'
import { settledTurn } from '../settledTurn'
import type { RoomMessage, RunTurn, TurnPart } from '../../../types/api'

const at = (second: number) => new Date(Date.UTC(2026, 11, 22, 10) + second * 1_000).toISOString()
const message = (id: string, second: number) => ({ id, created_at: at(second) }) as RoomMessage
const text = (index: number, second: number, value: string, marks?: [number, number][]): TurnPart =>
  ({ type: 'text', index, started_at: at(second), text: value, ...(marks ? { marks: marks.map(([offset, when]) => ({ offset, at: at(when) })) } : {}) })
const tool = (index: number, second: number, extra: object = {}): TurnPart =>
  ({ type: 'tool_call', index, started_at: at(second), call_id: `c${index}`, name: `tool-${index}`, kind: null, status: 'running', input: null, output: null, ...extra }) as TurnPart
const turn = (parts: TurnPart[], state: RunTurn['state'] = 'working'): RunTurn => ({
  schema_version: 'run_turn.v1', run_id: 'run', state, source: 'host_thread_events', blocked_on: null, cursor: 0, updated_at: null, parts,
})
const texts = (parts: readonly TurnPart[]) => parts.map(part => part.type === 'text' ? part.text : part.type === 'tool_call' ? part.name : part.type)
/** One turn alone in the transcript: its own bubble, and its work placed elsewhere. */
const splitTurn = (value: RunTurn, timeline: MessageTimeline, { from, to, holdsReply = false }: { from: number; to?: number; holdsReply?: boolean }) => {
  const placed = placeTurns([{ runId: value.run_id, parts: value.parts, ...(to === undefined ? { kind: 'card', slot: from } : { kind: 'reply', slot: to, holdsReply }) }], timeline)
  return {
    own: placed.own.get(value.run_id)!,
    others: [...placed.rows].flatMap(([slot, rows]) => rows.flatMap(row => row.segment ? [{ slot, ...row.segment }] : [])),
  }
}
/** The turn as a card at the latest place its work reached. */
const card = (value: RunTurn, timeline: ReturnType<typeof messageTimeline>, base = 0) =>
  splitTurn(value, timeline, { from: Math.max(base, latestWorkSlot(value, timeline)) })

describe('a turn among the messages that arrived while it worked', () => {
  const interjected = messageTimeline([message('ask', 0), message('first-addition', 10), message('second-addition', 20)])

  it('keeps earlier work above each addition and puts only later work below it', () => {
    const live = turn([text(0, 1, 'Looking.'), tool(1, 5), tool(2, 12), text(3, 25, 'Changing course.')])
    const split = card(live, interjected)
    expect(split.others.map(item => [item.slot, texts(item.parts)])).toEqual([[0, ['Looking.', 'tool-1']], [1, ['tool-2']]])
    expect(texts(split.own.parts)).toEqual(['Changing course.'])
  })

  it('does not move a step that finishes after a later message, and keeps segment names as the turn grows', () => {
    const before = turn([text(0, 1, 'Looking.'), tool(1, 5)])
    const only = card(before, messageTimeline([message('ask', 0)]))
    const after = turn([text(0, 1, 'Looking.'), tool(1, 5, { status: 'succeeded', output: 'late' })])
    const split = splitTurn(after, interjected, { from: 2 })
    expect(split.others.map(item => [item.slot, item.id])).toEqual([[0, only.own.id]])
    expect(split.own.parts).toEqual([])
  })

  it('reads the same once the reply is saved: the reply holds only the work since the message above it', () => {
    const parts = [text(0, 1, 'Looking.'), tool(1, 5), tool(2, 12), tool(3, 22), text(4, 25, 'Done.')]
    const live = card(turn(parts), interjected)
    const saved = messageTimeline([message('ask', 0), message('first-addition', 10), message('second-addition', 20), message('reply', 26)])
    const settled = splitTurn(settledTurn(turn(parts), 'done', 'Done.')!, saved, { from: slotBefore(saved, 3), to: 3, holdsReply: true })
    expect(settled.others.map(item => [item.slot, item.id, texts(item.parts)])).toEqual(live.others.map(item => [item.slot, item.id, texts(item.parts)]))
    expect(settled.own.id).toBe(live.own.id)
    expect(texts(settled.own.parts)).toEqual(['tool-3', 'Done.'])
  })

  it('divides one continuous text where the message arrived, losing no text and no Markdown block', () => {
    const value = 'First line.\nSecond line.\n'
    const plain = card(turn([text(0, 1, value, [[12, 11]])]), interjected)
    expect([...plain.others.flatMap(item => texts(item.parts)), ...texts(plain.own.parts)]).toEqual(['First line.\n', 'Second line.\n'])
    for (const block of ['```ts\nconst a = 1\nconst b = 2\n```\n', '| a | b |\n|---|---|\n| 1 | 2 |\n']) {
      const whole = card(turn([text(0, 1, `${block}After.`, [[block.indexOf('\n') + 1, 11]])]), interjected)
      expect([...whole.others.flatMap(item => texts(item.parts)), ...texts(whole.own.parts)]).toEqual([block, 'After.'])
    }
    // The block is still being written: nothing is cut out of it.
    const open = splitTurn(turn([text(0, 1, '```\none\ntwo\n', [[4, 11]])]), interjected, { from: 2 })
    expect(open.others.flatMap(item => texts(item.parts))).toEqual(['```\none\ntwo\n'])
  })

  it('always leaves the saved reply in its own bubble, once', () => {
    const timeline = messageTimeline([message('ask', 0), message('addition', 10), message('reply', 26)])
    const split = splitTurn(turn([tool(0, 1), text(1, 5, 'Done.'), tool(2, 12)], 'done'), timeline, { from: 1, to: 2, holdsReply: true })
    expect(split.others.map(item => texts(item.parts))).toEqual([['tool-0']])
    expect(texts(split.own.parts)).toEqual(['Done.', 'tool-2'])
  })

  it('places work resumed after a pause notice below the messages sent since', () => {
    const timeline = messageTimeline([message('ask', 0), message('pause-notice', 10), message('later', 20)])
    const split = splitTurn(turn([tool(0, 1), tool(1, 12), tool(2, 25)]), timeline, { from: 0, to: 1 })
    expect(texts(split.own.parts)).toEqual(['tool-0', 'tool-1'])
    expect(split.others.map(item => [item.slot, texts(item.parts)])).toEqual([[2, ['tool-2']]])
  })

  it('leaves a turn without times whole, and keeps untimed closing parts with the turn', () => {
    const legacy = turn([tool(0, 1), text(1, 2, 'Reply')].map(({ started_at: _at, ...part }) => part as TurnPart))
    expect(card(legacy, interjected)).toMatchObject({ others: [], own: { parts: legacy.parts } })
    const managed = turn([tool(0, 1), { type: 'text', index: 1, text: 'Streaming', streamed: true }])
    const split = splitTurn(managed, interjected, { from: 2 })
    expect([split.others.map(item => texts(item.parts)), texts(split.own.parts)]).toEqual([[['tool-0']], ['Streaming']])
  })

  it('keeps a native subagent\'s tools in its box and shows work older than the page above it', () => {
    const box = { type: 'subagent', index: 0, started_at: at(1), key: 'k', state: 'running' } as TurnPart
    const split = card(turn([box, tool(1, 12, { details: { subagent_key: 'k' } }), tool(2, 13)]), interjected)
    expect(split.others.map(item => texts(item.parts))).toEqual([['subagent', 'tool-1']])
    const page = messageTimeline([message('late', 30)])
    expect(splitTurn(turn([tool(0, 1), tool(1, 31)]), page, { from: 0 }).others.map(item => item.slot)).toEqual([-1])
  })

  it('ignores messages nobody sees, and never lets the transcript\'s times run backwards', () => {
    const hidden = messageTimeline([message('ask', 0), message('silent', 10)], item => item.id === 'silent')
    expect(card(turn([tool(0, 1), tool(1, 12)]), hidden).others).toEqual([])
    expect(messageTimeline([message('a', 20), message('b', 10)]).map(entry => entry.at)).toEqual([Date.parse(at(20)), Date.parse(at(20))])
  })
})

describe('several Agents working between the same messages', () => {
  const named = (runId: string, home: { kind: 'reply'; slot: number } | { kind: 'card'; slot: number; closing?: number }, ...parts: TurnPart[]): TurnHome =>
    ({ runId, parts, ...home, ...(home.kind === 'reply' ? { holdsReply: true } : {}) }) as TurnHome
  const step = (index: number, second: number, name: string) => tool(index, second, { name })
  /** The transcript as read: each message, and each stretch of work with whose it is; `*` marks a Run's own bubble. */
  const read = (homes: TurnHome[], messages: RoomMessage[]) => {
    const placed = placeTurns(homes, messageTimeline(messages))
    const own = (runId: string) => `${runId}*: ${texts(placed.own.get(runId)!.parts).join(', ')}`
    const rows = (slot: number) => (placed.rows.get(slot) ?? []).map(row => row.segment ? `${row.runId}: ${texts(row.segment.parts).join(', ')}` : own(row.runId))
    return [...rows(-1), ...messages.flatMap((item, slot) => {
      const reply = homes.find(home => home.kind === 'reply' && home.slot === slot)
      return [reply ? own(reply.runId) : item.id, ...rows(slot)]
    }), ...placed.closing.map(own)]
  }
  const ask = message('ask', 0)
  const plan = [step(0, 1, 'plan'), step(1, 3, 'delegate')]

  it('reads steps by when they happened, live and after each reply, without moving one', () => {
    const live = { kind: 'card', slot: 0, closing: 3 } as const
    expect(read([named('main', live, ...plan), named('test', live, step(0, 6, 'fixtures')), named('review', live, step(0, 5, 'diff'))], [ask]))
      .toEqual(['ask', 'main*: plan, delegate', 'review*: diff', 'test*: fixtures'])

    // The review returns: its earlier step stays above the other Agent's later one.
    const review = named('review', { kind: 'reply', slot: 1 }, step(0, 5, 'diff'), text(1, 9, 'Reviewed.'))
    const later = { ...live, slot: 1 }
    const main = [...plan, step(2, 12, 'weigh'), step(3, 14, 'apply')]
    expect(read([named('main', later, ...main), named('test', later, step(0, 6, 'fixtures'), step(1, 13, 'suite')), review], [ask, message('review', 10)]))
      .toEqual(['ask', 'main: plan, delegate', 'review: diff', 'test: fixtures', 'review*: Reviewed.', 'main: weigh', 'test*: suite', 'main*: apply'])

    const done = [named('main', { kind: 'reply', slot: 3 }, ...main, text(4, 27, 'Done.')), review,
      named('test', { kind: 'reply', slot: 2 }, step(0, 6, 'fixtures'), step(1, 13, 'suite'), text(2, 18, 'Tested.'))]
    const settled = ['ask', 'main: plan, delegate', 'review: diff', 'test: fixtures', 'review*: Reviewed.', 'main: weigh', 'test: suite', 'main: apply', 'test*: Tested.', 'main*: Done.']
    const messages = [ask, message('review', 10), message('tested', 20), message('reply', 30)]
    expect(read(done, messages)).toEqual(settled)
    // Neither the order Runs load in nor a reload changes it.
    expect(read([...done].reverse(), messages)).toEqual(settled)
  })

  it('leaves a reply the work next to it, and joins one Agent\'s consecutive steps', () => {
    expect(read([named('a', { kind: 'reply', slot: 1 }, step(0, 1, 'a1'), step(1, 4, 'a2'), step(2, 5, 'a3'), text(3, 6, 'A.')),
      named('b', { kind: 'reply', slot: 2 }, step(0, 2, 'b1'), step(1, 3, 'b2'), text(2, 11, 'B.'))], [ask, message('a', 10), message('b', 20)]))
      .toEqual(['ask', 'a: a1', 'b: b1, b2', 'a*: a2, a3, A.', 'b*: B.'])
  })

  it('divides progress at the next line where another Agent acted, never inside one', () => {
    const card = { kind: 'card', slot: 0 } as const
    const value = 'One.\nTwo.\n  still two.\nThree.\n'
    const prose = text(0, 1, value, [[5, 3], [10, 5], [23, 6]])
    expect(read([named('a', card, prose), named('b', card, step(0, 4, 'b1'))], [ask])).toEqual(['ask', 'a: One.\nTwo.\n  still two.\n', 'b*: b1', 'a*: Three.\n'])
    // Unseparated text stays one text, and a saved reply is never divided by another Agent.
    expect(read([named('a', card, prose), named('b', card, step(0, 9, 'b1'))], [ask])).toEqual(['ask', `a*: ${value}`, 'b*: b1'])
    expect(read([named('a', { kind: 'reply', slot: 1 }, prose), named('b', card, step(0, 4, 'b1'))], [ask, message('a', 10)])).toEqual(['ask', 'b*: b1', `a*: ${value}`])
    // A message in the middle of a line still divides it exactly there.
    const open = text(0, 1, 'One. Two.', [[4, 3], [5, 12]])
    expect(read([named('a', { ...card, slot: 1 }, open), named('b', { ...card, slot: 1 }, step(0, 2, 'b1'))], [ask, message('later', 10)]))
      .toEqual(['ask', 'a: One. ', 'b: b1', 'later', 'a*: Two.', 'b*: '])
  })

  it('separates writes less than a second apart by the message between them', () => {
    const prose = text(0, 2, 'One.\nTwo.\n', [[5, 2.4]])
    expect(read([named('a', { kind: 'card', slot: 1 }, prose)], [ask, message('addition', 2.2)])).toEqual(['ask', 'a: One.\n', 'addition', 'a*: Two.\n'])
  })

  it('keeps a closing card\'s step in its place when other work follows it', () => {
    expect(read([named('current', { kind: 'card', slot: 0, closing: 3 }, step(0, 2, 'c1')), named('older', { kind: 'card', slot: 0 }, step(0, 4, 'o1')),
      named('legacy', { kind: 'card', slot: 0 }, { ...step(0, 1, 'untimed'), started_at: undefined })], [ask]))
      .toEqual(['ask', 'current: c1', 'older*: o1', 'legacy*: untimed', 'current*: '])
  })
})
