import type { AgentWorkItem } from '@rainver/protocol'
import type { Transfer } from '../conversation/SidecarTransfer'

// Kept apart from WorkConversation so a list that only names conversations
// does not load the transcript, Markdown and composer code.

/** One readable conversation in its source Space: a Room thread, or a direct chat with its Agent. */
export type ConversationTarget = {
  notebook_chat?: true
  space_id: string; session_id: string; room_id: string | null; agent_id: string | null; project_id: string | null; projectName?: string; title: string
}
export function transferFor(value: Transfer | null, target: ConversationTarget | null) {
  return value && target && value.spaceId === target.space_id && value.projectId === target.project_id
    && value.roomId === target.room_id && value.sessionId === target.session_id ? value : null
}

/** A request to bring one displayed message into view; a new token repeats it. */
export type LocateRequest = { messageId: string; token: number }
export type LocateResult = 'located' | 'not_loaded'

export function conversationTarget(item: AgentWorkItem): ConversationTarget | null {
  const target = item.operations.find(operation => operation.kind === 'open_session')
  if (target?.kind !== 'open_session') return null
  return { space_id: item.space_id, session_id: target.session_id, room_id: target.room_id, agent_id: target.agent_id, project_id: item.project_id, projectName: item.project_name ?? undefined, title: item.title }
}
