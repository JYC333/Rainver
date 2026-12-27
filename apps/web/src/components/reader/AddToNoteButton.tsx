import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { NotebookPen } from 'lucide-react'
import { toast } from 'sonner'
import { readingNotesApi } from '../../api/client'
import { publishNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { useMountedSession } from '../../hooks/useMountedSession'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { Button } from '../ui/button'

/** Puts a reference to the annotation into the person's note of the document. The first one makes that note. */
export function AddToNoteButton({ annotationId, spaceId }: { annotationId: string; spaceId: string | null }) {
  const { t } = useAppTranslation(), inSession = useMountedSession(), navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const add = async () => {
    if (busy) return
    setBusy(true)
    try {
      const note = await readingNotesApi.addToNote(annotationId, t('reading.documentNoteTitle'), spaceId ? { spaceId } : {})
      publishNoteChanged({ noteId: note.id, projectId: null, reason: 'edit' })
      if (inSession()) toast.success(t('reading.addedToNote'), { action: { label: t('knowledge_ui.reading_notes.open_note'), onClick: () => navigate(spacePath(note.space_id, `/knowledge/notes/${encodeURIComponent(note.id)}`)) } })
    } catch (error) { if (inSession()) toast.error(errMsg(error)) } finally { if (inSession()) setBusy(false) }
  }
  return <div className="reading-touch flex"><Button variant="outline" size="sm" className="h-7 text-xs" disabled={busy} onClick={() => void add()}><NotebookPen className="size-3" />{t('reading.addToNote')}</Button></div>
}
