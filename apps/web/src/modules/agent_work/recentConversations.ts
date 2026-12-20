import type { ProjectConversation } from '@rainver/protocol'
import { projectsApi, sessionsApi } from '../../api/client'
import { failureKind } from './attentionStore'
import { readWholeList } from './conversationDirectory'
import type { ConversationTarget } from './WorkConversation'

export type ConversationAddress = { spaceId: string; sessionId: string; projectId: string | null; roomId: string | null }
type Entry = ConversationTarget & { activity: string; running?: boolean; runs?: ProjectConversation['running_runs']; integration?: ProjectConversation['workspace_integration_status'] }
const pageSize = 50

/** Restore uses only identifiers as hints. Resolve titles, agent bindings and
 * audiences again through the same non-enrolling lists as the directory. */
export async function readDirectory(spaceId: string, userId: string, signal: AbortSignal, only?: ConversationAddress, onDenied?: () => void) {
  const scope = { spaceId, signal }
  const entries: Entry[] = []
  let incomplete = false
  const failed = (error: unknown) => {
    if (only) throw error
    if (!signal.aborted && failureKind(error) === 'denied') onDenied?.()
    return null
  }
  // An archived Project can still authorize a specific conversation. Its
  // absence from the active directory says nothing about that permission.
  const names = new Map<string, string>()
  if (only) {
    if (only.projectId !== null) {
      if (typeof only.projectId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(only.projectId)) return { entries, incomplete }
      const project = await projectsApi.get(only.projectId, scope)
      if (project.id !== only.projectId || project.space_id !== spaceId || project.current_user_can_read === false || signal.aborted) return { entries, incomplete }
      names.set(project.id, project.name)
    }
  } else {
    const projects = await readWholeList(page => projectsApi.list({ ...page, status: 'active' }, scope), pageSize, signal).catch(failed)
    if (!projects) incomplete = true
    for (const project of projects ?? []) if (project.space_id === spaceId) names.set(project.id, project.name)
  }
  if (!only?.roomId && !signal.aborted) {
    const direct = await readWholeList(({ offset, limit }) =>
      sessionsApi.list({ offset: String(offset), limit: String(limit) }, scope), pageSize, signal).catch(failed)
    if (!direct) incomplete = true
    for (const chat of direct ?? []) {
      if (chat.space_id !== spaceId || chat.user_id !== userId || chat.status !== 'active') continue
      entries.push({ space_id: spaceId, project_id: chat.project_id, projectName: names.get(chat.project_id ?? ''),
        notebook_chat: chat.notebook_chat, session_id: chat.id, room_id: null, agent_id: chat.agent_id ?? null, title: chat.title ?? '', activity: chat.updated_at })
    }
  }
  // Bound concurrency to one Project per Space. Never merge a partial or moving page chain.
  for (const [projectId, projectName] of names) {
    if (signal.aborted) break
    if (only && (!only.roomId || only.projectId !== projectId)) continue
    const rows = await readWholeList(page => projectsApi.conversations(projectId, { ...page, enrol: false }, scope), pageSize, signal)
      .catch(failed)
    if (!rows) incomplete = true
    for (const row of rows ?? []) {
      entries.push({ space_id: spaceId, project_id: projectId, projectName, session_id: row.id, room_id: row.room_id,
        agent_id: null, title: row.title ?? '', activity: row.last_message_at ?? row.created_at, running: row.is_running,
        runs: row.running_runs, integration: row.workspace_integration_status })
    }
  }
  return { entries, incomplete }
}

export function recentFirst(entries: Entry[]) {
  const unique = new Map<string, Entry>()
  for (const entry of entries) {
    const key = JSON.stringify([entry.space_id, entry.session_id])
    const previous = unique.get(key)
    if (!previous || Date.parse(previous.activity) < Date.parse(entry.activity)) unique.set(key, entry)
  }
  return [...unique.values()].sort((a, b) => Date.parse(b.activity) - Date.parse(a.activity)
    || a.space_id.localeCompare(b.space_id) || a.session_id.localeCompare(b.session_id))
}
