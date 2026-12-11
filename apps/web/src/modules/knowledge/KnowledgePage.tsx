import { useCallback, useEffect, useRef, useState } from 'react'
import { Pagination } from '../../components/ui/pagination'
import { knowledgeApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { KnowledgeItemSummary, RetrievalSearchResult } from '../../types/api'
import KnowledgeCreateProposalForm from './KnowledgeCreateProposalForm'
import KnowledgeList, { type KnowledgeFilters } from './KnowledgeList'
import KnowledgeSectionHeader from './KnowledgeSectionHeader'

const PAGE_SIZE = 80

const DEFAULT_FILTERS: KnowledgeFilters = {
  knowledgeKind: '',
  status: 'active',
  visibility: '',
  q: '',
}

/**
 * Wiki sub-area of the Knowledge module: canonical, review-gated KnowledgeItems.
 * (The broader module — notes, sources, cards — lives in KnowledgeModule.)
 */
export default function KnowledgePage() {
  const { activeSpaceId, userId } = useSpace()
  return (
    <div className="p-6 space-y-6">
      <KnowledgeSectionHeader
        section="wiki"
        description="Canonical structured knowledge powered by KnowledgeItems. Changes are review-gated."
      />

      <KnowledgeCreateProposalForm hasOperationalSpace={Boolean(activeSpaceId)} />
      <WikiResults key={JSON.stringify([activeSpaceId, userId])} />
    </div>
  )
}

function WikiResults() {
  const [offset, setOffset] = useState(0)
  const [loadedOffset, setLoadedOffset] = useState(0)
  const { activeSpaceId } = useSpace()
  const [items, setItems] = useState<KnowledgeItemSummary[]>([])
  const [total, setTotal] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [filters, setFilters] = useState<KnowledgeFilters>(DEFAULT_FILTERS)
  const [appliedQ, setAppliedQ] = useState('')
  const [searchResults, setSearchResults] = useState<RetrievalSearchResult[] | null>(null)

  const requestId = useRef(0)

  const load = useCallback(async () => {
    const request = ++requestId.current
    setLoadError(null)
    if (!activeSpaceId) {
      setItems([])
      setTotal(0)
      setSearchResults(null)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const useRetrievalSearch =
        appliedQ &&
        !filters.knowledgeKind &&
        filters.status === 'active' &&
        !filters.visibility
      if (useRetrievalSearch) {
        const r = await knowledgeApi.search({
          query: appliedQ,
          object_types: ['knowledge_item'],
        })
        if (request !== requestId.current) return
        setSearchResults(r.items)
        setItems([])
        setTotal(r.total)
        return
      }
      const r = await knowledgeApi.list({
        knowledge_kind: filters.knowledgeKind || undefined,
        status: filters.status,
        visibility: filters.visibility || undefined,
        q: appliedQ || undefined,
        limit: PAGE_SIZE,
        offset,
      })
      if (request !== requestId.current) return
      setLoadedOffset(r.offset)
      setItems(r.items)
      setTotal(r.total)
      setSearchResults(null)
    } catch (e) {
      if (request !== requestId.current) return
      setLoadError(errMsg(e))
      setLoadedOffset(0)
      setItems([])
      setTotal(0)
      setSearchResults(null)
    } finally {
      if (request === requestId.current) setLoading(false)
    }
  }, [activeSpaceId, filters.knowledgeKind, filters.status, filters.visibility, appliedQ, offset])

  useEffect(() => {
    void load()
    return () => { ++requestId.current }
  }, [load])

  function resetFilters() {
    setOffset(0)
    setFilters(DEFAULT_FILTERS)
    setAppliedQ('')
  }

  function recordSearchResultOpen(result: RetrievalSearchResult) {
    if (!appliedQ) return
    void knowledgeApi.feedback({
      query: appliedQ,
      object_type: 'knowledge_item',
      object_id: result.object_id,
      signal_type: 'opened',
      metadata: { source: 'result_open' },
    }).catch(() => undefined)
  }

  return (
    <>
      <KnowledgeList
        items={items}
        total={total}
        loading={loading}
        loadError={loadError}
        onRetry={() => void load()}
        hasOperationalSpace={Boolean(activeSpaceId)}
        filters={filters}
        onFiltersChange={next => {
          if (next.knowledgeKind !== filters.knowledgeKind || next.status !== filters.status || next.visibility !== filters.visibility) {
            setOffset(0)
          }
          setFilters(next)
        }}
        onSearch={() => {
          const query = filters.q.trim()
          if (query === appliedQ) void load()
          else {
            setOffset(0)
            setAppliedQ(query)
          }
        }}
        onReset={resetFilters}
        searchResults={searchResults}
        onSearchResultOpen={recordSearchResultOpen}
      />
      {searchResults === null && loadError === null && (
        <Pagination
          className="justify-start gap-4"
          total={total}
          limit={PAGE_SIZE}
          offset={loadedOffset}
          onChange={setOffset}
          busy={loading}
        />
      )}
    </>
  )
}
