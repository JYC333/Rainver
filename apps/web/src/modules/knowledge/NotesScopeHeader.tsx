import type { ReactNode } from 'react'
import { CalendarDays, List, SquareKanban, Table2 } from 'lucide-react'
import type { NoteView } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'

const modes = { list: List, table: Table2, board: SquareKanban, calendar: CalendarDays }

/** The same notes as a list, a table, a board or a calendar. */
export function NoteModeSwitch({ mode, change }: { mode: NoteView['mode']; change: (mode: NoteView['mode']) => void }) {
  const { t } = useAppTranslation()
  return <div role="group" aria-label={t('knowledge_ui.metadata.views')} className="inline-flex shrink-0 rounded-md border border-border bg-muted p-0.5">
    {(Object.keys(modes) as NoteView['mode'][]).map(name => {
      const Icon = modes[name], label = t('knowledge_ui.metadata.' + name)
      return <button key={name} type="button" aria-pressed={mode === name} aria-label={label} title={label} onClick={() => { if (mode !== name) change(name) }}
        className={cn('grid h-7 w-8 place-items-center rounded-sm text-muted-foreground hover:text-foreground max-md:h-[44px] max-md:w-[44px]', mode === name && 'bg-accent text-accent-foreground hover:text-accent-foreground')}>
        <Icon aria-hidden className="size-4" /></button>
    })}
  </div>
}

/** What is being looked at, and what can be done with all of it. */
export function ScopeHeading({ leading, path, title, detail, children }: { leading?: ReactNode; path?: ReactNode; title: string; detail?: string; children?: ReactNode }) {
  return <div className="flex min-w-0 items-center gap-1.5">
    {leading}
    <div className="min-w-0 flex-1">
      {path}
      <h2 className="truncate text-lg font-semibold" title={title}>{title}</h2>
      {detail && <p className="truncate text-xs text-muted-foreground">{detail}</p>}
    </div>
    {children}
  </div>
}
