import { useCallback, useEffect, useRef, useState } from 'react'
import { projectsApi } from '../../api/client'
import type { Project } from '../../types/api'
import { failureKind } from './attentionStore'
import { readWholeList } from './conversationDirectory'

/** What the viewer may do in a listed Project: edit, read, or only see it listed (a Space admin who is not a member). */
export type ProjectAccessLabel = 'write' | 'read' | 'listed'
export type ProjectChoice = { id: string; name: string; spaceId: string; access: ProjectAccessLabel; archived: boolean }
export type SpaceProjects<T = ProjectChoice> = { status: 'loading' | 'ready' | 'denied' | 'failed' | 'offline' | 'changed'; projects: T[] }

/** The Project list's largest page, so a Space's whole list takes as few reads as possible. */
const PAGE = 200

export function projectChoice(project: Project): ProjectChoice {
  return {
    id: project.id, name: project.name, spaceId: project.space_id, archived: project.status === 'archived',
    access: project.current_user_can_write ? 'write' : project.current_user_can_read === false ? 'listed' : 'read',
  }
}

/**
 * The Projects the person may list in each given Space, for the Project
 * filter. Each Space is read completely (every page of `GET /projects`, both
 * statuses, as one verified list version) in its own source Space, so the
 * server reauthorizes every read there; nothing is aggregated on the server.
 * Reads start only while `active` (the picker is open) and are repeated on
 * each opening. A Space's rows stay while it is reread and after a transient
 * failure (labelled); a refusal removes them.
 */
export function useProjectChoices(spaceIds: readonly string[], active: boolean) {
  return useSpaceProjectLists(spaceIds, active, projectChoice)
}

export function useSpaceProjectLists<T>(spaceIds: readonly string[], active: boolean, projectRow: (project: Project) => T) {
  const [bySpace, setBySpace] = useState<Record<string, SpaceProjects<T>>>({})
  const requests = useRef(new Map<string, AbortController>())
  const read = useCallback((spaceId: string) => {
    requests.current.get(spaceId)?.abort()
    const controller = new AbortController()
    requests.current.set(spaceId, controller)
    const settle = (status: SpaceProjects['status'], projects?: T[]) => {
      if (controller.signal.aborted) return
      requests.current.delete(spaceId)
      setBySpace(current => ({ ...current, [spaceId]: { status, projects: projects ?? current[spaceId]?.projects ?? [] } }))
    }
    setBySpace(current => ({ ...current, [spaceId]: { status: 'loading', projects: current[spaceId]?.projects ?? [] } }))
    readWholeList<Project>((page, signal) => projectsApi.list({ limit: page.limit, offset: page.offset }, { spaceId, signal }), PAGE, controller.signal)
      .then(items => items ? settle('ready', items.map(projectRow)) : settle('changed'))
      .catch(cause => {
        const kind = failureKind(cause)
        settle(kind, kind === 'denied' ? [] : undefined)
      })
  }, [projectRow])
  const key = spaceIds.join('\n')
  useEffect(() => {
    if (!active) return
    for (const spaceId of key ? key.split('\n') : []) read(spaceId)
  }, [active, key, read])
  useEffect(() => {
    const running = requests.current
    return () => { for (const request of running.values()) request.abort() }
  }, [])
  return { bySpace, retry: read }
}
