import { Target } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Card } from '../../components/ui/card'
import { spacePath } from '../../core/spacePath'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import type { Project } from '../../types/api'

export function ProjectListCard({ project, spaceId }: { project: Project; spaceId: string }) {
  const { t } = useAppTranslation()
  return (
    <Link
      to={spacePath(spaceId, `/projects/${encodeURIComponent(project.id)}`)}
      aria-label={project.name}
      className="group block min-w-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Card className="mb-0 h-full p-4 transition-colors group-hover:bg-accent/30">
        <div className="mb-2 flex flex-wrap items-start gap-2">
          <span className="min-w-0 flex-1 break-words text-sm font-medium leading-snug">{project.name}</span>
          <StatusBadge status={project.status} label={t('project_list.' + project.status, { defaultValue: project.status })} />
          {project.current_user_can_read === false && <Badge variant="outline">{t('management_ui.project_members.limited')}</Badge>}
        </div>
        {project.description && (
          <p className="mb-2 line-clamp-2 text-xs text-muted-foreground">{project.description}</p>
        )}
        {project.current_focus && (
          <div className="mb-2 flex items-start gap-1.5">
            <Target className="mt-0.5 size-3 shrink-0 text-accent-foreground" />
            <p className="line-clamp-1 text-xs text-accent-foreground">{project.current_focus}</p>
          </div>
        )}
        <p className="mt-2 text-xs text-muted-foreground">{t('project_list.updated', { date: formatDateTime(project.updated_at) })}</p>
      </Card>
    </Link>
  )
}
