import { ReadingPreview } from '../library/ReadingWorkspace'
import { AttentionBadge } from '../agent_work/AttentionIndicators'
import { useWorkSummary } from '../agent_work/useWorkSummary'
import { WorkSummaryList } from '../agent_work/WorkSummaryList'
import { useEffect, useMemo, useState, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Bot, ChevronRight, Inbox, ListTodo, Cpu, Clock,
} from 'lucide-react'
import { toast } from 'sonner'
import { meApi, spacesApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { useAuth } from '../../contexts/AuthContext'
import { spacePath } from '../../core/navigation'
import { errMsg } from '../../lib/utils'
import type {
  MeSummaryOut, MeTimelineEntry, MeTaskItem, MePendingProposalItem, MeSpaceRollup,
} from '../../types/api'
import { Button } from '../../components/ui/button'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { SpaceBadge } from '../../components/SpaceBadge'
import { useAppTranslation, type Locale } from '../../i18n'

/* ── helpers ─────────────────────────────────────────────────────────────────── */
function fmt(dt: string | null | undefined, locale: Locale) {
  return dt ? new Date(dt).toLocaleString(locale === 'zh-CN' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
}

function objectPath(type: string | null | undefined, id: string | null | undefined): string | null {
  if (!type || !id) return null
  if (type === 'task') return `/tasks/${id}`
  if (type === 'proposal') return `/proposals/${id}`
  if (type === 'activity') return `/activity/${id}`
  if (type === 'artifact') return `/artifacts/${id}`
  return null
}

function Eyebrow({ children, count }: { children: React.ReactNode; count?: number }) {
  return (
    <div className="flex items-baseline gap-2 mb-2.5">
      <span className="text-lg font-semibold">
        {children}
      </span>
      {count !== undefined && (
        <span className="text-sm text-muted-foreground" style={{ fontFamily: 'var(--font-mono)' }}>
          {String(count).padStart(2, '0')}
        </span>
      )}
    </div>
  )
}

/* ── Needs Attention (cross-space aggregate) ─────────────────────────────────── */
function NeedsAttention({
  summary, needsYou, onGo,
}: {
  summary: MeSummaryOut
  needsYou: number
  onGo: (path: string) => void
}) {
  const { t } = useAppTranslation()
  const rows = [
    { key: 'proposals', icon: Inbox, label: t('home.proposals_waiting'), value: summary.pending_proposals_count, warn: summary.pending_proposals_count > 0, to: '/proposals' },
    { key: 'tasks', icon: ListTodo, label: t('home.tasks_assigned_to_you'), value: summary.assigned_tasks_count, warn: false, to: '/tasks' },
    { key: 'work', icon: Bot, label: t('home.work_needs_you'), value: needsYou, warn: needsYou > 0, to: '/agent-work' },
  ]
  return (
    <div>
      <Eyebrow>{t('home.needs_attention')}</Eyebrow>
      <div className="grid rounded-lg bg-muted p-1 sm:grid-cols-3">
        {rows.map(r => {
          const Icon = r.icon
          return (
            <button
              key={r.key}
              type="button"
              onClick={() => onGo(r.to)}
              className="flex min-w-0 items-center justify-between gap-2 rounded-md px-3 py-3 text-left transition-colors hover:bg-accent sm:flex-col sm:items-start sm:p-4"
            >
              <div className="flex items-center gap-1.5 text-base text-muted-foreground"><Icon className="size-4 shrink-0" /> {r.label}</div>
              <div className="text-lg font-semibold leading-none sm:text-2xl" style={{ fontFamily: 'var(--font-mono)', color: r.warn ? 'var(--warning)' : 'var(--foreground)' }}>
                {r.value}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/* ── By space (per-space attention rollup) ───────────────────────────────────── */
/**
 * Every Space with something for the person, each kind opening its own list
 * there. Waiting work is counted from the loaded work rows, which list it
 * first; what they do not cover is said, never guessed from a shorter list.
 */
function BySpace({ spaces, work, onOpen }: { spaces?: MeSpaceRollup[]; work: ReturnType<typeof useWorkSummary>; onOpen: (spaceId: string, path: string) => void }) {
  const { t } = useAppTranslation()
  const known = new Set((spaces ?? []).map(s => s.space_id))
  const rows = [
    ...(spaces ?? []).map(s => ({ id: s.space_id, type: s.type as string | null, proposals: s.pending_proposals_count, tasks: s.assigned_tasks_count })),
    ...[...(work.needsYouBySpace?.keys() ?? [])].filter(id => !known.has(id)).map(id => ({ id, type: null, proposals: 0, tasks: 0 })),
  ].map(row => ({ ...row, work: work.needsYouBySpace?.get(row.id) ?? 0 }))
  // Only surface spaces that actually need attention; an all-zero list is noise on Home.
  const active = rows.filter(row => row.proposals > 0 || row.work > 0 || row.tasks > 0)
  const unknown = !work.needsYouBySpace && !work.loading
  if (active.length === 0 && !unknown && work.needsYouUnlocated === 0) return null
  return (
    <div>
      <Eyebrow count={active.length}>{t('home.by_space')}</Eyebrow>
      {active.length > 0 && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 12 }}>
        {active.map(row => (
          <div key={row.id} data-space-rollup={row.id} className="rounded-lg px-2 py-3">
            <div className="flex items-center gap-2 min-w-0">
              <SpaceBadge spaceId={row.id} />
              {row.type && <span className="text-xs uppercase tracking-wide text-muted-foreground">{t(`space.${row.type}`, { defaultValue: row.type })}</span>}
            </div>
            <div className="mt-1.5 flex flex-col">
              {[
                { key: 'work', icon: Bot, label: t('home.work_needs_you'), count: row.work, warn: true, to: `/agent-work?space=${encodeURIComponent(row.id)}` },
                { key: 'proposals', icon: Inbox, label: t('home.pending_proposals'), count: row.proposals, warn: true, to: '/proposals' },
                { key: 'tasks', icon: ListTodo, label: t('home.tasks_for_you'), count: row.tasks, warn: false, to: '/tasks' },
              ].filter(entry => entry.count > 0).map(entry => (
                <button key={entry.key} type="button" onClick={() => onOpen(row.id, entry.to)}
                  className="flex min-w-0 items-center gap-1.5 rounded-md px-1 py-1.5 text-left text-sm transition-colors hover:bg-muted">
                  <entry.icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{entry.label}</span>
                  <span className="text-base" style={{ fontFamily: 'var(--font-mono)', color: entry.warn ? 'var(--warning)' : 'var(--foreground)' }}>{entry.count}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>}
      {unknown && <p role="status" className="px-2 text-sm text-muted-foreground">{t('home.space_work_unknown')}</p>}
      {work.needsYouUnlocated > 0 && <button type="button" onClick={() => onOpen('', '/agent-work')} className="px-2 text-left text-sm text-accent-foreground hover:underline">
        {t('home.space_work_more', { total: work.needsYouUnlocated })}
      </button>}
    </div>
  )
}

/* ── Review Packets (cross-space, labelled by source Space) ───────────────────── */
function ReviewPackets({ pending, onOpen }: { pending: MePendingProposalItem[]; onOpen: (spaceId: string, path: string) => void }) {
  const { t } = useAppTranslation()
  return (
    <div>
      <Eyebrow count={pending.length}>{t('home.review_packets')}</Eyebrow>
      <div className="overflow-hidden rounded-lg">
        {pending.length === 0 ? (
          <EmptyState title={t('home.nothing_waiting_for_review')} description={t('home.proposals_collect_here')} />
        ) : (
          <ul className="m-0 p-0 list-none divide-y divide-border">
            {pending.slice(0, 8).map(p => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => onOpen(p.space_id, `/proposals/${p.id}`)}
                  className="w-full text-left px-4 py-3 hover:bg-muted transition-colors flex items-center gap-3"
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-base text-foreground truncate">{p.title}</div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                      <Badge variant="outline">{p.proposal_type}</Badge>
                      <StatusBadge status={p.status} />
                      <SpaceBadge spaceId={p.space_id} />
                    </div>
                  </div>
                  <ChevronRight className="size-4 text-muted-foreground shrink-0" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/* ── Continue Working (recent work across spaces) ────────────────────────────── */
function ContinueWorking({
  summary, work, spaceName, onOpen,
}: {
  summary: MeSummaryOut
  work: ReturnType<typeof useWorkSummary>
  spaceName: (spaceId: string) => string | undefined
  onOpen: (spaceId: string, path: string) => void
}) {
  const { t, locale } = useAppTranslation()
  // An execution somebody touched is already part of the works listed first.
  const participation = summary.recent_participation.filter(entry => entry.source_object_type !== 'run')
  const items = work.items ?? []
  const hasContent = items.length > 0 || participation.length > 0
  return (
    <div>
      <Eyebrow>{t('home.continue_working')}</Eyebrow>
      <div className="overflow-hidden rounded-lg">
        {!work.items && <p role="status" className="px-1 py-2 text-base text-muted-foreground">{t(work.loading ? 'agent_work.loading' : 'work_ui.unavailable')}</p>}
        {items.length > 0 && <WorkSummaryList items={items} empty="" spaceName={spaceName} onOpen={onOpen} />}
        {!hasContent ? work.items && (
          <EmptyState title={t('home.no_recent_work_yet')} description={t('home.recent_work_description')} />
        ) : (
          <ul className="m-0 p-0 list-none divide-y divide-border">
            {participation.slice(0, 4).map(pt => {
              const path = objectPath(pt.source_object_type, pt.source_object_id)
              return (
                <li key={pt.id}>
                  <button
                    type="button"
                    disabled={!path}
                    onClick={() => path && onOpen(pt.source_space_id, path)}
                    className="w-full text-left px-4 py-2.5 hover:bg-muted transition-colors flex items-center gap-3 disabled:hover:bg-transparent"
                  >
                    <Clock className="size-3.5 text-muted-foreground shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="text-base text-foreground truncate">{t('home.participation_label', { role: pt.role, type: pt.source_object_type })}</div>
                      <div className="flex flex-wrap items-center gap-1.5 mt-1">
                        <SpaceBadge spaceId={pt.source_space_id} />
                        <span className="text-xs text-muted-foreground" style={{ fontFamily: 'var(--font-mono)' }}>{fmt(pt.occurred_at, locale)}</span>
                      </div>
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

/* ── Recent Timeline (cross-space pointers) ──────────────────────────────────── */
function RecentTimeline({ timeline: entries, onOpen }: { timeline: MeTimelineEntry[]; onOpen: (spaceId: string, path: string) => void }) {
  const { t, locale } = useAppTranslation()
  const timeline = entries.filter(entry => entry.source_object_type !== 'run')
  if (timeline.length === 0) return null
  return (
    <div>
      <Eyebrow count={timeline.length}>{t('home.recent_timeline')}</Eyebrow>
      <div>
        <ul className="m-0 p-0 list-none flex flex-col gap-2.5">
          {timeline.slice(0, 12).map(entry => {
            const path = objectPath(entry.source_object_type, entry.source_object_id)
            const label = t('home.timeline_label', { role: entry.role ?? t('home.touched'), type: entry.source_object_type ?? t('home.item') })
            return (
              <li key={entry.id} className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex items-center gap-2">
                  <span className="size-1.5 rounded-full bg-muted-foreground/40 shrink-0" />
                  {path && entry.source_space_id ? (
                    <button type="button" onClick={() => onOpen(entry.source_space_id!, path)} className="text-base text-accent-foreground hover:underline truncate">
                      {label}
                    </button>
                  ) : (
                    <span className="text-base text-foreground truncate">{label}</span>
                  )}
                  <SpaceBadge spaceId={entry.source_space_id} />
                </div>
                <span className="text-xs text-muted-foreground shrink-0" style={{ fontFamily: 'var(--font-mono)' }}>{fmt(entry.occurred_at, locale)}</span>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

/* ── Suggested Actions (derived from real aggregate, never fabricated) ───────── */
interface Suggestion { id: string; label: string; reason: string; to: string }

function SuggestedActions({ suggestions, onGo }: { suggestions: Suggestion[]; onGo: (path: string) => void }) {
  const { t } = useAppTranslation()
  if (suggestions.length === 0) return null
  return (
    <div>
      <Eyebrow>{t('home.suggested')}</Eyebrow>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 12 }}>
        {suggestions.map(s => (
          <button
            key={s.id}
            type="button"
            onClick={() => onGo(s.to)}
            className="text-left rounded-lg px-2 py-3 hover:bg-muted transition-colors"
          >
            <div className="text-base font-medium text-foreground">{s.label}</div>
            <div className="text-sm text-muted-foreground mt-0.5">{s.reason}</div>
          </button>
        ))}
      </div>
    </div>
  )
}

/* ── Right panel ─────────────────────────────────────────────────────────────── */
function RightPanel({
  pending, tasks, onOpen, onGo, canUseContextOps,
}: {
  pending: MePendingProposalItem[]
  tasks: MeTaskItem[]
  onOpen: (spaceId: string, path: string) => void
  onGo: (path: string) => void
  canUseContextOps: boolean
}) {
  const { t } = useAppTranslation()
  const contextLayerItems = [
    ...(canUseContextOps ? [{ label: t('home.context_health'), path: '/context-ops' }] : []),
    { label: t('home.maintenance_scans'), path: '/automations' },
    { label: t('home.briefs_and_reports'), path: '/artifacts' },
    { label: t('home.source_governance'), path: '/sources' },
    { label: t('home.retrieval_settings'), path: '/retrieval-settings' },
  ]
  return (
    <div className="flex flex-col gap-7 min-w-0">
      <div className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between">
          <span className="text-lg font-semibold">{t('home.pending_review')}</span>
          <button onClick={() => onGo('/proposals')} className="text-sm text-accent-foreground flex items-center gap-1 hover:underline">
            {t('home.all')} <ChevronRight className="size-3" />
          </button>
        </div>
        {pending.length === 0 ? (
          <p className="text-base text-muted-foreground">{t('home.no_pending_proposals')}</p>
        ) : pending.slice(0, 4).map(p => (
          <button key={p.id} onClick={() => onOpen(p.space_id, `/proposals/${p.id}`)} className="text-left rounded-md -mx-1 px-1 py-1 hover:bg-muted transition-colors">
            <div className="text-base text-foreground truncate">{p.title}</div>
            <div className="mt-0.5"><SpaceBadge spaceId={p.space_id} /></div>
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-3">
        <span className="text-lg font-semibold">{t('home.your_tasks')}</span>
        {tasks.length === 0 ? (
          <p className="text-base text-muted-foreground">{t('home.no_tasks_assigned')}</p>
        ) : tasks.slice(0, 5).map(t => (
          <button key={t.id} onClick={() => onOpen(t.space_id, `/tasks/${t.id}`)} className="text-left rounded-md -mx-1 px-1 py-1 hover:bg-muted transition-colors">
            <div className="text-base text-foreground truncate">{t.title}</div>
            <div className="flex items-center gap-1.5 mt-0.5"><StatusBadge status={t.status} /><SpaceBadge spaceId={t.space_id} /></div>
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-3">
        <span className="text-lg font-semibold">{t('home.context_layer')}</span>
        {contextLayerItems.map(item => (
          <button
            key={item.path}
            onClick={() => onGo(item.path)}
            className="text-left rounded-md -mx-1 px-1 py-1 hover:bg-muted transition-colors flex items-center gap-2"
          >
            <Cpu className="size-3.5 text-muted-foreground" />
            <span className="text-base text-foreground">{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

/* ── Page ────────────────────────────────────────────────────────────────────── */
export default function HomePage() {
  const { t, locale } = useAppTranslation()
  const navigate = useNavigate()
  const { currentUser } = useAuth()
  const { spaces, preferredSpaceId } = useSpace()
  const preferredSpace = spaces.find(space => space.id === preferredSpaceId)
  const canManagePreferredSpace = preferredSpace?.role === 'owner' || preferredSpace?.role === 'admin'
  const preferredSpaceCanMemberReview = preferredSpace?.role === 'reviewer' || preferredSpace?.role === 'member'
  const [preferredContextOpsReviewMode, setPreferredContextOpsReviewMode] = useState<'private_only' | 'admins' | 'members'>('private_only')
  const [preferredContextOpsScanMode, setPreferredContextOpsScanMode] = useState<'admins' | 'members'>('admins')

  const [summary, setSummary] = useState<MeSummaryOut | null>(null)
  const [timeline, setTimeline] = useState<MeTimelineEntry[]>([])
  const [tasks, setTasks] = useState<MeTaskItem[]>([])
  const [pending, setPending] = useState<MePendingProposalItem[]>([])
  const [loading, setLoading] = useState(true)

  // Home is user-scoped: it reads cross-space /me aggregates and is NEVER filtered by the
  // active Space. (meApi calls omit space params by design.)
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setLoading(true)
      try {
        const [s, tl, t, p] = await Promise.all([
          meApi.summary({ recent_runs_limit: '1', recent_participation_limit: '6' }),
          meApi.timeline({ limit: '20' }),
          meApi.tasks({ limit: '20' }),
          meApi.pending({ limit: '20' }),
        ])
        if (cancelled) return
        setSummary(s); setTimeline(tl); setTasks(t.items); setPending(p)
      } catch (e) {
        if (!cancelled) toast.error(errMsg(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!preferredSpaceId) {
      setPreferredContextOpsReviewMode('private_only')
      setPreferredContextOpsScanMode('admins')
      return
    }
    let cancelled = false
    ;(async () => {
      try {
        const settings = await spacesApi.getRetrievalSettings(preferredSpaceId)
        if (!cancelled) {
          setPreferredContextOpsReviewMode(settings.context_ops_review_mode)
          setPreferredContextOpsScanMode(settings.context_ops_scan_mode)
        }
      } catch {
        if (!cancelled) {
          setPreferredContextOpsReviewMode('private_only')
          setPreferredContextOpsScanMode('admins')
        }
      }
    })()
    return () => { cancelled = true }
  }, [preferredSpaceId])

  // Cross-space items carry their own Space id → open them in that Space's URL.
  const openInSpace = useCallback((spaceId: string, path: string) => {
    navigate(spacePath(spaceId || preferredSpaceId, path))
  }, [navigate, preferredSpaceId])

  // Aggregate shortcuts (no single Space) open the preferred Space's list.
  const goList = useCallback((path: string) => {
    navigate(spacePath(preferredSpaceId, path))
  }, [navigate, preferredSpaceId])

  const greeting = useMemo(() => {
    const h = new Date().getHours()
    return h < 5 ? 'hello' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 22 ? 'evening' : 'hello'
  }, [])

  const displayName = currentUser?.display_name ?? t('home.there')
  const s = summary
  const canUsePreferredContextOps = canManagePreferredSpace || (
    preferredSpaceCanMemberReview
    && (preferredContextOpsReviewMode === 'members' || preferredContextOpsScanMode === 'members')
  )

  const work = useWorkSummary()
  const { needsYou } = work
  const spaceName = useCallback((id: string) => spaces.find(space => space.id === id)?.name, [spaces])

  const suggestions: Suggestion[] = useMemo(() => {
    if (!s) return []
    const out: Suggestion[] = []
    if (s.pending_proposals_count > 0) out.push({ id: 'review', label: t('home.review_pending_proposals'), reason: t('home.proposals_waiting_across_spaces', { total: s.pending_proposals_count }), to: '/proposals' })
    if (needsYou > 0) out.push({ id: 'work', label: t('home.continue_waiting_work'), reason: t('home.work_waiting_reason', { total: needsYou }), to: '/agent-work' })
    if (s.assigned_tasks_count > 0) out.push({ id: 'tasks', label: t('home.pick_up_your_tasks'), reason: t('home.tasks_assigned_count', { total: s.assigned_tasks_count }), to: '/tasks' })
    out.push({ id: 'review-artifacts', label: t('home.review_analysis_artifacts'), reason: t('home.artifacts_reason'), to: '/artifacts' })
    out.push({ id: 'capture', label: t('home.process_your_captures'), reason: t('home.captures_reason'), to: '/activity' })
    return out
  }, [s, t, locale, needsYou])


  return (
    <div className="page-dashboard">
      <section className="home-greeting relative isolate col-span-full min-w-0 overflow-hidden rounded-xl p-5 sm:p-7">
        <svg aria-hidden="true" className="home-landscape pointer-events-none -z-10 text-primary" viewBox="0 0 600 170" preserveAspectRatio="xMaxYMax meet">
          <circle cx="452" cy="51" r="24" fill="var(--sun)" />
          <defs>
            <linearGradient id="home-ridge">
              <stop stopColor="currentColor" stopOpacity="0" />
              <stop offset="55%" stopColor="currentColor" />
            </linearGradient>
          </defs>
          <g fill="url(#home-ridge)">
            <path opacity=".09" d="M0 138 Q80 95 185 119 T415 95 T600 86 V170 H0Z" />
            <path opacity=".13" d="M0 147 Q100 120 210 138 T436 124 T600 78 V170 H0Z" />
            <path opacity=".14" d="M0 166 Q80 134 175 155 T383 141 T600 109 V170 H0Z" />
          </g>
        </svg>
        <div className="flex flex-col items-start gap-2 [overflow-wrap:anywhere] sm:max-w-[65%]">
          <div className="text-sm font-medium text-muted-foreground">
            {t((spaces.length || s?.accessible_spaces_count) === 1 ? 'home.across_one' : 'home.across_many', { total: spaces.length || (s?.accessible_spaces_count ?? 0) })}
          </div>
          <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight m-0">
            {t(`home.greeting_${greeting}`)}{t('home.greeting_separator')}<span className="text-accent-foreground">{displayName}</span>{t('home.greeting_end')}
          </h1>
          <Button variant="outline" size="sm" className="self-start" onClick={() => navigate('/agent-work')}>{t('agent_work.title')}<AttentionBadge /></Button>
          <p className="text-base text-muted-foreground">
            {t('home.command_center_description')}
          </p>
        </div>
      </section>
      <div className="flex flex-col gap-6 min-w-0">
        {loading || !s ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : (
          <>
            <NeedsAttention summary={s} needsYou={needsYou} onGo={goList} />
            <BySpace spaces={s.spaces} work={work} onOpen={openInSpace} />
            <ReadingPreview />
            <ReviewPackets pending={pending} onOpen={openInSpace} />
            <ContinueWorking summary={s} work={work} spaceName={spaceName} onOpen={openInSpace} />
            <SuggestedActions suggestions={suggestions} onGo={goList} />
            <RecentTimeline timeline={timeline} onOpen={openInSpace} />
          </>
        )}
      </div>

      {/* right panel */}
      {loading || !s ? (
        <Skeleton className="h-72 w-full" />
      ) : (
        <RightPanel
          pending={pending}
          tasks={tasks}
          onOpen={openInSpace}
          onGo={goList}
          canUseContextOps={canUsePreferredContextOps}
        />
      )}
    </div>
  )
}
