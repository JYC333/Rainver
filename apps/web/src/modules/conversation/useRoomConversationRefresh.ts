import { useEffect, useRef } from 'react'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { roomsApi } from '../../api/client'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import type { RoomConversation } from '../../types/api'

/** Mirrors the server's message-activity order, including stable empty-thread ties. */
export function sortRoomConversations(items: RoomConversation[]): RoomConversation[] {
  return items
    .map(item => ({ item, activityAt: Date.parse(item.last_message_at ?? item.created_at) }))
    .sort((a, b) => b.activityAt - a.activityAt || b.item.id.localeCompare(a.item.id))
    .map(({ item }) => item)
}

/**
 * Refresh list metadata for every thread, including those not currently open.
 *
 * A refused read (401/403/404) says the Room's conversations are no longer
 * this viewer's to list: the poll for that Room stops — asking again changes
 * nothing — and `onRefused` hands the decision to the owner of the list,
 * which is holding one read under access that has ended.
 *
 * A change of `generation` starts the poll over and disowns a read already
 * out: an owner that reads the list again itself (after a refusal, say) is
 * not overwritten by a list asked for under the access it just lost.
 */
export function useRoomConversationRefresh(
  roomId: string | null,
  onRefresh: (items: RoomConversation[]) => void,
  scope?: Parameters<typeof roomsApi.conversations>[2],
  onRefused?: (error: unknown) => void,
  generation: unknown = null,
) {
  const callback = useRef(onRefresh)
  callback.current = onRefresh
  const refused = useRef(onRefused)
  refused.current = onRefused
  useEffect(() => {
    if (!roomId) return
    const controller = new AbortController()
    const signal = mergeAbortSignals(scope?.signal, controller.signal)!
    let pending = false
    const timer = window.setInterval(async () => {
      if (signal.aborted || pending || document.visibilityState === 'hidden') return
      pending = true
      try {
        const items: RoomConversation[] = []
        for (let offset = 0; !signal.aborted; offset += 100) {
          const page = await roomsApi.conversations(roomId, { limit: 100, offset }, { ...scope, signal })
          items.push(...page.items)
          if (page.items.length < 100 || items.length >= page.total) break
        }
        if (!signal.aborted) callback.current(sortRoomConversations(items))
      } catch (error) {
        if (!signal.aborted && isConversationAccessRefusal(error)) {
          controller.abort()
          window.clearInterval(timer)
          refused.current?.(error)
        }
        // Otherwise keep the last successful view on a transient poll failure.
      } finally {
        pending = false
      }
    }, 5000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [roomId, scope, generation])
}
