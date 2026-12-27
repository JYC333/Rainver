import { useId, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { SpaceLink as Link } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import { cn } from '../../../lib/utils'
import type { EarlierVersion } from './useFileAnnotations'

/** That annotations stay with the version they were made on: where earlier ones are, and that these are of an earlier one. */
export function PdfVersionNotes({ earlier, outdated, versionPath = path => path }: {
  earlier: readonly EarlierVersion[]
  outdated: boolean
  versionPath?: (openPath: string) => string
}) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false), id = useId()
  const count = earlier.reduce((sum, version) => sum + version.count, 0)
  return <>
    {outdated && <p className="text-xs text-muted-foreground">{t('pdf_viewer.of_earlier_version')}</p>}
    {count > 0 && <div className="text-xs">
      <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)}
        className="flex min-h-7 w-full items-center gap-1 rounded-md text-left text-muted-foreground hover:text-foreground">
        <ChevronRight aria-hidden className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')} />{t('pdf_viewer.on_earlier_versions', { count })}
      </button>
      {open && <ul id={id} className="pb-1 pl-4">{earlier.map(version => <li key={version.version_id}>
        <Link to={versionPath(version.open_path)} className="flex min-h-7 items-center justify-between gap-2 rounded-md px-2 hover:bg-accent">
          <span>{t('pdf_viewer.version_number', { number: version.ordinal })}</span><span className="text-muted-foreground">{t('pdf_viewer.version_annotations', { count: version.count })}</span>
        </Link>
      </li>)}</ul>}
    </div>}
  </>
}
