import { phoneCompact } from '../../components/ui/phoneCompact'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { notesApi } from '../../api/client'
import type { RequestOptions } from '../../api/transport'
import { Button } from '../../components/ui/button'
import { copyText } from '../../components/reader/readerClipboard'
import { useSpace } from '../../contexts/SpaceContext'
import { spacePath } from '../../core/navigation'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { useAppTranslation } from '../../i18n'
import type { NoteBlockBacklink } from '../../types/api'
import { NoteBlockBacklinkRows } from './NoteBlockBacklinks'

type Props = {
  kind: 'object' | 'source-item' | 'task' | 'artifact' | 'conversation'
  id: string
  path: string
}

export function ProjectFileNoteReferences({ project, folder, file }: { project: string; folder: string; file: string }) {
  const { activeSpaceId, userId } = useSpace()
  const read = useCallback((options: RequestOptions) => notesApi.projectFileBlockBacklinks(project, folder, file, options), [project, folder, file])
  if (!activeSpaceId) return null
  const path = `/projects/${encodeURIComponent(project)}/files?${new URLSearchParams({ folder, path: file })}`
  return <References key={JSON.stringify([activeSpaceId, userId, path])} spaceId={activeSpaceId} path={path}
    read={read} />
}

export function ObjectNoteReferences({ kind, id, path }: Props) {
  const { activeSpaceId, userId } = useSpace()
  const read = useCallback((options: RequestOptions) => notesApi.objectBlockBacklinks(kind, id, options), [kind, id])
  if (!activeSpaceId) return null
  return <References key={JSON.stringify([activeSpaceId, userId, kind, id, path])}
    path={path} spaceId={activeSpaceId} read={read} />
}

function References({ path, spaceId, read }: {
  path: string
  spaceId: string
  read: (options: RequestOptions) => Promise<NoteBlockBacklink[]>
}) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<NoteBlockBacklink[] | 'failed' | null>(null)

  useEffect(() => {
    if (!open) return
    let request: AbortController | undefined
    const load = () => {
      request?.abort()
      setRows(null)
      if (document.hidden) return
      const controller = new AbortController()
      request = controller
      void read({ spaceId, signal: controller.signal }).then(
        result => { if (!controller.signal.aborted) setRows(result) },
        () => { if (!controller.signal.aborted) setRows('failed') },
      )
    }
    load()
    const unsubscribe = subscribeNoteChanged(load)
    window.addEventListener('focus', load)
    document.addEventListener('visibilitychange', load)
    const timer = window.setInterval(load, 15_000)
    return () => {
      request?.abort()
      unsubscribe()
      window.removeEventListener('focus', load)
      document.removeEventListener('visibilitychange', load)
      window.clearInterval(timer)
    }
  }, [open, read, spaceId])

  return <section className="min-w-0 space-y-2">
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" className={phoneCompact} aria-expanded={open} onClick={() => {
        setRows(null)
        setOpen(!open)
      }}>{t('knowledge_ui.inline_link.object_backlinks')}</Button>
      <Button size="sm" variant="ghost" className={phoneCompact} onClick={() => {
        const href = new URL(spacePath(spaceId, path), window.location.origin).href
        void copyText(href).then(ok => ok ? toast.success(t('reading.copied')) : toast.error(t('reading.copyFailed')))
      }}>{t('knowledge_ui.inline_link.copy_object_link')}</Button>
    </div>
    {open && <div className="max-h-36 space-y-2 overflow-y-auto">{Array.isArray(rows) && rows.length ? <NoteBlockBacklinkRows rows={rows} />
      : <p role="status" className="text-sm text-muted-foreground">{t(
        rows === 'failed' ? 'knowledge_ui.inline_link.backlinks_failed'
          : rows === null ? 'knowledge_ui.inline_link.backlinks_loading'
            : 'knowledge_ui.inline_link.backlinks_empty',
      )}</p>}</div>}
  </section>
}
