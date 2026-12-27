import { useState } from 'react'
import { ListPlus, MessageSquarePlus, SquarePen } from 'lucide-react'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import { SpaceLink, useSpaceNavigate } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { Button } from '../../components/ui/button'
import { StatusBadge } from '../../components/ui/badge'
import { useLocalDay } from '../../lib/useLocalDay'
import { quickActionState } from './quickAction'

/** The overview's title line: what this page is, today, and the three things a person starts from here (none outside the Project's own pages). */
export function ProjectPageHeading({ title, archived, projectId, canWrite = false }: { title: string; archived?: boolean; projectId?: string; canWrite?: boolean }) {
  const { t, locale } = useAppTranslation()
  const navigate = useSpaceNavigate()
  const [opening, setOpening] = useState(false)
  const day = useLocalDay()
  const date = new Date(`${day}T00:00`)
  async function newConversation() {
    if (!projectId) return
    setOpening(true)
    try {
      // The Project's shared Room; a limited group is chosen under Chat.
      const { room } = await projectsApi.mainlineRoom(projectId)
      navigate(`/projects/${projectId}/rooms?room=${room.id}&new=1`)
    } catch (error) {
      toast.error(errMsg(error))
      setOpening(false)
    }
  }
  const quick = 'max-md:min-h-[44px] max-md:flex-1 max-md:px-1.5'
  return <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
    <div className="flex items-baseline gap-2 max-md:w-full max-md:justify-between">
      <h1 className="text-xl font-semibold max-md:text-base">{title}</h1>
      {archived && <StatusBadge status="archived" label={t('project_ui.overview.archived')} />}
      <p className="text-sm text-muted-foreground"><time dateTime={day}>{new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', weekday: 'long' }).format(date)}</time></p>
    </div>
    {projectId && <div role="group" aria-label={t('project_ui.quick.label')} className="flex items-center gap-1 max-md:w-full">
      <Button size="sm" variant="ghost" className={quick} disabled={opening} onClick={() => void newConversation()}><MessageSquarePlus className="size-4" aria-hidden />{t('project_ui.quick.conversation')}</Button>
      {canWrite && <>
        <Button asChild size="sm" variant="ghost" className={quick}><SpaceLink to={`/projects/${projectId}/board`} state={quickActionState('task')}><ListPlus className="size-4" aria-hidden />{t('project_ui.quick.task')}</SpaceLink></Button>
        <Button asChild size="sm" variant="ghost" className={quick}><SpaceLink to={`/projects/${projectId}/notes`} state={quickActionState('note')}><SquarePen className="size-4" aria-hidden />{t('project_ui.quick.note')}</SpaceLink></Button>
      </>}
    </div>}
  </header>
}
