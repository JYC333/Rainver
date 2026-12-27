import type { AgentWorkItem } from '@rainver/protocol'
import { roomConversationPath } from '../../core/spacePath'

type Translate = (key: string, options?: Record<string, unknown>) => string

/** The server's placeholder for work that no Task, conversation or group names. */
const UNNAMED = 'Agent work'

/** What the person would call this work; unnamed work is named by its Agent, never by an id. */
export function workTitle(item: Pick<AgentWorkItem, 'title' | 'runs'>, t: Translate): string {
  if (item.title && item.title !== UNNAMED) return item.title
  const agent = item.runs.find(run => run.agent_name)?.agent_name
  return agent ? t('work_ui.untitled', { agent }) : t('work_ui.untitled_plain')
}

/** One conversation's own page: its Room, else the direct chat with its Agent. */
export const conversationPath = ({ projectId, roomId, sessionId, agentId }: { projectId: string | null; roomId: string | null; sessionId: string; agentId: string }) =>
  roomId ? roomConversationPath(projectId, roomId, sessionId) : `/agents/${encodeURIComponent(agentId)}/chat?session=${encodeURIComponent(sessionId)}`

export function conversationHref(item: AgentWorkItem): string | null {
  const target = item.operations.find(operation => operation.kind === 'open_session')
  if (target?.kind !== 'open_session') return null
  return conversationPath({ projectId: item.project_id, roomId: target.room_id, sessionId: target.session_id, agentId: target.agent_id })
}

/** The page that already owns this whole work: its Task, else its conversation. Null when neither exists. */
export function workOwnerHref(item: AgentWorkItem): string | null {
  const task = item.operations.find(operation => operation.kind === 'open_task')
  if (task?.kind === 'open_task') return `/tasks/${encodeURIComponent(task.task_id)}`
  return item.access_level === 'full' ? conversationHref(item) : null
}

/**
 * The address of the work an execution belongs to. It resolves to that work's
 * Task or conversation, and shows the work itself when it has neither.
 */
export const sourceWorkPath = (runId: string) => `/runs/${encodeURIComponent(runId)}`

/** Where to read this work, whether or not a Task or conversation owns it. */
export function workHref(item: AgentWorkItem): string | null {
  const owner = workOwnerHref(item)
  if (owner) return owner
  const member = item.identity.kind === 'run' ? item.identity.source_id : item.runs[0]?.run_id
  return member ? sourceWorkPath(member) : null
}
