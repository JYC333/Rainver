/**
 * The Room page's query parameter naming the Agent the person chose elsewhere
 * (the personal Assistant's Room handoff) as the recipient of their next
 * messages. The page reads it once, with the destination it was chosen for,
 * into the shared conversation's `recipientAgentId`, which the person can
 * clear, and drops it from the address. It sends nothing by itself.
 */
export const ROOM_RECIPIENT_PARAM = 'recipient'

/**
 * Where a handed-over recipient applies: one Room and one of its
 * conversations, or its new conversation (`conversationId: null`).
 */
export type RoomRecipientTarget = { roomId: string; conversationId: string | null; agentId: string }

/**
 * The recipient an address hands over, or null. It needs the Room and an
 * explicit conversation or new conversation (`new=1`), which the handoff
 * always sends: a bare Room has no destination to keep it for.
 */
export function roomRecipientTarget(search: URLSearchParams): RoomRecipientTarget | null {
  const agentId = search.get(ROOM_RECIPIENT_PARAM)
  const roomId = search.get('room')
  const conversationId = search.get('conversation')
  if (!agentId || !roomId || (!conversationId && search.get('new') !== '1')) return null
  return { roomId, conversationId: conversationId || null, agentId }
}

/**
 * Whether the page is showing the recipient's destination: its conversation,
 * or for a new one the draft it was handed to — one entry of the browser's
 * history (`draft`), or the conversation that same draft became. Another
 * new-conversation draft of the same Room, even at the same address, is not
 * that draft.
 */
export function atRecipientTarget(
  target: RoomRecipientTarget & { draft: string | null },
  roomId: string | null,
  conversationId: string | null,
  draft: string | null,
): boolean {
  if (target.roomId !== roomId) return false
  if (target.conversationId !== null) return conversationId === target.conversationId
  return target.draft !== null && target.draft === draft
}
