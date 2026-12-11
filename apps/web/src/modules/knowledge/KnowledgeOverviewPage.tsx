import { useEffect, useState } from 'react'
import { SpaceLink as Link } from '../../core/spaceNav'
import { ArrowRight, Clock } from 'lucide-react'
import { knowledgeApi, notesApi, knowledgeSourcesApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import type { KnowledgeItemSummary, KnowledgeSourceSummary, KnowledgeSummary, NoteSummary } from '../../types/api'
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
  const { activeSpaceId } = useSpace()
  return <SpaceKnowledgeOverview key={activeSpaceId ?? ''} activeSpaceId={activeSpaceId} />
}

function SpaceKnowledgeOverview({ activeSpaceId }: { activeSpaceId: string | null }) {
  const { t } = useAppTranslation()
  const [summary, setSummary] = useState<KnowledgeSummary | null>(null)
  const [notes, setNotes] = useState<NoteSummary[]>([])
  const [wiki, setWiki] = useState<KnowledgeItemSummary[]>([])
  const [sources, setSources] = useState<KnowledgeSourceSummary[]>([])
  const [loading, setLoading] = useState(true)

  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)

  useEffect(() => {
    if (!activeSpaceId) return
    let current = true

    void Promise.all([
      knowledgeApi.summary(),
      notesApi.list({ limit: 50 }),
      knowledgeApi.list({ status: 'active', limit: 50 }),
      knowledgeSourcesApi.list({ limit: 50 }),
    ]).then(([overview, recentNotes, recentWiki, recentSources]) => {
      if (!current) return
      setSummary(overview)
      setNotes(recentNotes.items)
      setWiki(recentWiki.items)
      setSources(recentSources.items)
    }).catch(() => {
      if (current) setLoadFailed(true)
    }).finally(() => {
      if (current) setLoading(false)
    })

    return () => { current = false }
  }, [activeSpaceId, loadAttempt])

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

      {!activeSpaceId ? (
        <Card>
          <EmptyState
            title={t('knowledge_ui.overview.select_space_title')}
            description={t('knowledge_ui.overview.select_space_description')}
          />
        </Card>
      ) : loading ? (
        <Skeleton className="h-40 w-full" />
      ) : loadFailed ? (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <p role="alert" className="text-sm text-destructive">{t('knowledge_ui.overview.load_failed')}</p>
          <Button size="sm" variant="outline" onClick={() => {
            setLoading(true)
            setLoadFailed(false)
            setLoadAttempt(attempt => attempt + 1)
          }}>{t('pagination.retry')}</Button>
        </Card>
      ) : (
        <>
          {/* Counts */}
          <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
            <CountCard label={t('knowledge_ui.overview.notes')} value={summary?.notes.active ?? notes.filter(n => n.status === 'active').length}
              hint={t('knowledge_ui.overview.notes_hint', { total: summary?.notes.total ?? notes.length, archived: summary?.notes.archived ?? 0 })} to="/knowledge/notes" />
            <CountCard label={t('knowledge_ui.overview.wiki')} value={summary?.wiki.active ?? wiki.length} hint={t('knowledge_ui.overview.wiki_hint')} to="/knowledge/wiki" />
            <CountCard label={t('knowledge_ui.overview.sources')} value={summary?.sources.total ?? sources.length} hint={t('knowledge_ui.overview.sources_hint', { count: reviewSources.length })} to="/knowledge/sources" />
            <CountCard label={t('knowledge_ui.overview.cards')} value="—" hint={t('knowledge_ui.overview.cards_hint')} to="/knowledge/cards" />
          </div>

          {/* Continue working */}
          <Card>
            <CardTitle className="flex items-center gap-1.5"><Clock className="size-3.5" /> {t('knowledge_ui.overview.continue_working')}</CardTitle>
            {resume ? (
              <Link
                to={`/knowledge/notes/${resume.id}`}
                className="mt-3 flex items-center justify-between gap-3 rounded-md border border-border p-3 hover:bg-accent/30"
              >
                <div className="min-w-0">
                  <p className="font-medium text-sm truncate">{resume.title}</p>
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
                  <RowLink key={n.id} to={`/knowledge/notes/${n.id}`} title={n.title} meta={formatDateTime(n.updated_at)} badge={n.status} />
                ))
              )}
            </SectionCard>

            <SectionCard title={t('knowledge_ui.overview.recent_wiki')} to="/knowledge/wiki" actionLabel={t('knowledge_ui.overview.open_wiki')}>
              {recent(wiki, 5).length === 0 ? (
                <EmptyText>{t('knowledge_ui.overview.no_wiki')}</EmptyText>
              ) : (
                recent(wiki, 5).map(w => (
                  <RowLink key={w.id} to={`/knowledge/wiki/${w.id}`} title={w.title} meta={formatDateTime(w.updated_at)} badge={w.knowledge_kind} />
                ))
              )}
            </SectionCard>

            <SectionCard title={t('knowledge_ui.overview.sources_review')} to="/knowledge/sources" actionLabel={t('knowledge_ui.overview.all_sources')}>
              {reviewSources.length === 0 ? (
                <EmptyText>{t('knowledge_ui.overview.no_sources_review')}</EmptyText>
              ) : (
                recent(reviewSources, 5).map(s => (
                  <RowLink key={s.id} to="/knowledge/sources" title={s.title} meta={formatDateTime(s.created_at)} badge={s.status} />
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
      {activeSpaceId && <RetrievalBriefPanel hasOperationalSpace />}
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

function RowLink({ to, title, meta, badge }: { to: string; title: string; meta: string; badge?: string }) {
  return (
    <Link to={to} className="flex items-center justify-between gap-2 rounded-md -mx-1 px-1 py-1.5 hover:bg-accent/30">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-sm truncate">{title}</span>
        {badge && <Badge variant="outline" className="shrink-0">{badge}</Badge>}
      </div>
      <span className="text-xs text-muted-foreground shrink-0">{meta}</span>
    </Link>
  )
}

function EmptyText({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}
