import { useState } from 'react'
import { Link2, Lock, Users } from 'lucide-react'
import { toast } from 'sonner'
import { READER_FILE_COLORS, type ReaderFileAnnotation } from '@rainver/protocol'
import { contentAccessApi } from '../../../api/client'
import { useMountedSession } from '../../../hooks/useMountedSession'
import { useAppTranslation } from '../../../i18n'
import { errMsg } from '../../../lib/utils'
import type { ContentDemotionDisclosure } from '../../../types/api'
import { Button } from '../../ui/button'
import { ConfirmDialog } from '../../ui/dialog'
import { AddToNoteButton } from '../../reader/AddToNoteButton'

const TYPE = 'reader_annotation'

/** What the panel offers for one annotation beyond reading it: its link, and to its writer the colour and whether the Project sees it. */
export function PdfAnnotationTools({ annotation, spaceId, canShare, onCopyLink, onColor, onShared }: {
  annotation: ReaderFileAnnotation
  spaceId: string | null
  canShare: boolean
  onCopyLink?: () => void
  onColor: (color: ReaderFileAnnotation['color']) => Promise<void>
  /** Who may see it has changed on the server. */
  onShared: () => Promise<void>
}) {
  const { t } = useAppTranslation()
  const inSession = useMountedSession()
  const [busy, setBusy] = useState(false)
  const [disclosure, setDisclosure] = useState<ContentDemotionDisclosure | null>(null)
  const { id, is_mine: mine, shared } = annotation
  const options = spaceId ? { spaceId } : undefined
  const act = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try { await action() } catch (error) { if (inSession()) toast.error(errMsg(error)) } finally { if (inSession()) setBusy(false) }
  }
  const setVisibility = async (visibility: 'private' | 'space_shared', confirmation?: string) => {
    // It stays in the Project of its file, which only its policy names.
    const { project_id } = await contentAccessApi.get(TYPE, id, options)
    await contentAccessApi.update(TYPE, id, { visibility, access_level: 'full', project_id, grants: [], ...(confirmation ? { demotion_confirmation_id: confirmation } : {}) }, undefined, options)
    await onShared()
    if (inSession()) toast.success(t(visibility === 'private' ? 'pdf_viewer.made_private' : 'pdf_viewer.shared'))
  }
  const readers = disclosure?.exposure.readers.filter(reader => reader.user_id !== annotation.author.user_id).map(reader => reader.display_name) ?? []
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-1">
      {mine && annotation.annotation_type !== 'bookmark' && <div role="group" aria-label={t('pdf_viewer.color')} className="flex gap-0.5">
        {READER_FILE_COLORS.map(color => <button key={color} type="button" disabled={busy} aria-pressed={annotation.color === color} aria-label={t(`reading.color_${color}`)} title={t(`reading.color_${color}`)}
          className="flex size-6 items-center justify-center rounded-md hover:bg-accent aria-pressed:ring-2 aria-pressed:ring-ring" onClick={() => { if (annotation.color !== color) void act(() => onColor(color)) }}>
          <span aria-hidden className="annotation-swatch size-4" data-color={color} />
        </button>)}
      </div>}
      {onCopyLink && <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label={t('pdf_viewer.copy_annotation_link')} title={t('pdf_viewer.copy_annotation_link')} onClick={onCopyLink}><Link2 className="size-3.5" /></Button>}
    </div>
    <AddToNoteButton annotationId={id} spaceId={spaceId} />
    {mine && (shared || canShare) && <div className="space-y-1">
      <Button variant="outline" size="sm" className="h-7 text-xs" disabled={busy} onClick={() => void act(async () => {
        if (!shared) return setVisibility('space_shared')
        const found = await contentAccessApi.discloseDemotion(TYPE, id, 'private', undefined, options)
        if (inSession()) setDisclosure(found)
      })}>{shared ? <Lock className="size-3" /> : <Users className="size-3" />}{t(shared ? 'pdf_viewer.make_private' : 'pdf_viewer.share_with_project')}</Button>
      <p className="text-xs text-muted-foreground">{t(shared ? 'pdf_viewer.shared_hint' : 'pdf_viewer.private_hint')}</p>
    </div>}
    <ConfirmDialog open={disclosure !== null} onOpenChange={open => { if (!open) setDisclosure(null) }} variant="default" title={t('pdf_viewer.make_private_title')} confirmLabel={t('pdf_viewer.make_private')}
      description={`${t('pdf_viewer.make_private_hint')}${readers.length ? ` ${t('pdf_viewer.already_read', { names: readers.join(', ') })}` : ''}`}
      onConfirm={() => { const confirmation = disclosure?.confirmation_id; void act(() => setVisibility('private', confirmation)) }} />
  </div>
}
