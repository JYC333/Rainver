import { useEffect, useState } from 'react'
import type { AllSpacesSource } from '@rainver/protocol'
import { allSpacesApi, knowledgeSourcesApi } from '../../api/client'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { KnowledgeSourceSummary } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Badge } from '../../components/ui/badge'
import { Pagination } from '../../components/ui/pagination'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import KnowledgeSectionHeader from './KnowledgeSectionHeader'
import { SafeExternalLink } from '../../components/SafeExternalLink'

const PAGE_SIZE = 100

function fmt(dt: string | null | undefined) {
  return dt ? new Date(dt).toLocaleString() : '—'
}

export default function SourcesPage() {
  const { activeSpaceId, userId } = useSpace()
  return <ScopedSources key={`${activeSpaceId}:${userId}`} />
}

function ScopedSources() {
  const { activeSpaceId } = useSpace()
  // Without a Space the page is every Space's sources, merged by the server.
  const [spaces, setSpaces] = useState<AllSpacesSource[]>()
  const [attempt, setAttempt] = useState(0)
  const [sources, setSources] = useState<Array<KnowledgeSourceSummary & { space_id?: string }>>([])
  const [offset, setOffset] = useState(0)
  const [loadedOffset, setLoadedOffset] = useState(0)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    async function load() {
      try {
        const query = { limit: PAGE_SIZE, offset }
        const page = activeSpaceId ? await knowledgeSourcesApi.list(query, { spaceId: activeSpaceId }) : await allSpacesApi.list<KnowledgeSourceSummary>('knowledge_sources', query)
        if (!active) return
        setSpaces('spaces' in page ? page.spaces : undefined)
        setSources(page.items)
        setLoadedOffset(offset)
        setTotal(page.total ?? 0)
      } catch (e) {
        if (!active) return
        setError(errMsg(e))
        setSources([])
      } finally {
        if (active) setLoading(false)
      }
    }
    void load()
    return () => { active = false }
  }, [activeSpaceId, offset, attempt])

  return (
    <div className="p-6 space-y-6">
      <KnowledgeSectionHeader
        section="sources"
        description="External materials, evidence, and references that can support Notes and Wiki items."
      />

      <PartialSpacesNotice sources={spaces} onRetry={() => setAttempt(n => n + 1)} />
      {loading && sources.length === 0 && <Skeleton className="h-32 w-full" />}

      {!loading && error && <Card role="alert">Sources unavailable: {error}</Card>}

      {!loading && !error && sources.length === 0 && (
        <Card>
          <EmptyState
            title="No sources yet"
            description="Sources are raw references and evidence — captured from source or attached to wiki knowledge."
          />
        </Card>
      )}

      {sources.length > 0 && (
        <Card aria-busy={loading}>
          <div className="divide-y divide-border">
            {sources.map(source => (
              <div key={source.id} className="py-4 first:pt-2">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 mb-1">
                      <h2 className="font-medium text-sm">{source.title}</h2>
                      {!activeSpaceId && <SpaceBadge spaceId={source.space_id} />}
                      <Badge variant="secondary">{source.source_type}</Badge>
                      <Badge variant="outline">{source.status}</Badge>
                    </div>
                    {source.uri && (
                      <SafeExternalLink
                        href={source.uri}
                        className="text-sm text-muted-foreground underline-offset-2 hover:underline break-all"
                      >
                        {source.uri}
                      </SafeExternalLink>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground shrink-0">{fmt(source.created_at)}</p>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
      <Pagination total={total} limit={PAGE_SIZE} offset={loading ? loadedOffset : offset} onChange={setOffset} busy={loading} />
    </div>
  )
}
