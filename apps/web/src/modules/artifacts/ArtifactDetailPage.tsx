import { sourceWorkPath } from '../agent_work/workLinks'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { ObjectNoteReferences } from '../knowledge/ObjectNoteReferences'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { SpaceLink as Link } from '../../core/spaceNav'
import { ArrowLeft } from 'lucide-react'
import { toast } from 'sonner'
import { artifactsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg, isNotFoundError } from '../../lib/utils'
import type { Artifact } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Skeleton } from '../../components/ui/skeleton'
import { PreviewBadge } from '../../components/PreviewBadge'
import { ScopeBadge } from '../../components/ScopeBadge'
import { ContentAccessControl } from '../../components/ContentAccessControl'
import { PdfReader } from '../../components/pdf/PdfReader'
import { PdfViewer } from '../../components/pdf/PdfViewer'
import { isPdfArtifact } from '../../components/pdf/pdfArtifact'
import { spacePath } from '../../core/navigation'
import { withQuery } from '../../core/spacePath'
import { contentSource, contentType, mayRead, mediaAddress } from '../../api/fileContent'
import { fileKind, type FileKind } from '../../components/file/fileKind'
import { InlineFile } from '../../components/file/InlineFile'
import { FilePageFrame, projectReturn } from './FilePageFrame'

export default function ArtifactDetailPage() {
  // Keep displayed timestamps in sync with the application language.
  useAppTranslation()
  const { artifactId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const { activeSpaceId, userId } = useSpace()
  return <ArtifactDetail key={`${activeSpaceId}:${userId}:${artifactId}:${searchParams.get('project_folder_id') ?? ''}:${searchParams.get('project_id') ?? ''}:${searchParams.get('version') ?? ''}`} />
}

function ArtifactDetail() {
  const { t } = useAppTranslation()
  const { artifactId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const { activeSpaceId, activeSpaceName } = useSpace()
  const projectFolderId = searchParams.get('project_folder_id') ?? ''
  const [a, setA] = useState<Artifact | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [readVersion, setReadVersion] = useState(0)
  const exportInFlight = useRef(false)
  const [exporting, setExporting] = useState(false)
  const [exportUnavailable, setExportUnavailable] = useState(false)
  const projectId = searchParams.get('project_id') ?? undefined
  // Set by the page of this very Project and Space it was opened from; any other address is ignored.
  const returnTo = projectReturn(searchParams.get('returnTo'), activeSpaceId, projectId)
  // A Project document's address can name one of its versions; without one the newest opens.
  const versionId = searchParams.get('version') || undefined
  const content = artifactsApi.contentPath(artifactId, { project_id: projectId, version_id: versionId })
  const shown = `${content}${content.includes('?') ? '&' : '?'}disposition=inline`, spaceId = activeSpaceId ?? undefined
  const source = useMemo(() => contentSource(shown, { spaceId }), [shown, spaceId])
  // How the file opens: undefined while the server is asked, null when it has no viewer here, `none` when there is no file to open.
  const [kind, setKind] = useState<FileKind | null | 'none' | undefined>()
  const listHref = `/artifacts${projectFolderId ? `?project_folder_id=${encodeURIComponent(projectFolderId)}` : ''}`

  useEffect(() => {
    if (!artifactId) return
    if (!activeSpaceId) {
      setA(null)
      setLoading(false)
      return
    }
    let cancelled = false
    ;(async () => {
      setLoading(true)
      setError(null)
      try {
        const r = await artifactsApi.get(artifactId, { project_folder_id: projectFolderId || undefined, project_id: projectId })
        if (!cancelled) {
          setA(r)
        }
      } catch (e) {
        if (!cancelled) {
          if (!isNotFoundError(e)) setError(errMsg(e))
          setA(null)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [artifactId, activeSpaceId, projectFolderId, projectId, readVersion])

  // The record names the type of the newest version. Of any other file, or a named version, the server is asked.
  const isPdf = !!a && !versionId && isPdfArtifact(a), hasFile = !!a?.has_file
  useEffect(() => {
    if (isPdf) return setKind('pdf')
    if (!hasFile) return setKind('none')
    const controller = new AbortController(), { signal } = controller
    setKind(undefined)
    contentType(shown, { spaceId, signal }).then(served => { if (!signal.aborted) setKind(served.inline ? fileKind(served.mediaType) : null) },
      // The viewer says why a file it was expected to show cannot be read; any other file keeps its details.
      () => { if (!signal.aborted) setKind(versionId && a && isPdfArtifact(a) ? 'pdf' : 'none') })
    return () => controller.abort()
  }, [isPdf, hasFile, shown, spaceId]) // eslint-disable-line react-hooks/exhaustive-deps

  async function exportArt() {
    if (!a?.exportable || exportInFlight.current) return
    exportInFlight.current = true
    setExporting(true)
    setExportUnavailable(false)
    try {
      await artifactsApi.export(a.id, { project_folder_id: projectFolderId || undefined, project_id: projectId, version_id: versionId })
      toast.success('Download started')
    } catch (e) {
      if (isNotFoundError(e)) {
        setExportUnavailable(true)
        setA(null)
        setError(null)
        setLoading(true)
        setReadVersion(current => current + 1)
      } else toast.error(errMsg(e))
    } finally {
      exportInFlight.current = false
      setExporting(false)
    }
  }

  const details = a && (
    <Card className="p-5 space-y-4">
      <div className="flex flex-wrap justify-between gap-3">
        <h1 className="text-lg font-semibold tracking-tight">{a.title}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <ContentAccessControl resourceType="artifact" resourceId={a.id} ownerUserId={a.owner_user_id ?? null} />
          <Button size="sm" variant="outline" disabled={!a.exportable || exporting} onClick={exportArt}>Export</Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Viewing: {activeSpaceName ?? activeSpaceId ?? 'No operational space selected'}</p>
      <div className="flex flex-wrap gap-1.5 items-center text-xs text-muted-foreground">
        <Badge variant="secondary">{a.artifact_type}</Badge>
        <ScopeBadge visibility={a.visibility} />
        {a.project_folder_id && <Badge variant="outline">folder</Badge>}
        {a.preview && <PreviewBadge />}
        <span>{formatDateTime(a.created_at, { timeStyle: 'medium' })}</span>
        {a.run_id && (
          <Link to={sourceWorkPath(a.run_id)} className="text-accent-foreground hover:underline ml-2">
            {t('work_ui.view_source')}
          </Link>
        )}
      </div>
      <ObjectNoteReferences kind="artifact" id={a.id} path={`/artifacts/${encodeURIComponent(a.id)}`} />
      <div className="grid gap-3 rounded-md border border-border bg-muted/15 p-3 text-xs sm:grid-cols-2">
        {a.project_id && <div><p className="text-muted-foreground">{t('agent_work.project_unavailable')}</p><Link to={`/projects/${encodeURIComponent(a.project_id)}`} className="text-accent-foreground hover:underline">{t('work_ui.open_project')}</Link></div>}
        <div><p className="text-muted-foreground">Updated</p><p>{formatDateTime(a.updated_at, { timeStyle: 'medium' })}</p></div>
      </div>
    </Card>
  )

  if (!loading && a && kind && kind !== 'none') {
    const link = (version: string | undefined, to: Record<string, string>) => {
      const query = new URLSearchParams({ ...(projectId ? { project_id: projectId } : {}), ...(version ? { version } : {}), ...(returnTo ? { returnTo } : {}), ...to })
      return spacePath(activeSpaceId, `/artifacts/${encodeURIComponent(a.id)}?${query}`)
    }
    const onDownload = a.exportable && !exporting ? () => void exportArt() : undefined
    // A page link binds to the version its address names, or to the newest one when it names none.
    const documentKey = `${a.id}:${versionId ?? ''}`
    // What a Run wrote is no stored file; people keep nothing in it.
    const stored = versionId ?? a.file_version_id
    const pdf = { documentKey, label: a.title, source, page: Number(searchParams.get('page')) || undefined, pageLink: (page: number) => link(versionId, { page: String(page) }), onDownload }
    return <FilePageFrame title={a.title} back={{ to: returnTo ?? listHref, label: returnTo ? t('work_ui.open_project') : 'Artifacts' }}
      actions={kind !== 'pdf' && a.exportable && <Button variant="outline" size="sm" className="max-md:min-h-[44px]" disabled={exporting} onClick={onDownload}>{t('file_viewer.download')}</Button>}
      notes={<>
        {exportUnavailable && <p role="status" className="shrink-0 border-b border-border px-4 py-2 text-sm text-destructive">{t(a.exportable ? 'pdf_viewer.download_failed' : 'pdf_viewer.not_exportable')}</p>}
        <details className="shrink-0 border-b border-border">
          <summary className="cursor-pointer px-4 py-2 text-xs text-muted-foreground max-md:min-h-[44px]">{t('pdf_viewer.details')}</summary>
          <div className="max-h-[40dvh] overflow-y-auto p-3 pt-0">{details}</div>
        </details>
      </>}>
      {kind === 'pdf' ? stored
        ? <PdfReader {...pdf} versionId={stored} annotationId={searchParams.get('annotation') || undefined}
            annotationLink={(annotation, version) => link(version, { annotation })}
            versionPath={path => withQuery(path, { project_id: projectId, returnTo: returnTo ?? undefined })} confirmAccess={() => mayRead(shown, { spaceId })} />
        : <PdfViewer {...pdf} />
        : <InlineFile documentKey={documentKey} kind={kind} label={a.title} source={source} address={mediaAddress(shown, spaceId)}
            check={async () => { await contentType(shown, { spaceId }); return mediaAddress(shown, spaceId) }} />}
    </FilePageFrame>
  }

  return (
    <div className="p-6 space-y-6 max-w-3xl">
      <Button variant="ghost" size="sm" asChild>
        <Link to={returnTo ?? listHref}><ArrowLeft className="size-4 mr-1" />{returnTo ? t('work_ui.open_project') : 'Artifacts'}</Link>
      </Button>

      {exportUnavailable && !loading && <p role="status" className="text-sm text-destructive">{(error || a?.exportable) ? 'Export failed. The artifact could not be downloaded.' : 'This artifact is no longer available to export.'}</p>}

      {(loading || (a && kind === undefined)) && <Skeleton className="h-40 w-full" />}

      {!loading && !a && (
        <Card role={error ? 'alert' : undefined} className="p-8 text-center text-sm text-muted-foreground">
          {!activeSpaceId ? 'Select an operational space to inspect this artifact.'
            : error ? `Artifact unavailable: ${error}` : 'Artifact not found or not accessible.'}
        </Card>
      )}

      {!loading && a && kind === null && <p role="status" className="text-sm text-muted-foreground">{t('file_viewer.download_only')}. {t('file_viewer.download_only_hint')}</p>}
      {!loading && a && kind !== undefined && details}
    </div>
  )
}
