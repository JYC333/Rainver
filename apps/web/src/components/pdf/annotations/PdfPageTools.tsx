import { Bookmark, SquareDashed } from 'lucide-react'
import { useAppTranslation } from '../../../i18n'
import { cn } from '../../../lib/utils'
import { coarsePointer } from '../../reader/ReaderSelectionToolbar'
import { useReaderShortcuts } from '../../reader/readerShortcuts'
import { Button } from '../../ui/button'
import type { AreaTrouble } from './areaSelection'

/** What can be kept of a page without selecting text: an area of it, or the page itself. `later` means that this is not possible yet; a press then says why. */
export function PdfPageTools({ selectingArea, bookmarked, later, disabled, onArea, onBookmark }: {
  selectingArea: boolean
  bookmarked: boolean
  later: boolean
  /** While no document is open. */
  disabled: boolean
  onArea: () => void
  onBookmark: () => void
}) {
  const { t } = useAppTranslation()
  const { hint } = useReaderShortcuts()
  const area = t(selectingArea ? 'pdf_viewer.area_end' : 'pdf_viewer.area'), bookmark = t(bookmarked ? 'pdf_viewer.bookmark_remove' : 'pdf_viewer.bookmark')
  const look = cn('aria-pressed:bg-accent aria-pressed:text-accent-foreground', later && 'opacity-50')
  return <>
    <Button variant="ghost" size="icon-sm" className={look} disabled={disabled} aria-pressed={selectingArea} aria-disabled={later || undefined} aria-label={area} title={hint(area, 'area')} onClick={onArea}><SquareDashed className="size-4" /></Button>
    <Button variant="ghost" size="icon-sm" className={look} disabled={disabled} aria-pressed={bookmarked} aria-disabled={later || undefined} aria-label={bookmark} title={hint(bookmark, 'bookmark')} onClick={onBookmark}>
      <Bookmark className={cn('size-4', bookmarked && 'fill-current')} />
    </Button>
  </>
}

/** How to mark an area, for as long as one is awaited. Below the pages, so that it covers none, and clear of Shell's floating buttons on the right. */
export function PdfAreaHint({ trouble, onEnd }: { trouble: AreaTrouble | null; onEnd: () => void }) {
  const { t } = useAppTranslation()
  return <div className="reading-touch flex shrink-0 items-center gap-3 border-t border-border bg-card py-1.5 pl-3 pr-20 md:pr-32">
    <Button variant="outline" size="sm" className="shrink-0" onClick={onEnd}>{t('pdf_viewer.area_cancel')}</Button>
    <p role="status" className="min-w-0 flex-1 text-xs">{trouble && <span className="font-medium">{t(`pdf_viewer.area_${trouble}`)} </span>}{t(coarsePointer() ? 'pdf_viewer.area_hint_touch' : 'pdf_viewer.area_hint')}</p>
  </div>
}
