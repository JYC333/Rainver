import { roomsApi, sessionsApi } from '../../api/client'
import {
  conversationPageTicket, isCurrentConversationPageTicket, hasConversationPage,
  type ConversationPageScope,
} from '../../lib/conversationPageCache'
import type { ReadVersion } from '../../hooks/useProjectLiveRefresh'
import type { useConversationScope } from './ConversationScope'

export const MESSAGE_PAGE_SIZE = 50
export const PREVIEW_MESSAGES = 10
export const directSource = (agentId: string) => 'direct:' + agentId
type Scope = ReturnType<typeof useConversationScope>
type RoomPage = Awaited<ReturnType<typeof roomsApi.messages>>
type DirectPage = Awaited<ReturnType<typeof sessionsApi.messages>>
type Reads<T> = { page: Promise<T>; probe?: Promise<T> }
/** `again`: they were asked for before changes were heard, and may have missed one. Show them, then read again. */
type OpeningHistory<T> = (key: ConversationPageScope, version?: ReadVersion) => Reads<T> & { again: boolean } | undefined
export type OpeningRoom = OpeningHistory<RoomPage>
export type OpeningDirect = OpeningHistory<DirectPage>

// Details can finish after history, or fail and never mount the transcript.
// Observe rejections immediately, retaining the original error for the reader.
function watched<T>(promise: Promise<T>) {
  void promise.catch(() => {})
  return promise
}

/** A single handoff from a selected item's detail loader to its transcript. */
function opening<T>(scope: Scope, source: string, id: string, read: (probe: boolean) => Promise<T>) {
  const { actionUserId: userId, spaceId, actionRole: role } = scope
  let pending: Reads<T> | undefined
  let ticket: ReturnType<typeof conversationPageTicket>
  let version: ReadVersion | undefined
  let unheard = false
  let discarded = false
  const start = (revision?: ReadVersion) => {
    if (discarded || !userId || !spaceId || !role || scope.signal?.aborted || pending) return
    ticket = conversationPageTicket()
    version = revision
    unheard = revision?.heard === false
    const identity = { userId, spaceId, role, roomId: source, conversationId: id }
    // The Room's current write permission is known only after the detail
    // answers. This check schedules a probe, never selects content to display.
    const cached = hasConversationPage({ ...identity, readOnly: false }) || hasConversationPage({ ...identity, readOnly: true })
    pending = { page: watched(read(false)), probe: cached ? watched(read(true)) : undefined }
  }
  const take: OpeningHistory<T> = (current, revision) => {
    const result = pending
    // A late ready event must not launch another read after the child has
    // taken over, even if it had to reject the prefetched page.
    discard()
    if (!result || scope.signal?.aborted || !isCurrentConversationPageTicket(ticket) || version !== revision
      || spaceId !== current.spaceId || userId !== current.userId || role !== current.role
      || source !== current.roomId || id !== current.conversationId) return
    // While nothing is heard yet, the handshake itself makes the transcript read again.
    return { ...result, again: unheard && Boolean(revision?.heard) }
  }
  function discard() {
    pending = undefined
    discarded = true
  }
  return { start, take, discard }
}

export function openingRoom(scope: Scope, roomId: string, id: string) {
  return opening(scope, roomId, id, probe =>
    roomsApi.messages(roomId, id, probe ? { limit: 1, offset: 0 } : { limit: MESSAGE_PAGE_SIZE, offset: 0, knownRevision: '' }, scope))
}

export function openingDirect(scope: Scope, agentId: string, id: string) {
  return opening(scope, directSource(agentId), id, probe => probe
    ? sessionsApi.messages(id, scope, { limit: 1 })
    : sessionsApi.messages(id, scope))
}
