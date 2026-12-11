import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { ObjectNoteReferences } from '../knowledge/ObjectNoteReferences'
import { useEffect, useRef, useState } from 'react'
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

export default function ArtifactDetailPage() {
  // Keep displayed timestamps in sync with the application language.
  useAppTranslation()
  const { artifactId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const { activeSpaceId, userId } = useSpace()
  return <ArtifactDetail key={`${activeSpaceId}:${userId}:${artifactId}:${searchParams.get('project_folder_id') ?? ''}`} />
}

function ArtifactDetail() {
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
        const r = await artifactsApi.get(artifactId, { project_folder_id: projectFolderId || undefined })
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
  }, [artifactId, activeSpaceId, projectFolderId, readVersion])

  async function exportArt() {
    if (!a?.exportable || exportInFlight.current) return
    exportInFlight.current = true
    setExporting(true)
    setExportUnavailable(false)
    try {
      await artifactsApi.export(a.id, { project_folder_id: projectFolderId || undefined })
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

  return (
    <div className="p-6 space-y-6 max-w-3xl">
      <Button variant="ghost" size="sm" asChild>
        <Link to={listHref}><ArrowLeft className="size-4 mr-1" />Artifacts</Link>
      </Button>

      {exportUnavailable && !loading && <p role="status" className="text-sm text-destructive">{(error || a?.exportable) ? 'Export failed. The artifact could not be downloaded.' : 'This artifact is no longer available to export.'}</p>}

      {loading && <Skeleton className="h-40 w-full" />}

      {!loading && !a && (
        <Card role={error ? 'alert' : undefined} className="p-8 text-center text-sm text-muted-foreground">
          {!activeSpaceId ? 'Select an operational space to inspect this artifact.'
            : error ? `Artifact unavailable: ${error}` : 'Artifact not found or not accessible.'}
        </Card>
      )}

      {!loading && a && (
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
              <Link to={`/runs/${a.run_id}`} className="text-accent-foreground hover:underline ml-2">
                Open run
              </Link>
            )}
          </div>
          <ObjectNoteReferences kind="artifact" id={a.id} path={`/artifacts/${encodeURIComponent(a.id)}`} />
          <div className="grid gap-3 rounded-md border border-border bg-muted/15 p-3 text-xs sm:grid-cols-2">
            <div><p className="text-muted-foreground">Artifact ID</p><p className="break-all font-mono">{a.id}</p></div>
            <div><p className="text-muted-foreground">Surface role</p><p>{a.surface_role.replace(/_/g, ' ')}</p></div>
            {a.project_id && <div><p className="text-muted-foreground">Project ID</p><p className="break-all font-mono">{a.project_id}</p></div>}
            {a.project_folder_id && <div><p className="text-muted-foreground">Project Folder ID</p><p className="break-all font-mono">{a.project_folder_id}</p></div>}
            <div><p className="text-muted-foreground">Updated</p><p>{formatDateTime(a.updated_at, { timeStyle: 'medium' })}</p></div>
            <div><p className="text-muted-foreground">Storage</p><p>{a.storage_ref ?? (a.has_inline_content ? 'Inline archive' : 'Unavailable')}</p></div>
          </div>
        </Card>
      )}
    </div>
  )
}
