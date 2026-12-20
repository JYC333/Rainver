import { useAppTranslation } from '../../i18n'
import { StatusBadge } from '../../components/ui/badge'
import { useLocalDay } from '../../lib/useLocalDay'

/** The overview's title line: what this page is, and today. The Project itself is named in the sidebar. */
export function ProjectPageHeading({ title, archived }: { title: string; archived?: boolean }) {
  const { t, locale } = useAppTranslation()
  const day = useLocalDay()
  const date = new Date(`${day}T00:00`)
  return <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
    <div className="flex items-center gap-2">
      <h1 className="text-xl font-semibold">{title}</h1>
      {archived && <StatusBadge status="archived" label={t('project_ui.overview.archived')} />}
    </div>
    <p className="text-sm text-muted-foreground"><time dateTime={day}>{new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', weekday: 'long' }).format(date)}</time></p>
  </header>
}
