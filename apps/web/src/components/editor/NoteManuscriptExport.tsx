import { useContext, useEffect, useRef, useState } from 'react'
import type { Schema } from '@tiptap/pm/model'
import { BookOpen, Download } from 'lucide-react'
import { toast } from 'sonner'
import { notesApi } from '../../api/client'
import { useAppTranslation } from '../../i18n'
import type { Note } from '../../types/api'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../ui/dialog'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { NoteBlockReferenceScope } from './NoteBlockReference'
import { manuscript } from './noteManuscript'
import type { ManuscriptNote } from './types'

export function NoteManuscriptExport({ schema, openNotes = [] }: { schema: Schema; openNotes?: ManuscriptNote[] }) {
  const scope = useContext(NoteBlockReferenceScope)
  const { t, locale } = useAppTranslation()
  const [pending, setPending] = useState(false)
  const [open, setOpen] = useState(false)
  const [bookTitle, setBookTitle] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [failure, setFailure] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  if (!scope?.hostNoteId || !scope.reading) return null
  const id = scope.hostNoteId
  const selected = chosen.filter(id => openNotes.some(note => note.id === id))
  const order = new Map(selected.map((id, index) => [id, index + 1]))
  const unselected = openNotes.length + 1
  const chapterOptions = [...openNotes].sort((a, b) => (order.get(a.id) ?? unselected) - (order.get(b.id) ?? unselected))
  function changeOpen(next: boolean) {
    setOpen(next)
    if (next) {
      setFailure('')
      setBookTitle(t('knowledge_ui.note_input.book_title'))
      setChosen([])
    } else {
      active.current?.abort()
    }
  }
  async function download(ids: string[], collectionTitle?: string) {
    if (active.current || !scope?.isCurrent()) return
    const controller = new AbortController()
    active.current = controller
    setPending(true)
    setFailure('')
    let readingChapter: string | undefined
    try {
      const notes: Note[] = []
      for (const noteId of ids) {
        readingChapter = openNotes.find(item => item.id === noteId)?.title
        const note = await notesApi.get(noteId, { spaceId: scope.spaceId, signal: controller.signal })
        if (controller.signal.aborted || !scope.isCurrent()) return
        if (note.id !== noteId || note.space_id !== scope.spaceId || note.can_read_content !== true || note.status === 'deleted') {
          throw new Error('Note unavailable')
        }
        notes.push(note)
      }
      readingChapter = undefined
      const untitled = t('knowledge_ui.note_input.untitled')
      const title = collectionTitle?.trim() || notes[0].title.trim() || untitled
      const blob = manuscript(notes, schema, title, locale, { untitled, contents: t('reading.outline'),
        reference: t('knowledge_ui.note_input.export_reference'), query: t('knowledge_ui.note_input.export_query'), excerpt: t('knowledge_ui.reading_excerpt.exported') })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = (title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 100) || 'note') + '.html'
      document.body.append(link)
      try { link.click() } finally {
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      setOpen(false)
    } catch {
      if (!controller.signal.aborted && scope.isCurrent()) {
        const message = collectionTitle && readingChapter
          ? t('knowledge_ui.note_input.chapter_failed', { title: readingChapter }) : t('knowledge_ui.note_input.export_failed')
        if (collectionTitle) setFailure(message)
        else toast.error(message)
      }
    } finally {
      active.current = null
      if (scope.isCurrent()) setPending(false)
    }
  }
  return <>
    <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void download([id])}>
      <Download className="size-4" />{t('knowledge_ui.note_input.export_html')}
    </Button>
    {openNotes.length > 1 && <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild><Button type="button" size="sm" variant="ghost" disabled={pending}>
        <BookOpen className="size-4" />{t('knowledge_ui.note_input.compile')}
      </Button></DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>{t('knowledge_ui.note_input.compile')}</DialogTitle>
          <DialogDescription>{t('knowledge_ui.note_input.chapter_order')}</DialogDescription>
        </DialogHeader>
        <Label htmlFor="note-manuscript-title">{t('knowledge_ui.note_input.title_label')}</Label>
        <Input id="note-manuscript-title" value={bookTitle} disabled={pending} onChange={e => setBookTitle(e.target.value)} />
        <div className="mt-3 flex justify-between text-xs text-muted-foreground">
          <span>{t('knowledge_ui.desk.saved')}</span><span>{selected.length} / {openNotes.length}</span>
        </div>
        <div className="mt-2 grid gap-1">
          {chapterOptions.map(note => {
            const position = order.get(note.id)
            return <Button key={note.id} type="button" variant={position ? 'outline' : 'ghost'} size="sm"
              aria-pressed={Boolean(position)} disabled={pending} className="h-auto min-h-8 justify-start whitespace-normal text-start"
              onClick={() => {
                setFailure('')
                setChosen(position ? selected.filter(item => item !== note.id) : [...selected, note.id])
              }}>
              {position && <span className="tabular-nums">{position}.</span>}
              <span className="min-w-0 break-words">{note.title}</span>
            </Button>
          })}
        </div>
        {failure && <p role="alert" className="mt-2 text-sm text-destructive">{failure}</p>}
        <DialogFooter><Button type="button" disabled={pending || selected.length < 2 || !bookTitle.trim()}
          onClick={() => void download(selected, bookTitle)}>{t('knowledge_ui.note_input.export_chapters', {count: selected.length})}</Button></DialogFooter>
      </DialogContent>
    </Dialog>}
  </>
}
