import { useSpace } from '../../contexts/SpaceContext'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { Button } from '../../components/ui/button'
import { EmptyState } from '../../components/ui/empty-state'
import { useAppTranslation } from '../../i18n'
import { useSpaceProjectLists } from '../agent_work/projectChoices'
import type { Project } from '../../types/api'
import { ProjectListCard } from './ProjectListCard'

const projectRow = (project: Project) => project

export function AllSpaceProjects({ archived }: { archived: boolean }) {
  const { spaces } = useSpace()
  const { t } = useAppTranslation()
  const label = useSpaceLabel()
  const { bySpace, retry } = useSpaceProjectLists(spaces.map(space => space.id), true, projectRow)
  const groups = spaces.map(space => {
    const entry = bySpace[space.id]
    return {
      space,
      status: entry?.status ?? 'loading',
      projects: entry?.status === 'ready'
        ? entry.projects.filter(project => project.current_user_can_read !== false && (project.status === 'archived') === archived)
        : [],
    }
  })

  if (groups.every(group => (group.status === 'ready' || group.status === 'denied') && group.projects.length === 0)) {
    return <EmptyState title={t('project_list.all_empty')} />
  }

  return (
    <div className="space-y-5">
      {groups.map(({ space, status, projects }) => {
        if (status === 'denied' || (status === 'ready' && !projects.length)) return null
        return (
          <section key={space.id} className="space-y-2" aria-label={label(space.id) ?? space.name}>
            <h2 className="break-words text-sm font-semibold">{label(space.id)}</h2>
            {status === 'loading' ? (
              <p role="status" className="text-sm text-muted-foreground">{t('project_list.all_loading')}</p>
            ) : status !== 'ready' ? (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-sm text-muted-foreground">{t('project_list.all_failed')}</p>
                <Button size="sm" variant="outline" onClick={() => retry(space.id)}>{t('pagination.retry')}</Button>
              </div>
            ) : (
              <div className="grid gap-3 md:grid-cols-2">
                {projects.map(project => <ProjectListCard key={project.id} project={project} spaceId={space.id} />)}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}
