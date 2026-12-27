import { useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { ArrowUpLeft, BookOpen, ListTree, Pencil } from 'lucide-react'
import { Button } from '../ui/button'
import { ReaderOutline } from '../reader/ReaderOutline'
import { documentHeadings, type ReaderHeading } from './readerNavigation'
import { useAppTranslation } from '../../i18n'

type ScrollPoint = { pane: HTMLElement; top: number }

/** Brings a heading to the middle of the pane, and answers where the pane was. */
function jumpToHeading(editor: Editor, heading: ReaderHeading, reading: boolean): ScrollPoint | null {
  const element = editor.view.nodeDOM(heading.pos)
  const pane = editor.view.dom.closest<HTMLElement>('[data-note-scroll-pane]')
  if (!(element instanceof HTMLElement) || !pane) return null
  const from = { pane, top: pane.scrollTop }
  if (reading) {
    element.tabIndex = -1
    element.focus({ preventScroll: true })
  } else {
    editor.commands.setTextSelection(heading.pos + 1)
    editor.view.focus()
  }
  const headingRect = element.getBoundingClientRect()
  const paneRect = pane.getBoundingClientRect()
  pane.scrollTop += headingRect.top - paneRect.top - (pane.clientHeight - headingRect.height) / 2
  return from
}

/** The headings of an open Note, in a panel beside it. */
export function NoteOutline({ editor, reading, onJump }: { editor: Editor; reading: boolean; onJump?: () => void }) {
  const { t } = useAppTranslation()
  const headings = documentHeadings(editor.state.doc)
  if (!headings.length) return <p className="text-sm text-muted-foreground">{t('reading.outlineEmpty')}</p>
  const top = Math.min(...headings.map(heading => heading.level))
  return <ol aria-label={t('reading.outline')} className="space-y-0.5">
    {headings.map(heading => <li key={heading.pos}>
      <button type="button" style={{ paddingInlineStart: `${0.5 + (heading.level - top) * 0.75}rem` }}
        className="w-full rounded-md py-1.5 pe-2 text-start text-sm leading-snug text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => { onJump?.(); jumpToHeading(editor, heading, reading) }}>{heading.text}</button>
    </li>)}
  </ol>
}

export function NoteReadingTools({ editor, reading, onReadingChange, insert, onOutlineOpen }: {
  editor: Editor
  reading: boolean
  onReadingChange?: (reading: boolean) => void
  insert?: { open: boolean; toggle: () => void }
  onOutlineOpen: () => void
}) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [current, setCurrent] = useState<number | null>(null)
  const [returnPoint, setReturnPoint] = useState<ScrollPoint | null>(null)
  const pendingReturn = useRef<ScrollPoint | null>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    const point = pendingReturn.current
    if (!point) return
    pendingReturn.current = null
    // Removing the return button can unwrap the sticky toolbar on narrow screens.
    // Restore the offset after that layout change.
    toggleRef.current?.focus({ preventScroll: true })
    point.pane.scrollTop = point.top
  }, [returnPoint])

  function jump(heading: ReaderHeading) {
    const from = jumpToHeading(editor, heading, reading)
    if (!from) return
    setReturnPoint(from)
    setCurrent(heading.blockIndex)
    setOpen(false)
  }

  return <div className="max-w-full">
    <div className="reading-touch flex flex-wrap items-center gap-1">
      {insert && <Button type="button" size="sm" variant="ghost"
        data-note-insert-control aria-expanded={insert.open} onClick={() => {
          setOpen(false)
          insert.toggle()
        }}>{t('knowledge_ui.note_input.insert')}</Button>}
      {onReadingChange && <Button type="button" size="sm" variant="ghost" aria-pressed={reading}
        onClick={() => onReadingChange(!reading)}>
        {reading ? <Pencil className="size-4" /> : <BookOpen className="size-4" />}
        {t(reading ? 'knowledge_ui.note_input.edit' : 'knowledge_ui.note_input.read')}
      </Button>}
      <Button ref={toggleRef} type="button" size="sm" variant="ghost" aria-expanded={open}
        onClick={() => { if (!open) onOutlineOpen(); setOpen(!open) }}>
        <ListTree className="size-4" />{t('reading.outline')}
      </Button>
      {returnPoint && <Button type="button" size="sm" variant="ghost" onClick={() => {
        pendingReturn.current = returnPoint
        setReturnPoint(null)
        setCurrent(null)
      }}>
        <ArrowUpLeft className="size-4" />{t('knowledge_ui.note_input.jump_back')}
      </Button>}
    </div>
    {open && <div data-note-outline="" className="absolute left-0 top-full z-10 max-h-[45vh] w-max max-w-full overflow-auto rounded-b-md border border-border bg-background shadow-lg"
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        setOpen(false)
        toggleRef.current?.focus()
      }}>
      <ReaderOutline headings={documentHeadings(editor.state.doc)} currentBlock={current} overlay={false}
        onSelect={jump} onClose={() => { setOpen(false); toggleRef.current?.focus() }} />
    </div>}
  </div>
}
