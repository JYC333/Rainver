import { mergeAbortSignals } from "../../lib/mergeAbortSignals"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { RunFilePreviewSchema, rasterImageMime, PREVIEW_MAX_BYTES, RUN_OUTPUT_LINK_PREFIX, type RunFilePreview, type TurnOutputs } from '@rainver/protocol'
import { runsApi } from '../../api/client'
import { MarkdownFileContext, type MarkdownFileActions } from '../../components/ai-elements/markdownFileContext'
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog'
import { Button } from '../../components/ui/button'
import { spacePath } from '../../core/navigation'
import { useConversationScope } from './ConversationScope'
import { PreviewImage } from './PreviewImage'
import { useAppTranslation } from '../../i18n'
import { formatDate } from '../../i18n/format'

type Preview = Exclude<RunFilePreview, { kind: 'workspace' }>

/**
 * A click reads through the source Run and Space, never the URL's active Space.
 * `outputs` (the turn's per-launch delivery) lets a Run output link be offered
 * only once its own launch's file is there for this reader.
 */
export function ConversationFilePreview({ runId, outputs, allowLegacyOutputs = false, children }: {
  runId: string; outputs?: TurnOutputs; allowLegacyOutputs?: boolean; children: ReactNode
}) {
  const scope = useConversationScope()
  const navigate = useNavigate()
  const { t } = useAppTranslation()
  const [path, setPath] = useState<string | null>(null)
  const [pathRef, setPathRef] = useState<string | undefined>(undefined)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState(false)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [runId, scope.spaceId])
  useEffect(() => {
    if (preview?.kind !== 'image') { setImageUrl(null); return }
    try {
      if (preview.content_base64.length > Math.ceil(PREVIEW_MAX_BYTES / 3) * 4) throw new Error('oversize')
      const bytes = Uint8Array.from(atob(preview.content_base64), c => c.charCodeAt(0))
      if (rasterImageMime(bytes) !== preview.mime_type) throw new Error('unsupported')
      const url = URL.createObjectURL(new Blob([bytes], { type: preview.mime_type }))
      setImageUrl(url)
      return () => URL.revokeObjectURL(url)
    } catch { setError(true); setImageUrl(null) }
  }, [preview])
  const open = useCallback((source: string, outputRef?: string) => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPath(source); setPathRef(outputRef); setPreview(null); setError(false)
    const signal = mergeAbortSignals(scope.signal, controller.signal)!
    const options = { ...scope, signal }
    void (outputRef ? runsApi.filePreview(runId, source, options, outputRef) : runsApi.filePreview(runId, source, options)).then(data => {
      signal.throwIfAborted()
      const value = RunFilePreviewSchema.parse(data)
      if (value.kind === 'workspace') {
        const query = new URLSearchParams({ folder: value.folder_id, path: value.path, ...(value.line ? { line: String(value.line) } : {}) })
        const target = `/projects/${encodeURIComponent(value.project_id)}/files?${query}`
        setPath(null)
        navigate(scope.spaceId ? spacePath(scope.spaceId, target) : target)
      } else setPreview(value)
    }).catch(() => { if (!controller.signal.aborted) setError(true) }) // Also when the access it was asked with has ended.
  }, [runId, scope, navigate])
  const actions = useMemo<MarkdownFileActions>(() => ({ open, outputs, allowLegacyOutputs }), [open, outputs, allowLegacyOutputs])
  return <MarkdownFileContext.Provider value={actions}>
    {children}
    <Dialog open={!!path && (path.startsWith(RUN_OUTPUT_LINK_PREFIX) || !!preview || error)} onOpenChange={value => { if (!value) { request.current?.abort(); setPath(null); setPreview(null); setError(false) } }}>
      <DialogContent aria-describedby={undefined} className="flex max-h-[90dvh] w-[95vw] max-w-5xl flex-col gap-3 overflow-hidden">
        <DialogTitle className="shrink-0 truncate pr-6" title={preview?.name}>{preview?.name ?? t('file_preview.title')}</DialogTitle>
        {error ? <div role="alert" className="space-y-3"><p>{t('file_preview.unavailable')}</p><Button variant="outline" onClick={() => path && open(path, pathRef)}>{t('file_preview.retry')}</Button></div>
          : preview?.kind === 'image' && imageUrl ? <PreviewImage key={imageUrl} src={imageUrl} alt={preview.name} onError={() => setError(true)} />
          : preview?.kind === 'text' ? <pre className="min-h-0 overflow-auto whitespace-pre-wrap break-words text-sm">{preview.content}</pre>
          : preview?.kind === 'expired' ? <p role="status" className="text-sm text-muted-foreground">{t('file_preview.expired', { date: preview.expired_at ? t('file_preview.expired_date', { date: formatDate(preview.expired_at) }) : '' })}</p>
          : preview?.kind === 'output_unavailable' ? <div role="status" className="space-y-3 text-sm text-muted-foreground"><p>{t(`file_preview.output_${preview.reason}`)}</p>{preview.reason === 'pending' ? <Button variant="outline" onClick={() => path && open(path, pathRef)}>{t('file_preview.retry')}</Button> : null}</div>
          : <p role="status" aria-busy="true" className="text-sm text-muted-foreground">{t('file_preview.loading')}</p>}
      </DialogContent>
    </Dialog>
  </MarkdownFileContext.Provider>
}
