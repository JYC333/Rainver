import type { RunTurn, TextTurnPart, TurnPart, TurnStreamFrame } from '@rainver/protocol'

/**
 * What one connection of a turn stream has said so far: the turn as its log
 * tells it, and beside it the live prose (`streamed`) that no log holds. The
 * prose has no index of its own — the next projected part would claim it — so
 * it is kept apart here and given its place only where the turn is shown
 * (`shownTurn`).
 */
export interface ReceivedTurn {
  turn: RunTurn
  live: TextTurnPart | null
}

/**
 * Folds one frame into what its connection has said so far.
 *
 * A snapshot replaces everything and a state change the state. An appended or
 * updated part lands at its own index; both are one case, since a tool call
 * finishing writes over the part it started as. Text that went on is added to
 * the part it belongs to.
 *
 * `null`: the frame does not follow from what is held — nothing is, or a part
 * would leave a hole that consumers scanning for the newest part dereference,
 * or text goes on from a length this client does not have. The connection has
 * lost its place, and what it says next would be put together wrong; a new one
 * begins with the whole turn.
 */
export function receiveTurnFrame(held: ReceivedTurn | null, frame: TurnStreamFrame): ReceivedTurn | null {
  if (frame.type === 'turn.snapshot') return { turn: frame.turn, live: null }
  if (!held) return null
  const { turn, live } = held
  if (frame.type === 'turn.model_changed') {
    return { turn: { ...turn, model_selection: frame.model_selection }, live }
  }
  if (frame.type === 'turn.state_changed') {
    return { live, turn: { ...turn, state: frame.state, blocked_on: frame.blocked_on, result_version: frame.result_version,
      ...(frame.queue_wait_reason !== undefined ? { queue_wait_reason: frame.queue_wait_reason } : {}),
      ...(frame.outputs !== undefined ? { outputs: frame.outputs } : {}) } }
  }

  const part = frame.type === 'turn.text_appended' ? grownPart(frame.streamed ? live : turn.parts[frame.index], frame) : frame.part
  if (!part) return null
  if (part.type === 'text' && part.streamed) {
    // An empty one takes the live prose back.
    return { turn: { ...turn, cursor: frame.cursor }, live: part.text ? part : null }
  }
  if (part.index > turn.parts.length) return null
  const parts = [...turn.parts]
  parts[part.index] = part
  return { turn: { ...turn, parts, cursor: frame.cursor }, live }
}

function grownPart(part: TurnPart | null | undefined, more: Extract<TurnStreamFrame, { type: 'turn.text_appended' }>): TurnPart | null {
  if (!part || !('text' in part) || part.text.length !== more.from) return null
  const text = part.text + more.text
  return part.type === 'text' && more.marks ? { ...part, text, marks: [...(part.marks ?? []), ...more.marks] } : { ...part, text }
}

/**
 * The turn as its reader sees it: the live prose comes last, until the
 * projection has prose of its own. The persisted reply says the same thing,
 * and showing both reads the answer out twice.
 *
 * The frame that takes the live copy back is a frame behind the persisted
 * reply it makes way for, so a client that waited for it would show both in
 * between. This condition is local and needs no such coordination.
 */
export function shownTurn({ turn, live }: ReceivedTurn): RunTurn {
  if (!live || turn.parts.some(part => part.type === 'text')) return turn
  return { ...turn, parts: [...turn.parts, { ...live, index: turn.parts.length }] }
}
