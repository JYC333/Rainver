import { useCallback, useEffect, useState } from 'react'
import { LayoutTemplate, Plus, Upload } from 'lucide-react'
import type { MyNoteRow, MyNotesPage } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import { noteDate } from './noteDates'

/** Shown while no note is open: the way back to what the person last worked on, and into something new. */
export function NotesHome({ source, revision, readLocal, open, create, template, importNotes, disabled }: {
  source: string; revision: number; readLocal?: (params: URLSearchParams) => MyNotesPage
  open: (note: MyNoteRow) => void; create: () => void; template?: () => void; importNotes?: () => void; disabled: boolean
}) {
  const { t } = useAppTranslation()
  const [notes, setNotes] = useState<MyNoteRow[]>([])
  const load = useCallback(async (signal: AbortSignal) => {
    const params = new URLSearchParams(source ? { source } : {})
    try {
      const page = readLocal ? readLocal(params) : await notesApi.mine(params, signal)
      if (!signal.aborted) setNotes(page.items.slice(0, 4))
    } catch { if (!signal.aborted) setNotes([]) }
  }, [readLocal, source])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load, revision])
  return <div className="h-full overflow-y-auto">
    <section aria-labelledby="notes-home" className="mx-auto max-w-2xl px-6 py-16">
      <h2 id="notes-home" className="text-xl font-semibold">{t(notes.length ? 'knowledge_ui.workbench.continueWriting' : 'knowledge_ui.workbench.startWriting')}</h2>
      {notes.length > 0 && <>
        <p className="mt-1 text-sm text-muted-foreground">{t('knowledge_ui.workbench.recentHint')}</p>
        <ul className="mt-4 grid gap-3 sm:grid-cols-2">
          {notes.map(note => <li key={note.id}>
            <button type="button" onClick={() => open(note)}
              className="flex h-full w-full min-w-0 flex-col rounded-lg border border-border bg-card p-3.5 text-start hover:border-muted-foreground/50 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring">
              <span className="block w-full truncate text-sm font-semibold">{note.title.trim() || t('knowledge_ui.mine.untitled')}</span>
              <span className="mt-1 line-clamp-2 min-h-[2.6em] w-full text-xs text-muted-foreground">{note.excerpt}</span>
              <span className="mt-2 text-xs text-muted-foreground">{noteDate(note.updated_at, t('knowledge_ui.workbench.yesterday'))}</span>
            </button>
          </li>)}
        </ul>
      </>}
      <div className="mt-6 flex flex-wrap gap-2">
        <Button size="sm" className="h-8" disabled={disabled} onClick={create}><Plus className="size-4" />{t('knowledge_ui.desk.create')}</Button>
        {template && <Button size="sm" variant="outline" className="h-8" disabled={disabled} onClick={template}><LayoutTemplate className="size-4" />{t('knowledge_ui.workbench.fromTemplate')}</Button>}
        {importNotes && <Button size="sm" variant="outline" className="h-8" onClick={importNotes}><Upload className="size-4" />{t('knowledge_ui.workbench.importNotes')}</Button>}
      </div>
    </section>
  </div>
}
