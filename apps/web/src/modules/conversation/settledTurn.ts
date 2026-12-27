import { TurnOutputRefSchema } from '@rainver/protocol'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import type { RunTurn } from '../../types/api'
import { turnFailure } from './runFailureText'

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
  /** The saved reply's producing launch (`metadata_json.output_ref`), when the message recorded it. */
  replyOutputRef?: string | null,
): RunTurn | null {
  if (!streamed) return null
  // The Host trace retains prose separated by tool calls. Keep those boundaries
  // only when the complete trace agrees with the saved reply; a partial trace,
  // a pause notice or an appended question must still use the canonical message.
  const recordedParts = streamed.parts.filter(part => part.type !== 'text' || !part.streamed)
  let recordedText = ''
  let lastReply: string | undefined
  let lastReplyRef: string | undefined
  for (const part of recordedParts) {
    if (part.type !== 'text') continue
    recordedText += part.text
    lastReply = part.text
    lastReplyRef = part.output_ref
  }
  const recordedReply = recordedText.trim()
  const savedReply = text.trim()
  const matchesLastReply = lastReply?.trim() === savedReply
  const replyMatchesTrace = recordedReply === savedReply || matchesLastReply
  const preserveSegments = streamed.source === 'host_thread_events'
    && recordedReply.length > 0
    && replyMatchesTrace
    && (!replyOutputRef || (matchesLastReply
      ? lastReplyRef === replyOutputRef
      : recordedParts.every(part => part.type !== 'text' || part.output_ref === replyOutputRef)))
  // A matching trace can recover text boundaries, but only the saved
  // message can bind its own prose to an output launch.
  const preservedParts = !replyOutputRef
    ? recordedParts.map(part => part.type === 'text' && part.output_ref
      ? withoutOutputRef(part)
      : part)
    : recordedParts
  const steps = streamed.parts.filter(part => part.type !== 'text')
  // Steps keep their stream positions (a host turn interleaves text with
  // them), so the reply takes the first index above every kept step rather
  // than `steps.length`, which can land on a step and double a React key.
  const textIndex = steps.reduce((max, part) => Math.max(max, part.index), -1) + 1
  // Any replacement text uses the saved reply's own launch. Earlier
  // streamed text cannot prove who produced a different body.
  return {
    ...streamed,
    state,
    // Only a settled turn has nothing left to wait on. A blocked one keeps
    // what it is blocked on, because that is what names the link out.
    blocked_on: state === 'blocked' ? streamed.blocked_on : null,
    parts: preserveSegments ? preservedParts : [...steps, { type: 'text', index: textIndex, text, ...(replyOutputRef ? { output_ref: replyOutputRef } : {}) }],
  }
}

/**
 * A saved reply whose turn has not been read yet, as the turn it will be: the same words in the same place. The turn
 * then adds its work to what is on screen, where drawing the reply anew would move it from under its reader.
 */
export function unreadTurn(runId: string, text: string, outputRef?: string | null): RunTurn {
  return {
    schema_version: 'run_turn.v1', source: 'run_events', cursor: 0, updated_at: null, run_id: runId, state: 'done', blocked_on: null,
    parts: [{ type: 'text', index: 0, text, ...(outputRef ? { output_ref: outputRef } : {}) }],
  }
}

function withoutOutputRef({ output_ref: _ref, ...part }: Extract<RunTurn['parts'][number], { type: 'text' }>) {
  return part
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

/** A saved reply's producing launch (`metadata_json.output_ref`), or null for a reply saved before it was recorded. */
export function messageOutputRef(metadata: Record<string, unknown> | null | undefined): string | null {
  const ref = TurnOutputRefSchema.safeParse(metadata?.output_ref)
  return ref.success ? ref.data : null
}

/**
 * How a message settles when the server ended its turn but refused this
 * reader the saved reply. The server's state stands: a done turn stays done
 * with what streamed, and a failed one settles as `failedSettlement` says.
 */
export function refusedReplySettlement(
  message: { content: string; turn?: RunTurn | null },
  state: 'done' | 'failed',
  note: string,
): { content: string; error?: true; turn: RunTurn | null } {
  if (state === 'done') return { content: message.content, turn: settledTurn(message.turn, 'done', message.content) }
  return failedSettlement(message.turn, message.content, note)
}

/**
 * How a message settles when its turn could not be followed to its end. What
 * the Agent did before a break explains the break, so it stays above `note`.
 * A refusal takes it away: the session ended or the Run is no longer this
 * reader's to read in full, and neither its words nor its steps are kept.
 */
export function brokenSettlement(error: unknown, turn: RunTurn | null | undefined, streamed: string, note: string): { content: string; error: true; turn: RunTurn | null } {
  if (isConversationAccessRefusal(error)) return { content: note, error: true, turn: null }
  const content = streamed ? `${streamed}\n\n${note}` : note
  return { content, error: true, turn: settledTurn(turn, 'failed', content) }
}

/**
 * How a failed turn without a saved reply settles: what streamed is kept, and
 * `note` says why it stopped. A turn that recorded its failure states it
 * itself, so its prose does not repeat the note.
 */
export function failedSettlement(turn: RunTurn | null | undefined, streamed: string, note: string): { content: string; error: true; turn: RunTurn | null } {
  const content = streamed ? `${streamed}\n\n${note}` : note
  return { content, error: true, turn: settledTurn(turn, 'failed', turnFailure(turn) ? streamed : content) }
}
