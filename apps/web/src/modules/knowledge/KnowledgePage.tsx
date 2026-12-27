import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { AllSpacesSource } from '@rainver/protocol'
import { Pagination } from '../../components/ui/pagination'
import { allSpacesApi, knowledgeApi } from '../../api/client'
import { InChosenSpace, PartialSpacesNotice } from '../../components/AllSpaces'
import { searchSpaces, type InSpace } from '../../core/spaceSearch'
import { useAppTranslation } from '../../i18n'
import { KNOWLEDGE_ITEM_KINDS, KNOWLEDGE_STATUSES, KNOWLEDGE_VISIBILITIES } from './utils'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { KnowledgeItemSummary, RetrievalSearchResult } from '../../types/api'
import KnowledgeCreateProposalForm from './KnowledgeCreateProposalForm'
import KnowledgeList, { type KnowledgeFilters } from './KnowledgeList'
import KnowledgeSectionHeader from './KnowledgeSectionHeader'

const PAGE_SIZE = 80

const oneOf = (values: readonly string[], value: string | null, fallback = '') => value !== null && values.includes(value) ? value : fallback

/**
 * Wiki sub-area of the Knowledge module: canonical, review-gated KnowledgeItems.
 * (The broader module — notes, sources, cards — lives in KnowledgeModule.)
 */
export default function KnowledgePage() {
  const { activeSpaceId, userId } = useSpace()
  const { t } = useAppTranslation()
  return (
    <div className="p-6 space-y-6">
      <KnowledgeSectionHeader
        section="wiki"
        description="Canonical structured knowledge powered by KnowledgeItems. Changes are review-gated."
      />

      <InChosenSpace title={t('knowledge_ui.wiki.propose')}><KnowledgeCreateProposalForm hasOperationalSpace /></InChosenSpace>
      <WikiResults key={JSON.stringify([activeSpaceId, userId])} />
    </div>
  )
}

function WikiResults() {
  const [offset, setOffset] = useState(0)
  const [loadedOffset, setLoadedOffset] = useState(0)
  const { activeSpaceId, spaces } = useSpace()
  // Without a Space the list and its search are over every Space; each row is opened in its own.
  const spaceKey = activeSpaceId ?? (spaces ?? []).map(space => space.id).join(' ')
  const [answered, setAnswered] = useState<Pick<AllSpacesSource, 'space_id' | 'status'>[]>()
  const [items, setItems] = useState<Array<KnowledgeItemSummary & { space_id?: string }>>([])
  const [total, setTotal] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [searchResults, setSearchResults] = useState<InSpace<RetrievalSearchResult>[] | null>(null)
  // The filters and the submitted search are the address; only the words being typed are not.
  const [params, setParams] = useSearchParams()
  const appliedQ = params.get('q') ?? ''
  const [draftQ, setDraftQ] = useState(appliedQ)
  useEffect(() => { setDraftQ(appliedQ) }, [appliedQ])
  const filters: KnowledgeFilters = {
    knowledgeKind: oneOf(KNOWLEDGE_ITEM_KINDS, params.get('kind')),
    status: oneOf(['all', ...KNOWLEDGE_STATUSES], params.get('status'), 'active'),
    visibility: oneOf(KNOWLEDGE_VISIBILITIES, params.get('visibility')),
    q: draftQ,
  }
  const writeFilters = (next: KnowledgeFilters, q = appliedQ) => {
    setOffset(0)
    setParams(current => {
      const copy = new URLSearchParams(current)
      for (const [name, value] of [['kind', next.knowledgeKind], ['status', next.status === 'active' ? '' : next.status], ['visibility', next.visibility], ['q', q]] as const) {
        if (value) copy.set(name, value); else copy.delete(name)
      }
      return copy
    }, { replace: true })
  }

  const requestId = useRef(0)

  const load = useCallback(async () => {
    const request = ++requestId.current
    setLoadError(null)
    setLoading(true)
    try {
      const useRetrievalSearch =
        appliedQ &&
        !filters.knowledgeKind &&
        filters.status === 'active' &&
        !filters.visibility
      if (useRetrievalSearch) {
        const r = await searchSpaces(spaceKey ? spaceKey.split(' ') : [], spaceId => knowledgeApi.search({
          query: appliedQ,
          object_types: ['knowledge_item'],
        }, { spaceId }))
        if (request !== requestId.current) return
        setAnswered(r.spaces)
        setSearchResults(r.items)
        setItems([])
        setTotal(r.items.length)
        return
      }
      const query = {
        knowledge_kind: filters.knowledgeKind || undefined,
        status: filters.status,
        visibility: filters.visibility || undefined,
        q: appliedQ || undefined,
        limit: PAGE_SIZE,
        offset,
      }
      const r = activeSpaceId ? await knowledgeApi.list(query, { spaceId: activeSpaceId }) : await allSpacesApi.list<KnowledgeItemSummary>('knowledge_items', query)
      if (request !== requestId.current) return
      setAnswered('spaces' in r ? r.spaces : undefined)
      setLoadedOffset(r.offset)
      setItems(r.items)
      setTotal(r.total ?? 0)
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
  }, [activeSpaceId, spaceKey, filters.knowledgeKind, filters.status, filters.visibility, appliedQ, offset])

  useEffect(() => {
    void load()
    return () => { ++requestId.current }
  }, [load])

  function resetFilters() {
    setDraftQ('')
    writeFilters({ knowledgeKind: '', status: 'active', visibility: '', q: '' }, '')
  }

  function recordSearchResultOpen(result: RetrievalSearchResult & { space_id?: string }) {
    if (!appliedQ) return
    void knowledgeApi.feedback({
      query: appliedQ,
      object_type: 'knowledge_item',
      object_id: result.object_id,
      signal_type: 'opened',
      metadata: { source: 'result_open' },
    }, undefined, { spaceId: result.space_id }).catch(() => undefined)
  }

  return (
    <>
      {!activeSpaceId && <PartialSpacesNotice sources={answered} onRetry={() => void load()} message={searchResults ? 'space.search_partial' : undefined} />}
      <KnowledgeList
        allSpaces={!activeSpaceId}
        items={items}
        total={total}
        loading={loading}
        loadError={loadError}
        onRetry={() => void load()}
        filters={filters}
        onFiltersChange={next => {
          setDraftQ(next.q)
          if (next.knowledgeKind !== filters.knowledgeKind || next.status !== filters.status || next.visibility !== filters.visibility) writeFilters(next)
        }}
        onSearch={() => {
          const query = filters.q.trim()
          if (query === appliedQ) void load()
          else writeFilters(filters, query)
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
