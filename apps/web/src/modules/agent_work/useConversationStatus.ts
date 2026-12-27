import { useCallback, useSyncExternalStore } from 'react'
import { useOptionalAttention } from './AgentAttentionProvider'
import { conversationKey } from './conversationStatusStore'
import { shownFacts, type StatusFacts } from './conversationFacts'
import { useLocalActivities } from './useLocalActivity'

const idle = () => {}
/**
 * One conversation's facts, the same in every list
 * (`.agent/modules/agent-attention.md`, "Conversation status"): the server's
 * latest answer, whichever page, frame or read brought it, plus what the
 * server has confirmed to this tab since (a send it accepted, a reading). An
 * answered decision only asks for the next read: nothing here can prove that
 * nothing else is owed, so Needs action goes when the server says so.
 * `undefined` until there is one.
 */
export function useConversationFacts(spaceId: string | null | undefined, sessionId: string | null | undefined): StatusFacts | undefined {
  const statuses = useOptionalAttention()?.store.statuses
  const key = statuses && spaceId && sessionId ? conversationKey(spaceId, sessionId) : null
  const subscribe = useCallback((listener: () => void) => key ? statuses!.watch(key, listener) : idle, [statuses, key])
  const held = useSyncExternalStore(subscribe, () => key ? statuses!.get(key) : undefined)
  const local = useLocalActivities()
  if (!held || !statuses || !spaceId || !sessionId) return undefined
  return shownFacts(statuses, local, spaceId, sessionId)
}
