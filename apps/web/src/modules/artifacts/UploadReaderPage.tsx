import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import type { FileUploadState } from '@rainver/protocol'
import { contentOfPlace, contentSource, contentType, localSource, mayRead, mediaAddress } from '../../api/fileContent'
import { sendFromTab, tabUploads, type TabUpload } from '../../api/tabUploads'
import { UploadFollower } from '../../api/uploadFollower'
import { fileKind, startsAsPdf, type FileKind } from '../../components/file/fileKind'
import { InlineFile } from '../../components/file/InlineFile'
import { PdfReader } from '../../components/pdf/PdfReader'
import { Button } from '../../components/ui/button'
import { Skeleton } from '../../components/ui/skeleton'
import { useSpace } from '../../contexts/SpaceContext'
import { pagePath, withQuery } from '../../core/spacePath'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { formatBytes } from '../../i18n/format'
import { errMsg } from '../../lib/utils'
import { FilePageFrame, projectReturn } from './FilePageFrame'

/** A file that is still being uploaded, read by the person who uploads it. It stays open when the upload is finished. */
export default function UploadReaderPage() {
  const { uploadId = '' } = useParams()
  const { activeSpaceId, userId } = useSpace()
  if (!activeSpaceId) return null
  return <UploadReader key={`${activeSpaceId}:${userId}`} uploadId={uploadId} spaceId={activeSpaceId} />
}

function UploadReader({ uploadId, spaceId }: { uploadId: string; spaceId: string }) {
  const [searchParams] = useSearchParams()
  const navigate = useSpaceNavigate()
  const uploads = useSyncExternalStore(tabUploads.subscribe, tabUploads.current)
  // An upload that this tab sends is followed by its key: sent again, it may get another address.
  const key = useRef<string | null>(null)
  const own = uploads.find(upload => upload.spaceId === spaceId && (key.current ? upload.key === key.current : upload.state?.upload_id === uploadId))
  key.current = own?.key ?? null
  const ownId = own?.state?.upload_id, ownKey = own?.key
  useEffect(() => ownKey ? tabUploads.hold(ownKey) : undefined, [ownKey])
  useEffect(() => {
    if (ownId && ownId !== uploadId) navigate(`/artifacts/uploads/${encodeURIComponent(ownId)}?${searchParams}`, { replace: true })
  }, [ownId, uploadId]) // eslint-disable-line react-hooks/exhaustive-deps
  return own ? <OwnUpload key={own.key} upload={own} /> : <FollowedUpload key={uploadId} uploadId={uploadId} spaceId={spaceId} />
}

/** The tab that sends the file reads it from the device. */
function OwnUpload({ upload }: { upload: TabUpload }) {
  const { file, spaceId, state, error } = upload
  const content = state?.receipt ? contentOfPlace(state.receipt.open_path) : null
  const source = useMemo(() => content ? contentSource(content, { spaceId }) : localSource(file), [content, file, spaceId])
  const [address, setAddress] = useState<string | null>(null)
  useEffect(() => {
    const made = URL.createObjectURL(file)
    setAddress(made)
    return () => URL.revokeObjectURL(made)
  }, [file])
  const gone = !!error && ((error as { status?: number }).status === 404 || state?.state === 'cancelled' || state?.state === 'expired')
  return <UploadView documentKey={upload.key} state={state} name={file.name} spaceId={spaceId} source={source} local={file} address={address}
    check={() => Promise.resolve(address ?? '')}
    ended={gone} failure={gone ? null : error} onRetry={upload.again ?? (() => void sendFromTab(upload).catch(() => tabUploads.forget(upload.key)))} />
}

/** Another tab or device of the same person reads what has arrived. */
function FollowedUpload({ uploadId, spaceId }: { uploadId: string; spaceId: string }) {
  const follower = useMemo(() => new UploadFollower(uploadId, { spaceId }), [uploadId, spaceId])
  const [, seen] = useState(0)
  useEffect(() => {
    const unsubscribe = follower.subscribe(() => seen(count => count + 1)), stop = follower.start()
    return () => { unsubscribe(); stop() }
  }, [follower])
  const { state } = follower
  const ended = follower.ended || state?.state === 'cancelled' || state?.state === 'expired' || (state?.state === 'committed' && !state.receipt)
  return <UploadView documentKey={uploadId} state={state} name={state?.file_name ?? ''} spaceId={spaceId} source={follower.source} local={null}
    address={state && arrived(state) ? mediaAddress(follower.contentPath, spaceId) : null}
    check={async () => mediaAddress(await follower.whereReadable(), spaceId)} ended={ended} failure={state?.state === 'failed' ? new Error(state.state) : null} />
}

function UploadView({ documentKey, state, name, spaceId, source, local, address, check, ended, failure, onRetry }: {
  documentKey: string; state: FileUploadState | null; name: string; spaceId: string
  source: ReturnType<typeof localSource>; local: File | null; address: string | null; check: () => Promise<string>
  ended: boolean; failure: unknown; onRetry?: () => void
}) {
  const { t } = useAppTranslation()
  const [searchParams] = useSearchParams()
  const { preferredSpaceId } = useSpace()
  const projectId = searchParams.get('project_id') ?? undefined
  const returnTo = projectReturn(searchParams.get('returnTo'), spaceId, projectId)
  const fromReading = searchParams.get('from') === 'reading'
  const kind = useUploadKind(state, local, spaceId)
  // The file it becomes: the page's address and its links name that place, and nothing is opened again.
  const place = state?.receipt ? withQuery(state.receipt.open_path, state.receipt.use.kind === 'project_document' ? { project_id: projectId, returnTo: returnTo ?? undefined } : {}) : null
  useEffect(() => {
    if (place) window.history.replaceState(window.history.state, '', pagePath(spaceId, preferredSpaceId, place))
  }, [place, spaceId, preferredSpaceId])

  const link = place ? (to: Record<string, string>) => pagePath(spaceId, preferredSpaceId, withQuery(place, to)) : undefined

  const over = ended || !!failure
  const body = (): ReactNode => {
    if (ended) return <Panel title={t('file_viewer.upload_ended')} text={t('file_viewer.upload_ended_hint')} />
    if (failure) return <Panel title={t('file_viewer.upload_failed')}
      text={state?.state === 'failed' ? t(state.failure_code === 'file_upload_lost' ? 'file_viewer.upload_failed_lost' : 'file_viewer.upload_failed_check')
        : t('file_viewer.upload_failed_place', { reason: errMsg(failure) })}
      hint={t(onRetry ? 'file_viewer.upload_failed_here' : 'file_viewer.upload_failed_elsewhere')}
      action={onRetry && <span className="reading-touch"><Button size="sm" variant="outline" onClick={onRetry}>{t('file_viewer.retry')}</Button></span>} />
    if (kind === 'pdf') return <PdfReader documentKey={documentKey} label={name} source={source} versionId={state?.receipt?.version_id ?? null}
      pageLink={link && (page => link({ page: String(page) }))} annotationLink={link && (annotation => link({ annotation }))}
      versionPath={path => withQuery(path, { project_id: projectId, returnTo: returnTo ?? undefined })}
      confirmAccess={async () => { const content = place && contentOfPlace(place); return !content || mayRead(content, { spaceId }) }} />
    if (kind === null) return <Panel title={t('file_viewer.download_only')} text={t(place ? 'file_viewer.download_only_hint' : 'file_viewer.upload_after')}
      action={place && <span className="reading-touch"><Button size="sm" variant="outline" asChild><Link to={place}>{t('file_viewer.upload_open')}</Link></Button></span>} />
    if (kind && (kind === 'text' || address)) return <InlineFile documentKey={documentKey} kind={kind} label={name} source={source} address={address ?? ''} check={check} />
    return <div role="status" className="mx-auto max-w-2xl space-y-3 p-6"><span className="text-sm text-muted-foreground">{t('file_viewer.upload_waiting')}</span><Skeleton className="h-40 w-full" /></div>
  }
  return <FilePageFrame title={name} back={returnTo ? { to: returnTo, label: t('work_ui.open_project') } : fromReading ? { to: '/library/reading?view=all', label: t('reading.mine') } : { to: '/artifacts', label: t('file_viewer.back') }}
    notes={state && !over && <UploadStrip state={state} />}>{body()}</FilePageFrame>
}

const arrived = (state: FileUploadState) => state.byte_size !== null && state.received_bytes >= state.byte_size

/** The viewer for an upload: undefined while its type is not known yet, null when there is none. */
function useUploadKind(state: FileUploadState | null, local: File | null, spaceId: string): FileKind | null | undefined {
  const [kind, setKind] = useState<FileKind | null | undefined>()
  const id = state?.upload_id, received = state?.received_bytes ?? 0, whole = !!state && arrived(state), type = state?.media_type, size = local?.size ?? state?.byte_size
  useEffect(() => {
    if (kind) return
    let current = true
    const found = (next: FileKind | null | undefined) => { if (current) setKind(next) }
    void (async () => {
      if (local && await startsAsPdf(local)) return found('pdf')
      // An empty file has no bytes to tell its kind from, and none to wait for.
      if (size === 0) return found('text')
      if (type) return found(fileKind(type))
      if (!id || !received) return
      const served = await contentType(`/files/uploads/${encodeURIComponent(id)}/content?disposition=inline`, { spaceId, arriving: true }).catch(() => null)
      const first = served?.inline ? fileKind(served.mediaType) : null
      // Too little may have arrived to tell; only the whole file settles that there is no viewer.
      if (first || (served && whole)) found(first)
    })()
    return () => { current = false }
  }, [id, received, whole, type, size, local, spaceId, kind])
  return kind
}

function UploadStrip({ state }: { state: FileUploadState }) {
  const { t } = useAppTranslation()
  const percent = state.byte_size ? Math.floor(state.received_bytes / state.byte_size * 100) : 100
  const text = state.state === 'receiving' ? t('file_viewer.upload_receiving', { done: formatBytes(state.received_bytes), total: formatBytes(state.byte_size ?? state.received_bytes) })
    : t(state.state === 'verifying' ? 'file_viewer.upload_verifying' : state.state === 'received' ? 'file_viewer.upload_received' : 'file_viewer.upload_saved')
  return <div className="shrink-0 space-y-1.5 border-b border-border px-4 py-2 text-xs text-muted-foreground">
    <p role="status">{text}</p>
    {state.state === 'receiving' && <div role="progressbar" aria-label={t('file_viewer.upload_progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
    </div>}
  </div>
}

function Panel({ title, text, hint, action }: { title: string; text: string; hint?: string; action?: ReactNode }) {
  return <div role="alert" className="mx-auto max-w-lg space-y-2 p-6 text-sm">
    <p className="font-medium">{title}</p>
    <p className="break-words text-muted-foreground">{text}</p>
    {hint && <p className="text-muted-foreground">{hint}</p>}
    {action}
  </div>
}
