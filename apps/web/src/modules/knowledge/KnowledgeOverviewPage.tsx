import { useEffect, useState } from 'react'
import type { AllSpacesSource } from '@rainver/protocol'
import { InChosenSpace, PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { readSpaces, type InSpace } from '../../core/spaceSearch'
import { SpaceLink as Link } from '../../core/spaceNav'
import { ArrowRight, Clock } from 'lucide-react'
import { knowledgeApi, notesApi, knowledgeSourcesApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { NOTES_ALL_SPACES } from '../../core/navigationScope'
import type { KnowledgeItemSummary, KnowledgeSourceSummary, NoteSummary } from '../../types/api'
import { Card, CardTitle } from '../../components/ui/card'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import KnowledgeSectionHeader from './KnowledgeSectionHeader'
import RetrievalBriefPanel from './RetrievalBriefPanel'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'

function recent<T extends { updated_at: string }>(items: T[], n: number): T[] {
  return [...items].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, n)
}

/** Sources still awaiting curation (raw/processing) — honest "needs review" set. */
function needsReview(s: KnowledgeSourceSummary): boolean {
  return s.status === 'raw' || s.status === 'processing'
}

/**
 * Knowledge Home — an optional, lightweight status hub (reached via the breadcrumb
 * switcher or a direct link, never the forced default landing). It surfaces real
 * recent activity with honest empty states; it is not a menu grid and does not
 * compete with the Notes/Wiki/Sources/Cards sections.
 */
export default function KnowledgeOverviewPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId, spaces, spacesLoading, spacesError, reloadSpaces } = useSpace()
  if (!activeSpaceId && !spaces.length) return (
    <div className="p-6 space-y-6">
      <KnowledgeSectionHeader section="home" />
      {spacesLoading ? <Skeleton className="h-40 w-full" />
        : spacesError === 'failed' ? <LoadFailed onRetry={() => void reloadSpaces()} />
          : <EmptyState title={t('knowledge_ui.overview.no_spaces')} description={t('knowledge_ui.overview.no_spaces_hint')} />}
    </div>
  )
  const spaceIds = activeSpaceId ?? spaces.map(space => space.id).join(' ')
  return <KnowledgeOverview key={activeSpaceId ?? ''} spaceKey={spaceIds} allSpaces={!activeSpaceId} />
}

interface Overview {
  counts: { notes: number; notesTotal: number; archived: number; wiki: number; sources: number }
  notes: InSpace<NoteSummary>[]
  wiki: InSpace<KnowledgeItemSummary>[]
  sources: InSpace<KnowledgeSourceSummary>[]
  answered: Pick<AllSpacesSource, 'space_id' | 'status'>[]
}
const NOTHING: Overview = { counts: { notes: 0, notesTotal: 0, archived: 0, wiki: 0, sources: 0 }, notes: [], wiki: [], sources: [], answered: [] }

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useAppTranslation()
  return <Card className="flex flex-wrap items-center gap-3 p-4">
    <p role="alert" className="text-sm text-destructive">{t('knowledge_ui.overview.load_failed')}</p>
    <Button size="sm" variant="outline" onClick={onRetry}>{t('pagination.retry')}</Button>
  </Card>
}

/** One Space's overview, or every Space's together: the numbers add up and each recent row names and opens in its own. */
function KnowledgeOverview({ spaceKey, allSpaces }: { spaceKey: string; allSpaces: boolean }) {
  const { t } = useAppTranslation()
  // One answer for the Spaces it was read from: nothing of a Space the person has left since is shown.
  const [result, setResult] = useState<{ spaceKey: string; overview: Overview | null }>()
  const [loadAttempt, setLoadAttempt] = useState(0)
  const loading = result?.spaceKey !== spaceKey
  const { counts, answered, notes, wiki, sources } = (!loading && result?.overview) || NOTHING

  useEffect(() => {
    let current = true

    void readSpaces(spaceKey.split(' '), spaceId => Promise.all([
      knowledgeApi.summary({ spaceId }),
      notesApi.list({ limit: 50 }, { spaceId }),
      knowledgeApi.list({ status: 'active', limit: 50 }, { spaceId }),
      knowledgeSourcesApi.list({ limit: 50 }, { spaceId }),
    ])).then(({ reads, spaces }) => {
      if (!current) return
      const inSpace = <Row,>(pick: (read: (typeof reads)[number]['value']) => Row[]) => reads.flatMap(({ space_id, value }) => pick(value).map(row => ({ ...row, space_id })))
      const sum = (count: (read: (typeof reads)[number]['value']) => number) => reads.reduce((total, { value }) => total + count(value), 0)
      setResult({ spaceKey, overview: { counts: {
        notes: sum(([summary, recentNotes]) => summary?.notes.active ?? recentNotes.items.filter(n => n.status === 'active').length),
        notesTotal: sum(([summary, recentNotes]) => summary?.notes.total ?? recentNotes.items.length),
        archived: sum(([summary]) => summary?.notes.archived ?? 0),
        wiki: sum(([summary, , recentWiki]) => summary?.wiki.active ?? recentWiki.items.length),
        sources: sum(([summary, , , recentSources]) => summary?.sources.total ?? recentSources.items.length),
      }, notes: inSpace(read => read[1].items), wiki: inSpace(read => read[2].items), sources: inSpace(read => read[3].items), answered: spaces } })
    }).catch(() => {
      if (current) setResult({ spaceKey, overview: null })
    })

    return () => { current = false }
  }, [spaceKey, loadAttempt])

  // A note opened from all Spaces keeps the list beside it over all of them.
  const noteState = allSpaces ? NOTES_ALL_SPACES : undefined
  const resume = recent(notes, 1)[0] ?? null
  const reviewSources = sources.filter(needsReview)

  return (
    <div className="p-6 space-y-6">
      <KnowledgeSectionHeader
        section="home"
        actions={
          <Button size="sm" variant="outline" asChild>
            <Link to="/knowledge/notes">{t('knowledge_ui.overview.open_notes')}</Link>
          </Button>
        }
      />

      {allSpaces && <PartialSpacesNotice sources={answered} onRetry={() => setLoadAttempt(attempt => attempt + 1)} />}
      {loading ? (
        <Skeleton className="h-40 w-full" />
      ) : !result?.overview ? (
        <LoadFailed onRetry={() => { setResult(undefined); setLoadAttempt(attempt => attempt + 1) }} />
      ) : (
        <>
          {/* Counts */}
          <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
            <CountCard label={t('knowledge_ui.overview.notes')} value={counts.notes}
              hint={t('knowledge_ui.overview.notes_hint', { total: counts.notesTotal, archived: counts.archived })} to="/knowledge/notes" />
            <CountCard label={t('knowledge_ui.overview.wiki')} value={counts.wiki} hint={t('knowledge_ui.overview.wiki_hint')} to="/knowledge/wiki" />
            <CountCard label={t('knowledge_ui.overview.sources')} value={counts.sources} hint={t('knowledge_ui.overview.sources_hint', { count: reviewSources.length })} to="/knowledge/sources" />
            <CountCard label={t('knowledge_ui.overview.cards')} value="—" hint={t('knowledge_ui.overview.cards_hint')} to="/knowledge/cards" />
          </div>

          {/* Continue working */}
          <Card>
            <CardTitle className="flex items-center gap-1.5"><Clock className="size-3.5" /> {t('knowledge_ui.overview.continue_working')}</CardTitle>
            {resume ? (
              <Link
                to={`/knowledge/notes/${resume.id}`}
                spaceId={resume.space_id}
                state={noteState}
                className="mt-3 flex items-center justify-between gap-3 rounded-md border border-border p-3 hover:bg-accent/30"
              >
                <div className="min-w-0">
                  <p className="font-medium text-sm truncate">{resume.title}</p>
                  {allSpaces && <SpaceBadge spaceId={resume.space_id} />}
                  <p className="text-xs text-muted-foreground">{t('knowledge_ui.overview.edited', { time: formatDateTime(resume.updated_at) })}</p>
                </div>
                <ArrowRight className="size-4 text-muted-foreground shrink-0" />
              </Link>
            ) : (
              <p className="mt-3 text-sm text-muted-foreground">{t('knowledge_ui.overview.no_recent_notes')}</p>
            )}
          </Card>

          <div className="grid gap-3 lg:grid-cols-2">
            <SectionCard title={t('knowledge_ui.overview.recent_notes')} to="/knowledge/notes" actionLabel={t('knowledge_ui.overview.all_notes')}>
              {recent(notes, 5).length === 0 ? (
                <EmptyText>{t('knowledge_ui.overview.no_notes')}</EmptyText>
              ) : (
                recent(notes, 5).map(n => (
                  <RowLink key={n.id} spaceId={n.space_id} showSpace={allSpaces} state={noteState} to={`/knowledge/notes/${n.id}`} title={n.title} meta={formatDateTime(n.updated_at)} badge={n.status} />
                ))
              )}
            </SectionCard>

            <SectionCard title={t('knowledge_ui.overview.recent_wiki')} to="/knowledge/wiki" actionLabel={t('knowledge_ui.overview.open_wiki')}>
              {recent(wiki, 5).length === 0 ? (
                <EmptyText>{t('knowledge_ui.overview.no_wiki')}</EmptyText>
              ) : (
                recent(wiki, 5).map(w => (
                  <RowLink key={w.id} spaceId={w.space_id} showSpace={allSpaces} to={`/knowledge/wiki/${w.id}`} title={w.title} meta={formatDateTime(w.updated_at)} badge={w.knowledge_kind} />
                ))
              )}
            </SectionCard>

            <SectionCard title={t('knowledge_ui.overview.sources_review')} to="/knowledge/sources" actionLabel={t('knowledge_ui.overview.all_sources')}>
              {reviewSources.length === 0 ? (
                <EmptyText>{t('knowledge_ui.overview.no_sources_review')}</EmptyText>
              ) : (
                recent(reviewSources, 5).map(s => (
                  <RowLink key={s.id} spaceId={s.space_id} showSpace={allSpaces} to="/knowledge/sources" title={s.title} meta={formatDateTime(s.created_at)} badge={s.status} />
                ))
              )}
            </SectionCard>

            <SectionCard title={t('knowledge_ui.overview.process_captures')} to="/activity" actionLabel={t('knowledge_ui.overview.open_inbox')}>
              <p className="text-sm text-muted-foreground">
                {t('knowledge_ui.overview.process_hint')}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" variant="outline" asChild><Link to="/activity">{t('knowledge_ui.overview.activity_inbox')}</Link></Button>
                <Button size="sm" variant="outline" asChild><Link to="/capture">{t('knowledge_ui.overview.capture_something')}</Link></Button>
              </div>
            </SectionCard>

            <SectionCard title={t('knowledge_ui.overview.cards_due')} to="/knowledge/cards" actionLabel={t('knowledge_ui.overview.open_cards')}>
              <EmptyText>{t('knowledge_ui.overview.cards_soon')}</EmptyText>
            </SectionCard>
          </div>
        </>
      )}
      <InChosenSpace title={t('knowledge_ui.overview.context_brief')}><RetrievalBriefPanel hasOperationalSpace /></InChosenSpace>
    </div>
  )
}

function CountCard({ label, value, hint, to }: { label: string; value: number | string; hint: string; to: string }) {
  return (
    <Link to={to} className="block">
      <Card className="hover:bg-accent/30 transition-colors mb-0">
        <CardTitle>{label}</CardTitle>
        <p className="text-2xl font-semibold mt-1">{value}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </Card>
    </Link>
  )
}

function SectionCard({ title, to, actionLabel, children }: { title: string; to: string; actionLabel: string; children: React.ReactNode }) {
  return (
    <Card className="h-full mb-0">
      <div className="flex items-center justify-between gap-2">
        <CardTitle className="mb-0">{title}</CardTitle>
        <Link to={to} className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5">
          {actionLabel} <ArrowRight className="size-3" />
        </Link>
      </div>
      <div className="mt-3 space-y-1">{children}</div>
    </Card>
  )
}

function RowLink({ to, title, meta, badge, spaceId, showSpace, state }: { to: string; title: string; meta: string; badge?: string; spaceId: string; showSpace: boolean; state?: unknown }) {
  return (
    <Link to={to} spaceId={spaceId} state={state} className="flex items-center justify-between gap-2 rounded-md -mx-1 px-1 py-1.5 hover:bg-accent/30">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="text-sm truncate">{title}</span>
        {badge && <Badge variant="outline" className="shrink-0">{badge}</Badge>}
        {showSpace && <SpaceBadge spaceId={spaceId} />}
      </div>
      <span className="text-xs text-muted-foreground shrink-0">{meta}</span>
    </Link>
  )
}

function EmptyText({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}
