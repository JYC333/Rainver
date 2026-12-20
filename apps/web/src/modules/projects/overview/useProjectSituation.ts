import { useCallback, useEffect, useRef, useState } from 'react'
import { projectsApi } from '../../../api/client'
import { useProjectLiveRefresh } from '../../../hooks/useProjectLiveRefresh'
import { sessionEpoch } from '../../../lib/sessionResidue'
import type { ProjectBoard, ProjectWorkUpdate } from '../../../types/api'

type Moving = Awaited<ReturnType<typeof projectsApi.getMovingCards>>['cards']
type Conversations = Awaited<ReturnType<typeof projectsApi.conversations>>['items']
/** Undefined until read; null when the latest read failed, so nothing reports a failure as "none". */
export interface ProjectSituation {
  moving?: Moving | null
  updates?: ProjectWorkUpdate[] | null
  cards?: ProjectBoard['cards'] | null
  conversations?: Conversations | null
}

/** Days shown ahead, today included. */
export const SCHEDULE_DAYS = 7
const addDays = (day: string, days: number) => {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
export const lastScheduleDay = (today: string) => addDays(today, SCHEDULE_DAYS - 1)

/**
 * The reads behind the overview, each one the same authorized read its own
 * page makes. They settle separately: one that fails leaves the others shown.
 *
 * The Space Calendar is deliberately not among them. Its events name no
 * Project, so one shown here would be a guess about somebody's personal or
 * family life. Only this Project's own dated Tasks are its schedule.
 */
export function useProjectSituation(projectId: string) {
  const [state, setState] = useState<{ projectId: string; value: ProjectSituation }>({ projectId, value: {} })
  const version = useRef(0)
  const put = useCallback((change: ProjectSituation) => setState(current =>
    ({ projectId, value: { ...(current.projectId === projectId ? current.value : {}), ...change } })), [projectId])
  useEffect(() => () => { version.current += 1 }, [projectId])

  const load = useCallback(async () => {
    // A late answer for a Project or a person since left says nothing about this one.
    const mine = ++version.current, epoch = sessionEpoch()
    const settle = async <K extends keyof ProjectSituation>(key: K, read: Promise<ProjectSituation[K]>) => {
      let value: ProjectSituation[K] | null
      try { value = await read } catch { value = null }
      if (mine === version.current && epoch === sessionEpoch()) put({ [key]: value } as ProjectSituation)
    }
    await Promise.all([
      settle('moving', projectsApi.getMovingCards(projectId).then(page => page.cards)),
      settle('updates', projectsApi.updates(projectId, { limit: 3 }).then(page => page.items)),
      settle('cards', projectsApi.getBoard(projectId).then(board => board.cards)),
      // `enrol: false`: looking at the overview joins no Room.
      settle('conversations', projectsApi.conversations(projectId, { limit: 3, enrol: false }).then(page => page.items)),
    ])
  }, [projectId, put])
  useProjectLiveRefresh(projectId, load, true, load)

  const value = state.projectId === projectId ? state.value : {}
  return {
    ...value,
    failed: Object.values(value).some(part => part === null),
    retry: () => { void load() },
  }
}
