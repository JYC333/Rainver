import type { ReactNode } from 'react'
import type { WorkDocsStateDto } from '@rainver/protocol'
import { SpaceLink } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import { formatDate } from '../../../i18n/format'

const link = 'min-w-0 break-words text-accent-foreground hover:underline max-md:inline-flex max-md:min-h-[44px] max-md:items-center'

/** What it is, then its state, kept whole and dropped under a long name. */
const item = 'flex flex-wrap items-center gap-x-2'
const said = 'whitespace-nowrap text-xs text-muted-foreground'

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1">
    <dt className="w-28 shrink-0 text-muted-foreground max-md:w-full">{label}</dt>
    <dd className="min-w-0 flex-1 basis-52 space-y-1">{children}</dd>
  </div>
}

/** How far work is, looked up as the page opens: Tasks under way, changes not merged yet and the latest merges. Nothing under way says nothing. */
export function WorkDocsProgress({ progress, projectId }: { progress: WorkDocsStateDto['progress']; projectId: string }) {
  const { t } = useAppTranslation()
  const { tasks, unmerged, merged } = progress
  const total = tasks.in_progress + tasks.waiting_for_review + tasks.blocked
  if (!total && !unmerged.count && !merged.length) return null
  return <div className="space-y-2 border-t border-border pt-3" data-testid="work-docs-progress">
    <p className="text-xs text-muted-foreground">{t('work_docs.progress.about')}</p>
    <dl className="space-y-2 text-sm">
      {total > 0 && <Row label={t('work_docs.progress.tasks')}>
        <ul className="space-y-1">{tasks.items.map(task => <li key={task.task_id} className={item}>
          <SpaceLink to={`/projects/${projectId}/tasks/${task.task_id}`} className={link}>{task.title}</SpaceLink><span className={said}>{t(`board_ui.${task.status}`)}</span>
        </li>)}</ul>
        {total > tasks.items.length && <SpaceLink to={`/projects/${projectId}/board`} className={`text-xs ${link}`}>{t('work_docs.progress.more_tasks', { count: total - tasks.items.length })}</SpaceLink>}
      </Row>}
      {unmerged.count > 0 && <Row label={t('work_docs.progress.unmerged')}>
        <ul className="space-y-1">{unmerged.items.map(change => <li key={change.workspace_id} className={item}>
          <span className="min-w-0 break-words">{change.title ?? t('work_docs.progress.untitled')}</span><span className={said}>{t(`agent_workspaces_ui.state.${change.state}`)}</span>
        </li>)}</ul>
        <SpaceLink to={`/projects/${projectId}/files/workspaces`} className={`text-xs ${link}`}>{t('work_docs.progress.open_changes', { count: unmerged.count })}</SpaceLink>
      </Row>}
      {merged.length > 0 && <Row label={t('work_docs.progress.merged')}>
        <ul className="space-y-1">{merged.map(change => <li key={`${change.workspace_id}:${change.landed_at}`} className={item}>
          <span className="min-w-0 break-words">{change.title ?? t('work_docs.progress.untitled')}</span><span className={said}>{t('work_docs.progress.merged_at', { target: change.target, date: formatDate(change.landed_at) })}</span>
        </li>)}</ul>
      </Row>}
    </dl>
  </div>
}
