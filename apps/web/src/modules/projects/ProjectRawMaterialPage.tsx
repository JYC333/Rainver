import { useParams } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { ActivityQueue } from '../activity/ActivityQueue'

/**
 * A Project's raw material, in the Project.
 *
 * The records are the Space's one review queue filtered to this Project — not
 * a second queue, and not a second implementation of one: the list, the
 * filters and the review/archive actions are {@link ActivityQueue}, mounted
 * here pinned. The queue stays inside the Project.
 */
export default function ProjectRawMaterialPage() {
  const { projectId = '' } = useParams()
  const { t } = useAppTranslation()

  return (
    <div className="space-y-4 p-4 md:p-6">
      <Button size="sm" variant="ghost" asChild className="-ml-2 min-h-[44px] md:min-h-0"><SpaceLink to={`/projects/${projectId}/sources`}><ArrowLeft className="size-4" aria-hidden />{t('materials.back')}</SpaceLink></Button>
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t('materials.raw')}</h1>
        <p className="text-sm text-muted-foreground">{t('materials.raw_help')}</p>
      </div>
      <ActivityQueue projectId={projectId} />
    </div>
  )
}
