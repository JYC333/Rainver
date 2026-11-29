import type { RunTurn } from '../../types/api'

/**
 * The turn a settled message keeps: its work, with the saved reply as prose.
 *
 * The live turn's own text is whatever had streamed when the message landed;
 * the message is what was actually written. The steps are the same either way,
 * and they are what the fold shows.
 *
 * The caller passes the state rather than this deriving it, because only the
 * caller knows what settled. A reply row is not evidence that a turn is over:
 * the server writes one at the pause as well (`chatTurnFinalizer` posts the
 * "waiting for review" notice under the Agent's name), so a turn that decides
 * for itself would collapse `blocked` to `done` and take the approval link
 * with it. Do not collapse a paused turn. That link is what it shows.
 */
export function settledTurn(
  streamed: RunTurn | null | undefined,
  state: RunTurn['state'],
  text: string,
): RunTurn | null {
  if (!streamed) return null
  // The Host trace retains prose separated by tool calls. Keep those boundaries
  // only when the complete trace agrees with the saved reply; a partial trace,
  // a pause notice or an appended question must still use the canonical message.
  const recordedParts = streamed.parts.filter(part => part.type !== 'text' || !part.streamed)
  let recordedText = ''
  let lastReply: string | undefined
  for (const part of recordedParts) {
    if (part.type !== 'text') continue
    recordedText += part.text
    lastReply = part.text
  }
  const recordedReply = recordedText.trim()
  const savedReply = text.trim()
  const preserveSegments = streamed.source === 'host_thread_events'
    && recordedReply.length > 0
    && (recordedReply === savedReply || lastReply?.trim() === savedReply)
  const steps = streamed.parts.filter(part => part.type !== 'text')
  // Steps keep their stream positions (a host turn interleaves text with
  // them), so the reply takes the first index above every kept step rather
  // than `steps.length`, which can land on a step and double a React key.
  const textIndex = steps.reduce((max, part) => Math.max(max, part.index), -1) + 1
  return {
    ...streamed,
    state,
    // Only a settled turn has nothing left to wait on. A blocked one keeps
    // what it is blocked on, because that is what names the link out.
    blocked_on: state === 'blocked' ? streamed.blocked_on : null,
    parts: preserveSegments ? recordedParts : [...steps, { type: 'text', index: textIndex, text }],
  }
}

/**
 * What state a turn read back on a cold load is shown in, given what it is
 * blocked on when it is blocked.
 *
 * A saved reply exists, so the Agent is not working on it any more — but the
 * turn can still read `working`: `chatTurnFinalizer` writes the message
 * before it appends `chat_completed`, and the server will not say `done`
 * until that event lands. A read-back is not a stream, so nothing would ever
 * correct it, and the reply would sit under a permanent "Working…" with its
 * work withheld.
 *
 * `blocked` stays. It carries the link out. The exception is `blocked` on
 * the workspace, which is a turn still running (its host queued it behind
 * another writer of the directory) and reads back like `working`: a reply
 * exists, so it is over.
 */
export function readBackTurnState(
  state: RunTurn['state'],
  blockedOn: RunTurn['blocked_on'] = null,
): RunTurn['state'] {
  if (state === 'working') return 'done'
  if (state === 'blocked' && blockedOn === 'workspace') return 'done'
  return state
}
