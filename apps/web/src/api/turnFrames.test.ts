import { describe, expect, it } from 'vitest'
import type { RunTurn, TurnPart, TurnStreamFrame } from '@rainver/protocol'
import { receiveTurnFrame, shownTurn, type ReceivedTurn } from './turnFrames'

const LIVE = Number.MAX_SAFE_INTEGER
const tool = (index: number): TurnPart => ({ type: 'tool_call', index, call_id: `c${index}`, name: 'read', kind: null, status: 'running', input: null, output: null })
const snapshot = (parts: TurnPart[]): TurnStreamFrame => ({ type: 'turn.snapshot', turn: {
  schema_version: 'run_turn.v1', run_id: 'run-1', state: 'working', source: 'run_events', parts, blocked_on: null, cursor: 0, updated_at: null,
} satisfies RunTurn })
const at = { run_id: 'run-1', cursor: 7 }
const part = (value: TurnPart): TurnStreamFrame => ({ type: 'turn.part_updated', ...at, part: value })
const live = (text: string) => part({ type: 'text', index: LIVE, text, streamed: true })
const goesOn = (index: number, from: number, text: string, more: object = {}): TurnStreamFrame => ({ type: 'turn.text_appended', ...at, index, from, text, ...more })
const liveGoesOn = (from: number, text: string) => goesOn(LIVE, from, text, { streamed: true })

function receive(...frames: TurnStreamFrame[]): ReceivedTurn | null {
  let held: ReceivedTurn | null = null
  for (const frame of frames) held = receiveTurnFrame(held, frame)
  return held
}
const shown = (...frames: TurnStreamFrame[]) => shownTurn(receive(...frames)!)

describe('text that goes on', () => {
  it('is added to the part it belongs to, with the times it was written', () => {
    const [first, second] = ['2026-12-23T08:01:00.000Z', '2026-12-23T08:02:00.000Z']
    const thinking: TurnPart = { type: 'reasoning', index: 1, text: 'Let me' }
    const before = snapshot([{ type: 'text', index: 0, text: 'One.', marks: [{ offset: 2, at: first }] }, thinking, tool(2)])
    expect(shown(before, goesOn(0, 4, ' Two.', { marks: [{ offset: 4, at: second }] }), goesOn(0, 9, ' Three.'), goesOn(1, 6, ' see'))).toMatchObject({
      cursor: 7, parts: [
        { type: 'text', text: 'One. Two. Three.', marks: [{ offset: 2, at: first }, { offset: 4, at: second }] },
        { type: 'reasoning', text: 'Let me see' }, tool(2),
      ] })
    // The parts a frame does not name are the same objects, so their rows are not drawn again.
    const held = receive(before)!
    expect(receiveTurnFrame(held, goesOn(0, 4, '!'))!.turn.parts[1]).toBe(held.turn.parts[1])
    expect(held.turn.parts[0]).toMatchObject({ text: 'One.' })
  })

  it('reaches the live prose wherever it is shown, and while it is not', () => {
    const opening = [snapshot([]), live('Read \ud83d'), liveGoesOn(6, '\ude00')]
    expect(shown(...opening).parts).toEqual([{ type: 'text', index: 0, text: 'Read 😀', streamed: true }])
    // A step takes the index the prose was shown at; the prose goes on behind it.
    expect(shown(...opening, part(tool(0)), liveGoesOn(7, ' now')).parts).toEqual([tool(0), { type: 'text', index: 1, text: 'Read 😀 now', streamed: true }])
    // The persisted reply hides it at once, before the server takes it back.
    const reply: TurnPart = { type: 'text', index: 0, text: 'Read 😀 now.' }
    expect(shown(...opening, part(reply), liveGoesOn(7, ' now')).parts).toEqual([reply])
    expect(receive(...opening, part(reply), live(''))).toMatchObject({ live: null, turn: { parts: [reply] } })
    expect(receive(...opening, snapshot([]))).toMatchObject({ live: null })
  })

  it.each<[string, TurnStreamFrame[]]>([
    ['nothing, before the opening snapshot', [goesOn(0, 0, 'x')]],
    ['a part it does not have', [snapshot([tool(0)]), goesOn(1, 3, 'x')]],
    ['a part without text', [snapshot([tool(0)]), goesOn(0, 0, 'x')]],
    ['more text than it has', [snapshot([{ type: 'text', index: 0, text: 'abc' }]), goesOn(0, 4, 'x')]],
    ['less text than it has', [snapshot([{ type: 'text', index: 0, text: 'abc' }]), goesOn(0, 2, 'x')]],
    ['live prose it does not have', [snapshot([]), liveGoesOn(3, 'x')]],
    ['live prose a snapshot replaced', [snapshot([]), live('abc'), snapshot([]), liveGoesOn(3, 'x')]],
    ['a part behind one it does not have', [snapshot([tool(0)]), part(tool(2))]],
  ])('is never put after %s', (_what, frames) => {
    expect(receive(...frames)).toBeNull()
  })
})
