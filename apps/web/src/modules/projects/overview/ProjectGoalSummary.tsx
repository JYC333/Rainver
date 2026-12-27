import { phoneCompact } from '../../../components/ui/phoneCompact'
import { useState, type ReactNode } from 'react'
import { ChevronDown, Target } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { useAppTranslation } from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'
import { cn } from '../../../lib/utils'
import type { Project } from '../../../types/api'
import { rowTouch } from './WorkList'

/**
 * What this Project is for and what it is on right now: two lines, and the
 * whole of it with its description and editing on request. Until a goal exists
 * this is also where one is asked for — creation does not ask, and the shell
 * carries no readiness checklist.
 */
export function ProjectGoalSummary({ project, goal, needsGoal, onDefineGoal, actions, details }: {
  project: Project
  goal: string | null
  needsGoal: boolean
  /** Absent for a reader, who cannot define one. */
  onDefineGoal?: () => void
  actions?: ReactNode
  details?: ReactNode
}) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const line = cn('min-w-0 break-words', !open && 'line-clamp-1')
  return <section aria-label={t('project_ui.overview.goal_section')} className={cn((open || needsGoal) && 'rounded-lg border border-border bg-card')}>
    <button type="button" aria-expanded={open} aria-label={t(open ? 'project_ui.overview.hide_goal' : 'project_ui.overview.show_goal')} onClick={() => setOpen(value => !value)}
      className={cn('flex w-full items-start gap-3 rounded-lg text-left hover:text-accent-foreground', rowTouch, open || needsGoal ? 'px-4 py-3' : 'py-1')}>
      <Target className="mt-0.5 size-5 shrink-0 text-accent-foreground" aria-hidden />
      <span className="grid min-w-0 flex-1 gap-y-0.5 text-sm">
        <span className="flex gap-2"><span className="shrink-0 text-muted-foreground">{t('project_ui.overview.goal')}</span>
          <span className={cn(line, goal ? 'font-medium' : 'text-muted-foreground')}>{goal ?? t('project_ui.overview.no_goal')}</span></span>
        <span className="flex gap-2"><span className="shrink-0 text-muted-foreground">{t('project_ui.overview.focus')}</span>
          <span className={cn(line, !project.current_focus && 'text-muted-foreground')}>{project.current_focus ?? t('project_ui.overview.no_focus')}</span></span>
      </span>
      <ChevronDown className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} aria-hidden />
    </button>
    {needsGoal && <div data-testid="pulse-needs-goal" className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3">
      <p className="min-w-0 flex-1 basis-60 text-sm text-muted-foreground">{t('project_ui.overview.needs_goal')}</p>
      {onDefineGoal && <Button size="sm" className={phoneCompact} onClick={onDefineGoal}>{t('project_ui.overview.define_goal')}</Button>}
    </div>}
    {open && <div className="reading-touch space-y-3 border-t border-border px-4 py-3">
      {project.description && <div className="space-y-0.5">
        <p className="text-xs text-muted-foreground">{t('project_ui.overview.description')}</p>
        <p className="max-w-2xl whitespace-pre-line break-words text-sm">{project.description}</p>
      </div>}
      {details}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{t('project_ui.overview.updated', { time: formatDateTime(project.updated_at) })}</p>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>}
  </section>
}
