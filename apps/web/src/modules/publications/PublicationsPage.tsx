import { useEffect, useState } from 'react'
import { Eye, Import, RotateCcw, Share2 } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import type { ContentPublication, PublicationResourceType } from '@rainver/protocol'
import { publicationsApi } from '../../api/client'
import { SpaceLink as Link } from '../../core/spaceNav'
import { useSpace } from '../../contexts/SpaceContext'
import { readSpaces, type InSpace } from '../../core/spaceSearch'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { errMsg } from '../../lib/utils'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { EmptyState } from '../../components/ui/empty-state'
import { Skeleton } from '../../components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'

type PublicationView = 'received' | 'published'
/** A publication as one Space lists it: received by several Spaces, it is a row of each. */
type PublicationRow = InSpace<ContentPublication>

const rowKey = (row: PublicationRow) => `${row.space_id}:${row.id}`

function resourceHref(resourceType: PublicationResourceType, resourceId: string): string {
  if (resourceType === 'artifact') return `/artifacts/${resourceId}`
  if (resourceType === 'memory') return `/memory/${resourceId}`
  if (resourceType === 'task') return `/tasks/${resourceId}`
  return `/knowledge/wiki/${resourceId}`
}

export default function PublicationsPage() {
  const { activeSpaceId, userId } = useSpace()
  return <ScopedPublications key={JSON.stringify([activeSpaceId, userId])} />
}

function ScopedPublications() {
  const { activeSpaceId, spaces } = useSpace()
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [searchParams, setSearchParams] = useSearchParams()
  const view: PublicationView = searchParams.get('view') === 'published' ? 'published' : 'received'
  const [items, setItems] = useState<PublicationRow[]>([])
  const [sources, setSources] = useState<Awaited<ReturnType<typeof readSpaces>>['spaces']>()
  // Every Space the person belongs to, or the one in the address.
  const readFrom = JSON.stringify(activeSpaceId ? [activeSpaceId] : spaces.map(space => space.id))
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [preview, setPreview] = useState<ContentPublication | null>(null)

  const [loadError, setLoadError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    let current = true
    setLoadError(null)
    setLoading(true)
    void readSpaces(JSON.parse(readFrom) as string[], spaceId => publicationsApi.list(view, { spaceId })).then(({ reads, spaces: read }) => {
      if (!current) return
      setItems(reads.flatMap(({ space_id, value }) => value.items.map(item => ({ ...item, space_id })))
        .sort((a, b) => b.created_at.localeCompare(a.created_at)))
      setSources(read)
    }).catch(error => {
      if (current) setLoadError(errMsg(error))
    }).finally(() => {
      if (current) setLoading(false)
    })
    return () => { current = false }
  }, [readFrom, refresh, view])

  async function importPublication(row: PublicationRow) {
    setBusyKey(rowKey(row))
    try {
      await publicationsApi.import(row.id, undefined, { spaceId: row.space_id })
      toast.success(t('sessions_ui.publications.imported'))
      setRefresh(value => value + 1)
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setBusyKey(null)
    }
  }

  async function revokePublication(row: PublicationRow) {
    setBusyKey(rowKey(row))
    try {
      await publicationsApi.revoke(row.id, undefined, { spaceId: row.space_id })
      toast.success(t('sessions_ui.publications.revoked_toast'))
      setRefresh(value => value + 1)
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="p-6 space-y-6 max-w-5xl">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('sessions_ui.publications.title')}</h1>
          <p className="mt-1 text-xs text-muted-foreground">{activeSpaceId ? spaceLabel(activeSpaceId) ?? activeSpaceId : t('space.all')}</p>
        </div>
        <Tabs value={view} onValueChange={value => {
          setLoading(true)
          setPreview(null)
          setSearchParams(params => {
            if (value === 'published') params.set('view', value)
            else params.delete('view')
            return params
          }, { replace: true })
        }}>
          <TabsList>
            <TabsTrigger value="received">{t('sessions_ui.publications.received')}</TabsTrigger>
            <TabsTrigger value="published">{t('sessions_ui.publications.published')}</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {loading && (
        <div className="space-y-3">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      )}

      {!loading && loadError !== null && (
        <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>{loadError}</p>
          <Button size="sm" variant="outline" onClick={() => setRefresh(value => value + 1)}>{t('pagination.retry')}</Button>
        </div>
      )}

      {!loading && loadError === null && <PartialSpacesNotice sources={sources} onRetry={() => setRefresh(value => value + 1)} />}

      {!loading && loadError === null && items.length === 0 && (
        <EmptyState
          title={view === 'received' ? t('sessions_ui.publications.empty_received') : t('sessions_ui.publications.empty_published')}
          description={view === 'received' ? t('sessions_ui.publications.empty_received_description') : t('sessions_ui.publications.empty_published_description')}
        />
      )}

      {!loading && loadError === null && items.map(publication => {
        const imported = publication.import
        const targetNames = publication.target_space_ids.map(spaceId =>
          spaceLabel(spaceId) ?? spaceId)
        return (
          <Card key={rowKey(publication)} className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold break-words">{publication.title}</h2>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {!activeSpaceId && <SpaceBadge spaceId={publication.space_id} />}
                  <Badge variant="secondary">{t(`sessions_ui.publications.type.${publication.source_resource_type}`)}</Badge>
                  <Badge variant="outline">v{publication.version}</Badge>
                  <Badge variant={publication.status === 'active' ? 'success' : 'muted'}>{t(`sessions_ui.publications.status.${publication.status}`)}</Badge>
                  <span className="text-xs text-muted-foreground">{formatDateTime(publication.created_at)}</span>
                </div>
                {view === 'published' && (
                  <p className="mt-2 text-xs text-muted-foreground">{t('sessions_ui.publications.targets', { targets: targetNames.join(', ') })}</p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setPreview(publication)}>
                  <Eye className="size-3.5" /> {t('sessions_ui.publications.preview')}
                </Button>
                {view === 'received' && !imported && (
                  <Button size="sm" disabled={busyKey === rowKey(publication)} onClick={() => importPublication(publication)}>
                    <Import className="size-3.5" />{busyKey === rowKey(publication) ? t('sessions_ui.publications.importing') : t('sessions_ui.publications.import')}
                  </Button>
                )}
                {/* Only the person who imported it is told which row their copy is. */}
                {view === 'received' && imported?.imported_resource_id && (
                  <Button size="sm" variant="outline" asChild>
                    <Link spaceId={publication.space_id} to={resourceHref(imported.imported_resource_type, imported.imported_resource_id)}>{t('sessions_ui.publications.open_copy')}</Link>
                  </Button>
                )}
                {view === 'published' && publication.status === 'active' && (
                  <Button size="sm" variant="destructive" disabled={busyKey === rowKey(publication)} onClick={() => revokePublication(publication)}>
                    <RotateCcw className="size-3.5" />{busyKey === rowKey(publication) ? t('sessions_ui.publications.revoking') : t('sessions_ui.publications.revoke')}
                  </Button>
                )}
              </div>
            </div>
            {view === 'published' && (
              <Button size="sm" variant="ghost" asChild>
                <Link spaceId={publication.space_id} to={resourceHref(publication.source_resource_type, publication.source_resource_id)}>
                  <Share2 className="size-3.5" /> {t('sessions_ui.publications.open_source')}
                </Link>
              </Button>
            )}
          </Card>
        )
      })}

      <Dialog open={preview !== null} onOpenChange={next => { if (!next) setPreview(null) }}>
        <DialogContent aria-describedby={undefined} className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{preview?.title ?? t('sessions_ui.publications.snapshot')}</DialogTitle>
          </DialogHeader>
          <pre className="overflow-auto rounded-md border border-border bg-muted/30 p-4 text-xs whitespace-pre-wrap break-words">
            {preview ? JSON.stringify(preview.snapshot.payload, null, 2) : ''}
          </pre>
        </DialogContent>
      </Dialog>
    </div>
  )
}
