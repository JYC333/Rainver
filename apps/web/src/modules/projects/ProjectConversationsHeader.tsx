import type { ReactNode } from 'react'
import { useParams } from 'react-router-dom'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'

const views = [
  { path: 'conversations', label: 'project_ui.conversations.all' },
  { path: 'rooms', label: 'project_ui.nav.rooms' },
  { path: 'agents', label: 'project_ui.nav.agents' },
] as const

/**
 * The top of the three conversation pages of a Project. They stay three pages
 * because they are three things: every conversation this person may read, the
 * Rooms that decide who reads one, and the Agents that work here without being
 * in any Room.
 */
export function ProjectConversationsHeader({ current, title, description, actions }: {
  current: (typeof views)[number]['path']
  title: string
  description: string
  actions?: ReactNode
}) {
  const { t } = useAppTranslation()
  const { projectId = '' } = useParams()
  return <header className="space-y-2">
    <h1 className="sr-only">{title}</h1>
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <nav aria-label={t('project_ui.conversations.views')} className="inline-flex max-w-full items-center rounded-lg bg-muted p-1 max-md:-my-1 max-md:bg-transparent max-md:p-0">
        {views.map(view => <SpaceLink key={view.path} to={`/projects/${projectId}/${view.path}`} aria-current={view.path === current ? 'page' : undefined}
          className={cn('inline-flex items-center justify-center whitespace-nowrap rounded-md px-3 py-1 text-sm font-medium max-md:min-h-[44px]',
            view.path === current ? 'bg-background text-accent-foreground shadow-xs max-md:bg-transparent max-md:shadow-none max-md:underline max-md:decoration-2 max-md:underline-offset-8' : 'text-muted-foreground hover:text-foreground')}>
          {t(view.label)}
        </SpaceLink>)}
      </nav>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
    <p className="max-w-2xl text-sm text-muted-foreground">{description}</p>
  </header>
}
