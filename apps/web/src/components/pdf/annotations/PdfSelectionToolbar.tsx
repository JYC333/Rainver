import { Copy, MessageSquare, Sparkles } from 'lucide-react'
import { READER_FILE_COLORS, type ReaderFileAnnotation } from '@rainver/protocol'
import { useAppTranslation } from '../../../i18n'
import type { SelectionRect } from '../../editor/ReadOnlyTiptapReader'
import { coarsePointer, SelectionToolbar } from '../../reader/ReaderSelectionToolbar'
import { useReaderShortcuts } from '../../reader/readerShortcuts'
import { Button } from '../../ui/button'

/** Eight buttons of 36px. A note takes the place of seven of them. */
const WIDTH = 8 * 36 + 7 * 2 + 10, NOTE_WIDTH = 320

/** What can be done with the selected text: a highlight in one of the colours, a comment, a question to the Assistant, a copy. `note` says why no more than a copy is possible. */
export function PdfSelectionToolbar({ rect, note, pending, color: last, onHighlight, onComment, onAsk, onCopy, onPressChange }: {
  rect: SelectionRect | null
  note?: string
  pending: boolean
  /** The colour that the shortcut takes. */
  color: ReaderFileAnnotation['color']
  onHighlight: (color: ReaderFileAnnotation['color']) => void
  onComment: () => void
  onAsk: () => void
  onCopy?: () => void
  onPressChange: (pressed: boolean) => void
}) {
  const { t } = useAppTranslation()
  const { hint } = useReaderShortcuts()
  return <SelectionToolbar rect={coarsePointer() ? null : rect} width={note ? NOTE_WIDTH : WIDTH} onPressChange={onPressChange}>
    {note ? <p role="status" className="max-w-[270px] px-2 text-xs">{note}</p> : <>
      {READER_FILE_COLORS.map(color => {
        const name = t('pdf_viewer.highlight_in', { color: t(`reading.color_${color}`) })
        return <Button key={color} variant="ghost" size="icon" className="size-9" disabled={pending} aria-label={name} title={color === last ? hint(name, 'highlight') : name} onClick={() => onHighlight(color)}>
          <span aria-hidden className="annotation-swatch size-5" data-color={color} />
        </Button>
      })}
      <Button variant="ghost" size="icon" className="size-9" disabled={pending} aria-label={t('reading.actionComment')} title={hint(t('reading.actionComment'), 'comment')} onClick={onComment}><MessageSquare className="size-4" /></Button>
      <Button variant="ghost" size="icon" className="size-9" aria-label={t('pdf_questions.open_selection')} title={t('pdf_questions.open_selection')} onClick={onAsk}><Sparkles className="size-4" /></Button>
    </>}
    {onCopy && <Button variant="ghost" size="icon" className="size-9 shrink-0" aria-label={t('reading.copyQuote')} title={t('reading.copyQuote')} onClick={onCopy}><Copy className="size-4" /></Button>}
  </SelectionToolbar>
}
